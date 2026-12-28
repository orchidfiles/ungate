import { logger } from 'src/utils/logger';

import { AnthropicToOpenai } from '../adapter/anthropic-to-openai';
import { Requests } from '../database/requests';
import { RequestHeuristics } from '../metrics/request-heuristics';
import { ToolArgumentCoercer } from '../tools/argument-coercer';
import { ToolNormalizer } from '../tools/normalizer';
import { type ToolUseBlock, type StreamResult, type RequestContext } from '../types/proxy';

import { OpenStreams } from './open-streams';
import { ServerDraining } from './server-draining';
import { readWithin, UPSTREAM_IDLE_TIMEOUT_MS, UpstreamIdle } from './sse-tap';

import type { AnthropicStopReason, AnthropicStreamEvent } from '../types/anthropic-stream';
import type { RequestRecord, StopReason } from '@ungate/shared';

export interface StreamTimingOptions {
	keepaliveIntervalMs: number;
	upstreamIdleTimeoutMs: number;
}

interface StreamHandlerOptions extends StreamTimingOptions {
	reader: ReadableStreamDefaultReader<Uint8Array>;
	streamId: string;
	modelName: string;
	context: RequestContext;
}

// Cursor's backend aborts a completion after ~125s without a chunk. Thinking is not
// forwarded and tool arguments are buffered, so send empty deltas while Claude works.
// Abort only when the upstream sends no bytes at all; there is no total-duration cap.
export const DEFAULT_STREAM_TIMING: StreamTimingOptions = {
	keepaliveIntervalMs: 15_000,
	upstreamIdleTimeoutMs: UPSTREAM_IDLE_TIMEOUT_MS
};

interface ActiveToolCall {
	id: string;
	name: string;
	inputJson: string;
	blockIndex: number;
	outputIndex: number;
}

interface StreamUsage {
	input_tokens: number;
	output_tokens: number;
	cache_read_input_tokens: number;
	cache_creation_input_tokens: number;
}

interface StreamError {
	message: string;
	type: string;
	code: string;
}

export class OpenAIStreamHandler {
	static createStreamResponse(
		response: Response,
		streamId: string,
		modelName: string,
		context: RequestContext,
		timing: Partial<StreamTimingOptions> = {}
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

		const stream = this.createStream({ reader, streamId, modelName, context, ...DEFAULT_STREAM_TIMING, ...timing });

		return { stream, headers };
	}

	private static parseStreamError(upstreamError: Record<string, unknown> | undefined): StreamError {
		const error: StreamError = { message: 'Upstream stream error', type: 'api_error', code: 'api_error' };

		if (typeof upstreamError?.type === 'string' && upstreamError.type) {
			error.type = upstreamError.type;
			error.code = upstreamError.type;
		}

		if (typeof upstreamError?.message === 'string' && upstreamError.message) {
			error.message = upstreamError.message;
		}

		return error;
	}

