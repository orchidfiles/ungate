import { randomUUID } from 'node:crypto';

import { and, asc, eq, sql } from 'drizzle-orm';
import { minBy } from 'lodash-es';

import { AccountUsageStore } from '../usage/usage-store';
import { logger } from '../utils/logger';

import { oauthAccounts, oauthPolicies } from './schema';

import { getDb } from './index';

import type { AccountListResponse, AccountPolicy, SubscriptionAccount, SubscriptionProvider } from '@ungate/shared';

export type OAuthAccountRow = typeof oauthAccounts.$inferSelect;
export interface AccountCredentials {
	accessToken: string;
	refreshToken?: string | null;
	expiresAt?: number | null;
}
export interface AccountIdentity {
	providerUserId: string;
	providerAccountId?: string | null;
	email?: string | null;
}
export interface AccountMetadata {
	email?: string | null;
	providerAccountId?: string | null;
}
export type LoginAccountSnapshot = OAuthAccountRow[];
export interface PoolHealth {
	available: boolean;
	autoSwitch: boolean;
	eligible: number;
	coolingDown: number;
	needsLogin: number;
	earliestReset: number | null;
	resetEstimated: boolean;
}

/** Why an account moved to needs-login. */
export type NeedsLoginCause = 'no_refresh_token' | 'refresh_rejected';

/** Atomic read of the provider policy plus its active account, captured once per incoming request. */
export interface AccountSelection {
	policy: AccountPolicy;
	account: OAuthAccountRow | undefined;
}

export const PROVIDER_LABEL: Record<SubscriptionProvider, string> = { claude: 'Claude', openai: 'ChatGPT' };

/** All mutations are synchronous SQLite transactions; no transaction spans a network call. */
export class OAuthAccounts {
	static get(id: string, provider?: SubscriptionProvider): OAuthAccountRow | undefined {
		const conditions = [eq(oauthAccounts.id, id)];

		if (provider) {
			conditions.push(eq(oauthAccounts.provider, provider));
		}

		return getDb()
			.select()
			.from(oauthAccounts)
			.where(and(...conditions))
			.get();
	}

	static list(provider: SubscriptionProvider): OAuthAccountRow[] {
		return getDb()
			.select()
			.from(oauthAccounts)
			.where(eq(oauthAccounts.provider, provider))
			.orderBy(asc(oauthAccounts.createdAt), asc(oauthAccounts.id))
			.all();
	}

	static policy(provider: SubscriptionProvider): AccountPolicy {
		getDb().insert(oauthPolicies).values({ provider }).onConflictDoNothing().run();

		return getDb().select().from(oauthPolicies).where(eq(oauthPolicies.provider, provider)).get() as AccountPolicy;
	}

	static active(provider: SubscriptionProvider): OAuthAccountRow | undefined {
		return this.selection(provider).account;
	}

	static isEligible(account: OAuthAccountRow, now = Date.now()): boolean {
		return !account.needsLogin && (account.cooldownUntil === null || account.cooldownUntil <= now);
	}

	static eligible(provider: SubscriptionProvider, now = Date.now()): OAuthAccountRow[] {
		return this.list(provider).filter((account) => this.isEligible(account, now));
	}

	static selection(provider: SubscriptionProvider): AccountSelection {
		return getDb().transaction(() => {
			const selection: AccountSelection = { policy: this.policy(provider), account: undefined };
			const { activeAccountId } = selection.policy;

			if (activeAccountId) {
				selection.account = this.get(activeAccountId, provider);
			}

			return selection;
		});
	}

	/**
	 * Next eligible account after `afterId` in stable saved order (wrapping), skipping `exclude`.
	 * With no `afterId` (or an unknown one) the search starts at the first saved account.
	 */
	static nextEligible(
		provider: SubscriptionProvider,
		afterId: string | null,
		exclude: Iterable<string> = [],
		now = Date.now()
	): OAuthAccountRow | undefined {
		const skip = new Set(exclude);
		const rows = this.list(provider);
		const start = rows.findIndex((row) => row.id === afterId) + 1;
		const ordered = [...rows.slice(start), ...rows.slice(0, start)];

		return ordered.find((row) => row.id !== afterId && !skip.has(row.id) && this.isEligible(row, now));
	}

