const UNVERIFIED_CODE = 'invalid_encrypted_content';
/** ChatGPT also sends this rejection with `code: null`, so the message is the only sign. */
const UNVERIFIED_MESSAGE = /encrypted content .*could not be verified/is;

interface UpstreamErrorBody {
	error?: { code?: unknown; message?: unknown } | null;
}

interface ResponsesInputItem {
	type?: unknown;
	encrypted_content?: unknown;
}

/**
 * ChatGPT can refuse reasoning that was encrypted for another account, which happens when the pool
 * switches accounts in the middle of a Codex session.
 */
export class EncryptedReasoning {
	/** Leaves `response` readable. */
	static async isRejected(response: Response): Promise<boolean> {
		if (response.status !== 400) {
			return false;
		}

		const parsed: unknown = await response
			.clone()
			.json()
			.catch(() => null);
		const body = parsed as UpstreamErrorBody | null;
		const error = body?.error;

		if (error?.code === UNVERIFIED_CODE) {
			return true;
		}

		return typeof error?.message === 'string' && UNVERIFIED_MESSAGE.test(error.message);
	}

	/**
	 * The request without its encrypted reasoning items, or null when it has none. Compaction items
	 * stay: they hold the only copy of the compacted history.
	 */
	static strip(requestBody: string): string | null {
		const body = JSON.parse(requestBody) as { input?: unknown };

		if (!Array.isArray(body.input)) {
			return null;
		}

		const input = body.input as (ResponsesInputItem | null)[];
		const kept = input.filter((item) => item?.type !== 'reasoning' || !item.encrypted_content);

		if (kept.length === input.length) {
			return null;
		}

		return JSON.stringify({ ...body, input: kept });
	}
}
