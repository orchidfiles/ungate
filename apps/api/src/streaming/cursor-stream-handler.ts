import { CursorTools, type InvalidToolCall, type ToolCallCheckInput } from 'src/adapter/cursor-tool-capability';
import { Requests } from 'src/database/requests';
import { logger } from 'src/utils/logger';

import { CursorResponseAccumulator, type CursorDelta } from './cursor-response-accumulator';
import { OpenStreams } from './open-streams';
import { DEFAULT_STREAM_TIMING } from './openai-stream-handler';
import { ServerDraining } from './server-draining';
import { SseKeepalive } from './sse-keepalive';

import type { CursorBridgeError, CursorBridgeEventBody, CursorUsage, RequestTelemetry } from '@ungate/shared';
import type { OpenAIChatResponse, OpenAITool } from 'src/types/openai';
import type { StreamResult } from 'src/types/proxy';

export interface CursorStreamOptions {
	events: AsyncIterable<CursorBridgeEventBody>;
	streamId: string;
	/** Model id reported to the client (Ungate mapping id). */
	modelName: string;
	upstreamModel: string;
	tools: OpenAITool[] | undefined;
	startTime: number;
	telemetry: RequestTelemetry;
	signal?: AbortSignal;
	/** Called once with the terminal error (before any output) so the handler can map it. */
	onError?: (error: CursorBridgeError) => void;
	/**
	 * Starts the single repair invocation for held tool calls with invalid arguments. Its events
	 * (from `ready` on) continue the same response. Without it mismatches are only logged.
	 */
	repair?: (round: RepairRound) => AsyncIterable<CursorBridgeEventBody>;
	keepaliveIntervalMs?: number;
}

export interface RepairRound {
	text: string;
	calls: ToolCallCheckInput[];
	invalid: InvalidToolCall[];
}

export const TOOL_ARGS_REPAIR_REASON = 'tool_args_repair';

export class CursorStreamHandler {
	static readonly headers: Record<string, string> = {
		'Content-Type': 'text/event-stream',
		'Cache-Control': 'no-cache',
		Connection: 'keep-alive',
		'X-Accel-Buffering': 'no',
		'openai-version': '2020-10-01'
	};

	/** Applies events until the invocation ends or the consumer stops it. */
	private static async drain(
		iterator: AsyncIterator<CursorBridgeEventBody>,
		acc: CursorResponseAccumulator,
		emit: (delta: CursorDelta) => void,
		stopped: () => boolean
	): Promise<void> {
		for (;;) {
			if (stopped()) return;
			const next = await iterator.next();
			if (next.done || stopped()) return;
			for (const delta of acc.apply(next.value)) emit(delta);
			if (acc.ended) return;
		}
	}

	/**
	 * Runs the response to completion: the first invocation, at most one tool-argument repair
	 * invocation, then releases held tool calls. Returns the iterator that was active last.
	 */
	private static async runRounds(
		options: CursorStreamOptions,
		acc: CursorResponseAccumulator,
		emit: (delta: CursorDelta) => void,
		stopped: () => boolean,
		setActive: (iterator: AsyncIterator<CursorBridgeEventBody>) => void,
		first: AsyncIterator<CursorBridgeEventBody>
	): Promise<void> {
		await this.drain(first, acc, emit, stopped);
		if (stopped()) return;

		if (!options.repair && !acc.error) {
			for (const call of acc.pendingToolCalls) CursorTools.logArgumentProblems(options.tools, call, options.upstreamModel);
		}

		const invalid = options.repair && !acc.error ? acc.invalidToolCalls() : [];
		if (invalid.length > 0 && options.repair) {
			logger.warn(
				`[cursor] ${options.upstreamModel} repairing ${invalid.length} tool call(s) with invalid arguments: ${invalid
					.slice(0, 5)
					.map((call) => `${call.name} (${call.problems.slice(0, 3).join('; ')})`)
					.join(', ')}`
			);
			const round: RepairRound = { text: acc.text, calls: acc.pendingToolCalls, invalid };
			const held = acc.beginRepairRound();
			const repair = options.repair(round)[Symbol.asyncIterator]();
			setActive(repair);
			await this.drain(repair, acc, emit, stopped);
			if (stopped()) return;

			for (const delta of acc.settleRepairRound(held)) emit(delta);
			const stillInvalid = acc.invalidToolCalls();
			if (stillInvalid.length > 0) {
				logger.warn(
					`[cursor] ${options.upstreamModel} tool arguments still invalid after repair: ${stillInvalid
						.slice(0, 5)
						.map((call) => call.name)
						.join(', ')}`
				);
			}
		}

		for (const delta of acc.releaseToolCalls()) emit(delta);
	}