	/** Earliest future cooldown end among non-needs-login accounts, or null when none are cooling down. */
	static earliestCooldownEnd(provider: SubscriptionProvider, now = Date.now()): number | null {
		const ends = this.list(provider)
			.filter((row) => !row.needsLogin && row.cooldownUntil !== null && row.cooldownUntil > now)
			.map((row) => row.cooldownUntil!);

		if (ends.length === 0) {
			return null;
		}

		return Math.min(...ends);
	}

	private static availability(account: OAuthAccountRow, now: number): SubscriptionAccount['availability'] {
		if (account.needsLogin) {
			return 'needs_login';
		}

		if (this.isEligible(account, now)) {
			return 'available';
		}

		return 'cooling_down';
	}

	private static defaultLabel(provider: SubscriptionProvider, savedCount: number): string {
		return `${PROVIDER_LABEL[provider]} account ${savedCount + 1}`;
	}

	/**
	 * Whether the pool can serve a request now, with account counts and no identities; null when no
	 * account is saved. With auto-switch off only the active account serves requests, so it alone
	 * decides `available` and the reset.
	 */
	static health(provider: SubscriptionProvider, now = Date.now()): PoolHealth | null {
		const rows = this.list(provider);

		if (rows.length === 0) {
			return null;
		}

		const { autoSwitch, activeAccountId } = this.policy(provider);
		const serving = rows.filter((row) => autoSwitch || row.id === activeAccountId);
		const needsLogin = rows.filter((row) => row.needsLogin).length;
		const eligible = rows.filter((row) => this.isEligible(row, now)).length;
		const cooling = serving.filter((row) => !row.needsLogin && !this.isEligible(row, now));
		const earliest = minBy(cooling, (row) => row.cooldownUntil);

		const health: PoolHealth = {
			available: serving.some((row) => this.isEligible(row, now)),
			autoSwitch,
			eligible,
			coolingDown: rows.length - needsLogin - eligible,
			needsLogin,
			earliestReset: earliest?.cooldownUntil ?? null,
			resetEstimated: earliest?.cooldownEstimated ?? false
		};

		return health;
	}

	static dto(account: OAuthAccountRow, activeId: string | null, now = Date.now()): SubscriptionAccount {
		const dto: SubscriptionAccount = {
			id: account.id,
			provider: account.provider as SubscriptionProvider,
			label: account.label,
			email: account.email,
			providerUserId: account.providerUserId,
			providerAccountId: account.providerAccountId,
			createdAt: account.createdAt,
			updatedAt: account.updatedAt,
			active: activeId === account.id,
			availability: this.availability(account, now),
			cooldownUntil: account.cooldownUntil,
			cooldownReason: account.cooldownReason,
			cooldownEstimated: account.cooldownEstimated,
			usage: AccountUsageStore.get(account.id) ?? null
		};

		return dto;
	}

	static view(provider: SubscriptionProvider): AccountListResponse {
		return getDb().transaction(() => {
			const policy = this.policy(provider);
			const accounts = this.list(provider).map((account) => this.dto(account, policy.activeAccountId));
			const view: AccountListResponse = { policy, accounts };

			return view;
		});
	}

	/**
	 * Manual selection increments revision even when selecting the same account.
	 * Only eligible accounts (not needs-login, not cooling down) can be selected.
	 */
	static select(provider: SubscriptionProvider, id: string, revision?: number, reason = 'manual'): boolean {
		return getDb().transaction(() => {
			const account = this.get(id, provider);

			if (!account || !this.isEligible(account)) {
				return false;
			}

			const policy = this.policy(provider);

			if (revision !== undefined && policy.revision !== revision) {
				return false;
			}

			return (
				getDb()
					.update(oauthPolicies)
					.set({ activeAccountId: id, revision: policy.revision + 1, lastSwitchReason: reason })
					.where(and(eq(oauthPolicies.provider, provider), eq(oauthPolicies.revision, policy.revision)))
					.run().changes === 1
			);
		});
	}

