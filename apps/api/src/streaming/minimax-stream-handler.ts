import { logger } from 'src/utils/logger';

import { Requests } from '../database/requests';
import { RequestHeuristics } from '../metrics/request-heuristics';

import { OpenStreams } from './open-streams';
import { DEFAULT_STREAM_TIMING } from './openai-stream-handler';
import { ServerDraining } from './server-draining';
import { SseKeepalive } from './sse-keepalive';

import type { RequestContext, StreamResult } from '../types/proxy';
import type { RequestSource, StopReason } from '@ungate/shared';

type MiniMaxStreamState = 'content' | 'thinking';

interface MiniMaxToolCallDelta {
	index: number;
	id?: string;
	type?: string;
	function?: {
		name?: string;
		arguments?: string;
	};
}

interface MiniMaxStreamEvent {
	choices?: {
		delta?: {
			content?: string | null;
			role?: string;
			tool_calls?: MiniMaxToolCallDelta[];
		};
		finish_reason?: string | null;
	}[];
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
	};
}

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

function buildChunk(
	streamId: string,
	modelName: string,
	delta: Record<string, unknown>,
	finishReason: string | null = null
): string {
	return `data: ${JSON.stringify({
		id: `chatcmpl-${streamId}`,
		object: 'chat.completion.chunk',
		created: Math.floor(Date.now() / 1000),
		model: modelName,
		choices: [{ index: 0, delta, finish_reason: finishReason }]
	})}\n\n`;
}

function buildUsageChunk(
	streamId: string,
	modelName: string,
	usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
): string {
	return `data: ${JSON.stringify({
		id: `chatcmpl-${streamId}`,
		object: 'chat.completion.chunk',
		created: Math.floor(Date.now() / 1000),
		model: modelName,
		choices: [],
		usage
	})}\n\n`;
}

function getPartialTagSuffix(text: string): string {
	const candidates = [THINK_OPEN, THINK_CLOSE];

	for (let length = Math.min(text.length, THINK_CLOSE.length); length > 0; length--) {
		const suffix = text.slice(-length);
		if (candidates.some((tag) => tag.startsWith(suffix))) {
			return suffix;
		}
	}

	return '';
}

function parseMiniMaxDelta(
	text: string,
	state: MiniMaxStreamState,
	pendingTag: string
): {
	segments: { kind: 'content' | 'reasoning'; text: string }[];
	state: MiniMaxStreamState;
	pendingTag: string;
} {
	const segments: { kind: 'content' | 'reasoning'; text: string }[] = [];
	let buffer = pendingTag + text;
	let nextState = state;

	while (buffer.length > 0) {
		if (nextState === 'content') {
			const openIndex = buffer.indexOf(THINK_OPEN);

			if (openIndex === -1) {
				const pending = getPartialTagSuffix(buffer);
				const safeText = pending ? buffer.slice(0, -pending.length) : buffer;
				if (safeText) {
					segments.push({ kind: 'content', text: safeText });
				}

				return { segments, state: nextState, pendingTag: pending };
			}

			if (openIndex > 0) {
				segments.push({ kind: 'content', text: buffer.slice(0, openIndex) });
			}

			buffer = buffer.slice(openIndex + THINK_OPEN.length);
			nextState = 'thinking';
			continue;
		}

		const closeIndex = buffer.indexOf(THINK_CLOSE);

		if (closeIndex === -1) {
			const pending = getPartialTagSuffix(buffer);
			const safeText = pending ? buffer.slice(0, -pending.length) : buffer;
			if (safeText) {
				segments.push({ kind: 'reasoning', text: safeText });
			}

			return { segments, state: nextState, pendingTag: pending };
		}

		if (closeIndex > 0) {
			segments.push({ kind: 'reasoning', text: buffer.slice(0, closeIndex) });
		}

		buffer = buffer.slice(closeIndex + THINK_CLOSE.length);
		nextState = 'content';
	}

	return { segments, state: nextState, pendingTag: '' };
}

export class MiniMaxStreamHandler {
	static createStreamResponse(
		response: Response,
		streamId: string,
		modelName: string,
		context: RequestContext,
		keepaliveIntervalMs = DEFAULT_STREAM_TIMING.keepaliveIntervalMs
	): StreamResult {
		const headers: Record<string, string> = {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no',
			'x-request-id': `req_${streamId}`,
			'openai-processing-ms': '0',
			'openai-version': '2020-10-01'
		};

		const reader = response.body?.getReader();
		if (!reader) {
			throw new Error('No response body');
		}

		return {
			stream: this.createStream({ reader, streamId, modelName, context, keepaliveIntervalMs }),
			headers
		};
	}

