import { UsageLimitClassifier } from '../proxy/usage-limit-classifier';

import type { UsageWindow } from '@ungate/shared';

/**
 * Pure parsers for subscription usage reported by the providers.
 *
 * - Claude `GET /api/oauth/usage` (what Claude Code's `/usage` shows): `{ five_hour, seven_day,
 *   seven_day_opus, seven_day_sonnet, … }`, each `{ utilization: 0–100, resets_at: ISO }` or null.
 * - Claude response headers: `anthropic-ratelimit-unified-<window>-utilization` (0–1 fraction) and
 *   `anthropic-ratelimit-unified-<window>-reset` (unix seconds), windows `5h`, `7d`, `7d_opus`, ….
 * - ChatGPT `GET /backend-api/wham/usage` (what Codex `/status` shows): `{ plan_type, rate_limit:
 *   { primary_window, secondary_window } }`, each `{ used_percent, limit_window_seconds,
 *   reset_at | reset_after_seconds }`.
 * - ChatGPT response headers: `x-codex-{primary,secondary}-used-percent`, `-window-minutes`,
 *   `-reset-at` (unix seconds) or `-reset-after-seconds`.
 * - Gemini `POST v1internal:retrieveUserQuota`: per-model `{ remainingFraction, resetTime }` buckets.
 *   Code Assist responses carry no rate-limit headers.
 */

const MINUTES_PER_DAY = 24 * 60;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;

const CLAUDE_BODY_PREFIXES: Record<string, string> = { five_hour: '5h', seven_day: '7d' };
const CLAUDE_UTILIZATION_HEADER = /^anthropic-ratelimit-unified-([a-z0-9_]+)-utilization$/;

/**
 * What a usage-endpoint body says: windows it reports, and window ids it explicitly reports as
 * null (no longer tracked for this account), which the store drops. Ids it does not mention at
 * all are neither, so windows learned from response headers survive.
 */
export interface UsageEndpointResult {
	planType: string | null;
	windows: UsageWindow[];
	cleared: string[];
}

interface ClaudeWindowDescription {
	label: string;
	windowMinutes: number | null;
}

type CodexWindowId = 'primary' | 'secondary';

interface CodexWindowInput {
	id: CodexWindowId;
	usedPercent: number;
	windowMinutes?: number;
	resetsAt?: number;
}

interface GeminiBucket {
	modelId: string;
	/** Lowercased; empty when the bucket reports none. */
	tokenType: string;
	remaining: number;
	resetsAt: number | null;
}

const CODEX_WINDOW_IDS: CodexWindowId[] = ['primary', 'secondary'];
const CODEX_FALLBACK_LABELS: Record<CodexWindowId, string> = { primary: 'Short window', secondary: 'Long window' };

export class UsageParser {
	private static clampPercent(value: number): number {
		return Math.min(100, Math.max(0, value));
	}

	private static titleCase(value: string): string {
		return value
			.split(/[_\s-]+/)
			.filter(Boolean)
			.map((word) => word[0].toUpperCase() + word.slice(1))
			.join(' ');
	}

	/** "5-hour", "Weekly", "Daily", otherwise "N-hour" / "N-day" / "N-minute". */
	static getWindowLabel(minutes: number | null | undefined): string | undefined {
		if (!minutes || minutes <= 0) {
			return undefined;
		}

		if (minutes === MINUTES_PER_WEEK) {
			return 'Weekly';
		}

		if (minutes === MINUTES_PER_DAY) {
			return 'Daily';
		}

		if (minutes % MINUTES_PER_DAY === 0) {
			return `${minutes / MINUTES_PER_DAY}-day`;
		}

		if (minutes % 60 === 0) {
			return `${minutes / 60}-hour`;
		}

		return `${minutes}-minute`;
	}

	/** `5h` / `7d` / `7d_opus` → minutes and label ("5-hour", "Weekly (Opus)"). */
	private static getClaudeWindowDescription(id: string): ClaudeWindowDescription {
		const description: ClaudeWindowDescription = { label: this.titleCase(id), windowMinutes: null };
		const match = /^(\d+)([hd])(?:_(.+))?$/.exec(id);

		if (!match) {
			return description;
		}

		const [, amount, unit, variant] = match;
		let minutes = Number(amount) * 60;

		if (unit === 'd') {
			minutes = Number(amount) * MINUTES_PER_DAY;
		}

		description.windowMinutes = minutes;
		description.label = this.getWindowLabel(minutes) ?? id;

		if (variant) {
			description.label = `${description.label} (${this.titleCase(variant)})`;
		}

		return description;
	}

	private static getClaudeWindow(id: string, usedPercent: number, reset: unknown): UsageWindow {
		const window: UsageWindow = {
			id,
			...this.getClaudeWindowDescription(id),
			usedPercent: this.clampPercent(usedPercent),
			resetsAt: UsageLimitClassifier.parseResetTimestamp(reset) ?? null
		};

		return window;
	}

