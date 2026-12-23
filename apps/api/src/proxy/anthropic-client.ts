import { logger } from 'src/utils/logger';

import { OAuth } from '../auth/oauth';
import { config } from '../config';
import { ToolArgumentCoercer } from '../tools/argument-coercer';

import { AccountFallback } from './account-fallback';
import { RequestBuilder } from './request-builder';
import { SsePrecommitGate } from './sse-precommit-gate';
import { ToolMapper } from './tool-mapper';

import type { RequestSource, AnthropicRequest, AnthropicError, ContentBlock, Tool } from '../types';
import type { ProxyResult, ToolUseBlock } from '../types/proxy';

type AccountTokenInfo = NonNullable<Awaited<ReturnType<typeof OAuth.getValidToken>>>;

interface ClaudeSuccess {
	success: true;
	response: Response;
	source: RequestSource;
	reverseToolMapping: Record<string, string>;
	toolSchemas: Record<string, Record<string, unknown>>;
	onStreamError: (error: Record<string, unknown> | undefined) => void;
}

interface ClaudeFailure {
	success: false;
	error: string;
	status: number;
	errorType?: string;
	headers?: Record<string, string>;
}

interface UpstreamErrorDetail {
	message: string;
	type: string;
}

interface PinnedAttempt {
	response: Response;
	credentials: AccountTokenInfo;
}

interface TokenUsage {
	inputTokens: number;
	outputTokens: number;
}

class AnthropicClient {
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
				description: tool.description.substring(0, 200),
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

	/** One attempt pinned to `token`'s account, with the same-account 401 refresh retry. */
	private static async sendPinned(
		url: string,
		payload: string,
		token: AccountTokenInfo,
		signal?: AbortSignal
	): Promise<PinnedAttempt> {
		const response = await fetch(url, {
			signal,
			method: 'POST',
			headers: RequestBuilder.getClaudeOAuthHeaders(token.accessToken),
			body: payload
		});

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
		attempt.response = await fetch(url, {
			signal,
			method: 'POST',
			headers: RequestBuilder.getClaudeOAuthHeaders(refreshed.accessToken),
			body: payload
		});
		logger.log(`Retry after refresh: ${attempt.response.status}`);

		return attempt;
	}

	static async request(endpoint: string, body: AnthropicRequest, signal?: AbortSignal): Promise<ClaudeSuccess | ClaudeFailure> {
		try {
			const preparedBody = RequestBuilder.prepareClaudeCodeBody(body);

			const toolSchemas = ToolArgumentCoercer.collectSchemas(preparedBody.tools);
			let reverseToolMapping: Record<string, string> = {};

			if (preparedBody.tools && preparedBody.tools.length > 0) {
				const mapped = ToolMapper.map(preparedBody.tools);
				preparedBody.tools = mapped.tools;
				reverseToolMapping = mapped.reverseMapping;
			}

			const url = `${config.anthropic.apiUrl}${endpoint}?beta=true`;
			const payload = JSON.stringify(preparedBody);

			const outcome = await AccountFallback.run<AccountTokenInfo>({
				provider: 'claude',
				getCredentials: (accountId) => OAuth.getValidToken(accountId),
				send: (token) => this.sendPinned(url, payload, token, signal),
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
					headers: outcome.headers
				};

				return limited;
			}

			const { response } = outcome;
			const failure = await this.failureFrom(response, preparedBody);

			if (failure) {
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
				onStreamError
			};

			return served;
		} catch (error) {
			const failed: ClaudeFailure = { success: false, error: String(error), status: 500 };

			if (signal?.aborted) {
				logger.log('Claude Code request aborted by client; fallback stopped');
				failed.error = 'Client closed request';
				failed.status = 499;
				failed.errorType = 'client_closed_request';

				return failed;
			}

			logger.error(`Claude Code OAuth request failed: ${failed.error}`);

			return failed;
		}
	}

	static async extractUsage(response: Response, stream: boolean): Promise<TokenUsage> {
		const tokens: TokenUsage = { inputTokens: 0, outputTokens: 0 };

		if (stream) {
			return tokens;
		}

		try {
			const json = await response.clone().json();
			const data = json as { usage?: { input_tokens?: number; output_tokens?: number } };
			tokens.inputTokens = data.usage?.input_tokens ?? 0;
			tokens.outputTokens = data.usage?.output_tokens ?? 0;
		} catch {
			return tokens;
		}

		return tokens;
	}
}

export async function proxyRequest(
	endpoint: string,
	body: AnthropicRequest,
	_headers: Record<string, string>,
	signal?: AbortSignal
): Promise<ProxyResult> {
	const startTime = Date.now();
	const model = body.model;
	const stream = body.stream ?? false;

	const claudeResult = await AnthropicClient.request(endpoint, body, signal);

	if (claudeResult.success) {
		logger.log('✓ Request served via Claude Code');

		const { inputTokens, outputTokens } = await AnthropicClient.extractUsage(claudeResult.response, stream);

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
				onStreamError: claudeResult.onStreamError
			}
		};

		return served;
	}

	const errorResponse: AnthropicError = {
		type: 'error',
		error: { type: claudeResult.errorType ?? 'api_error', message: claudeResult.error }
	};

	const failed: ProxyResult = {
		response: new Response(JSON.stringify(errorResponse), {
			status: claudeResult.status,
			headers: { ...claudeResult.headers, 'Content-Type': 'application/json' }
		}),
		context: {
			model,
			source: 'error',
			startTime,
			reverseToolMapping: {},
			inputTokens: 0,
			outputTokens: 0
		}
	};

	return failed;
}