	private static createStream(options: {
		reader: ReadableStreamDefaultReader<Uint8Array>;
		streamId: string;
		modelName: string;
		context: RequestContext;
		keepaliveIntervalMs: number;
	}): ReadableStream {
		const { reader, streamId, modelName, context, keepaliveIntervalMs } = options;
		let cancelled = false;
		let recorded = false;
		let usage:
			| {
					prompt_tokens: number;
					completion_tokens: number;
					total_tokens: number;
			  }
			| undefined;
		let firstTokenAt: number | null = null;
		let reasoningChars = 0;
		const toolNames: string[] = [];

		/** Writes the stream's single analytics row; a cancel after completion adds nothing. */
		const recordOutcome = (source: RequestSource, stopReason: StopReason, error: string | null = null) => {
			if (recorded) {
				return;
			}

			recorded = true;
			Requests.record({
				...context.telemetry,
				model: modelName,
				source,
				inputTokens: usage?.prompt_tokens ?? 0,
				outputTokens: usage?.completion_tokens ?? 0,
				stream: true,
				latencyMs: Date.now() - context.startTime,
				stopReason,
				toolCallCount: toolNames.length,
				toolNames,
				reasoningChars: reasoningChars || null,
				firstTokenMs: firstTokenAt ? firstTokenAt - context.startTime : null,
				error
			});
		};

		return new ReadableStream({
			async start(controller) {
				const decoder = new TextDecoder();
				const encoder = new TextEncoder();
				let sseBuffer = '';
				let sentStart = false;
				let finishReason: 'stop' | 'length' | 'tool_calls' | null = null;
				let sawDone = false;
				const pendingToolCalls: Record<string, unknown>[] = [];
				let streamState: MiniMaxStreamState = 'content';
				let pendingTag = '';

				const safeEnqueue = (chunk: string) => {
					try {
						if (!cancelled) {
							controller.enqueue(encoder.encode(chunk));
							keepalive.touch();
						}
					} catch {
						cancelled = true;
					}
				};

				// Tool deltas are withheld until the finish reason, so keep Cursor's idle timer from firing meanwhile.
				const keepalive = new SseKeepalive(keepaliveIntervalMs, () => {
					if (!sentStart) {
						safeEnqueue(buildChunk(streamId, modelName, { role: 'assistant' }));
						sentStart = true;

						return;
					}

					safeEnqueue(buildChunk(streamId, modelName, { content: '' }));
				});
				keepalive.start();

				// Shutdown: the cancelled reader reads as done, and the code after the loop sends the terminal error.
				let cut: ServerDraining | null = null;
				const cutter = () => {
					cut = new ServerDraining();
					reader.cancel(cut).catch(() => {});
				};
				OpenStreams.add(cutter);

				try {
					while (true) {
						if (cancelled) break;

						const { done, value } = await reader.read();
						if (cancelled) break;
						if (done) break;

						sseBuffer += decoder.decode(value, { stream: true });
						const lines = sseBuffer.split('\n');
						sseBuffer = lines.pop() ?? '';

						for (const line of lines) {
							if (cancelled || !line.startsWith('data: ')) continue;

							const data = line.slice(6);
							if (data === '[DONE]') {
								sawDone = true;
								break;
							}

							try {
								const event = JSON.parse(data) as MiniMaxStreamEvent;
								const choice = event.choices?.[0];

								if (!sentStart) {
									safeEnqueue(buildChunk(streamId, modelName, { role: 'assistant' }));
									sentStart = true;
								}

								if (choice?.finish_reason) {
									finishReason = choice.finish_reason as 'stop' | 'length' | 'tool_calls';
								}

								if (event.usage?.completion_tokens !== undefined) {
									const promptTokens = event.usage.prompt_tokens ?? context.inputTokens ?? 0;
									const completionTokens = event.usage.completion_tokens;
									const totalTokens = event.usage.total_tokens ?? promptTokens + completionTokens;
									usage = {
										prompt_tokens: promptTokens,
										completion_tokens: completionTokens,
										total_tokens: totalTokens
									};
								}

								const toolCallDeltas = choice?.delta?.tool_calls;
								if (toolCallDeltas && toolCallDeltas.length > 0) {
									firstTokenAt ??= Date.now();
									for (const tc of toolCallDeltas) {
										if (tc.function?.name) toolNames.push(tc.function.name);
										const toolCallChunk: Record<string, unknown> = { index: tc.index };
										const toolFunction: Record<string, string> = {};

										if (tc.id) {
											toolCallChunk.id = tc.id;
											toolCallChunk.type = tc.type ?? 'function';
										}

										if (tc.function?.name !== undefined) {
											toolFunction.name = tc.function.name;
										}

										if (tc.function?.arguments !== undefined) {
											toolFunction.arguments = tc.function.arguments;
										}

										if (Object.keys(toolFunction).length > 0) {
											toolCallChunk.function = toolFunction;
										}

										pendingToolCalls.push(toolCallChunk);
									}
									continue;
								}

								const deltaText = choice?.delta?.content;
								if (!deltaText) {
									continue;
								}

								firstTokenAt ??= Date.now();
								const parsed = parseMiniMaxDelta(deltaText, streamState, pendingTag);
								streamState = parsed.state;
								pendingTag = parsed.pendingTag;

								for (const segment of parsed.segments) {
									if (!segment.text) continue;

									if (segment.kind === 'reasoning') {
										reasoningChars += segment.text.length;
										safeEnqueue(buildChunk(streamId, modelName, { reasoning_content: segment.text }));
										continue;
									}

									safeEnqueue(buildChunk(streamId, modelName, { content: segment.text }));
								}
							} catch (error) {
								logger.error(`MiniMax stream parse error: ${String(error)}`);
							}
						}
						if (sawDone) break;
					}

					if (cancelled) return;

					// With a finish reason the answer is already complete and ends as usual.
					if (cut && !sawDone && !finishReason) {
						safeEnqueue(`data: ${JSON.stringify(OpenStreams.chatError())}\n\n`);
						recordOutcome('minimax', 'aborted', (cut as ServerDraining).message);

						return;
					}

					if (pendingTag) {
						if (streamState === 'thinking') {
							safeEnqueue(buildChunk(streamId, modelName, { reasoning_content: pendingTag }));
						} else {
							safeEnqueue(buildChunk(streamId, modelName, { content: pendingTag }));
						}
					}

					if (finishReason === 'tool_calls') {
						for (const toolCall of pendingToolCalls) {
							safeEnqueue(buildChunk(streamId, modelName, { tool_calls: [toolCall] }));
						}
					}

					const finalReason = MiniMaxStreamHandler.finalReason(finishReason, sawDone, pendingToolCalls.length > 0);
					safeEnqueue(buildChunk(streamId, modelName, {}, finalReason));

					if (usage) {
						safeEnqueue(buildUsageChunk(streamId, modelName, usage));
					}

					recordOutcome('minimax', RequestHeuristics.normalizeStopReason(finalReason));

					safeEnqueue('data: [DONE]\n\n');
				} catch (error) {
					if (!cancelled) {
						logger.error(`MiniMax stream processing failed: ${String(error)}`);
						recordOutcome('error', 'error', `Stream processing failed: ${String(error)}`.slice(0, 500));

						try {
							controller.error(error);
						} catch {
							// Controller already closed
						}
					}
				} finally {
					OpenStreams.remove(cutter);
					keepalive.stop();

					if (!cancelled) {
						try {
							reader.cancel().catch(() => {});
						} catch {
							// Reader already released
						}
					}
					reader.releaseLock();

					try {
						if (!cancelled) {
							controller.close();
						}
					} catch {
						// Controller already closed
					}
				}
			},
			cancel(reason) {
				cancelled = true;
				recordOutcome('minimax', 'aborted', 'Client cancelled stream');

				return reader.cancel(reason).catch(() => {});
			}
		});
	}

	private static finalReason(
		finishReason: 'stop' | 'length' | 'tool_calls' | null,
		sawDone: boolean,
		hasPendingToolCalls: boolean
	): 'stop' | 'length' | 'tool_calls' {
		if (hasPendingToolCalls) {
			return finishReason === 'tool_calls' ? 'tool_calls' : 'length';
		}

		if (finishReason) {
			return finishReason;
		}

		return sawDone ? 'stop' : 'length';
	}
}
