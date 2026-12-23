export interface ApiErrorInit {
	status: number;
	detail: string;
	code?: string;
	pendingSessionId?: string;
}

/** Non-2xx API response. `code`/`pendingSessionId` come from `AccountErrorResponse` bodies when present. */
export class ApiError extends Error {
	readonly status: number;
	/** Server-provided human-readable message (`error` field), or empty. */
	readonly detail: string;
	/** An `AccountErrorCode` for account endpoints; other endpoints may return other codes. */
	readonly code: string | undefined;
	readonly pendingSessionId: string | undefined;

	constructor(message: string, init: ApiErrorInit) {
		super(message);
		this.name = 'ApiError';
		this.status = init.status;
		this.detail = init.detail;
		this.code = init.code;
		this.pendingSessionId = init.pendingSessionId;
	}
}
