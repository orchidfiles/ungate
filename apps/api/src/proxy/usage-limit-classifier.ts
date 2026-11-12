import type { SubscriptionProvider } from '@ungate/shared';

/**
 * Provider-specific classification of upstream HTTP errors into "this subscription account hit
 * its usage limit" (rotate / cool down) versus everything else (surface the error, no rotation).
 *
 * Unknown signals are always `other`: an ordinary 429 (request throttling), 5xx, permission or
 * network error must never cool down an account or trigger account switching.
 */
export interface UsageLimitClassification {
	kind: 'usage_limit' | 'other';
	/** Unix ms when the account becomes usable again. Always set for `usage_limit`. */
	resetAt?: number;
	/** True when `resetAt` is a bounded fallback rather than an upstream-provided reset. */
	estimated: boolean;
	/** Token-free machine reason, stored as the cooldown reason. */
	reason: string;
}

export interface UpstreamErrorInput {
	status: number;
	headers: Headers;
	/** Parsed JSON body, or undefined when the body was empty / not JSON. */
	body: unknown;
}

/** Recognized limit with no trustworthy reset: bounded, clearly-estimated cooldown. */
export const ESTIMATED_COOLDOWN_MS = 60_000;
/** Resets further out than this are treated as untrustworthy (longest known window is 7 days). */
const MAX_RESET_HORIZON_MS = 31 * 24 * 60 * 60_000;

interface CodexWindow {
	exhausted: boolean;
	/** Unix ms when the window resets, when upstream reported it. */
	at?: number;
}

/** Longest `RetryInfo.retryDelay` still treated as request throttling (gemini-cli's `MAX_RETRYABLE_DELAY_SECONDS`). */
const GEMINI_MAX_THROTTLE_MS = 5 * 60_000;

/** Codex in-stream error codes that may describe an exhausted plan window (anything else never rotates). */
const CODEX_STREAM_LIMIT_CODES = new Set(['usage_limit_reached', 'rate_limit_exceeded']);

export class UsageLimitClassifier {
	static classify(provider: SubscriptionProvider, input: UpstreamErrorInput, now = Date.now()): UsageLimitClassification {
		if (provider === 'openai') {
			return this.classifyCodex(input, now);
		}

		if (provider === 'gemini') {
			return this.classifyGemini(input, now);
		}

		return this.classifyAnthropic(input, now);
	}

	/**
	 * Classifies an error delivered inside an HTTP 200 SSE stream, using the same provider rules as
	 * an HTTP 429 with that error body and the stream's response headers:
	 * - Anthropic `event: error` with `error.type == "rate_limit_error"` rotates only when the
	 *   unified rate-limit headers report a rejected window (otherwise it is ordinary throttling);
	 * - Codex `error` / `response.failed` rotates on `usage_limit_reached` (with `resets_at` /
	 *   `resets_in_seconds`), or a rate-limit code while an `x-codex-*` window is fully used.
	 * Any other in-stream error (overloaded, server_error, context length, …) is `other`.
	 */
	static classifyStreamError(
		provider: SubscriptionProvider,
		headers: Headers,
		error: Record<string, unknown> | undefined,
		now = Date.now()
	): UsageLimitClassification {
		if (provider === 'gemini') {
			// A Code Assist stream error is a google.rpc status; only RESOURCE_EXHAUSTED can be a quota.
			if (error?.code !== 429 && error?.status !== 'RESOURCE_EXHAUSTED') {
				return this.other('gemini_stream_error');
			}

			return this.classifyGemini({ status: 429, headers, body: { error } }, now);
		}

		if (provider === 'openai') {
			if (![error?.type, error?.code].some((value) => typeof value === 'string' && CODEX_STREAM_LIMIT_CODES.has(value))) {
				return this.other('codex_stream_error');
			}

			return this.classifyCodex({ status: 429, headers, body: { error } }, now);
		}

		if (error?.type !== 'rate_limit_error') {
			return this.other('anthropic_stream_error');
		}

		return this.classifyAnthropic({ status: 429, headers, body: { type: 'error', error } }, now);
	}