	/** `five_hour` → `5h`, `seven_day_opus` → `7d_opus`; undefined for keys that are not windows. */
	private static getClaudeWindowId(key: string): string | undefined {
		const match = /^(five_hour|seven_day)(?:_(.+))?$/.exec(key);

		if (!match) {
			return undefined;
		}

		const prefix = CLAUDE_BODY_PREFIXES[match[1]];

		if (!match[2]) {
			return prefix;
		}

		return `${prefix}_${match[2]}`;
	}

	/** Claude `/api/oauth/usage` body → windows; `null` windows (or null utilization) are cleared. */
	static getClaudeEndpointUsage(body: unknown): UsageEndpointResult {
		const result: UsageEndpointResult = { planType: null, windows: [], cleared: [] };
		const root = UsageLimitClassifier.record(body) ?? {};

		for (const [key, value] of Object.entries(root)) {
			const id = this.getClaudeWindowId(key);

			if (!id) {
				continue;
			}

			const window = UsageLimitClassifier.record(value);

			if (value === null || window?.utilization === null) {
				result.cleared.push(id);
				continue;
			}

			const utilization = UsageLimitClassifier.finiteNumber(window?.utilization);

			if (utilization !== undefined) {
				result.windows.push(this.getClaudeWindow(id, utilization, window?.resets_at));
			}
		}

		return result;
	}

	/**
	 * Claude `anthropic-ratelimit-unified-<window>-utilization` headers (0–1 fraction) → windows.
	 * `overage` is paid extra usage, not a plan window, so it is skipped.
	 */
	static getClaudeHeaderWindows(headers: Headers): UsageWindow[] {
		const windows: UsageWindow[] = [];

		for (const [name, value] of headers.entries()) {
			const id = CLAUDE_UTILIZATION_HEADER.exec(name.toLowerCase())?.[1];
			const fraction = UsageLimitClassifier.finiteNumber(value);

			if (!id || id === 'overage' || fraction === undefined) {
				continue;
			}

			const reset = UsageLimitClassifier.header(headers, `anthropic-ratelimit-unified-${id}-reset`);
			windows.push(this.getClaudeWindow(id, fraction * 100, reset));
		}

		return windows;
	}

	private static getCodexWindow(input: CodexWindowInput): UsageWindow {
		const window: UsageWindow = {
			id: input.id,
			label: this.getWindowLabel(input.windowMinutes) ?? CODEX_FALLBACK_LABELS[input.id],
			usedPercent: this.clampPercent(input.usedPercent),
			resetsAt: input.resetsAt ?? null,
			windowMinutes: input.windowMinutes ?? null
		};

		return window;
	}

	/** Prefers the absolute reset time over the relative one. */
	private static getCodexReset(resetAt: unknown, resetAfterSeconds: unknown, now: number): number | undefined {
		const absolute = UsageLimitClassifier.parseResetTimestamp(resetAt);

		if (absolute !== undefined) {
			return absolute;
		}

		const seconds = UsageLimitClassifier.finiteNumber(resetAfterSeconds);

		if (seconds === undefined) {
			return undefined;
		}

		return now + seconds * 1000;
	}

	private static getCodexEndpointWindow(
		id: CodexWindowId,
		window: Record<string, unknown> | undefined,
		now: number
	): UsageWindow | undefined {
		const usedPercent = UsageLimitClassifier.finiteNumber(window?.used_percent);

		if (!window || usedPercent === undefined) {
			return undefined;
		}

		const input: CodexWindowInput = {
			id,
			usedPercent,
			resetsAt: this.getCodexReset(window.reset_at, window.reset_after_seconds, now)
		};
		const seconds = UsageLimitClassifier.finiteNumber(window.limit_window_seconds);

		if (seconds !== undefined) {
			input.windowMinutes = Math.round(seconds / 60);
		}

		return this.getCodexWindow(input);
	}

	/** ChatGPT `/backend-api/wham/usage` body → plan type and windows; null windows are cleared. */
	static getCodexEndpointUsage(body: unknown, now = Date.now()): UsageEndpointResult {
		const result: UsageEndpointResult = { planType: null, windows: [], cleared: [] };
		const root = UsageLimitClassifier.record(body);

		if (!root) {
			return result;
		}

		if (typeof root.plan_type === 'string' && root.plan_type) {
			result.planType = root.plan_type;
		}

		if (root.rate_limit === null) {
			result.cleared.push(...CODEX_WINDOW_IDS);

			return result;
		}

		const rateLimit = UsageLimitClassifier.record(root.rate_limit);

		for (const id of CODEX_WINDOW_IDS) {
			const raw = rateLimit?.[`${id}_window`];
			const window = UsageLimitClassifier.record(raw);

			if (raw === null || window?.used_percent === null) {
				result.cleared.push(id);
				continue;
			}

			const parsed = this.getCodexEndpointWindow(id, window, now);

			if (parsed) {
				result.windows.push(parsed);
			}
		}

		return result;
	}