	private static createStream(options: StreamHandlerOptions): ReadableStream {
		const { reader, streamId, modelName, context, keepaliveIntervalMs, upstreamIdleTimeoutMs } = options;

		let cancelled = false;
		let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
		let finalized = false;
		let stopReason: AnthropicStopReason | null = null;
		let finalUsage: StreamUsage | null = null;
		let firstTokenAt: number | null = null;
		let reasoningChars = 0;
		const toolNames: string[] = [];
		const activeToolCalls = new Map<number, ActiveToolCall>();

		const stopKeepalive = () => {
			if (keepaliveTimer) {
				clearInterval(keepaliveTimer);
				keepaliveTimer = null;
			}
		};

		/** One analytics row per stream, merged with router/account telemetry. */
		const record = (fields: Pick<RequestRecord, 'source' | 'error'>, outcome: StopReason) => {
			Requests.record({
				...context.telemetry,
				model: context.model,
				source: fields.source,
				inputTokens: finalUsage?.input_tokens ?? 0,
				outputTokens: finalUsage?.output_tokens ?? 0,
				cacheReadTokens: finalUsage?.cache_read_input_tokens ?? null,
				cacheCreationTokens: finalUsage?.cache_creation_input_tokens ?? null,
				reasoningChars: reasoningChars || null,
				stopReason: outcome,
				toolCallCount: toolNames.length,
				toolNames,
				stream: true,
				latencyMs: Date.now() - context.startTime,
				firstTokenMs: firstTokenAt ? firstTokenAt - context.startTime : null,
				error: fields.error ?? null
			});
		};

		const describeOpenTools = (): string => {
			if (activeToolCalls.size === 0) {
				return 'tool=none';
			}

			return Array.from(activeToolCalls.values())
				.map((toolCall) => `tool=${toolCall.name} toolId=${toolCall.id} argsLength=${toolCall.inputJson.length}`)
				.join(' ');
		};

		return new ReadableStream({
			async start(controller) {
				const decoder = new TextDecoder();
				let buffer = '';
				let sentStart = false;
				let nextToolCallIndex = 0;
				let completedToolCallCount = 0;
				let salvageFailed = false;
				const streamStartedAt = Date.now();
				let lastEmitAt = streamStartedAt;
				let lastUpstreamAt = streamStartedAt;
				let maxUpstreamGapMs = 0;
				let abortReason: string | null = null;

				// Cancelling the reader unblocks a pending read; the loop then finishes as incomplete.
				const abortUpstream = (reason: string) => {
					if (abortReason || finalized || cancelled) {
						return;
					}

					abortReason = reason;
					stopKeepalive();
					logger.error(`Aborting upstream stream id=${streamId} reason=${reason} ${describeOpenTools()}`);
					reader.cancel(new Error(reason)).catch(() => {});
				};
				let failed = false;
				let cut: ServerDraining | null = null;

				// Shutdown: the cancelled reader reads as done, and the loop sends the terminal error.
				const cutter = () => {
					cut = new ServerDraining();
					reader.cancel(cut).catch(() => {});
				};
				OpenStreams.add(cutter);

				const safeEnqueue = (data: Uint8Array) => {
					try {
						if (!cancelled) {
							controller.enqueue(data);
							lastEmitAt = Date.now();
						}
					} catch {
						cancelled = true;
					}
				};

				if (keepaliveIntervalMs > 0) {
					keepaliveTimer = setInterval(() => {
						if (cancelled || finalized || abortReason) {
							stopKeepalive();

							return;
						}

						if (Date.now() - lastEmitAt < keepaliveIntervalMs) {
							return;
						}

						if (!sentStart) {
							safeEnqueue(new TextEncoder().encode(AnthropicToOpenai.streamStart(streamId, modelName)));
							sentStart = true;

							return;
						}

						safeEnqueue(new TextEncoder().encode(AnthropicToOpenai.streamChunk(streamId, modelName, '')));
					}, keepaliveIntervalMs);
				}

				const flushToolCall = (toolCall: ActiveToolCall, mode: 'complete' | 'salvage'): boolean => {
					if (mode === 'salvage' && !toolCall.inputJson) {
						logger.error(
							`Incomplete tool call tool=${toolCall.name} toolId=${toolCall.id} argsLength=${toolCall.inputJson.length}`
						);
						activeToolCalls.delete(toolCall.blockIndex);

						return false;
					}

					let finalJson = toolCall.inputJson || '{}';

					try {
						const parsedArgs = JSON.parse(finalJson);
						const toolUse: ToolUseBlock = {
							type: 'tool_use',
							id: toolCall.id,
							name: toolCall.name,
							input: parsedArgs
						};

						const coerced: ToolUseBlock = {
							...toolUse,
							input: ToolArgumentCoercer.coerce(toolCall.name, toolUse.input, context.toolSchemas?.[toolCall.name])
						};
						const normalized = ToolNormalizer.normalize(coerced);

						if (ToolNormalizer.hasChanged(toolUse, normalized)) {
							finalJson = JSON.stringify(normalized.input);
						}
					} catch {
						logger.error(`Failed to parse tool args for ${toolCall.name}`);

						if (mode === 'salvage') {
							activeToolCalls.delete(toolCall.blockIndex);

							return false;
						}
					}

					safeEnqueue(
						new TextEncoder().encode(
							AnthropicToOpenai.toolCallChunk(streamId, modelName, toolCall.outputIndex, undefined, undefined, finalJson, null)
						)
					);

					completedToolCallCount++;
					activeToolCalls.delete(toolCall.blockIndex);

					return true;
				};

				const mapFinishReason = (unexpectedEof: boolean): 'stop' | 'length' | 'tool_calls' => {
					if (
						unexpectedEof ||
						salvageFailed ||
						activeToolCalls.size > 0 ||
						stopReason === 'max_tokens' ||
						stopReason === 'model_context_window_exceeded'
					) {
						return 'length';
					}

					if (completedToolCallCount > 0) {
						return 'tool_calls';
					}

					return 'stop';
				};

				const finalizeStream = (unexpectedEof: boolean) => {
					if (finalized || cancelled) {
						return;
					}

					finalized = true;
					stopKeepalive();

					logger.log(
						`Stream stop_reason=${stopReason ?? 'none'} unexpectedEof=${unexpectedEof} completedToolCalls=${completedToolCallCount} maxUpstreamGapMs=${maxUpstreamGapMs}`
					);

					if (unexpectedEof && activeToolCalls.size > 0) {
						logger.error(`Unexpected EOF with open tool calls ${describeOpenTools()}`);
						activeToolCalls.clear();
					}

					const finishReason = mapFinishReason(unexpectedEof);

					safeEnqueue(new TextEncoder().encode(AnthropicToOpenai.streamChunk(streamId, modelName, undefined, finishReason)));

					if (finalUsage) {
						safeEnqueue(
							new TextEncoder().encode(
								AnthropicToOpenai.streamChunk(streamId, modelName, undefined, undefined, {
									prompt_tokens: finalUsage.input_tokens,
									completion_tokens: finalUsage.output_tokens,
									total_tokens: finalUsage.input_tokens + finalUsage.output_tokens
								})
							)
						);
					}

					// Previously a stream without usage left no row; record it so truncations are visible.
					let outcome: StopReason = RequestHeuristics.normalizeStopReason(stopReason ?? finishReason);
					if (unexpectedEof) outcome = 'error';
					else if (finishReason === 'length') outcome = 'max_tokens';
					record({ source: context.source }, outcome);

					safeEnqueue(new TextEncoder().encode('data: [DONE]\n\n'));
				};

				try {
					while (true) {
						if (cancelled) {
							break;
						}

						let chunk: ReadableStreamReadResult<Uint8Array>;
						try {
							chunk = await readWithin(reader, upstreamIdleTimeoutMs);
						} catch (readError) {
							if (!(readError instanceof UpstreamIdle)) throw readError;
							// Silent upstream: cut it and end the stream as incomplete.
							abortUpstream(readError.message);
							finalizeStream(true);
							break;
						}
						const { done, value } = chunk;

						if (cancelled) {
							break;
						}

						if (done && cut && !finalized) {
							finalized = true;
							safeEnqueue(new TextEncoder().encode(`data: ${JSON.stringify(OpenStreams.chatError())}\n\n`));
							record({ source: context.source, error: (cut as ServerDraining).message }, 'aborted');
							break;
						}

						if (done) {
							finalizeStream(true);
							break;
						}

						const receivedAt = Date.now();
						maxUpstreamGapMs = Math.max(maxUpstreamGapMs, receivedAt - lastUpstreamAt);
						lastUpstreamAt = receivedAt;
						buffer += decoder.decode(value, { stream: true });
						const lines = buffer.split('\n');
						buffer = lines.pop() ?? '';

						for (const line of lines) {
							if (cancelled) {
								break;
							}

							if (!line.startsWith('data: ')) {
								continue;
							}

							const data = line.slice(6);

							if (data === '[DONE]') {
								finalizeStream(false);
								continue;
							}

							try {
								const event = JSON.parse(data) as AnthropicStreamEvent;

								// Upstream `event: error` after HTTP 200 (post-commit) is never replayed. The client gets an
								// OpenAI-style error event instead of a synthetic finish_reason/[DONE], and the request is
								// recorded once as failed.
								if (event.type === 'error') {
									if (!finalized && !cancelled) {
										finalized = true;
										const upstreamError = event.error as Record<string, unknown> | undefined;
										const error = OpenAIStreamHandler.parseStreamError(upstreamError);
										logger.error(`Upstream stream error type=${error.type} id=${streamId} ${describeOpenTools()}`);
										activeToolCalls.clear();

										try {
											context.onStreamError?.(upstreamError);
										} catch (hookError) {
											logger.error(`Stream error hook failed: ${String(hookError)}`);
										}

										safeEnqueue(new TextEncoder().encode(`data: ${JSON.stringify({ error })}\n\n`));
										record({ source: 'error', error: error.message.slice(0, 500) }, 'error');
									}

									failed = true;
									break;
								}

								if (event.type === 'message_start' && !sentStart) {
									safeEnqueue(new TextEncoder().encode(AnthropicToOpenai.streamStart(streamId, modelName)));
									sentStart = true;
								}

								if (event.type === 'content_block_start') {
									if (!sentStart) {
										safeEnqueue(new TextEncoder().encode(AnthropicToOpenai.streamStart(streamId, modelName)));
										sentStart = true;
									}

									const block = event.content_block;

									if (block?.type === 'tool_use') {
										const originalName = context.reverseToolMapping[block.name] ?? block.name;
										toolNames.push(originalName);
										firstTokenAt ??= Date.now();
										const toolCall: ActiveToolCall = {
											id: block.id,
											name: originalName,
											inputJson: '',
											blockIndex: event.index,
											outputIndex: nextToolCallIndex++
										};

										activeToolCalls.set(event.index, toolCall);

										safeEnqueue(
											new TextEncoder().encode(
												AnthropicToOpenai.toolCallChunk(
													streamId,
													modelName,
													toolCall.outputIndex,
													block.id,
													originalName,
													undefined,
													null
												)
											)
										);
									}
								}

								if (event.type === 'content_block_stop') {
									const toolCall = activeToolCalls.get(event.index);

									if (toolCall) {
										flushToolCall(toolCall, 'complete');
									}
								}

								if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta') {
									const toolCall = activeToolCalls.get(event.index);

									if (toolCall) {
										toolCall.inputJson += event.delta.partial_json ?? '';
										continue;
									}
								}

								if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta' && event.delta.thinking) {
									firstTokenAt ??= Date.now();
									reasoningChars += event.delta.thinking.length;

									if (!sentStart) {
										safeEnqueue(new TextEncoder().encode(AnthropicToOpenai.streamStart(streamId, modelName)));
										sentStart = true;
									}

									safeEnqueue(
										new TextEncoder().encode(AnthropicToOpenai.reasoningChunk(streamId, modelName, event.delta.thinking))
									);
								}

								if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta?.text) {
									firstTokenAt ??= Date.now();
									if (!sentStart) {
										safeEnqueue(new TextEncoder().encode(AnthropicToOpenai.streamStart(streamId, modelName)));
										sentStart = true;
									}

									safeEnqueue(new TextEncoder().encode(AnthropicToOpenai.streamChunk(streamId, modelName, event.delta.text)));
								}

								if (event.type === 'message_start' && event.message?.usage) {
									const usage = event.message.usage;
									const cacheRead = usage.cache_read_input_tokens ?? 0;
									const cacheCreate = usage.cache_creation_input_tokens ?? 0;
									const regularInput = usage.input_tokens ?? 0;

									finalUsage = {
										input_tokens: regularInput + cacheCreate + cacheRead,
										output_tokens: usage.output_tokens ?? 0,
										cache_read_input_tokens: cacheRead,
										cache_creation_input_tokens: cacheCreate
									};
								}

								if (event.type === 'message_delta') {
									if (event.delta?.stop_reason) {
										stopReason = event.delta.stop_reason;
									}

									if (event.usage && finalUsage) {
										finalUsage.output_tokens = event.usage.output_tokens ?? 0;
									}
								}

								if (event.type === 'message_stop') {
									if (stopReason === 'tool_use') {
										for (const toolCall of activeToolCalls.values()) {
											if (!flushToolCall(toolCall, 'salvage')) {
												salvageFailed = true;
											}
										}
									} else if (activeToolCalls.size > 0) {
										logger.error(`Open tool calls at message_stop stop_reason=${stopReason ?? 'none'} ${describeOpenTools()}`);
									}

									finalizeStream(false);
								}
							} catch (parseError) {
								if (!cancelled) {
									logger.error(`Failed to parse stream event: ${String(parseError)}`);
								}
							}
						}

						if (failed) {
							break;
						}
					}
				} catch (streamError) {
					if (!cancelled) {
						logger.error(`Stream processing failed: ${String(streamError)}`);

						const errorStr = String(streamError);

						if (errorStr.includes('illegal') || errorStr.includes('invalid') || errorStr.includes('argument')) {
							logger.rareError(`Stream error: ${errorStr}`, {
								error: streamError,
								streamId: options.streamId,
								model: options.modelName
							});
						}

						if (!finalized) {
							finalized = true;
							record({ source: 'error', error: `Stream processing failed: ${errorStr}`.slice(0, 500) }, 'error');
						}

						try {
							controller.error(streamError);
						} catch {
							// Controller already closed
						}
					}
				} finally {
					OpenStreams.remove(cutter);
					stopKeepalive();

					try {
						if (!cancelled) {
							reader.cancel().catch(() => {});
						}
					} catch {
						// Reader already released
					}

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
				stopKeepalive();
				logger.error(`Downstream cancelled stream id=${streamId} reason=${String(reason)} ${describeOpenTools()}`);
				if (!finalized) {
					finalized = true;
					record({ source: context.source, error: 'Client cancelled stream' }, 'aborted');
				}
				reader.cancel(reason).catch(() => {});
			}
		});
	}
}