	private static getOpenAiUsage(
		usage: CursorUsage | null
	): { prompt_tokens: number; completion_tokens: number; total_tokens: number } & Record<string, unknown> {
		const input = usage ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : 0;
		const output = usage?.outputTokens ?? 0;

		return {
			prompt_tokens: input,
			completion_tokens: output,
			total_tokens: input + output,
			prompt_tokens_details: { cached_tokens: usage?.cacheReadTokens ?? 0 },
			completion_tokens_details: { reasoning_tokens: usage?.reasoningTokens ?? 0 }
		};
	}

	/** `abortError` says why an aborted request ended when the client did not cancel it. */
	private static record(
		options: CursorStreamOptions,
		acc: CursorResponseAccumulator,
		stream: boolean,
		aborted: boolean,
		abortError: string | null = null
	): void {
		const usage = acc.usage;

		try {
			Requests.record({
				...options.telemetry,
				...(acc.repaired ? { attempts: 2, rotationReason: TOOL_ARGS_REPAIR_REASON } : {}),
				model: options.modelName,
				source: 'cursor',
				inputTokens: usage ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : 0,
				outputTokens: usage?.outputTokens ?? 0,
				cacheReadTokens: usage ? usage.cacheReadTokens : null,
				cacheCreationTokens: usage ? usage.cacheWriteTokens : null,
				reasoningTokens: usage?.reasoningTokens ?? null,
				reasoningChars: acc.reasoningChars || null,
				stream,
				latencyMs: Date.now() - options.startTime,
				error: aborted ? abortError : (acc.error?.message ?? null),
				stopReason: acc.stopReason(aborted),
				toolCallCount: acc.toolNames.length,
				toolNames: acc.toolNames,
				firstTokenMs: acc.firstTokenAt ? acc.firstTokenAt - options.startTime : null
			});
		} catch (error) {
			logger.error(`[cursor] failed to record request: ${String(error)}`);
		}
	}

