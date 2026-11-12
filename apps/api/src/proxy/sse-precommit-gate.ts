import { logger } from 'src/utils/logger';

import { OAuthAccounts } from '../database/oauth-accounts';
import { UsageFetcher } from '../usage/usage-fetcher';

import { AccountFallback, type InspectedAttempt } from './account-fallback';
import { ResponsesSseProcessor } from './responses-stream-mapper';
import { UsageLimitClassifier } from './usage-limit-classifier';

import type { SubscriptionProvider } from '@ungate/shared';

/**
 * Bounded pre-commit inspection of a successful (HTTP 200) SSE response.
 *
 * Nothing has been sent downstream yet, so an explicit usage-limit error that arrives before any
 * substantive output can still rotate accounts. The gate reads SSE events until the first
 * decisive one (text/reasoning/tool output, a terminal event, or an error), or until a byte/time
 * bound, then "commits": it returns a replacement response that replays the exact bytes it read
 * followed by the rest of the upstream body. After commit the request is never replayed.
 *
 * Only recognized usage-limit errors rotate. Any other early error is committed unchanged so the
 * downstream stream handler reports it.
 */
export interface SseGateOptions {
	/** Stop inspecting after this many bytes (default 64 KiB). */
	maxBytes?: number;
	/** Stop inspecting after this long without a decisive event (default 10 s). */
	maxMs?: number;
	signal?: AbortSignal;
	now?: () => number;
}

export const SSE_GATE_MAX_BYTES = 64 * 1024;
export const SSE_GATE_MAX_MS = 10_000;

type Decision =
	| { kind: 'continue' }
	| { kind: 'commit'; why: string }
	| { kind: 'error'; error: Record<string, unknown> | undefined };

const CONTINUE: Decision = { kind: 'continue' };

/** Anthropic events that are not yet user-visible output. */
const ANTHROPIC_PREAMBLE = new Set(['message_start', 'ping']);
/** Codex `/responses` events that are not yet user-visible output. */
const CODEX_PREAMBLE = new Set(['response.created', 'response.in_progress', 'response.queued', 'response.content_part.added']);
const CODEX_TOOL_ITEMS = new Set(['function_call', 'custom_tool_call', 'local_shell_call', 'web_search_call']);

export class SsePrecommitGate {
	/** `inspect` hook for `AccountFallback.run`: HTTP-level classification first, then the SSE gate. */
	static inspector(
		provider: SubscriptionProvider,
		options: SseGateOptions = {}
	): (response: Response) => Promise<InspectedAttempt> {
		return (response) => this.inspect(provider, response, options);
	}

	static async inspect(
		provider: SubscriptionProvider,
		response: Response,
		options: SseGateOptions = {}
	): Promise<InspectedAttempt> {
		const http = await AccountFallback.inspectHttp(provider, response);

		if (http.limit || http.response !== response || response.status !== 200 || !response.body || !this.isEventStream(response)) {
			return http;
		}

		const maxBytes = options.maxBytes ?? SSE_GATE_MAX_BYTES;
		const maxMs = options.maxMs ?? SSE_GATE_MAX_MS;
		const now = options.now ?? Date.now;
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let text = '';
		const buffered: Uint8Array[] = [];
		const deadline = now() + maxMs;
		let size = 0;
		let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
		let ended = false;
		let why = 'bound';

		const listenerCleanup = new AbortController();
		options.signal?.addEventListener(
			'abort',
			() => {
				void reader.cancel(options.signal?.reason).catch(() => undefined);
			},
			{ once: true, signal: listenerCleanup.signal }
		);

		try {
			inspect: while (size < maxBytes) {
				options.signal?.throwIfAborted();
				const remaining = deadline - now();

				if (remaining <= 0) {
					why = 'time_bound';
					break;
				}

				pending ??= reader.read();
				const result = await this.raceTimeout(pending, remaining);

				if (result === 'timeout') {
					why = 'time_bound';
					break;
				}

				pending = undefined;
				options.signal?.throwIfAborted();

				if (result.done) {
					ended = true;
					why = 'eof';
					break;
				}

				buffered.push(result.value);
				size += result.value.byteLength;

				text += decoder.decode(result.value, { stream: true }).replaceAll('\r\n', '\n');
				const parts = text.split('\n\n');
				text = parts.pop() ?? '';

				for (const payload of parts.flatMap((part) => ResponsesSseProcessor.parsePart(part))) {
					const event = UsageLimitClassifier.record(payload);

					if (!event) {
						continue;
					}

					const decision = this.decide(provider, event);

					if (decision.kind === 'continue') {
						continue;
					}

					if (decision.kind === 'commit') {
						why = decision.why;
						break inspect;
					}

					const limit = UsageLimitClassifier.classifyStreamError(provider, response.headers, decision.error);

					if (limit.kind === 'usage_limit') {
						logger.log(`[accounts] ${provider} early SSE usage-limit error before output (${limit.reason})`);
						await reader.cancel().catch(() => undefined);

						const limited: InspectedAttempt = { response, limit };

						return limited;
					}

					// Unknown early error: never rotates; the downstream handler reports it.
					why = `error:${limit.reason}`;
					break inspect;
				}
			}

			if (size >= maxBytes && why === 'bound') {
				why = 'byte_bound';
			}
		} catch (error) {
			await reader.cancel().catch(() => undefined);
			throw error;
		} finally {
			listenerCleanup.abort();
		}

		logger.log(`[accounts] ${provider} SSE committed after ${size} bytes (${why})`);

		const committed: InspectedAttempt = { response: this.replay(response, reader, buffered, pending, ended) };

		return committed;
	}

