import { logger } from 'src/utils/logger';

import { OpenAIOAuthService } from '../auth/openai/openai-oauth-service';
import { config } from '../config';
import { Settings } from '../database/app-settings';
import { CompletionRequestTelemetry } from '../metrics/completion-request-telemetry';
import { OpenStreams } from '../streaming/open-streams';
import { DEFAULT_STREAM_TIMING } from '../streaming/openai-stream-handler';
import { ServerDraining } from '../streaming/server-draining';
import { SseKeepalive } from '../streaming/sse-keepalive';
import { readWithin, UpstreamIdle } from '../streaming/sse-tap';

import { AccountFallback } from './account-fallback';
import { EncryptedReasoning } from './encrypted-reasoning';
import { ResponsesBodyBuilder } from './responses-input-normalizer/build-body';
import { ResponsesModelResolver } from './responses-input-normalizer/resolve-model';
import {
	ResponsesSseProcessor,
	StreamChunkMapper,
	StreamDiagnostics,
	StreamStateFactory,
	type StreamState
} from './responses-stream-mapper';
import { SsePrecommitGate } from './sse-precommit-gate';
import { fetchWithHeadersTimeout, HEADERS_TIMEOUT_MS } from './upstream-fetch';
import { UsageLimitClassifier } from './usage-limit-classifier';

import type { OAuthCredentials } from '../auth/base-provider';
import type { CodexStreamSummary } from '../streaming/responses-sse-tap';
import type { OpenAIChatRequest } from '../types/openai';
import type { RequestContext } from '../types/proxy';
import type { RequestTelemetry } from '@ungate/shared';

/** Codex `/responses` requires non-empty `instructions` (api_error otherwise). */
const CODEX_INSTRUCTIONS_FALLBACK =
	'You are a coding assistant integrated with the user editor. Follow the conversation and use tools when appropriate.';

const STREAM_INCOMPLETE = 'ChatGPT stream ended before completion';

const ENV_CHATGPT_INSTRUCTIONS = process.env.CHATGPT_INSTRUCTIONS?.trim();

interface ProxyOpenAiResult {
	response: Response;
	context: RequestContext;
}

interface PinnedAttempt {
	response: Response;
	credentials: OAuthCredentials;
}

interface CodexError {
	message: string;
	type: string;
	code?: string;
	resets_at?: number;
}

interface BufferedResult {
	response: Response;
	failed: boolean;
}

interface StreamTelemetry {
	state: StreamState;
	context: RequestContext;
	recorded: boolean;
}

export interface ProxyResponsesResult extends ProxyOpenAiResult {
	/** Post-commit hook for an upstream error inside the forwarded stream (cools the account down). */
	onStreamError: (error: Record<string, unknown> | undefined) => void;
}

type PoolOutcome =
	| {
			kind: 'served';
			response: Response;
			telemetry: RequestTelemetry;
			onStreamError: (error: Record<string, unknown> | undefined) => void;
	  }
	| { kind: 'answered'; result: ProxyOpenAiResult };

export class OpenAiClient {
	static keepaliveIntervalMs = DEFAULT_STREAM_TIMING.keepaliveIntervalMs;
	static upstreamIdleTimeoutMs = DEFAULT_STREAM_TIMING.upstreamIdleTimeoutMs;

	/**
	 * `requestTelemetry` (the caller's client and request shape) goes on the context before a
	 * stream starts reading, since a short stream can finish and record its row at once.
	 */
	static async proxy(
		body: OpenAIChatRequest,
		signal?: AbortSignal,
		requestTelemetry: RequestTelemetry = {}
	): Promise<ProxyOpenAiResult> {
		const startTime = Date.now();
		const model = body.model;
		const normalizedModel = ResponsesModelResolver.resolveModel(model).model;
		const requestBody = JSON.stringify(this.buildCodexBody(body, model, normalizedModel));

		const served = await this.runPool(requestBody, {}, model, startTime, signal);
		if (served.kind === 'answered') {
			served.result.context.telemetry = { ...requestTelemetry, ...served.result.context.telemetry };

			return served.result;
		}

		return this.successResult(
			body,
			served.response,
			model,
			normalizedModel,
			startTime,
			{ ...requestTelemetry, ...served.telemetry },
			served.onStreamError
		);
	}