	/** Fallback must supply BOTH the request's selection revision and failed active ID. */
	static compareAndSelect(
		provider: SubscriptionProvider,
		expectedRevision: number,
		expectedActiveId: string | null,
		id: string,
		reason: string
	): boolean {
		return getDb().transaction(() => {
			const policy = this.policy(provider);

			if (!policy.autoSwitch || policy.revision !== expectedRevision || policy.activeAccountId !== expectedActiveId) {
				return false;
			}

			return this.select(provider, id, expectedRevision, reason);
		});
	}

	/**
	 * Atomic fallback step: if the policy still matches what the request observed (`expectedRevision`
	 * and `failedAccountId`) and auto-switch is on, select the next eligible account after the failed
	 * one in stable saved order, skipping `exclude` (accounts already tried by this request).
	 * Returns the newly active row, or undefined when the policy moved on, auto-switch is off, or no
	 * account is eligible. Callers should re-read `selection()` on undefined: another request may
	 * already have switched to a usable account.
	 */
	static switchToNextEligible(
		provider: SubscriptionProvider,
		expectedRevision: number,
		failedAccountId: string,
		reason: string,
		exclude: Iterable<string> = []
	): OAuthAccountRow | undefined {
		return getDb().transaction(() => {
			const next = this.nextEligible(provider, failedAccountId, exclude);

			if (!next || !this.compareAndSelect(provider, expectedRevision, failedAccountId, next.id, reason)) {
				return undefined;
			}

			return this.get(next.id);
		});
	}

	static setAutoSwitch(provider: SubscriptionProvider, autoSwitch: boolean, revision?: number): boolean {
		return getDb().transaction(() => {
			const policy = this.policy(provider);

			if (revision !== undefined && policy.revision !== revision) {
				return false;
			}

			return (
				getDb()
					.update(oauthPolicies)
					.set({ autoSwitch, revision: policy.revision + 1 })
					.where(and(eq(oauthPolicies.provider, provider), eq(oauthPolicies.revision, policy.revision)))
					.run().changes === 1
			);
		});
	}

	static rename(provider: SubscriptionProvider, id: string, label: string): boolean {
		return (
			getDb()
				.update(oauthAccounts)
				.set({ label, updatedAt: Date.now() })
				.where(and(eq(oauthAccounts.id, id), eq(oauthAccounts.provider, provider)))
				.run().changes === 1
		);
	}

	static remove(provider: SubscriptionProvider, id: string): boolean {
		return getDb().transaction(() => {
			if (!this.get(id, provider)) {
				return false;
			}

			// Successor follows stable saved order after the removed account.
			const next = this.nextEligible(provider, id);
			getDb().delete(oauthAccounts).where(eq(oauthAccounts.id, id)).run();
			AccountUsageStore.delete(id);
			const policy = this.policy(provider);

			// Emptying the list is recorded too: legacy adoption reads it as "the user removed these".
			if (policy.activeAccountId === id || this.list(provider).length === 0) {
				getDb()
					.update(oauthPolicies)
					.set({ activeAccountId: next?.id ?? null, revision: policy.revision + 1, lastSwitchReason: 'removed' })
					.where(eq(oauthPolicies.provider, provider))
					.run();
			}

			return true;
		});
	}

	/**
	 * Extends (never shrinks) a cooldown. Reason/estimated are replaced only when this call extends
	 * the cooldown, so a shorter estimate cannot relabel a longer exact reset. With
	 * `credentialVersion`, a stale request (older credential generation) cannot cool down the account.
	 */
	static markCooldown(id: string, until: number, reason: string, estimated: boolean, credentialVersion?: number): boolean {
		const extends_ = sql`(${oauthAccounts.cooldownUntil} IS NULL OR ${oauthAccounts.cooldownUntil} < ${until})`;
		const conditions = [eq(oauthAccounts.id, id)];

		if (credentialVersion !== undefined) {
			conditions.push(eq(oauthAccounts.credentialVersion, credentialVersion));
		}

		return (
			getDb()
				.update(oauthAccounts)
				.set({
					cooldownUntil: sql`max(coalesce(${oauthAccounts.cooldownUntil}, 0), ${until})`,
					cooldownReason: sql`CASE WHEN ${extends_} THEN ${reason} ELSE ${oauthAccounts.cooldownReason} END`,
					cooldownEstimated: sql`CASE WHEN ${extends_} THEN ${Number(estimated)} ELSE ${oauthAccounts.cooldownEstimated} END`,
					updatedAt: Date.now()
				})
				.where(and(...conditions))
				.run().changes === 1
		);
	}

