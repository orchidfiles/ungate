import { ResponsesSseProcessor, StreamStateFactory, type StreamState } from '../proxy/responses-stream-mapper';

import { SseTap, type SseTapEnd, type SseTapHooks, type SseTapReader } from './sse-tap';

/** How a Codex stream ended and what its events reported. */
export interface CodexStreamSummary {
	state: StreamState;
	outcome: 'completed' | 'failed' | 'aborted';
	/** Message of an upstream failure, or why the stream ended early. */
	error: string | null;
}

export interface ResponsesSseTapHooks extends SseTapHooks<CodexStreamSummary> {
	/** Upstream error after HTTP 200 (post-commit, never retried). */
	onError: (error: Record<string, unknown> | undefined) => void;
}

/**
 * Byte-for-byte passthrough of a Codex Responses SSE body. Events go through the same router as the
 * chat path, so usage is counted one way.
 */
export class ResponsesSseTap implements SseTapReader<CodexStreamSummary> {
	private readonly state: StreamState;

	constructor(
		model: string,
		private readonly hooks: ResponsesSseTapHooks
	) {
		this.state = StreamStateFactory.create(model);
	}

	observe(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
		return new SseTap(this, this.hooks).observe(body);
	}

	read(text: string): void {
		if (this.state.terminal) {
			return;
		}

		for (const result of ResponsesSseProcessor.process(this.state, text)) {
			if (result.type === 'error') {
				this.hooks.onError(result.upstreamError);
			}
		}
	}

	finish(end: SseTapEnd): CodexStreamSummary {
		const summary: CodexStreamSummary = { state: this.state, outcome: 'completed', error: null };

		if (this.state.terminal === 'failed') {
			summary.outcome = 'failed';
			summary.error = this.state.failure?.message ?? 'ChatGPT stream failed';
		} else if (this.state.terminal) {
			return summary;
		} else if (end.kind === 'aborted') {
			summary.outcome = 'aborted';
			summary.error = 'Client cancelled stream';
		} else if (end.kind === 'failed') {
			summary.outcome = 'failed';
			summary.error = `Upstream stream failed: ${String(end.error)}`;
		} else {
			summary.outcome = 'failed';
			summary.error = 'ChatGPT stream ended before completion';
		}

		return summary;
	}
}