	/**
	 * Post-commit hook: an error that arrives after the response was handed downstream is never
	 * retried, but a recognized usage limit still cools down the serving account (pinned to the
	 * credential generation that served it) so later requests switch.
	 */
	static cooldownOnStreamLimit(
		provider: SubscriptionProvider,
		accountId: string,
		credentialVersion: number | undefined,
		headers: Headers
	): (error: Record<string, unknown> | undefined) => void {
		let handled = false;

		return (error) => {
			if (handled) {
				return;
			}

			handled = true;
			const limit = UsageLimitClassifier.classifyStreamError(provider, headers, error);

			if (limit.kind !== 'usage_limit') {
				return;
			}

			const until = limit.resetAt ?? Date.now();
			if (OAuthAccounts.markCooldown(accountId, until, limit.reason, limit.estimated, credentialVersion)) {
				UsageFetcher.refreshAfterCooldown(provider, accountId);
			}
			logger.log(
				`[accounts] ${provider} account ${accountId} usage limit after stream commit (${limit.reason}); no retry, cooldown until ${new Date(until).toISOString()}`
			);
		};
	}

	/** Response that replays `buffered` byte-for-byte, then the rest of the upstream stream. */
	private static replay(
		response: Response,
		reader: ReadableStreamDefaultReader<Uint8Array>,
		buffered: Uint8Array[],
		pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined,
		ended: boolean
	): Response {
		let index = 0;
		let carry = pending;
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (index < buffered.length) {
					controller.enqueue(buffered[index++]);

					return;
				}

				if (ended) {
					controller.close();

					return;
				}

				try {
					const result = await (carry ?? reader.read());
					carry = undefined;

					if (result.done) {
						ended = true;
						controller.close();
					} else {
						controller.enqueue(result.value);
					}
				} catch (error) {
					controller.error(error);
				}
			},
			cancel(reason) {
				return reader.cancel(reason).catch(() => undefined);
			}
		});

		return new Response(body, {
			status: response.status,
			statusText: response.statusText,
			headers: AccountFallback.sanitizeHeaders(response.headers)
		});
	}

	private static raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<'timeout'>((resolve) => {
			timer = setTimeout(() => resolve('timeout'), ms);
		});

		return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
	}

	private static decide(provider: SubscriptionProvider, event: Record<string, unknown>): Decision {
		if (provider === 'openai') {
			return this.decideCodex(event);
		}

		if (provider === 'gemini') {
			return this.decideGemini(event);
		}

		return this.decideAnthropic(event);
	}

	private static commit(why: string): Decision {
		const decision: Decision = { kind: 'commit', why };

		return decision;
	}

	private static fail(error: Record<string, unknown> | undefined): Decision {
		const decision: Decision = { kind: 'error', error };

		return decision;
	}

	private static decideAnthropic(event: Record<string, unknown>): Decision {
		const type = event.type;

		if (type === 'error') {
			return this.fail(UsageLimitClassifier.record(event.error));
		}

		if (typeof type !== 'string' || ANTHROPIC_PREAMBLE.has(type)) {
			return CONTINUE;
		}

		// An empty text/thinking block start is not output yet; a tool_use start is.
		if (type === 'content_block_start') {
			const blockType = UsageLimitClassifier.record(event.content_block)?.type;

			if (blockType === 'text' || blockType === 'thinking' || blockType === 'redacted_thinking') {
				return CONTINUE;
			}

			return this.commit(`content_block_start:${String(blockType)}`);
		}

		return this.commit(type);
	}

	private static decideCodex(event: Record<string, unknown>): Decision {
		const type = event.type;

		if (type === 'error') {
			return this.fail(UsageLimitClassifier.record(event.error) ?? event);
		}

		if (type === 'response.failed') {
			const response = UsageLimitClassifier.record(event.response);

			return this.fail(UsageLimitClassifier.record(response?.error));
		}

		if (typeof type !== 'string' || CODEX_PREAMBLE.has(type)) {
			return CONTINUE;
		}

		if (type === 'response.output_item.added') {
			const itemType = UsageLimitClassifier.record(event.item)?.type;

			if (typeof itemType === 'string' && CODEX_TOOL_ITEMS.has(itemType)) {
				return this.commit(`output_item:${itemType}`);
			}

			return CONTINUE;
		}

		return this.commit(type);
	}

	/**
	 * Code Assist `streamGenerateContent?alt=sse`: each event is `{ response: { candidates, usageMetadata } }`;
	 * an in-stream failure is a google.rpc status `{ error: { code, status, details } }`.
	 */
	private static decideGemini(event: Record<string, unknown>): Decision {
		const error = UsageLimitClassifier.record(event.error);

		if (error) {
			return this.fail(error);
		}

		const candidates = UsageLimitClassifier.record(event.response)?.candidates;

		if (!Array.isArray(candidates)) {
			return CONTINUE;
		}

		const candidate = UsageLimitClassifier.record(candidates[0]);

		if (typeof candidate?.finishReason === 'string') {
			return this.commit(`finish:${candidate.finishReason}`);
		}

		const parts = UsageLimitClassifier.record(candidate?.content)?.parts;

		if (!Array.isArray(parts)) {
			return CONTINUE;
		}

		const hasOutput = parts
			.map((part) => UsageLimitClassifier.record(part))
			.some((part) => (typeof part?.text === 'string' && part.text !== '') || !!part?.functionCall);

		if (!hasOutput) {
			return CONTINUE;
		}

		return this.commit('parts');
	}

	private static isEventStream(response: Response): boolean {
		return (response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream');
	}
}
