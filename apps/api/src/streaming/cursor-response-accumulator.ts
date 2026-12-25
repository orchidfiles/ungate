import { CursorTools, type InvalidToolCall, type ToolCallCheckInput } from 'src/adapter/cursor-tool-capability';
import { RequestHeuristics } from 'src/metrics/request-heuristics';
import { logger } from 'src/utils/logger';

import type { CursorBridgeError, CursorBridgeEventBody, CursorUsage, StopReason } from '@ungate/shared';
import type { OpenAITool, OpenAIToolCall } from 'src/types/openai';

export type CursorFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter';

export interface ToolSlot {
	index: number;
	id: string;
	name: string;
	args: string;
	complete: boolean;
}

/** An OpenAI `delta` produced from one bridge event. */
export type CursorDelta =
	| { content: string }
	| { reasoning_content: string }
	| { tool_calls: { index: number; id?: string; type?: 'function'; function: { name?: string; arguments?: string } }[] };

/**
 * Folds bridge events into OpenAI deltas and the final result. Grok sends each tool call as one
 * complete part; Composer streams argument chunks and then a complete part. Tool calls are kept
 * until `releaseToolCalls`, so the client never runs calls of a response that broke off and
 * invalid arguments can be repaired before it sees them.
 */
export class CursorResponseAccumulator {
	text = '';
	reasoningChars = 0;
	usage: CursorUsage | null = null;
	error: CursorBridgeError | null = null;
	ended = false;
	firstTokenAt: number | null = null;
	/** Set once a tool-argument repair round was started for this response. */
	repaired = false;
	private slots: ToolSlot[] = [];
	private byKey = new Map<string, ToolSlot>();
	/** Usage of finished rounds; the current round's usage is added on top. */
	private priorUsage: CursorUsage | null = null;
	private repairText = '';

	constructor(
		private readonly modelId: string,
		private readonly tools: OpenAITool[] | undefined
	) {}

	/** Tool calls of the current round in argument-check form. */
	get pendingToolCalls(): ToolCallCheckInput[] {
		return this.slots.map((slot) => ({ id: slot.id, name: slot.name, args: slot.args }));
	}

	invalidToolCalls(): InvalidToolCall[] {
		return CursorTools.findInvalidCalls(this.tools, this.pendingToolCalls);
	}

	/** Characters of model output so far (bounds non-streaming collection). */
	get outputChars(): number {
		return this.text.length + this.reasoningChars + this.slots.reduce((sum, slot) => sum + slot.args.length, 0);
	}

	/**
	 * Starts a repair round: the held tool calls are dropped (returned so they can be restored if
	 * the repair fails), usage so far is kept, and the accumulator accepts a second invocation.
	 */
	beginRepairRound(): ToolSlot[] {
		const held = this.slots;
		this.repaired = true;
		this.priorUsage = this.usage;
		this.slots = [];
		this.byKey = new Map();
		this.ended = false;
		this.error = null;

		return held;
	}

	/**
	 * Ends a repair round. Repaired tool calls replace the held ones. If the repair failed or
	 * produced nothing, the original calls are restored (the client sees what it would have seen
	 * without repair). Repair-round text is emitted only when the model answered in plain text.
	 */
	settleRepairRound(held: ToolSlot[]): CursorDelta[] {
		const deltas: CursorDelta[] = [];
		const hasCalls = this.slots.length > 0;

		if (this.error?.kind === 'billing_blocked') {
			this.slots = [];
			this.byKey.clear();
			this.repairText = '';

			return deltas;
		}

		if (this.error || (!hasCalls && !this.repairText)) {
			if (this.error && this.error.kind !== 'cancelled') {
				logger.warn(`[cursor] ${this.modelId} tool argument repair failed (${this.error.kind}); sending the original calls`);
				this.error = null;
			}
			this.slots = held;
			this.byKey = new Map(held.map((slot) => [slot.id, slot]));
		} else if (!hasCalls) {
			this.text += this.repairText;
			deltas.push({ content: this.repairText });
		}
		this.repairText = '';

		return deltas;
	}

	/** Emits every held tool call as one complete delta each; none when the response ended with an error. */
	releaseToolCalls(): CursorDelta[] {
		return this.toolCalls.map((call, index) => ({ tool_calls: [{ index, ...call }] }));
	}