	/** ChatGPT `x-codex-{primary,secondary}-*` response headers → windows. */
	static getCodexHeaderWindows(headers: Headers, now = Date.now()): UsageWindow[] {
		const windows: UsageWindow[] = [];

		for (const id of CODEX_WINDOW_IDS) {
			const prefix = `x-codex-${id}`;
			const usedPercent = UsageLimitClassifier.finiteNumber(headers.get(`${prefix}-used-percent`));

			if (usedPercent === undefined) {
				continue;
			}

			const resetAt = UsageLimitClassifier.header(headers, `${prefix}-reset-at`);
			const resetAfterSeconds = headers.get(`${prefix}-reset-after-seconds`);
			const input: CodexWindowInput = {
				id,
				usedPercent,
				windowMinutes: UsageLimitClassifier.finiteNumber(headers.get(`${prefix}-window-minutes`)),
				resetsAt: this.getCodexReset(resetAt, resetAfterSeconds, now)
			};
			windows.push(this.getCodexWindow(input));
		}

		return windows;
	}

	/** Plan type reported on Codex responses (`x-codex-plan-type`), when present. */
	static getCodexPlanType(headers: Headers): string | null {
		return UsageLimitClassifier.header(headers, 'x-codex-plan-type') ?? null;
	}

	/**
	 * Claude `GET /api/oauth/profile` → normalized tier: `claude_max_20x`, `claude_max_5x`,
	 * `claude_pro`, `claude_team`, `claude_enterprise`, … Shape (Claude Code 2.x):
	 * `{ account: { has_claude_max, has_claude_pro }, organization: { organization_type, rate_limit_tier } }`
	 * where `rate_limit_tier` is e.g. `default_claude_max_20x`.
	 */
	static getClaudeProfilePlan(body: unknown): string | null {
		const root = UsageLimitClassifier.record(body);

		if (!root) {
			return null;
		}

		const organization = UsageLimitClassifier.record(root.organization);
		const account = UsageLimitClassifier.record(root.account);
		const tier = typeof organization?.rate_limit_tier === 'string' ? organization.rate_limit_tier.toLowerCase() : '';
		const orgType = typeof organization?.organization_type === 'string' ? organization.organization_type.toLowerCase() : '';

		if (orgType === 'claude_team' || orgType === 'claude_enterprise') {
			return orgType;
		}

		if (tier.includes('max_20x')) {
			return 'claude_max_20x';
		}

		if (tier.includes('max_5x')) {
			return 'claude_max_5x';
		}

		if (orgType === 'claude_max' || account?.has_claude_max === true) {
			return 'claude_max_5x';
		}

		if (orgType === 'claude_pro' || account?.has_claude_pro === true) {
			return 'claude_pro';
		}

		return orgType || null;
	}

	private static getGeminiBucket(value: unknown): GeminiBucket | undefined {
		const bucket = UsageLimitClassifier.record(value);
		const remaining = UsageLimitClassifier.finiteNumber(bucket?.remainingFraction);

		if (!bucket || remaining === undefined || typeof bucket.modelId !== 'string' || !bucket.modelId.trim()) {
			return undefined;
		}

		const parsed: GeminiBucket = {
			modelId: bucket.modelId.trim(),
			tokenType: '',
			remaining,
			resetsAt: UsageLimitClassifier.parseResetTimestamp(bucket.resetTime) ?? null
		};

		if (typeof bucket.tokenType === 'string') {
			parsed.tokenType = bucket.tokenType.trim().toLowerCase();
		}

		return parsed;
	}

	/**
	 * Gemini Code Assist `POST v1internal:retrieveUserQuota` body (what gemini-cli's `/stats` shows):
	 * `{ buckets: [{ modelId, tokenType, remainingFraction: 0–1, remainingAmount, resetTime: ISO }] }`.
	 * One window per bucket, id = model id (suffixed with the token type when a model has several);
	 * used percent is `1 - remainingFraction`. Buckets without a fraction are skipped.
	 */
	static getGeminiQuotaBuckets(body: unknown): UsageWindow[] {
		const raw = UsageLimitClassifier.record(body)?.buckets;

		if (!Array.isArray(raw)) {
			return [];
		}

		const buckets = raw
			.map((value) => this.getGeminiBucket(value))
			.filter((bucket): bucket is GeminiBucket => bucket !== undefined);

		return buckets.map((bucket) => {
			const window: UsageWindow = {
				id: bucket.modelId,
				label: bucket.modelId,
				usedPercent: Math.round(this.clampPercent((1 - bucket.remaining) * 100)),
				resetsAt: bucket.resetsAt,
				windowMinutes: null
			};
			const sameModel = buckets.filter((other) => other.modelId === bucket.modelId);

			if (sameModel.length > 1 && bucket.tokenType) {
				window.id = `${bucket.modelId}_${bucket.tokenType}`;
				window.label = `${bucket.modelId} (${this.titleCase(bucket.tokenType)})`;
			}

			return window;
		});
	}
}
