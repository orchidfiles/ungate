import { logger } from 'src/utils/logger';

import { AssistantTextExtractor } from './stream-assistant-text';
import { StreamDiagnostics } from './stream-diagnostics';
import { StreamChunkMapper } from './stream-openai-chunks';

import type { StreamFailurePayload, StreamProcessResult, StreamState } from './stream-state';

export class ResponsesEventRouter {
	static route(state: StreamState, payload: Record<string, unknown>, results: StreamProcessResult[]): void {
		const kind = payload?.type as string | undefined;
		StreamDiagnostics.noteKind(state, kind);

		// A terminal event ends the logical response: anything after it is ignored.
		if (state.terminal) {
			return;
		}

		if (this.handleFailureEvent(state, payload, kind, results)) {
			return;
		}

		if (this.handleCreatedEvent(state, payload, kind)) {
			return;
		}

		if (this.handleOutputItemAddedEvent(state, payload, kind)) {
			return;
		}

		if (this.handleArgumentsDeltaEvent(state, payload, kind)) {
			return;
		}

		if (this.handleOutputTextDeltaEvent(state, payload, kind, results)) {
			return;
		}

		if (this.handleOutputTextDoneEvent(state, payload, kind, results)) {
			return;
		}

		if (this.handleOutputItemDoneEvent(state, payload, kind, results)) {
			return;
		}

		this.handleCompletedEvent(state, payload, kind, results);
	}

