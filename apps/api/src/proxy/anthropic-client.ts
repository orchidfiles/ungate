import { logger } from 'src/utils/logger';

import { OAuth } from '../auth/oauth';
import { config } from '../config';
import { RequestHeuristics } from '../metrics/request-heuristics';
import { ToolArgumentCoercer } from '../tools/argument-coercer';

import { AccountFallback } from './account-fallback';
import { type AnthropicCaller, TRANSLATED_CALLER } from './anthropic-caller';
import { ClaudeConnections } from './claude-connections';
import { ClaudeRequestGzip } from './claude-request-gzip';
import { RequestBuilder } from './request-builder';
import { SsePrecommitGate } from './sse-precommit-gate';
import { ToolMapper } from './tool-mapper';
import { fetchWithHeadersTimeout, HEADERS_TIMEOUT_MS } from './upstream-fetch';

import type { RequestSource, AnthropicRequest, AnthropicError, ContentBlock, Tool } from '../types';
import type { ProxyResult, ToolUseBlock } from '../types/proxy';
import type { RequestTelemetry } from '@ungate/shared';

type AccountTokenInfo = NonNullable<Awaited<ReturnType<typeof OAuth.getValidToken>>>;

interface ClaudeSuccess {
	success: true;
	response: Response;
	source: RequestSource;
	reverseToolMapping: Record<string, string>;
	toolSchemas: Record<string, Record<string, unknown>>;
	onStreamError: (error: Record<string, unknown> | undefined) => void;
	telemetry: RequestTelemetry;
}

interface ClaudeFailure {
	success: false;
	error: string;
	status: number;
	errorType?: string;
	headers?: Record<string, string>;
	telemetry?: RequestTelemetry;
}

interface UpstreamErrorDetail {
	message: string;
	type: string;
}

interface PinnedAttempt {
	response: Response;
	credentials: AccountTokenInfo;
}

interface PreparedRequest {
	body: AnthropicRequest;
	reverseToolMapping: Record<string, string>;
	toolSchemas: Record<string, Record<string, unknown>>;
	headersFor: (accessToken: string) => Record<string, string>;
}

interface NonStreamUsage {
	inputTokens: number;
	outputTokens: number;
	telemetry: RequestTelemetry;
}

class AnthropicClient {
	private static readonly gzip = new ClaudeRequestGzip();
	private static readonly connections = new ClaudeConnections();

	/** Reads an upstream Anthropic error body once; keeps its message/type for downstream mapping. */
	private static async readUpstreamError(response: Response): Promise<UpstreamErrorDetail> {
		const text = await response.text().catch(() => '');
		const detail: UpstreamErrorDetail = { message: '', type: '' };

		try {
			const json = JSON.parse(text) as { error?: { message?: unknown; type?: unknown } };

			if (typeof json.error?.message === 'string') {
				detail.message = json.error.message;
			}

			if (typeof json.error?.type === 'string') {
				detail.type = json.error.type;
			}
		} catch {
			detail.message = text.trim().slice(0, 500);
		}

		return detail;
	}

	private static describe(summary: string, detail: string): string {
		if (!detail) {
			return summary;
		}

		return `${summary}: ${detail}`;
	}

