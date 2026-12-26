import type { AccountModelCooldown, UsageWindow } from '@ungate/shared';

export interface ModelCooldown {
	until: number;
	reason: string;
	estimated: boolean;
	/** When the limit was hit; usage fetched before this moment cannot lift the cooldown. */
	markedAt: number;
}

/**
 * In-memory cooldowns of one model on one account, for providers whose quota is per model (Gemini).
 * The account itself stays available for its other models. Not persisted: after a restart the next
 * request hits the upstream limit once and marks the model again.
 */
export class ModelCooldowns {
	private static entries = new Map<string, Map<string, ModelCooldown>>();

	static get(accountId: string, model: string, now = Date.now()): ModelCooldown | undefined {
		const cooldown = this.entries.get(accountId)?.get(model);

		if (!cooldown || cooldown.until <= now) {
			return undefined;
		}

		return cooldown;
	}

	/** Active cooldowns of the account, for the dashboard. */
	static list(accountId: string, now = Date.now()): AccountModelCooldown[] {
		return [...(this.entries.get(accountId) ?? [])]
			.filter(([, cooldown]) => cooldown.until > now)
			.map(([model, { until, reason, estimated }]) => ({ model, until, reason, estimated }));
	}

	/** Extends (never shrinks) the cooldown, like `OAuthAccounts.markCooldown`. */
	static mark(accountId: string, model: string, cooldown: ModelCooldown): void {
		const models = this.entries.get(accountId) ?? new Map<string, ModelCooldown>();
		const existing = models.get(model);

		if (!existing || existing.until < cooldown.until) {
			models.set(model, cooldown);
		}

		this.entries.set(accountId, models);
	}

	/** Lifts cooldowns of models whose every quota window, fetched since `fetchedSince`, has quota left. */
	static liftAvailable(accountId: string, windows: UsageWindow[], fetchedSince: number): string[] {
		const lifted: string[] = [];

		for (const [model, cooldown] of this.entries.get(accountId) ?? []) {
			// Free quota says nothing about a model the subscription does not include.
			if (cooldown.reason !== 'gemini_quota_exhausted' || cooldown.markedAt >= fetchedSince) {
				continue;
			}

			const own = windows.filter((window) => window.id === model || window.id.startsWith(`${model}_`));

			if (own.length > 0 && own.every((window) => window.usedPercent < 100)) {
				lifted.push(model);
			}
		}

		for (const model of lifted) {
			this.entries.get(accountId)?.delete(model);
		}

		return lifted;
	}

	static clear(accountId: string): void {
		this.entries.delete(accountId);
	}
}
