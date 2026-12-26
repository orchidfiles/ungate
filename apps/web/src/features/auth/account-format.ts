import { isSameDay } from 'date-fns';

import type { AccountModelCooldown, SubscriptionAccount } from '@ungate/shared/frontend';

/** Usage-limit reasons produced by the API's usage-limit classifier (also stored as cooldown reasons). */
const knownLimitReasons: Record<string, string> = {
	anthropic_usage_limit: 'Claude usage limit reached',
	codex_usage_limit_reached: 'ChatGPT usage limit reached',
	codex_rate_limit_window_exhausted: 'ChatGPT rate-limit window used up',
	gemini_quota_exhausted: 'Gemini quota used up',
	gemini_subscription_required: 'Gemini model not included in this account',
	usage_limit: 'Usage limit reached'
};

/** Selection changes recorded by account management and the fallback coordinator. */
const knownSwitchReasons: Record<string, string> = {
	...knownLimitReasons,
	manual: 'selected manually',
	first_account: 'first saved account selected automatically',
	removed: 'previous active account was removed',
	auto_recover: 'an available account was selected automatically',
	auth: 'previous account had no working login',
	cooling_down: 'previous account is cooling down after a usage limit',
	needs_login: 'previous account needs to sign in again',
	no_credentials: 'previous account had no usable login'
};

/** `anthropic_usage_limit_<window>[_<window>…]` names the rejected Claude windows, e.g. `5h`, `7d`. */
const ANTHROPIC_WINDOW_REASON = /^anthropic_usage_limit_(.+)$/;

export class AccountFormat {
	private static humanize(value: string): string {
		return value.replace(/[_-]+/g, ' ').trim();
	}

	private static limitReason(reason: string): string | undefined {
		const known = knownLimitReasons[reason];

		if (known) {
			return known;
		}

		const windows = ANTHROPIC_WINDOW_REASON.exec(reason)?.[1];

		if (!windows) {
			return undefined;
		}

		const names = windows.split('_').filter(Boolean);
		let noun = 'window';

		if (names.length > 1) {
			noun = 'windows';
		}

		return `Claude usage limit reached (${names.join(', ')} ${noun})`;
	}

	/** Reasons are free-form server strings; known ones get friendly wording, others are shown humanized. */
	static switchReason(reason: string): string {
		const limit = this.limitReason(reason);

		if (limit) {
			return `${limit} on the previous account`;
		}

		return knownSwitchReasons[reason] ?? this.humanize(reason);
	}

	static cooldownReason(reason: string): string {
		return this.limitReason(reason) ?? knownSwitchReasons[reason] ?? this.humanize(reason);
	}

	private static clock(timestamp: number, now: number): string {
		const date = new Date(timestamp);

		if (isSameDay(date, now)) {
			return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
		}

		return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
	}

	private static remaining(ms: number): string {
		const minutes = Math.ceil(ms / 60_000);

		if (minutes < 1) {
			return 'less than a minute';
		}

		if (minutes < 60) {
			return `${minutes} min`;
		}

		const hours = Math.floor(minutes / 60);
		const rest = minutes % 60;

		if (hours < 24 && rest === 0) {
			return `${hours} h`;
		}

		if (hours < 24) {
			return `${hours} h ${rest} min`;
		}

		const days = Math.floor(hours / 24);

		return `${days} d ${hours % 24} h`;
	}

	/** e.g. "Retry after 14:05 (in 12 min)" — estimated resets are labelled as such, never as a known quota reset. */
	static cooldown(account: SubscriptionAccount, now: number): string | null {
		return this.limitEnd(account.cooldownUntil, account.cooldownEstimated, now);
	}

	/** e.g. "gemini-4-carbon: Limit resets 14:05 (in 12 min) · Gemini quota used up"; null once it has passed. */
	static modelCooldown(cooldown: AccountModelCooldown, now: number): string | null {
		const end = this.limitEnd(cooldown.until, cooldown.estimated, now);

		if (!end) {
			return null;
		}

		return `${cooldown.model}: ${end} · ${this.cooldownReason(cooldown.reason)}`;
	}

	private static limitEnd(until: number | null, estimated: boolean, now: number): string | null {
		if (until === null || until <= now) {
			return null;
		}

		const when = `${this.clock(until, now)} (in ${this.remaining(until - now)})`;

		if (estimated) {
			return `Estimated retry after ${when}`;
		}

		return `Limit resets ${when}`;
	}

	static subtitle(account: SubscriptionAccount): string | null {
		if (account.email === account.label) {
			return null;
		}

		return account.email;
	}

	/** e.g. "resets 14:05 (in 2 h)"; null when unknown or already past. */
	static usageReset(resetsAt: number | null, now: number): string | null {
		if (resetsAt === null || resetsAt <= now) {
			return null;
		}

		return `resets ${this.clock(resetsAt, now)} (in ${this.remaining(resetsAt - now)})`;
	}

	/** e.g. "just now", "3 min ago", "2 h ago". */
	static age(timestamp: number, now: number): string {
		const ms = now - timestamp;

		if (ms < 60_000) {
			return 'just now';
		}

		return `${this.remaining(ms)} ago`;
	}

	/** "plus" → "Plus", "chatgpt_pro" → "Chatgpt pro". */
	static planType(planType: string): string {
		const text = this.humanize(planType);

		return text.charAt(0).toUpperCase() + text.slice(1);
	}
}