	/** Maps upstream 400/401/403/429 to a failure; any other status is passed through to the caller. */
	private static async failureFrom(response: Response, preparedBody: AnthropicRequest): Promise<ClaudeFailure | undefined> {
		const { status } = response;

		if (![400, 401, 403, 429].includes(status)) {
			return undefined;
		}

		const { message, type } = await this.readUpstreamError(response);
		const failure: ClaudeFailure = { success: false, error: message, status };

		if (status === 429) {
			// Ordinary throttling (not a subscription usage limit): no rotation, keep upstream detail.
			logger.log(`Claude Code rate limited: ${message || 'no detail'}`);
			failure.error = message || 'Rate limited';
			failure.errorType = type || 'rate_limit_error';
			failure.headers = AccountFallback.safeRetryHeaders(response.headers);

			return failure;
		}

		if (status === 401) {
			failure.error = this.describe('OAuth token invalid', message);
			failure.errorType = 'authentication_error';

			return failure;
		}

		if (status === 403) {
			logger.error(`Claude Code 403 error: ${message}`);
			failure.error = this.describe('Permission denied', message);
			failure.errorType = type || 'permission_error';

			return failure;
		}

		logger.error(`API 400 Error: ${message} (type: ${type})`);

		if (message.includes('illegal value') || message.includes('invalid') || message.includes('argument')) {
			this.logInvalidArguments(preparedBody, message, type);
		}

		if (message.includes('only authorized for use with Claude Code')) {
			failure.error = 'OAuth not authorized for API';
			failure.status = 403;
			failure.errorType = 'permission_error';

			return failure;
		}

		failure.error = message || 'Bad request';

		if (type) {
			failure.errorType = type;
		}

		return failure;
	}

	private static logInvalidArguments(preparedBody: AnthropicRequest, errorMessage: string, errorType: string): void {
		const toolSchemas =
			preparedBody.tools?.map((tool: Tool) => ({
				name: tool.name,
				description: tool.description?.substring(0, 200),
				input_schema: tool.input_schema
			})) ?? [];

		let toolUseBlocks: ToolUseBlock[] = [];

		if (preparedBody.messages && preparedBody.messages.length > 0) {
			const lastMsg = preparedBody.messages[preparedBody.messages.length - 1];

			if (Array.isArray(lastMsg.content)) {
				toolUseBlocks = lastMsg.content
					.filter((b: ContentBlock) => b.type === 'tool_use')
					.map((b: ContentBlock) => ({
						type: 'tool_use' as const,
						name: b.name ?? '',
						id: b.id ?? '',
						input: b.input as Record<string, unknown>
					}));
			}
		}

		logger.rareError(errorMessage, {
			errorType,
			requestBody: {
				model: preparedBody.model,
				messagesCount: preparedBody.messages?.length ?? 0,
				toolsCount: preparedBody.tools?.length ?? 0,
				stream: preparedBody.stream
			},
			toolSchemas,
			toolUseBlocks,
			fullRequestPreview: JSON.stringify(preparedBody, null, 2).substring(0, 3000)
		});
	}

	private static async post(
		url: string,
		payload: string,
		requestHeaders: Record<string, string>,
		headersTimeoutMs: number,
		signal?: AbortSignal
	): Promise<Response> {
		return await this.gzip.send(payload, requestHeaders, (body, headers) =>
			fetchWithHeadersTimeout(url, { method: 'POST', headers, body }, headersTimeoutMs, signal, (target, init) =>
				this.connections.fetch(target, init)
			)
		);
	}

	/** One attempt pinned to `token`'s account, with the same-account 401 refresh retry. */
	private static async sendPinned(
		url: string,
		payload: string,
		token: AccountTokenInfo,
		headersFor: PreparedRequest['headersFor'],
		headersTimeoutMs: number,
		signal?: AbortSignal
	): Promise<PinnedAttempt> {
		const response = await this.post(url, payload, headersFor(token.accessToken), headersTimeoutMs, signal);

		const attempt: PinnedAttempt = { response, credentials: token };

		if (response.status !== 401 || !token.localAccountId) {
			return attempt;
		}

		const errorBody = await response.text().catch(() => '');
		logger.error(`Claude Code 401 error: ${errorBody}`);
		// Pinned to the account (and credential generation) this request used — never the current selection.
		logger.log(`Attempting token refresh after 401 (account ${token.localAccountId})...`);
		const refreshed = await OAuth.refreshAccountToken(token.localAccountId, token.credentialVersion);

		if (!refreshed) {
			attempt.response = new Response(errorBody, { status: 401, headers: { 'content-type': 'application/json' } });

			return attempt;
		}

		attempt.credentials = refreshed;
		attempt.response = await this.post(url, payload, headersFor(refreshed.accessToken), headersTimeoutMs, signal);
		logger.log(`Retry after refresh: ${attempt.response.status}`);

		return attempt;
	}