	/**
	 * A Responses request from a Codex client, sent to the ChatGPT pool as it came. The body is
	 * already what the Codex backend takes; `callerHeaders` carry the client's session headers. The
	 * committed stream is returned untouched for the route to forward and record.
	 */
	static async proxyResponses(
		body: { model?: unknown },
		callerHeaders: Record<string, string>,
		signal?: AbortSignal
	): Promise<ProxyResponsesResult> {
		const startTime = Date.now();
		const model = typeof body.model === 'string' ? body.model : 'unknown';
		logger.log(`OpenAI Codex responses pass-through: ${model}`);

		const served = await this.runPool(JSON.stringify(body), callerHeaders, model, startTime, signal);
		if (served.kind === 'answered') return { ...served.result, onStreamError: () => undefined };

		return {
			response: served.response,
			context: { ...this.openAiContext(model, startTime), telemetryDeferred: true, telemetry: served.telemetry },
			onStreamError: served.onStreamError
		};
	}

	/**
	 * Sends one Codex request through the ChatGPT pool, rotating accounts on usage limits. Returns
	 * the committed upstream response, or the answer to give when no account served it.
	 */
	private static async runPool(
		requestBody: string,
		callerHeaders: Record<string, string>,
		model: string,
		startTime: number,
		signal?: AbortSignal
	): Promise<PoolOutcome> {
		let missingWorkspace = false;
		let outcome: Awaited<ReturnType<typeof AccountFallback.run<OAuthCredentials>>>;

		try {
			// Each attempt is pinned to one local account; usage limits rotate via the shared coordinator.
			outcome = await AccountFallback.run<OAuthCredentials>({
				provider: 'openai',
				// Account-scoped refresh service (dedupes concurrent refreshes, respects needs-login state).
				getCredentials: async (localAccountId) => {
					const creds = await OpenAIOAuthService.getValidToken(localAccountId);

					if (!creds?.accessToken) {
						return null;
					}

					if (!creds.accountId) {
						missingWorkspace = true;

						return null;
					}

					return creds;
				},
				send: (creds) => this.sendRecoverable(requestBody, creds, callerHeaders, signal),
				// Codex always streams SSE: explicit early usage-limit events rotate before commit.
				inspect: SsePrecommitGate.inspector('openai', { signal }),
				signal
			});
		} catch (error) {
			if (signal?.aborted) {
				logger.log('ChatGPT Codex request aborted by client; fallback stopped');

				const aborted = this.errorResult(model, startTime, 499, {
					message: 'Client closed request',
					type: 'client_closed_request'
				});
				aborted.context = { ...this.openAiContext(model, startTime), telemetry: { stopReason: 'aborted' } };

				return this.answered(aborted);
			}

			logger.error(`ChatGPT Codex request failed: ${String(error)}`);

			return this.answered(
				this.errorResult(model, startTime, 502, { message: `ChatGPT request failed: ${String(error)}`, type: 'api_error' })
			);
		}

		if (outcome.kind === 'no_credentials') {
			let message = 'Not authenticated with OpenAI';

			if (missingWorkspace) {
				message = 'ChatGPT account id missing. Re-login to refresh your ChatGPT token.';
			}

			return this.answered(this.authErrorResult(model, startTime, message));
		}

		if (outcome.kind === 'limited') {
			logger.log(`ChatGPT Codex usage limit: no eligible account (${outcome.reason})`);

			const error: CodexError = { message: outcome.message, type: 'usage_limit_reached' };

			// Codex shows `resets_at` (epoch seconds) as the exact reset time, so a guess is left out.
			if (outcome.retryAt && !outcome.estimated) {
				error.resets_at = Math.ceil(outcome.retryAt / 1000);
			}

			const limited = this.errorResult(model, startTime, 429, error, outcome.headers);
			limited.context.telemetry = {
				accountId: outcome.accountId,
				attempts: outcome.attempts,
				rotationReason: outcome.rotationReason,
				stopReason: 'error'
			};

			return this.answered(limited);
		}

		const telemetry: RequestTelemetry = {
			accountId: outcome.accountId,
			attempts: outcome.attempts,
			rotationReason: outcome.rotationReason
		};

		if (!outcome.response.ok) {
			const failed = await this.upstreamErrorResult(outcome.response, model, startTime);
			failed.context.telemetry = { ...telemetry, stopReason: 'error' };

			return this.answered(failed);
		}

		return {
			kind: 'served',
			response: outcome.response,
			telemetry,
			onStreamError: SsePrecommitGate.cooldownOnStreamLimit(
				'openai',
				outcome.accountId,
				outcome.credentials.credentialVersion,
				outcome.response.headers
			)
		};
	}