	/**
	 * Upstream failures must never look like a successful completion:
	 * - `response.failed` (`response.error: { code, message, resets_at?, ... }`) and the bare `error`
	 *   event (`{ code, message }` or `{ error: { type, code, message, resets_at, resets_in_seconds } }`)
	 *   emit an `error` result and no `[DONE]`;
	 * - `response.incomplete` finishes with `length` (`max_output_tokens`) / `content_filter`, never
	 *   a plain `stop`.
	 * Matches openai/codex `codex-rs/codex-api/src/sse/responses.rs`, which turns these into errors.
	 */
	private static handleFailureEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined,
		results: StreamProcessResult[]
	): boolean {
		if (kind === 'response.incomplete') {
			const resp = this.record(payload.response);
			const reason = this.record(resp?.incomplete_details)?.reason;
			let finish = 'length';

			if (reason === 'content_filter') {
				finish = 'content_filter';
			}

			state.terminal = 'incomplete';
			state.incompleteReason = this.firstString(reason);
			state.usage = StreamDiagnostics.mapUsage(resp?.usage as Record<string, unknown> | undefined);
			logger.warn(`[Codex] response.incomplete reason=${state.incompleteReason ?? 'unknown'}`);
			results.push({ type: 'chunk', data: StreamChunkMapper.chunk(state, {}, finish, state.usage) });
			results.push({ type: 'done' });

			return true;
		}

		if (kind !== 'response.failed' && kind !== 'error') {
			return false;
		}

		let upstream = this.record(this.record(payload.response)?.error);

		if (kind === 'error') {
			upstream = this.record(payload.error) ?? this.withoutType(payload);
		}

		const code = this.firstString(upstream?.code, upstream?.type);
		const failure: StreamFailurePayload = {
			message: this.firstString(upstream?.message) ?? `ChatGPT stream failed (${kind})`,
			type: this.firstString(upstream?.type, upstream?.code) ?? 'api_error'
		};

		if (code) {
			failure.code = code;
		}

		state.terminal = 'failed';
		state.failure = { ...failure, upstream };
		logger.warn(`[Codex] ${kind} type=${failure.type} code=${code ?? 'none'}`);
		results.push({ type: 'error', data: { error: failure }, upstreamError: upstream });

		return true;
	}

	private static record(value: unknown): Record<string, unknown> | undefined {
		if (!value || typeof value !== 'object' || Array.isArray(value)) {
			return undefined;
		}

		return value as Record<string, unknown>;
	}

	private static withoutType(payload: Record<string, unknown>): Record<string, unknown> {
		const rest: Record<string, unknown> = { ...payload };
		delete rest.type;

		return rest;
	}

	private static firstString(...values: unknown[]): string | undefined {
		return values.find((value): value is string => typeof value === 'string' && value.length > 0);
	}

	private static handleCreatedEvent(state: StreamState, payload: Record<string, unknown>, kind: string | undefined): boolean {
		if (kind !== 'response.created') {
			return false;
		}

		const response = payload.response as Record<string, unknown> | undefined;

		if (typeof response?.id !== 'string' || response.id.length === 0) {
			return true;
		}

		state.id = `chatcmpl-${response.id.replace(/^resp_/, '')}`;

		return true;
	}

	private static handleOutputItemAddedEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined
	): boolean {
		if (kind !== 'response.output_item.added') {
			return false;
		}

		if (!payload.item || typeof payload.item !== 'object') {
			return true;
		}

		const addedItem = payload.item as Record<string, unknown>;
		StreamDiagnostics.bumpOutputItem(state.outputItemTypeAdded, addedItem);

		if (addedItem.type === 'function_call' || addedItem.type === 'custom_tool_call') {
			const outputIndex = StreamChunkMapper.outputIndex(payload) ?? state.toolCallIndex;
			const nameRaw = StreamChunkMapper.toolName(addedItem);
			const callId =
				(typeof addedItem.call_id === 'string' && addedItem.call_id) ||
				(typeof addedItem.id === 'string' && addedItem.id) ||
				`call_${Date.now()}_${outputIndex}`;

			state.pendingFunctionCalls.set(outputIndex, {
				callId,
				openAiIndex: outputIndex,
				argsBuffer: '',
				deferred: !nameRaw
			});
			state.toolCallsSeen = true;
			if (nameRaw) state.toolNames.push(nameRaw);

			if (nameRaw) {
				const delta: Record<string, unknown> = {
					tool_calls: [
						{
							index: outputIndex,
							id: callId,
							type: 'function',
							function: { name: nameRaw, arguments: '' }
						}
					]
				};

				this.pushToolDelta(state, delta);
			}
		}

		return true;
	}

	private static handleArgumentsDeltaEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined
	): boolean {
		if (kind !== 'response.function_call_arguments.delta' && kind !== 'response.custom_tool_call_input.delta') {
			return false;
		}

		const outIdx = StreamChunkMapper.outputIndex(payload);

		if (outIdx === undefined) {
			logger.warn(`[Codex tool] ${kind} missing output_index/item_index keys=`, Object.keys(payload).join(','));

			return true;
		}

		const deltaStr = this.readArgumentsDelta(payload.delta);

		if (!deltaStr) {
			return true;
		}

		const pending = state.pendingFunctionCalls.get(outIdx);

		if (!pending) {
			logger.warn(`[Codex tool] arguments.delta outIdx=${outIdx} but no matching output_item.added (index mismatch?)`);

			return true;
		}

		pending.argsBuffer += deltaStr;

		if (pending.deferred) {
			return true;
		}

		const argDelta: Record<string, unknown> = {
			tool_calls: [{ index: pending.openAiIndex, function: { arguments: deltaStr } }]
		};

		this.pushToolDelta(state, argDelta);

		return true;
	}

	private static handleOutputTextDeltaEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined,
		results: StreamProcessResult[]
	): boolean {
		if (kind !== 'response.output_text.delta') {
			return false;
		}

		const text = AssistantTextExtractor.fromDelta(payload);

		if (text) {
			state.sawTextDelta = true;
			this.pushAssistantChunk(state, results, { content: text });
		}

		return true;
	}

	private static handleOutputTextDoneEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined,
		results: StreamProcessResult[]
	): boolean {
		if (kind !== 'response.output_text.done') {
			return false;
		}

		if (typeof payload.text === 'string' && payload.text.length > 0 && !state.sawTextDelta) {
			state.sawTextDelta = true;
			this.pushAssistantChunk(state, results, { content: payload.text });
		}

		return true;
	}

	private static handleOutputItemDoneEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined,
		results: StreamProcessResult[]
	): boolean {
		if (kind !== 'response.output_item.done') {
			return false;
		}

		if (!payload.item || typeof payload.item !== 'object') {
			return true;
		}

		const item = payload.item as Record<string, unknown>;
		StreamDiagnostics.bumpOutputItem(state.outputItemTypeDone, item);

		const itemId =
			(typeof item.id === 'string' && item.id) ||
			(typeof item.call_id === 'string' && item.call_id) ||
			`${String(item.type)}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

		if (state.processedItemIds.has(itemId)) {
			return true;
		}

		state.processedItemIds.add(itemId);

		if (item.type === 'message' && item.role === 'assistant' && !state.sawTextDelta) {
			const text = AssistantTextExtractor.fromOutputItem(item);

			if (text) {
				state.sawTextDelta = true;
				this.pushAssistantChunk(state, results, { content: text });
			}

			return true;
		}

		if (item.type === 'function_call' || item.type === 'custom_tool_call') {
			this.handleDoneToolCall(state, payload, item);
		}

		return true;
	}

	private static handleDoneToolCall(state: StreamState, payload: Record<string, unknown>, item: Record<string, unknown>): void {
		const outputIndex = StreamChunkMapper.outputIndex(payload) ?? state.toolCallIndex;
		const pending = state.pendingFunctionCalls.get(outputIndex);
		const callId =
			(typeof item.call_id === 'string' && item.call_id.length > 0 && item.call_id) ||
			(typeof item.id === 'string' && item.id.length > 0 && item.id) ||
			(pending?.callId ?? `call_${state.toolCallIndex}`);
		const doneName = StreamChunkMapper.toolName(item);
		const argsStr = StreamChunkMapper.toolArgs(item);

		if (pending) {
			state.pendingFunctionCalls.delete(outputIndex);
			state.toolCallsSeen = true;
			const openIdx = pending.openAiIndex;
			const buffered = pending.argsBuffer;

			if (pending.deferred) {
				const fnName = doneName || 'unknown';
				state.toolNames.push(fnName);
				const combinedArgs = argsStr || buffered;
				const fcDelta: Record<string, unknown> = {
					tool_calls: [
						{
							index: openIdx,
							id: callId,
							type: 'function',
							function: { name: fnName, arguments: combinedArgs }
						}
					]
				};

				this.pushToolDelta(state, fcDelta);
				state.toolCallIndex = Math.max(state.toolCallIndex, openIdx + 1);
			} else {
				state.toolCallIndex = Math.max(state.toolCallIndex, openIdx + 1);

				if (argsStr.length > 0 && buffered.length === 0) {
					const delta: Record<string, unknown> = {
						tool_calls: [{ index: openIdx, function: { arguments: argsStr } }]
					};
					this.pushToolDelta(state, delta);
				}
			}

			return;
		}

		StreamChunkMapper.emitToolCalls(state, item, state.pendingToolDeltas);
	}

	private static handleCompletedEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined,
		results: StreamProcessResult[]
	): void {
		if (kind !== 'response.completed') {
			return;
		}

		const resp = payload.response as Record<string, unknown> | undefined;

		if (!state.sawTextDelta && !state.toolCallsSeen) {
			const fallbackText = AssistantTextExtractor.fromResponseOutput(resp);

			if (fallbackText) {
				state.sawTextDelta = true;
				this.pushAssistantChunk(state, results, { content: fallbackText });
			}
		}

		const usage = resp?.usage as Record<string, unknown> | undefined;
		let finish: 'tool_calls' | 'stop' | 'length' = 'stop';

		if (state.pendingFunctionCalls.size > 0) {
			finish = 'length';
		} else if (state.toolCallsSeen) {
			finish = 'tool_calls';
			for (const delta of state.pendingToolDeltas) {
				this.pushAssistantChunk(state, results, delta);
			}
		}

		const mappedUsage = StreamDiagnostics.mapUsage(usage);
		state.terminal = 'completed';
		state.usage = mappedUsage;

		results.push({ type: 'chunk', data: StreamChunkMapper.chunk(state, {}, finish, mappedUsage) });
		results.push({ type: 'done' });
	}

	private static readArgumentsDelta(rawArgDelta: unknown): string {
		if (typeof rawArgDelta === 'string') {
			return rawArgDelta;
		}

		if (typeof rawArgDelta === 'number' || typeof rawArgDelta === 'boolean') {
			return String(rawArgDelta);
		}

		if (rawArgDelta != null && typeof rawArgDelta === 'object') {
			const o = rawArgDelta as Record<string, unknown>;
			const nested = o.text ?? o.input ?? o.delta;

			if (typeof nested === 'string') {
				return nested;
			}
		}

		return '';
	}

	private static pushAssistantChunk(state: StreamState, results: StreamProcessResult[], delta: Record<string, unknown>): void {
		state.firstTokenAt ??= Date.now();

		if (!state.roleSent) {
			delta.role = 'assistant';
			state.roleSent = true;
		}

		results.push({ type: 'chunk', data: StreamChunkMapper.chunk(state, delta, null) });
	}

	private static pushToolDelta(state: StreamState, delta: Record<string, unknown>): void {
		state.firstTokenAt ??= Date.now();
		state.pendingToolDeltas.push(delta);
	}
}