	/**
	 * Translated callers get the Claude Code packet built for them. Claude Code callers already send
	 * it, so body and headers go upstream unchanged with the pool's credential in place of theirs.
	 */
	private static prepare(body: AnthropicRequest, caller: AnthropicCaller): PreparedRequest {
		if (caller.kind === 'claude-code') {
			const passthrough: PreparedRequest = {
				body,
				reverseToolMapping: {},
				toolSchemas: {},
				headersFor: (accessToken) => RequestBuilder.claudeCodeCallerHeaders(caller.headers, accessToken)
			};

			return passthrough;
		}

		const preparedBody = RequestBuilder.prepareClaudeCodeBody(body);
		const translated: PreparedRequest = {
			body: preparedBody,
			reverseToolMapping: {},
			toolSchemas: ToolArgumentCoercer.collectSchemas(preparedBody.tools),
			headersFor: (accessToken) => RequestBuilder.getClaudeOAuthHeaders(accessToken)
		};

		if (preparedBody.tools && preparedBody.tools.length > 0) {
			const mapped = ToolMapper.map(preparedBody.tools);
			preparedBody.tools = mapped.tools;
			translated.reverseToolMapping = mapped.reverseMapping;
		}

		return translated;
	}

	static async request(
		endpoint: string,
		body: AnthropicRequest,
		caller: AnthropicCaller,
		signal?: AbortSignal
	): Promise<ClaudeSuccess | ClaudeFailure> {
		try {
			const { body: preparedBody, reverseToolMapping, toolSchemas, headersFor } = this.prepare(body, caller);

			const url = `${config.anthropic.apiUrl}${endpoint}?beta=true`;
			const payload = JSON.stringify(preparedBody);
			let headersTimeoutMs: number = HEADERS_TIMEOUT_MS.buffered;

			if (preparedBody.stream) {
				headersTimeoutMs = HEADERS_TIMEOUT_MS.stream;
			}

			const outcome = await AccountFallback.run<AccountTokenInfo>({
				provider: 'claude',
				getCredentials: (accountId) => OAuth.getValidToken(accountId),
				send: (token) => this.sendPinned(url, payload, token, headersFor, headersTimeoutMs, signal),
				// Streams: explicit early SSE usage-limit errors rotate before anything is committed.
				inspect: SsePrecommitGate.inspector('claude', { signal }),
				signal
			});

			if (outcome.kind === 'no_credentials') {
				const unauthenticated: ClaudeFailure = { success: false, error: 'No valid OAuth token', status: 401 };

				return unauthenticated;
			}

			if (outcome.kind === 'limited') {
				logger.log(`Claude Code usage limit: no eligible account (${outcome.reason})`);
				const limited: ClaudeFailure = {
					success: false,
					error: outcome.message,
					status: 429,
					errorType: 'rate_limit_error',
					headers: outcome.headers,
					telemetry: {
						accountId: outcome.accountId,
						attempts: outcome.attempts,
						rotationReason: outcome.rotationReason,
						stopReason: 'error'
					}
				};

				return limited;
			}

			const { response } = outcome;
			const telemetry: RequestTelemetry = {
				accountId: outcome.accountId,
				attempts: outcome.attempts,
				rotationReason: outcome.rotationReason
			};
			const failure = await this.failureFrom(response, preparedBody);

			if (failure) {
				failure.telemetry = telemetry;

				return failure;
			}

			const onStreamError = SsePrecommitGate.cooldownOnStreamLimit(
				'claude',
				outcome.accountId,
				outcome.credentials.credentialVersion,
				response.headers
			);

			const served: ClaudeSuccess = {
				success: true,
				response,
				source: 'claude',
				reverseToolMapping,
				toolSchemas,
				onStreamError,
				telemetry
			};

			return served;
		} catch (error) {
			const failed: ClaudeFailure = { success: false, error: String(error), status: 500 };

			if (signal?.aborted) {
				logger.log('Claude Code request aborted by client; fallback stopped');
				failed.error = 'Client closed request';
				failed.status = 499;
				failed.errorType = 'client_closed_request';
				failed.telemetry = { stopReason: 'aborted' };

				return failed;
			}

			logger.error(`Claude Code OAuth request failed: ${failed.error}`);

			return failed;
		}
	}

