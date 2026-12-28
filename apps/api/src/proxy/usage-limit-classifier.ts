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

/** Codex in-stream error codes that may describe an exhausted plan window (anything else never rotates). */
const CODEX_STREAM_LIMIT_CODES = new Set(['usage_limit_reached', 'rate_limit_exceeded']);

const ANTHROPIC_LIMIT_REASON = 'anthropic_usage_limit';
const CLAUDE_WINDOW_PREFIXES: Record<string, string> = { five_hour: '5h', seven_day: '7d' };
const CLAUDE_CLAIM_PREFIXES: Record<string, string> = { '5h': 'five_hour', '7d': 'seven_day' };
/** Last window of a cooldown reason: `…_5h_7d_opus` → `7d` and `_opus`. */
const LAST_REASON_WINDOW = /^anthropic_usage_limit_(?:.+_)?(\d+[hd])((?:_(?!\d+[hd](?:_|$))[a-z0-9]+)*)$/;

export class UsageLimitClassifier {
	static classify(provider: SubscriptionProvider, input: UpstreamErrorInput, now = Date.now()): UsageLimitClassification {
		if (provider === 'openai') {
			return this.classifyCodex(input, now);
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
	 *
	 * The reason lists the rejected windows; the one named by `representative-claim`, which the
	 * unified reset belongs to, goes last so that `anthropicClaim` can read it back.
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
		const claimed = this.claudeWindowId(this.header(input.headers, `${prefix}representative-claim`) ?? '');
		const reasonWindows = rejectedWindows.filter((window) => window !== claimed);

		if (claimed) {
			reasonWindows.push(claimed);
		}

		const reason = [ANTHROPIC_LIMIT_REASON, ...reasonWindows].join('_');

		return this.limited(reason, now, unifiedReset, this.latest(windowResets), retryReset);
	}

	/** `five_hour` → `5h`, `seven_day_opus` → `7d_opus`; undefined for keys that are not windows. */
	static claudeWindowId(key: string): string | undefined {
		const match = /^(five_hour|seven_day)(?:_(.+))?$/.exec(key);

		if (!match) {
			return undefined;
		}

		const prefix = CLAUDE_WINDOW_PREFIXES[match[1]];

		if (!match[2]) {
			return prefix;
		}

		return `${prefix}_${match[2]}`;
	}

	/**
	 * `anthropic-ratelimit-unified-representative-claim` value for a stored cooldown reason:
	 * `anthropic_usage_limit_7d_opus` → `seven_day_opus`. With several windows the last one is named:
	 * `classifyAnthropic` puts the claimed window there. Undefined when that window is not one
	 * Claude Code knows.
	 */
	static anthropicClaim(reason: string): string | undefined {
		const match = LAST_REASON_WINDOW.exec(reason);

		if (!match) {
			return undefined;
		}

		const claim = CLAUDE_CLAIM_PREFIXES[match[1]];

		if (!claim) {
			return undefined;
		}

		return `${claim}${match[2]}`;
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