	/**
	 * SSE response for an already-started invocation (the caller consumed `ready`). Records exactly
	 * one analytics row when the stream ends, is cancelled by the client, or fails.
	 */
	static createStreamResponse(options: CursorStreamOptions): StreamResult {
		const acc = new CursorResponseAccumulator(options.upstreamModel, options.tools);
		const encoder = new TextEncoder();
		let keepalive: SseKeepalive | null = null;
		let iterator = options.events[Symbol.asyncIterator]();
		let cancelled = false;
		let recorded = false;
		let cutter: () => void = () => undefined;

		const record = (aborted: boolean, abortError: string | null = null) => {
			if (recorded) return;
			recorded = true;
			this.record(options, acc, true, aborted, abortError);
		};

		const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
			`data: ${JSON.stringify({
				id: `chatcmpl-${options.streamId}`,
				object: 'chat.completion.chunk',
				created: Math.floor(Date.now() / 1000),
				model: options.modelName,
				choices: [{ index: 0, delta, finish_reason: finishReason }]
			})}\n\n`;

		const stream = new ReadableStream<Uint8Array>({
			start: async (controller) => {
				const enqueue = (text: string) => {
					if (cancelled) return;
					try {
						controller.enqueue(encoder.encode(text));
						keepalive?.touch();
					} catch {
						cancelled = true;
					}
				};

				enqueue(chunk({ role: 'assistant', content: '' }));

				// Tool calls are withheld until the response ends, so keep Cursor's idle timer from firing meanwhile.
				keepalive = new SseKeepalive(options.keepaliveIntervalMs ?? DEFAULT_STREAM_TIMING.keepaliveIntervalMs, () =>
					enqueue(chunk({ content: '' }))
				);
				keepalive.start();

				// Shutdown: a pending `iterator.next()` cannot be interrupted, so the stream ends here, not after the rounds.
				cutter = () => {
					enqueue(`data: ${JSON.stringify(OpenStreams.chatError())}\n\n`);
					record(true, new ServerDraining().message);
					OpenStreams.remove(cutter);

					if (!cancelled) {
						cancelled = true;
						controller.close();
					}

					keepalive?.stop();
					void iterator.return?.(undefined);
				};
				OpenStreams.add(cutter);

				try {
					await this.runRounds(
						options,
						acc,
						(delta) => enqueue(chunk(delta)),
						() => cancelled,
						(active) => (iterator = active),
						iterator
					);

					if (cancelled || options.signal?.aborted) {
						record(true);

						return;
					}

					if (acc.error && acc.interrupted && acc.error.kind !== 'cancelled') {
						// Mid-stream failure: surface it in-band, then finish the turn as cut short.
						enqueue(
							`data: ${JSON.stringify({ error: { message: acc.error.message, type: 'api_error', code: acc.error.kind } })}\n\n`
						);
					}

					enqueue(chunk({}, acc.finishReason()));
					enqueue(
						`data: ${JSON.stringify({
							id: `chatcmpl-${options.streamId}`,
							object: 'chat.completion.chunk',
							created: Math.floor(Date.now() / 1000),
							model: options.modelName,
							choices: [],
							usage: this.getOpenAiUsage(acc.usage)
						})}\n\n`
					);
					enqueue('data: [DONE]\n\n');
					record(acc.error?.kind === 'cancelled');
				} catch (error) {
					logger.error(`[cursor] stream failed: ${String(error)}`);
					acc.error ??= { kind: 'upstream', message: 'Cursor stream failed' };
					record(false);
				} finally {
					OpenStreams.remove(cutter);
					keepalive.stop();
					if (!acc.ended) void iterator.return?.(undefined);
					try {
						if (!cancelled) controller.close();
					} catch {
						// already closed
					}
				}
			},
			cancel() {
				cancelled = true;
				OpenStreams.remove(cutter);
				keepalive?.stop();
				void iterator.return?.(undefined);
				record(true);
			}
		});

		return { stream, headers: { ...this.headers, 'x-request-id': `req_${options.streamId}` } };
	}

	/** Bounded collection for `stream: false`. */
	static async collect(
		options: CursorStreamOptions,
		maxChars = 4 * 1024 * 1024
	): Promise<{ response: OpenAIChatResponse | null; error: CursorBridgeError | null }> {
		const acc = new CursorResponseAccumulator(options.upstreamModel, options.tools);
		let iterator = options.events[Symbol.asyncIterator]();
		let tooLarge = false;

		try {
			await this.runRounds(
				options,
				acc,
				() => undefined,
				() => {
					tooLarge ||= acc.outputChars > maxChars;

					return tooLarge;
				},
				(active) => (iterator = active),
				iterator
			);
		} finally {
			if (!acc.ended || tooLarge) await iterator.return?.(undefined);
		}

		if (tooLarge) acc.error = { kind: 'upstream', message: 'Cursor response exceeded the non-streaming size limit' };

		const aborted = options.signal?.aborted === true || acc.error?.kind === 'cancelled';
		this.record(options, acc, false, aborted);

		// Partial output is only an answer when the model itself stopped; otherwise the client must see the failure.
		if (acc.interrupted || (acc.error?.kind === 'content_filter' && !acc.text)) {
			return { response: null, error: acc.error };
		}

		const toolCalls = acc.toolCalls;
		const usage = this.getOpenAiUsage(acc.usage);

		return {
			error: null,
			response: {
				id: `chatcmpl-${options.streamId}`,
				object: 'chat.completion',
				created: Math.floor(Date.now() / 1000),
				model: options.modelName,
				choices: [
					{
						index: 0,
						message: { role: 'assistant', content: acc.text || null, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
						finish_reason: acc.finishReason()
					}
				],
				usage
			}
		};
	}
}
