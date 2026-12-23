import { MiniMaxStreamHandler } from 'src/streaming/minimax-stream-handler';
import { OpenAIStreamHandler } from 'src/streaming/openai-stream-handler';

import type { FastifyReply } from 'fastify';
import type { RequestContext } from 'src/types/proxy';

const MAX_SSE_LINE_LENGTH = 256 * 1024;

type StreamErrorListener = (error: Record<string, unknown> | undefined) => void;

interface StreamErrorScan {
	buffer: string;
	reported: boolean;
	onError: StreamErrorListener;
}

export class CompletionStreamingGateway {
	/** Aborts when the client disconnects before the reply finished, so upstream fetches and account fallback stop. */
	static clientAbortSignal(reply: FastifyReply): AbortSignal {
		const controller = new AbortController();
		const raw = reply.raw;

		raw.once('close', () => {
			if (!raw.writableEnded && !raw.writableFinished) {
				controller.abort(new Error('Client closed request'));
			}
		});

		return controller.signal;
	}

	/** Byte-for-byte passthrough of an Anthropic SSE body that reports its first `error` event. Never retries. */
	static observeStreamErrors(body: ReadableStream<Uint8Array>, onError: StreamErrorListener): ReadableStream<Uint8Array> {
		const decoder = new TextDecoder();
		const reader = body.getReader();
		const scan: StreamErrorScan = { buffer: '', reported: false, onError };

		return new ReadableStream<Uint8Array>({
			pull: async (controller) => {
				try {
					const { done, value } = await reader.read();

					if (done) {
						controller.close();

						return;
					}

					controller.enqueue(value);

					if (!scan.reported) {
						this.scanForError(scan, decoder.decode(value, { stream: true }));
					}
				} catch (error) {
					controller.error(error);
				}
			},
			cancel(reason) {
				return reader.cancel(reason).catch(() => undefined);
			}
		});
	}

	private static scanForError(scan: StreamErrorScan, text: string): void {
		const lines = (scan.buffer + text).split('\n');
		scan.buffer = lines.pop() ?? '';

		if (scan.buffer.length > MAX_SSE_LINE_LENGTH) {
			scan.buffer = '';
		}

		for (const line of lines) {
			if (scan.reported || !line.startsWith('data:') || !line.includes('"error"')) {
				continue;
			}

			try {
				const event = JSON.parse(line.slice(5).trim()) as { type?: unknown; error?: unknown };

				if (event.type !== 'error') {
					continue;
				}

				scan.reported = true;

				if (event.error && typeof event.error === 'object') {
					scan.onError(event.error as Record<string, unknown>);
				} else {
					scan.onError(undefined);
				}
			} catch {
				// Not JSON: ignore.
			}
		}
	}

	static copyUpstreamHeaders(reply: FastifyReply, response: Response): void {
		for (const [key, value] of response.headers.entries()) {
			if (key.toLowerCase() === 'content-encoding') {
				continue;
			}

			reply.header(key, value);
		}
	}

	static sendMiniMaxStream(reply: FastifyReply, response: Response, minimaxModel: string, context: RequestContext): FastifyReply {
		CompletionStreamingGateway.copyUpstreamHeaders(reply, response);
		reply.code(response.status);

		const { stream, headers: streamHeaders } = MiniMaxStreamHandler.createStreamResponse(
			response,
			Date.now().toString(),
			minimaxModel,
			context
		);

		for (const [key, value] of Object.entries(streamHeaders)) {
			reply.header(key, value);
		}

		return reply.send(stream);
	}

	static sendOpenAiPassthroughStream(reply: FastifyReply, response: Response): FastifyReply {
		CompletionStreamingGateway.copyUpstreamHeaders(reply, response);
		reply.code(response.status);

		return reply.send(response.body);
	}

	static sendClaudeAsOpenAiStream(
		reply: FastifyReply,
		response: Response,
		streamId: string,
		openaiModel: string,
		context: RequestContext
	): FastifyReply {
		const { stream, headers: streamHeaders } = OpenAIStreamHandler.createStreamResponse(response, streamId, openaiModel, context);

		for (const [key, value] of Object.entries(streamHeaders)) {
			reply.header(key, value);
		}

		return reply.send(stream);
	}
}