	/** Tool calls the client may run: none when the response ended with an error. */
	get toolCalls(): OpenAIToolCall[] {
		if (this.error) return [];

		return this.slots.map((slot) => ({
			id: slot.id,
			type: 'function',
			function: { name: slot.name || 'unknown', arguments: slot.args || '{}' }
		}));
	}

	get toolNames(): string[] {
		return this.slots.map((slot) => slot.name);
	}

	private get hitOutputLimit(): boolean {
		return this.error?.code === 'INFERENCE_STREAM_ERROR_TYPE_OUTPUT_TOKEN_LIMIT';
	}

	/** The response broke off, as opposed to the model stopping at a token limit or a content filter. */
	get interrupted(): boolean {
		return this.error !== null && !this.hitOutputLimit && this.error.kind !== 'content_filter';
	}

	/** An interrupted response reports `length`, so the client does not take it for a finished turn. */
	finishReason(): CursorFinishReason {
		if (this.error?.kind === 'content_filter') return 'content_filter';
		if (this.error) return 'length';
		if (this.slots.length > 0) return 'tool_calls';

		return 'stop';
	}

	stopReason(aborted: boolean): StopReason {
		if (aborted) return 'aborted';
		if (this.error && !this.hitOutputLimit) return 'error';

		return RequestHeuristics.normalizeStopReason(this.finishReason());
	}

	apply(event: CursorBridgeEventBody): CursorDelta[] {
		switch (event.kind) {
			case 'text':
				this.firstTokenAt ??= Date.now();
				if (this.repaired) {
					// Usually a restatement of the first round; only kept if the repair ends in plain text.
					this.repairText += event.text;

					return [];
				}
				this.text += event.text;

				return [{ content: event.text }];
			case 'thinking':
				this.firstTokenAt ??= Date.now();
				this.reasoningChars += event.text.length;

				return [{ reasoning_content: event.text }];
			case 'toolCall':
				this.firstTokenAt ??= Date.now();
				this.applyToolCall(event);

				return [];
			case 'usage':
				this.usage = this.addToPriorUsage(event.usage);

				return [];
			case 'end':
				this.ended = true;
				this.error = event.error;

				return [];
			default:
				return [];
		}
	}

	private addToPriorUsage(next: CursorUsage): CursorUsage {
		const prior = this.priorUsage;

		if (!prior) {
			return next;
		}

		return {
			inputTokens: prior.inputTokens + next.inputTokens,
			outputTokens: prior.outputTokens + next.outputTokens,
			cacheReadTokens: prior.cacheReadTokens + next.cacheReadTokens,
			cacheWriteTokens: prior.cacheWriteTokens + next.cacheWriteTokens,
			reasoningTokens:
				prior.reasoningTokens === null && next.reasoningTokens === null
					? null
					: (prior.reasoningTokens ?? 0) + (next.reasoningTokens ?? 0)
		};
	}

	private slotFor(event: Extract<CursorBridgeEventBody, { kind: 'toolCall' }>): ToolSlot {
		const key = event.toolCallId || (event.toolIndex !== null ? `#${event.toolIndex}` : `#${this.slots.length}`);
		let slot = this.byKey.get(key);

		if (!slot) {
			slot = {
				index: this.slots.length,
				id: event.toolCallId || `call_${Math.random().toString(36).slice(2, 14)}`,
				name: event.toolName,
				args: '',
				complete: false
			};
			this.slots.push(slot);
			this.byKey.set(key, slot);
		}

		if (!slot.name && event.toolName) slot.name = event.toolName;

		return slot;
	}

	private applyToolCall(event: Extract<CursorBridgeEventBody, { kind: 'toolCall' }>): void {
		const slot = this.slotFor(event);
		if (slot.complete) return;

		if (event.args) {
			if (event.args.startsWith(slot.args)) {
				// Cumulative (or final) arguments replace the chunks received so far.
				slot.args = event.args;
			} else if (event.isComplete && slot.args) {
				logger.warn(`[cursor] ${this.modelId} final arguments for ${slot.name} diverged from streamed deltas`);
			} else {
				slot.args += event.args;
			}
		}

		if (event.isComplete) slot.complete = true;
	}
}
