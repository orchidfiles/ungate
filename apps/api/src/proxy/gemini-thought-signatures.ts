import { createHash } from 'node:crypto';

import type { GeminiContent, GeminiPart } from '../adapter/openai-to-gemini';

const MAX_ENTRIES = 2000;

/**
 * In-memory `thoughtSignature`s of tool calls. OpenAI messages cannot carry them, so they are kept
 * here and put back when the client replays the call. The key covers the account, the model and the
 * whole call, so a signature is never sent with a call it was not issued for; a miss keeps the
 * adapter's synthetic signature.
 */
export class GeminiThoughtSignatures {
	private static entries = new Map<string, string>();

	private static key(accountId: string, model: string, call: NonNullable<GeminiPart['functionCall']>): string {
		return createHash('sha256')
			.update(JSON.stringify([accountId, model, call.id, call.name, call.args]))
			.digest('hex');
	}

	static remember(accountId: string, model: string, call: NonNullable<GeminiPart['functionCall']>, signature: string): void {
		const key = this.key(accountId, model, call);
		this.entries.delete(key);
		this.entries.set(key, signature);

		if (this.entries.size > MAX_ENTRIES) {
			const oldest = this.entries.keys().next().value;

			if (oldest !== undefined) {
				this.entries.delete(oldest);
			}
		}
	}

	/** Copy of `contents` with the signatures known for this account and model. */
	static restore(accountId: string, model: string, contents: GeminiContent[]): GeminiContent[] {
		return contents.map((content) => ({
			...content,
			parts: content.parts.map((part) => this.restorePart(accountId, model, part))
		}));
	}

	private static restorePart(accountId: string, model: string, part: GeminiPart): GeminiPart {
		if (!part.functionCall) {
			return part;
		}

		const signature = this.entries.get(this.key(accountId, model, part.functionCall));

		if (!signature) {
			return part;
		}

		return { ...part, thoughtSignature: signature };
	}
}