	private static answered(result: ProxyOpenAiResult): PoolOutcome {
		return { kind: 'answered', result };
	}

	/** A pinned attempt, repeated once without encrypted reasoning when ChatGPT cannot verify it. */
	private static async sendRecoverable(
		requestBody: string,
		creds: OAuthCredentials,
		callerHeaders: Record<string, string>,
		signal?: AbortSignal
	): Promise<PinnedAttempt> {
		const attempt = await this.sendPinned(requestBody, creds, callerHeaders, signal);
		const rejected = await EncryptedReasoning.isRejected(attempt.response);

		if (!rejected) {
			return attempt;
		}

		const strippedBody = EncryptedReasoning.strip(requestBody);

		if (!strippedBody) {
			return attempt;
		}

		await attempt.response.body?.cancel().catch(() => undefined);
		logger.log('ChatGPT Codex could not verify encrypted reasoning: retrying without it');

		return this.sendPinned(strippedBody, attempt.credentials, callerHeaders, signal);
	}

	/** One Codex attempt pinned to `creds`' account, with one same-account refresh retry on 401. */
	private static async sendPinned(
		requestBody: string,
		creds: OAuthCredentials,
		callerHeaders: Record<string, string>,
		signal?: AbortSignal
	): Promise<PinnedAttempt> {
		const response = await this.fetchCodexResponses(requestBody, creds.accessToken, creds.accountId!, callerHeaders, signal);
		const attempt: PinnedAttempt = { response, credentials: creds };

		if (response.status !== 401 || !creds.localAccountId) {
			return attempt;
		}

		await response.body?.cancel().catch(() => undefined);
		logger.log(`ChatGPT Codex 401: refreshing token for account ${creds.localAccountId}`);
		const refreshed = await OpenAIOAuthService.refreshAccountToken(creds.localAccountId, creds.credentialVersion);

		if (!refreshed?.accessToken || !refreshed.accountId) {
			const error: CodexError = { message: 'ChatGPT OAuth token invalid', type: 'authentication_error' };
			attempt.response = new Response(JSON.stringify({ error }), {
				status: 401,
				headers: { 'content-type': 'application/json' }
			});

			return attempt;
		}

		attempt.response = await this.fetchCodexResponses(
			requestBody,
			refreshed.accessToken,
			refreshed.accountId,
			callerHeaders,
			signal
		);
		attempt.credentials = refreshed;

		return attempt;
	}

	private static authErrorResult(model: string, startTime: number, message: string): ProxyOpenAiResult {
		return this.errorResult(model, startTime, 401, { message, type: 'authentication_error' });
	}

	private static buildCodexBody(body: OpenAIChatRequest, model: string, normalizedModel: string): unknown {
		const rawExtraInstruction = Settings.get().extraInstruction;
		const extraInstruction = rawExtraInstruction ?? undefined;
		const buildResult = ResponsesBodyBuilder.buildBody(body, model, {
			extraInstruction,
			envInstructions: ENV_CHATGPT_INSTRUCTIONS,
			instructionsFallback: CODEX_INSTRUCTIONS_FALLBACK
		});
		const requestBody = buildResult.payload;
		const incomingToolCount = Array.isArray(body.tools) ? body.tools.length : 0;

		logger.log(
			`[Codex] upstreamModel=${model} chatMessages=${buildResult.debug.chatMessages} inputField=${buildResult.debug.inputField} codexItems=${buildResult.debug.codexItems} fromBodyInput=${buildResult.debug.fromBodyInput}`
		);

		logger.log(`OpenAI Codex proxy: ${model} → ${normalizedModel} tools=${incomingToolCount} stream=${body.stream ?? false}`);

		return requestBody;
	}