	/**
	 * ChatGPT Codex (`chatgpt.com/backend-api/codex/responses`).
	 *
	 * Source: openai/codex `codex-rs/codex-api` (+ `codex-rs/core` error mapping). On HTTP 429 the
	 * body is parsed as `{ error: { type, plan_type, resets_at, resets_in_seconds } }`:
	 * - `error.type == "usage_limit_reached"` → `UsageLimitReached` (plan quota exhausted), reset from
	 *   `error.resets_at` (unix seconds) or older builds' `error.resets_in_seconds`;
	 * - `usage_not_included` and anything else → generic retryable/plan errors, NOT an exhausted quota.
	 * Rate-limit snapshots come from `x-codex-{primary,secondary}-used-percent` with
	 * `x-codex-{primary,secondary}-reset-at` (unix seconds) or `-reset-after-seconds` (older builds).
	 * `insufficient_quota` / plain `rate_limit_exceeded` without those markers stay non-rotating,
	 * unless a rate-limit window reports itself as fully used (≥ 100%).
	 */
	private static classifyCodex(input: UpstreamErrorInput, now: number): UsageLimitClassification {
		if (input.status !== 429) {
			return this.other('codex_not_429');
		}

		const error = this.record(this.record(input.body)?.error);
		const marker = [error?.type, error?.code].find((value) => value === 'usage_limit_reached');

		const windows = (['primary', 'secondary'] as const).map((name) => {
			const used = this.finiteNumber(this.header(input.headers, `x-codex-${name}-used-percent`));
			const resetAt = this.parseResetTimestamp(this.header(input.headers, `x-codex-${name}-reset-at`));
			const resetAfter = this.finiteNumber(this.header(input.headers, `x-codex-${name}-reset-after-seconds`));
			const window: CodexWindow = {
				exhausted: used !== undefined && used >= 100,
				at: resetAt ?? this.secondsFromNow(resetAfter, now)
			};

			return window;
		});
		const exhaustedResets = windows
			.filter((window) => window.exhausted)
			.map((window) => window.at)
			.filter((at): at is number => at !== undefined);
		// The account is blocked until every exhausted window has reset.
		const windowReset = this.latest(exhaustedResets);
		const retryReset = this.parseRetryAfter(input.headers, now);

		if (marker) {
			const resetsAt = this.parseResetTimestamp(error?.resets_at);
			const resetsIn = this.finiteNumber(error?.resets_in_seconds);

			return this.limited(
				'codex_usage_limit_reached',
				now,
				resetsAt,
				this.secondsFromNow(resetsIn, now),
				windowReset,
				retryReset
			);
		}

		if (windows.some((window) => window.exhausted)) {
			return this.limited('codex_rate_limit_window_exhausted', now, windowReset, retryReset);
		}

		if (error?.type === 'insufficient_quota') {
			return this.other('codex_insufficient_quota');
		}

		return this.other('codex_rate_limited');
	}

	/**
	 * Anthropic Messages API via Claude Code OAuth.
	 *
	 * Source: Claude Code 2.1.9 `cli.js` rate-limit handling. Subscription ("unified") limits are
	 * reported on HTTP 429 with `anthropic-ratelimit-unified-status: rejected` and the reset in
	 * `anthropic-ratelimit-unified-reset` (unix seconds); per-window variants
	 * `anthropic-ratelimit-unified-{5h,7d,...}-status|reset` describe the individual windows.
	 * `retry-after` and `x-should-retry` accompany them. A 429 without the unified rejection marker is
	 * ordinary request throttling and must not rotate accounts.
	 */
	private static classifyAnthropic(input: UpstreamErrorInput, now: number): UsageLimitClassification {
		if (input.status !== 429) {
			return this.other('anthropic_not_429');
		}

		const prefix = 'anthropic-ratelimit-unified-';
		const rejectedWindows: string[] = [];

		const windowStatus = /^anthropic-ratelimit-unified-([a-z0-9_]+)-status$/;

		for (const [name, value] of input.headers.entries()) {
			const match = windowStatus.exec(name.toLowerCase());

			// A rejected overage only means paid extra usage is off; the plan quota may still be available.
			if (match && match[1] !== 'overage' && value.trim().toLowerCase() === 'rejected') {
				rejectedWindows.push(match[1]);
			}
		}
		const unifiedRejected = this.header(input.headers, `${prefix}status`)?.toLowerCase() === 'rejected';

		if (!unifiedRejected && rejectedWindows.length === 0) {
			return this.other('anthropic_rate_limited');
		}

		const unifiedReset = this.parseResetTimestamp(this.header(input.headers, `${prefix}reset`));
		const windowResets = rejectedWindows
			.map((window) => this.parseResetTimestamp(this.header(input.headers, `${prefix}${window}-reset`)))
			.filter((value): value is number => value !== undefined);
		const retryReset = this.parseRetryAfter(input.headers, now);
		const reason = ['anthropic_usage_limit', ...rejectedWindows].join('_');

		return this.limited(reason, now, unifiedReset, this.latest(windowResets), retryReset);
	}