	/**
	 * Clears a cooldown early (an upgrade or fresh usage data proved the account usable, or a manual
	 * override). With `credentialVersion`, a check made with an older credential generation is ignored.
	 */
	static clearCooldown(id: string, credentialVersion?: number, provider?: SubscriptionProvider): boolean {
		const conditions = [eq(oauthAccounts.id, id)];

		if (provider !== undefined) {
			conditions.push(eq(oauthAccounts.provider, provider));
		}

		if (credentialVersion !== undefined) {
			conditions.push(eq(oauthAccounts.credentialVersion, credentialVersion));
		}

		return (
			getDb()
				.update(oauthAccounts)
				.set({ cooldownUntil: null, cooldownReason: null, cooldownEstimated: false, updatedAt: Date.now() })
				.where(and(...conditions))
				.run().changes === 1
		);
	}

	/** Persists the last detected subscription tier (used to detect upgrades across restarts). */
	static setPlanType(id: string, planType: string): void {
		getDb().update(oauthAccounts).set({ planType }).where(eq(oauthAccounts.id, id)).run();
	}

	/**
	 * Marks the account as needing sign-in, CAS-guarded on the credential generation that failed so
	 * a newer login or refresh is never overwritten. True only on the transition, which is logged.
	 */
	static markNeedsLogin(id: string, credentialVersion: number, cause: NeedsLoginCause): boolean {
		const changed = getDb()
			.update(oauthAccounts)
			.set({ needsLogin: true, updatedAt: Date.now() })
			.where(
				and(eq(oauthAccounts.id, id), eq(oauthAccounts.credentialVersion, credentialVersion), eq(oauthAccounts.needsLogin, false))
			)
			.returning({ provider: oauthAccounts.provider })
			.all();
		if (changed.length === 0) return false;
		logger.event('account_needs_login', { provider: changed[0].provider, accountId: id, cause });

		return true;
	}

	static updateCredentials(id: string, expectedVersion: number, credentials: AccountCredentials): OAuthAccountRow | undefined {
		return getDb().transaction(() => {
			const { accessToken, refreshToken, expiresAt } = credentials;
			const changed = getDb()
				.update(oauthAccounts)
				.set({
					accessToken,
					refreshToken,
					expiresAt,
					credentialVersion: expectedVersion + 1,
					needsLogin: false,
					updatedAt: Date.now()
				})
				.where(and(eq(oauthAccounts.id, id), eq(oauthAccounts.credentialVersion, expectedVersion)))
				.run().changes;

			if (!changed) {
				return undefined;
			}

			return this.get(id);
		});
	}

	private static sameIdentity(row: OAuthAccountRow, identity: AccountIdentity): boolean {
		if (row.providerAccountId !== (identity.providerAccountId ?? null)) {
			return false;
		}

		if (row.providerUserId) {
			return row.providerUserId === identity.providerUserId;
		}

		// Legacy rows have no provider user ID, so a saved email is the only identity to compare.
		return !!row.email && row.email === identity.email;
	}

	/**
	 * Legacy single-credential write path (`ProviderSettings.upsertOAuth`). Updates the active
	 * account's credentials, or inserts an unverified account (no provider user ID, like migrated
	 * legacy rows) and activates it when none is active. Never fabricates a provider identity.
	 */
	static upsertActiveCredentials(
		provider: SubscriptionProvider,
		credentials: AccountCredentials,
		metadata: AccountMetadata = {}
	): OAuthAccountRow {
		return getDb().transaction(() => {
			const now = Date.now();
			const active = this.active(provider);

			if (active) {
				const { accessToken, refreshToken, expiresAt } = credentials;
				getDb()
					.update(oauthAccounts)
					.set({
						accessToken,
						refreshToken,
						expiresAt,
						email: metadata.email ?? active.email,
						providerAccountId: metadata.providerAccountId ?? active.providerAccountId,
						credentialVersion: active.credentialVersion + 1,
						needsLogin: false,
						updatedAt: now
					})
					.where(eq(oauthAccounts.id, active.id))
					.run();

				return this.get(active.id)!;
			}

			const current = this.list(provider);
			const id = randomUUID();
			getDb()
				.insert(oauthAccounts)
				.values({
					id,
					provider,
					label: metadata.email ?? this.defaultLabel(provider, current.length),
					email: metadata.email ?? null,
					providerAccountId: metadata.providerAccountId ?? null,
					accessToken: credentials.accessToken,
					refreshToken: credentials.refreshToken,
					expiresAt: credentials.expiresAt,
					createdAt: Math.max(now, ...current.map((row) => row.createdAt + 1)),
					updatedAt: now
				})
				.run();
			this.select(provider, id, undefined, 'first_account');

			return this.get(id)!;
		});
	}