	/**
	 * Usage of a buffered Anthropic response. `inputTokens` includes cache reads/writes so it matches
	 * the streaming path (total prompt size); the split is kept in telemetry.
	 */
	static async extractUsage(
		response: Response,
		stream: boolean,
		reverseToolMapping: Record<string, string>
	): Promise<NonStreamUsage> {
		const result: NonStreamUsage = { inputTokens: 0, outputTokens: 0, telemetry: {} };

		if (stream) {
			return result;
		}

		try {
			const parsed: unknown = await response.clone().json();
			const json = parsed as {
				usage?: {
					input_tokens?: number;
					output_tokens?: number;
					cache_read_input_tokens?: number;
					cache_creation_input_tokens?: number;
				};
				stop_reason?: string | null;
				content?: { type?: string; name?: string; thinking?: string }[];
			};
			const usage = json.usage ?? {};
			const cacheRead = usage.cache_read_input_tokens ?? 0;
			const cacheCreation = usage.cache_creation_input_tokens ?? 0;
			const blocks = Array.isArray(json.content) ? json.content : [];
			const toolNames = blocks
				.filter((block) => block.type === 'tool_use' && typeof block.name === 'string')
				.map((block) => reverseToolMapping[block.name!] ?? block.name!);
			const reasoningChars = blocks.reduce(
				(sum, block) => sum + (block.type === 'thinking' ? (block.thinking?.length ?? 0) : 0),
				0
			);

			result.inputTokens = (usage.input_tokens ?? 0) + cacheRead + cacheCreation;
			result.outputTokens = usage.output_tokens ?? 0;
			result.telemetry = {
				cacheReadTokens: cacheRead,
				cacheCreationTokens: cacheCreation,
				stopReason: RequestHeuristics.normalizeStopReason(json.stop_reason),
				toolCallCount: toolNames.length,
				toolNames,
				reasoningChars: reasoningChars || null
			};
		} catch {
			return result;
		}

		return result;
	}
}

export async function proxyRequest(
	endpoint: string,
	body: AnthropicRequest,
	caller: AnthropicCaller = TRANSLATED_CALLER,
	signal?: AbortSignal
): Promise<ProxyResult> {
	const startTime = Date.now();
	const model = body.model;
	const stream = body.stream ?? false;

	const claudeResult = await AnthropicClient.request(endpoint, body, caller, signal);

	if (claudeResult.success) {
		const usage = await AnthropicClient.extractUsage(claudeResult.response, stream, claudeResult.reverseToolMapping);
		const { inputTokens, outputTokens } = usage;

		const served: ProxyResult = {
			response: claudeResult.response,
			context: {
				model,
				source: claudeResult.source,
				startTime,
				reverseToolMapping: claudeResult.reverseToolMapping,
				toolSchemas: claudeResult.toolSchemas,
				inputTokens,
				outputTokens,
				onStreamError: claudeResult.onStreamError,
				telemetry: { ...claudeResult.telemetry, ...usage.telemetry }
			}
		};

		return served;
	}

	const errorResponse: AnthropicError = {
		type: 'error',
		error: { type: claudeResult.errorType ?? 'api_error', message: claudeResult.error }
	};

	let source: RequestSource = 'error';

	// A client cancel is not an account failure, so the row keeps the provider as its source.
	if (claudeResult.telemetry?.stopReason === 'aborted') {
		source = 'claude';
	}

	const failed: ProxyResult = {
		response: new Response(JSON.stringify(errorResponse), {
			status: claudeResult.status,
			headers: { ...claudeResult.headers, 'Content-Type': 'application/json' }
		}),
		context: {
			model,
			source,
			startTime,
			reverseToolMapping: {},
			inputTokens: 0,
			outputTokens: 0,
			telemetry: claudeResult.telemetry
		}
	};

	return failed;
}