	/**
	 * Gemini Code Assist (`cloudcode-pa.googleapis.com/v1internal`).
	 *
	 * Source: gemini-cli `packages/core/src/utils/googleQuotaErrors.ts`. Errors are google.rpc statuses
	 * `{ error: { code, message, status, details: [ErrorInfo, RetryInfo, QuotaFailure] } }`:
	 * - 429 `ErrorInfo.reason == QUOTA_EXHAUSTED`, a `PerDay`/`Daily` `QuotaFailure` violation, a
	 *   `limit: 0` message, or `RATE_LIMIT_EXCEEDED` with no / a > 5 min `RetryInfo.retryDelay` → the
	 *   account's quota is spent (gemini-cli's `TerminalQuotaError`); reset from `retryDelay`.
	 * - 403 `ErrorInfo.reason == SUBSCRIPTION_REQUIRED` → this account cannot serve the model: rotate.
	 * - Short `RATE_LIMIT_EXCEEDED` / per-minute limits are throttling, and `MODEL_CAPACITY_EXHAUSTED`
	 *   is Google-side capacity (another account would hit the same wall): neither rotates.
	 */
	private static classifyGemini(input: UpstreamErrorInput, now: number): UsageLimitClassification {
		const error = this.googleError(input.body);
		const reason = this.googleDetail(error?.details, 'google.rpc.ErrorInfo')?.reason;

		if (input.status === 403) {
			if (reason === 'SUBSCRIPTION_REQUIRED') {
				return this.limited('gemini_subscription_required', now);
			}

			return this.other('gemini_forbidden');
		}

		if (input.status !== 429) {
			return this.other('gemini_not_429');
		}

		if (reason === 'MODEL_CAPACITY_EXHAUSTED' || reason === 'MODEL_CAPACITY_EXCEEDED') {
			return this.other('gemini_model_capacity');
		}

		const delay = this.parseGoogleDuration(this.googleDetail(error?.details, 'google.rpc.RetryInfo')?.retryDelay);
		const zeroLimit = typeof error?.message === 'string' && /limit:\s*0(?!\d|\.\d)/i.test(error.message);
		const longRateLimit = reason === 'RATE_LIMIT_EXCEEDED' && (delay === undefined || delay > GEMINI_MAX_THROTTLE_MS);

		if (reason === 'QUOTA_EXHAUSTED' || this.hasDailyViolation(error?.details) || zeroLimit || longRateLimit) {
			let delayReset: number | undefined;

			if (delay !== undefined) {
				delayReset = now + delay;
			}

			return this.limited('gemini_quota_exhausted', now, delayReset, this.parseRetryAfter(input.headers, now));
		}

		return this.other('gemini_rate_limited');
	}

	private static hasDailyViolation(details: unknown): boolean {
		const violations = this.googleDetail(details, 'google.rpc.QuotaFailure')?.violations;

		if (!Array.isArray(violations)) {
			return false;
		}

		return violations.some((violation) => {
			const quotaId = this.record(violation)?.quotaId;

			return typeof quotaId === 'string' && /PerDay|Daily/.test(quotaId);
		});
	}