	/**
	 * Saves a completed login. `snapshot` is the account list captured at login start:
	 * - an account present in the snapshot but deleted since is never recreated;
	 * - the same verified identity updates its existing row (credential version bumps, so any
	 *   in-flight refresh for the older generation is discarded by its CAS) and clears its cooldown;
	 * - `reconnectId` must resolve to the same verified identity. Legacy rows migrated without
	 *   any identity (no provider user ID and no email) are adopted on explicit reconnect only.
	 * Login tokens are always newer than anything refreshed during the login window, so a credential
	 * version change since login start does not reject the login.
	 */
	static saveLogin(
		provider: SubscriptionProvider,
		credentials: AccountCredentials,
		identity: AccountIdentity,
		snapshot: LoginAccountSnapshot,
		reconnectId?: string
	): OAuthAccountRow {
		return getDb().transaction(() => {
			if (!identity.providerUserId) {
				throw new Error('Provider did not return a verified user identity');
			}

			const workspace = identity.providerAccountId ?? null;
			const current = this.list(provider);
			let target: OAuthAccountRow | undefined;

			if (reconnectId) {
				const intended = snapshot.find((row) => row.id === reconnectId);

				if (!intended) {
					throw new Error('Account not found');
				}

				const anonymousLegacy = !intended.providerUserId && !intended.email;

				if (!anonymousLegacy && !this.sameIdentity(intended, identity)) {
					throw new Error('Signed-in identity does not match the account being reconnected');
				}

				target = current.find((row) => row.id === reconnectId);

				if (!target) {
					throw new Error('Account was removed during login');
				}

				const duplicate = current.find((row) => row.id !== reconnectId && this.sameIdentity(row, identity));

				if (duplicate) {
					throw new Error('Signed-in identity is already saved as another account');
				}
			} else {
				target = current.find((row) => this.sameIdentity(row, identity));

				if (!target && snapshot.some((row) => this.sameIdentity(row, identity))) {
					throw new Error('Account was removed during login');
				}
			}

			const now = Date.now();
			const { accessToken, refreshToken, expiresAt } = credentials;

			if (target) {
				getDb()
					.update(oauthAccounts)
					.set({
						accessToken,
						refreshToken,
						expiresAt,
						providerUserId: identity.providerUserId,
						providerAccountId: workspace,
						email: identity.email ?? target.email,
						credentialVersion: target.credentialVersion + 1,
						needsLogin: false,
						cooldownUntil: null,
						cooldownReason: null,
						cooldownEstimated: false,
						updatedAt: now
					})
					.where(eq(oauthAccounts.id, target.id))
					.run();

				return this.get(target.id)!;
			}

			const id = randomUUID();
			// createdAt is the stable saved order; keep it strictly increasing so ties never fall back to random IDs.
			const createdAt = Math.max(now, ...current.map((row) => row.createdAt + 1));
			getDb()
				.insert(oauthAccounts)
				.values({
					id,
					provider,
					label: identity.email ?? this.defaultLabel(provider, current.length),
					email: identity.email ?? null,
					providerUserId: identity.providerUserId,
					providerAccountId: workspace,
					accessToken,
					refreshToken,
					expiresAt,
					createdAt,
					updatedAt: now
				})
				.run();

			// The first account (or the first one saved while nothing is active) becomes active.
			if (!this.policy(provider).activeAccountId) {
				this.select(provider, id, undefined, 'first_account');
			}

			return this.get(id)!;
		});
	}
}
