import { logger } from 'src/utils/logger';

import { RequestHeuristics } from '../metrics/request-heuristics';

import { tapSse, type SseTapEnd, type SseTapReader } from './sse-tap';

import type { AnthropicStreamEvent } from '../types/anthropic-stream';
import type { StopReason } from '@ungate/shared';

/** What a forwarded Anthropic stream reported, read without changing a byte of it. */
export interface AnthropicStreamSummary {
	/** Total prompt size, including cache reads and writes (the split is kept below). */
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number | null;
	cacheCreationTokens: number | null;
	reasoningChars: number | null;
	toolNames: string[];
	firstTokenAt: number | null;
	stopReason: StopReason;
	/** Message of an upstream `error` event, or why the stream ended early. */
	error: string | null;
}

export interface AnthropicSseTapHooks {
	/** Aborted when the client disconnects; tells a cancel from an upstream failure. */
	signal?: AbortSignal;
	/** Upstream `error` event after HTTP 200 (post-commit, never retried); called at most once. */
	onError?: (error: Record<string, unknown> | undefined) => void;
	/** Called exactly once, when the stream completes, fails or the client cancels. */
	onEnd: (summary: AnthropicStreamSummary) => void;
}

const MAX_SSE_LINE_LENGTH = 256 * 1024;

/**
 * Byte-for-byte passthrough of an Anthropic SSE body that reads usage, stop reason, tool names and
 * `error` events as they pass. Downstream cancellation cancels the upstream body. A hook that throws
 * is logged and never breaks the stream.
 */
export class AnthropicSseTap implements SseTapReader<AnthropicStreamSummary> {
	private readonly summary: AnthropicStreamSummary = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: null,
		cacheCreationTokens: null,
		reasoningChars: null,
		toolNames: [],
		firstTokenAt: null,
		stopReason: 'unknown',
		error: null
	};

	private buffer = '';
	private stopped = false;
	private rawStopReason: string | null = null;
	private streamError: string | null = null;

	constructor(private readonly hooks: AnthropicSseTapHooks) {}

	observe(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
		return tapSse(body, this, this.hooks.onEnd, this.hooks.signal);
	}

	read(text: string): void {
		const lines = (this.buffer + text).split('\n');
		this.buffer = lines.pop() ?? '';

		if (this.buffer.length > MAX_SSE_LINE_LENGTH) {
			this.buffer = '';
		}

		for (const line of lines) {
			if (!line.startsWith('data:')) {
				continue;
			}

			let event: AnthropicStreamEvent;

			try {
				event = JSON.parse(line.slice(5).trim()) as AnthropicStreamEvent;
			} catch {
				// Not JSON: the bytes are still forwarded; only the summary skips it.
				continue;
			}

			this.handle(event);
		}
	}

	finish(end: SseTapEnd): AnthropicStreamSummary {
		if (this.streamError !== null) {
			this.summary.stopReason = 'error';
			this.summary.error = this.streamError;
		} else if (this.stopped) {
			this.summary.stopReason = RequestHeuristics.normalizeStopReason(this.rawStopReason);
		} else if (end.kind === 'aborted') {
			this.summary.stopReason = 'aborted';
			this.summary.error = 'Client cancelled stream';
		} else if (end.kind === 'failed') {
			this.summary.stopReason = 'error';
			this.summary.error = `Upstream stream failed: ${String(end.error)}`;
		} else {
			this.summary.stopReason = 'error';
			this.summary.error = 'Upstream stream ended before message_stop';
		}

		return this.summary;
	}

	private handle(event: AnthropicStreamEvent): void {
		if (event.type === 'message_start') {
			this.readUsage(event);
		} else if (event.type === 'content_block_start') {
			if (event.content_block?.type === 'tool_use') {
				this.summary.toolNames.push(event.content_block.name);
				this.summary.firstTokenAt ??= Date.now();
			}
		} else if (event.type === 'content_block_delta') {
			this.readDelta(event);
		} else if (event.type === 'message_delta') {
			this.rawStopReason = event.delta?.stop_reason ?? this.rawStopReason;
			this.summary.outputTokens = event.usage?.output_tokens ?? this.summary.outputTokens;
		} else if (event.type === 'message_stop') {
			this.stopped = true;
		} else if (event.type === 'error') {
			this.readError(event);
		}
	}

	private readUsage(event: Extract<AnthropicStreamEvent, { type: 'message_start' }>): void {
		const usage = event.message?.usage;

		if (!usage) {
			return;
		}

		const cacheRead = usage.cache_read_input_tokens ?? 0;
		const cacheCreation = usage.cache_creation_input_tokens ?? 0;
		this.summary.inputTokens = (usage.input_tokens ?? 0) + cacheRead + cacheCreation;
		this.summary.outputTokens = usage.output_tokens ?? 0;
		this.summary.cacheReadTokens = cacheRead;
		this.summary.cacheCreationTokens = cacheCreation;
	}

	private readDelta(event: Extract<AnthropicStreamEvent, { type: 'content_block_delta' }>): void {
		if (event.delta?.type === 'text_delta') {
			this.summary.firstTokenAt ??= Date.now();
		}

		if (event.delta?.type === 'thinking_delta') {
			this.summary.firstTokenAt ??= Date.now();
			this.summary.reasoningChars = (this.summary.reasoningChars ?? 0) + (event.delta.thinking?.length ?? 0);
		}
	}

	private readError(event: Extract<AnthropicStreamEvent, { type: 'error' }>): void {
		if (this.streamError !== null) {
			return;
		}

		this.streamError = event.error?.message ?? event.error?.type ?? 'Upstream stream error';

		try {
			this.hooks.onError?.(event.error as Record<string, unknown> | undefined);
		} catch (error) {
			logger.error(`Stream error hook failed: ${String(error)}`);
		}
	}
}