	/** `"34.07s"` / `"900ms"` (google.rpc.RetryInfo duration) → ms. */
	private static parseGoogleDuration(value: unknown): number | undefined {
		if (typeof value !== 'string') {
			return undefined;
		}

		const match = /^([0-9.]+)(ms|s)$/.exec(value.trim());
		const amount = Number(match?.[1]);

		if (!match || !Number.isFinite(amount)) {
			return undefined;
		}

		if (match[2] === 'ms') {
			return amount;
		}

		return amount * 1000;
	}

	/** Google API errors arrive as `{ error }` or, on the SSE endpoint, as `[{ error }]`. */
	private static googleError(body: unknown): Record<string, unknown> | undefined {
		let root = body;

		if (Array.isArray(body)) {
			root = body[0];
		}

		return this.record(this.record(root)?.error) ?? this.record(root);
	}

	private static googleDetail(details: unknown, type: string): Record<string, unknown> | undefined {
		if (!Array.isArray(details)) {
			return undefined;
		}

		return details
			.map((detail) => this.record(detail))
			.find((detail) => typeof detail?.['@type'] === 'string' && detail['@type'].endsWith(type));
	}

	private static secondsFromNow(seconds: number | undefined, now: number): number | undefined {
		if (seconds === undefined) {
			return undefined;
		}

		return now + seconds * 1000;
	}

	private static latest(timestamps: number[]): number | undefined {
		if (timestamps.length === 0) {
			return undefined;
		}

		return Math.max(...timestamps);
	}

	private static parseDate(value: string): number | undefined {
		const parsed = Date.parse(value);

		if (Number.isNaN(parsed)) {
			return undefined;
		}

		return parsed;
	}

	/** Unix seconds (or ms when already ms-sized) or an HTTP/ISO date → unix ms. */
	static parseResetTimestamp(value: unknown): number | undefined {
		const numeric = this.finiteNumber(value);

		if (numeric !== undefined) {
			if (numeric > 1e12) {
				return numeric;
			}

			return numeric * 1000;
		}

		if (typeof value !== 'string') {
			return undefined;
		}

		return this.parseDate(value);
	}

	/** `retry-after` (delta seconds or HTTP date) / `retry-after-ms` → unix ms. */
	static parseRetryAfter(headers: Headers, now: number): number | undefined {
		const ms = this.finiteNumber(this.header(headers, 'retry-after-ms'));

		if (ms !== undefined && ms >= 0) {
			return now + ms;
		}

		const raw = this.header(headers, 'retry-after');

		if (raw === undefined) {
			return undefined;
		}

		const seconds = this.finiteNumber(raw);

		if (seconds !== undefined) {
			if (seconds < 0) {
				return undefined;
			}

			return now + seconds * 1000;
		}

		return this.parseDate(raw);
	}

	/** Uses the first trustworthy reset, so candidates go from most to least specific. */
	private static limited(reason: string, now: number, ...candidates: (number | undefined)[]): UsageLimitClassification {
		const resetAt = candidates.find((candidate) => this.trustworthy(candidate, now));
		const classification: UsageLimitClassification = {
			kind: 'usage_limit',
			resetAt: resetAt ?? now + ESTIMATED_COOLDOWN_MS,
			estimated: resetAt === undefined,
			reason
		};

		return classification;
	}

	private static trustworthy(candidate: number | undefined, now: number): boolean {
		return candidate !== undefined && candidate > now && candidate - now <= MAX_RESET_HORIZON_MS;
	}

	private static other(reason: string): UsageLimitClassification {
		const classification: UsageLimitClassification = { kind: 'other', estimated: false, reason };

		return classification;
	}

	static header(headers: Headers, name: string): string | undefined {
		const value = headers.get(name)?.trim();

		if (!value) {
			return undefined;
		}

		return value;
	}

	static record(value: unknown): Record<string, unknown> | undefined {
		if (!value || typeof value !== 'object' || Array.isArray(value)) {
			return undefined;
		}

		return value as Record<string, unknown>;
	}

	static finiteNumber(value: unknown): number | undefined {
		if (typeof value === 'number' && Number.isFinite(value)) {
			return value;
		}

		if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
			return Number(value);
		}

		return undefined;
	}
}