	private static fetchCodexResponses(
		requestBody: string,
		accessToken: string,
		accountId: string,
		callerHeaders: Record<string, string>,
		signal?: AbortSignal
	): Promise<Response> {
		// Codex always streams, so headers come before the model starts work.
		return fetchWithHeadersTimeout(
			`${config.openai.codexUrl}/responses`,
			{
				method: 'POST',
				headers: {
					originator: 'codex_cli_rs',
					...callerHeaders,
					'content-type': 'application/json',
					authorization: `Bearer ${accessToken}`,
					'chatgpt-account-id': accountId,
					accept: 'text/event-stream'
				},
				body: requestBody
			},
			HEADERS_TIMEOUT_MS.stream,
			signal
		);
	}

	private static errorResult(
		model: string,
		startTime: number,
		status: number,
		error: CodexError,
		headers: Record<string, string> = {}
	): ProxyOpenAiResult {
		return {
			response: new Response(JSON.stringify({ error }), {
				status,
				headers: { ...headers, 'Content-Type': 'application/json' }
			}),
			context: this.errorContext(model, startTime)
		};
	}

	/** Keeps upstream status, message, error type/code and safe retry hints; drops stale length/encoding. */
	private static async upstreamErrorResult(response: Response, model: string, startTime: number): Promise<ProxyOpenAiResult> {
		const errorText = await response.text().catch(() => '');
		logger.error('ChatGPT Codex upstream error:', response.status, errorText.slice(0, 2000));
		const error = this.parseUpstreamError(response.status, errorText);

		return this.errorResult(model, startTime, response.status, error, AccountFallback.safeRetryHeaders(response.headers));
	}

	private static parseUpstreamError(status: number, errorText: string): CodexError {
		const error: CodexError = { message: `ChatGPT API error (${status})`, type: 'api_error' };

		try {
			const errBody = JSON.parse(errorText) as {
				error?: { message?: unknown; type?: unknown; code?: unknown };
				message?: unknown;
				detail?: unknown;
			};
			const candidate = [errBody.error?.message, errBody.message, errBody.detail].find(
				(value): value is string => typeof value === 'string' && value.trim() !== ''
			);

			if (candidate) {
				error.message = candidate;
			}

			if (typeof errBody.error?.type === 'string' && errBody.error.type) {
				error.type = errBody.error.type;
			}

			if (typeof errBody.error?.code === 'string' && errBody.error.code) {
				error.code = errBody.error.code;
			}
		} catch {
			if (errorText.trim()) {
				error.message = `${error.message}: ${errorText.slice(0, 500)}`;
			}
		}

		return error;
	}

	private static async successResult(
		body: OpenAIChatRequest,
		response: Response,
		model: string,
		normalizedModel: string,
		startTime: number,
		telemetry: RequestTelemetry,
		onStreamError: (error: Record<string, unknown> | undefined) => void
	): Promise<ProxyOpenAiResult> {
		const stream = body.stream ?? false;
		// Fresh conversion/tool state for the committed attempt only.
		const state = StreamStateFactory.create(normalizedModel);

		if (stream) {
			const context: RequestContext = { ...this.openAiContext(model, startTime), telemetryDeferred: true, telemetry };

			const streamed: ProxyOpenAiResult = {
				response: this.streamResponse(response, state, context, onStreamError),
				context
			};

			return streamed;
		}

		const buffered = await this.bufferedResponse(response, state, normalizedModel, onStreamError);
		const result: ProxyOpenAiResult = { response: buffered.response, context: this.openAiContext(model, startTime) };

		if (buffered.failed) {
			result.context = this.errorContext(model, startTime);
		}

		result.context.inputTokens = state.usage?.prompt_tokens ?? 0;
		result.context.outputTokens = state.usage?.completion_tokens ?? 0;
		result.context.telemetry = {
			...telemetry,
			...StreamDiagnostics.telemetry(state, buffered.failed ? 'failed' : undefined)
		};

		return result;
	}

	/**
	 * Converts the committed Codex SSE body to OpenAI chunks. Post-commit failures are never
	 * replayed: `response.failed` / `error` reach the client as an error event without `[DONE]`,
	 * and a stream ending without any terminal event finishes with `length` and is recorded as an error.
	 * Records exactly one analytics row with the terminal outcome when the stream ends.
	 */
	private static streamResponse(
		response: Response,
		state: StreamState,
		context: RequestContext,
		onStreamError: (error: Record<string, unknown> | undefined) => void
	): Response {
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		const encoder = new TextEncoder();
		const telemetry: StreamTelemetry = { state, context, recorded: false };
		let cancelled = false;
		let readerReleased = false;
		let readerCancel: Promise<void> | undefined;

		const cancelReader = (reason?: unknown): Promise<void> => {
			if (readerReleased) {
				return Promise.resolve();
			}

			readerCancel ??= reader
				.cancel(reason)
				.then(() => undefined)
				.catch(() => undefined);

			return readerCancel;
		};

		let keepalive: SseKeepalive | undefined;

		const streamBody = new ReadableStream<Uint8Array>({
			async start(controller) {
				const send = (data: unknown) => {
					if (cancelled) {
						return;
					}

					controller.enqueue(encoder.encode(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`));
					keepalive?.touch();
				};

				// Tool deltas are withheld until response.completed, so keep Cursor's idle timer from firing meanwhile.
				keepalive = new SseKeepalive(OpenAiClient.keepaliveIntervalMs, () => {
					const delta: Record<string, unknown> = { content: '' };

					if (!state.roleSent) {
						delta.role = 'assistant';
						state.roleSent = true;
					}

					send(StreamChunkMapper.chunk(state, delta, null));
				});
				keepalive.start();

				// Shutdown: the cancelled reader reads as done, and the code after the loop sends the terminal error.
				let cut: ServerDraining | null = null;
				const cutter = () => {
					cut = new ServerDraining();
					void cancelReader(cut);
				};
				OpenStreams.add(cutter);

				try {
					let incomplete = STREAM_INCOMPLETE;

					while (!cancelled && !state.terminal) {
						const chunk = await OpenAiClient.readChunk(reader);

						if (chunk instanceof UpstreamIdle) {
							incomplete = `${STREAM_INCOMPLETE}: ${chunk.message}`;
							break;
						}

						const { done, value } = chunk;

						if (cancelled || done) {
							break;
						}

						for (const result of ResponsesSseProcessor.process(state, decoder.decode(value, { stream: true }))) {
							if (result.type === 'done') {
								send('[DONE]');
							} else {
								if (result.type === 'error') {
									onStreamError(result.upstreamError);
								}

								send(result.data);
							}
						}
					}

					if (cancelled) {
						return;
					}

					if (state.terminal === 'failed') {
						OpenAiClient.recordOutcome(telemetry, state.failure?.message ?? 'ChatGPT stream failed');
					} else if (!state.terminal && cut) {
						send(OpenStreams.chatError());
						OpenAiClient.recordOutcome(telemetry, (cut as ServerDraining).message, true);
					} else if (!state.terminal) {
						logger.error(`[Codex] ${incomplete}`);
						send(StreamChunkMapper.chunk(state, {}, 'length'));
						send('[DONE]');
						OpenAiClient.recordOutcome(telemetry, incomplete);
					} else {
						OpenAiClient.recordOutcome(telemetry);
					}

					StreamDiagnostics.logFinished(state, 'stream');
					controller.close();
				} catch (error) {
					if (cancelled) {
						return;
					}

					logger.error(`[Codex] stream processing failed: ${String(error)}`);
					OpenAiClient.recordOutcome(telemetry, `Stream processing failed: ${String(error)}`);
					controller.error(error);
				} finally {
					OpenStreams.remove(cutter);
					keepalive.stop();
					// Not awaited: the client already has its terminal event, so upstream cancellation must not delay it.
					void cancelReader();
					readerReleased = true;
					reader.releaseLock();
				}
			},
			async cancel(reason) {
				cancelled = true;
				keepalive?.stop();
				logger.log(`[Codex] downstream cancelled stream: ${String(reason)}`);
				OpenAiClient.recordOutcome(telemetry, 'Client cancelled stream', true);
				await cancelReader(reason);
			}
		});

		return new Response(streamBody, {
			status: 200,
			headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' }
		});
	}

	/** The next upstream chunk, or `UpstreamIdle` when the upstream stays silent too long; the caller cancels the reader. */
	private static async readChunk(
		reader: ReadableStreamDefaultReader<Uint8Array>
	): Promise<ReadableStreamReadResult<Uint8Array> | UpstreamIdle> {
		try {
			return await readWithin(reader, this.upstreamIdleTimeoutMs);
		} catch (error) {
			if (error instanceof UpstreamIdle) {
				return error;
			}

			throw error;
		}
	}

	/** Writes the stream's single analytics row; later calls for the same stream do nothing. */
	private static recordOutcome(telemetry: StreamTelemetry, error?: string, aborted = false): void {
		if (telemetry.recorded) {
			return;
		}

		telemetry.recorded = true;
		const summary: CodexStreamSummary = { state: telemetry.state, outcome: 'completed', error: error ?? null };

		if (aborted) {
			summary.outcome = 'aborted';
		} else if (error) {
			summary.outcome = 'failed';
		}

		CompletionRequestTelemetry.recordCodexStream(telemetry.context, summary);
	}

	/**
	 * Buffered (non-streaming) completion from the always-SSE Codex upstream. `response.failed` /
	 * `error` / a missing terminal event become an OpenAI error response (429 for a recognized
	 * usage limit, which also cools the account down; 502 otherwise) instead of an empty success.
	 * `response.incomplete` keeps the partial text with `finish_reason: "length"`.
	 */
	private static async bufferedResponse(
		response: Response,
		state: StreamState,
		normalizedModel: string,
		onStreamError: (error: Record<string, unknown> | undefined) => void
	): Promise<BufferedResult> {
		let fullContent = '';
		let finishReason = 'stop';
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		let incomplete = STREAM_INCOMPLETE;

		try {
			while (!state.terminal) {
				const chunk = await this.readChunk(reader);

				if (chunk instanceof UpstreamIdle) {
					incomplete = `${STREAM_INCOMPLETE}: ${chunk.message}`;
					break;
				}

				const { done, value } = chunk;

				if (done) {
					break;
				}

				for (const result of ResponsesSseProcessor.process(state, decoder.decode(value, { stream: true }))) {
					if (result.type === 'error') {
						onStreamError(result.upstreamError);
						continue;
					}

					if (result.type !== 'chunk') {
						continue;
					}

					const choice = (result.data as { choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[] })
						?.choices?.[0];

					if (typeof choice?.delta?.content === 'string') {
						fullContent += choice.delta.content;
					}

					if (typeof choice?.finish_reason === 'string') {
						finishReason = choice.finish_reason;
					}
				}
			}
		} finally {
			await reader.cancel().catch(() => undefined);
		}

		StreamDiagnostics.logFinished(state, 'buffer');

		if (state.terminal === 'failed' || !state.terminal) {
			const failure = state.failure ?? {
				message: incomplete,
				type: 'api_error',
				code: 'stream_incomplete'
			};
			const limit = UsageLimitClassifier.classifyStreamError('openai', response.headers, failure.upstream);
			// JSON.stringify drops an undefined code, so the client sees `code` only when upstream sent one.
			const error: CodexError = { message: failure.message, type: failure.type, code: failure.code };
			let status = 502;

			if (limit.kind === 'usage_limit') {
				status = 429;
			}

			const failed: BufferedResult = {
				response: new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json' } }),
				failed: true
			};

			return failed;
		}

		const completed: BufferedResult = {
			response: new Response(
				JSON.stringify({
					id: state.id,
					object: 'chat.completion',
					created: state.created,
					model: normalizedModel,
					choices: [{ index: 0, message: { role: 'assistant', content: fullContent || null }, finish_reason: finishReason }],
					usage: StreamChunkMapper.openAiUsage(state.usage) ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
				}),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				}
			),
			failed: false
		};

		return completed;
	}

	private static errorContext(model: string, startTime: number): RequestContext {
		return { model, source: 'error', startTime, reverseToolMapping: {}, inputTokens: 0, outputTokens: 0 };
	}

	private static openAiContext(model: string, startTime: number): RequestContext {
		return { model, source: 'openai', startTime, reverseToolMapping: {}, inputTokens: 0, outputTokens: 0 };
	}
}
