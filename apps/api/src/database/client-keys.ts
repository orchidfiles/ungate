import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import { and, asc, eq, isNull, sql } from 'drizzle-orm';

import { CLIENT_KINDS, type ClientKeyView, type ClientUsage } from '@ungate/shared';

import { ClientKeyError } from './client-key-error';
import { clientKeys, requests } from './schema';

import { getDb } from './index';

/** Id of the one `settings` client, whose key is `app_settings.apiKey` (seeded by `_0018`). */
export const SETTINGS_CLIENT_ID = 'cursor';

const KEY_PREFIX = 'ug_';

/** Who presented a key on a model route. */
export type ClientResolution =
	| { kind: 'client'; clientId: string }
	/** No key exists at all, so the model routes are open; requests carry no client. */
	| { kind: 'open' }
	| { kind: 'refused' };

type ClientKeyRow = typeof clientKeys.$inferSelect;

export class ClientKeys {
	static list(): ClientKeyView[] {
		const rows = getDb().select().from(clientKeys).orderBy(asc(clientKeys.createdAt), asc(clientKeys.id)).all();

		return rows.map((row) => this.view(row));
	}

	/** Mints a key for a new client. The returned key is the only copy; only its hash is stored. */
	static create(label: string): { client: ClientKeyView; key: string } {
		const key = `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
		const row: ClientKeyRow = {
			id: randomUUID(),
			kind: 'minted',
			label,
			keyHash: this.hashKey(key),
			createdAt: Date.now(),
			revokedAt: null
		};

		getDb().insert(clientKeys).values(row).run();

		return { client: this.view(row), key };
	}

	static rename(id: string, label: string): ClientKeyView {
		const row = getDb().update(clientKeys).set({ label }).where(eq(clientKeys.id, id)).returning().get();

		if (!row) {
			throw this.notFound(id);
		}

		return this.view(row);
	}

	/** Revoked keys are refused at once; the row stays so past requests keep their label. */
	static revoke(id: string): ClientKeyView {
		const db = getDb();
		const row = db.select().from(clientKeys).where(eq(clientKeys.id, id)).get();

		if (!row) {
			throw this.notFound(id);
		}

		// The settings client's key lives in Settings; it is rotated there, not revoked here.
		if (row.kind === 'settings') {
			throw new ClientKeyError('settings_client', 'The settings client is managed from Settings and cannot be revoked');
		}

		if (row.revokedAt !== null) {
			return this.view(row);
		}

		return this.view(db.update(clientKeys).set({ revokedAt: Date.now() }).where(eq(clientKeys.id, id)).returning().get());
	}

	/**
	 * The single rule for model-route access. `settingsKey` is the running config's `apiKey`.
	 * Open only when there is no settings key and no key was ever minted, which keeps an install
	 * that never set a key working as before. Revoked keys still count: revoking the last one
	 * must close the routes, not open them.
	 */
	static resolve(presented: string | undefined, settingsKey: string | undefined): ClientResolution {
		if (presented !== undefined && presented !== '') {
			if (settingsKey && this.isSameKey(presented, settingsKey)) {
				return { kind: 'client', clientId: SETTINGS_CLIENT_ID };
			}

			const minted = getDb()
				.select({ id: clientKeys.id })
				.from(clientKeys)
				.where(and(eq(clientKeys.keyHash, this.hashKey(presented)), eq(clientKeys.kind, 'minted'), isNull(clientKeys.revokedAt)))
				.get();

			if (minted) {
				return { kind: 'client', clientId: minted.id };
			}
		}

		if (settingsKey || this.everMinted()) {
			return { kind: 'refused' };
		}

		return { kind: 'open' };
	}

	private static hashKey(key: string): string {
		return createHash('sha256').update(key).digest('hex');
	}

	private static isSameKey(presented: string, expected: string): boolean {
		const a = Buffer.from(presented);
		const b = Buffer.from(expected);

		return a.length === b.length && timingSafeEqual(a, b);
	}

	private static notFound(id: string): ClientKeyError {
		return new ClientKeyError('client_not_found', `Client "${id}" not found`);
	}

	private static view(row: ClientKeyRow): ClientKeyView {
		const kind = CLIENT_KINDS.find((known) => known === row.kind);

		if (!kind) {
			throw new Error(`client_keys row "${row.id}" has unknown kind "${row.kind}"`);
		}

		return { id: row.id, kind, label: row.label, createdAt: row.createdAt, revokedAt: row.revokedAt };
	}

	private static everMinted(): boolean {
		return (
			getDb().select({ id: clientKeys.id }).from(clientKeys).where(eq(clientKeys.kind, 'minted')).limit(1).get() !== undefined
		);
	}

	/** Requests and tokens per client in `[since, until]`, busiest first. */
	static usage(since: number, until: number): ClientUsage[] {
		return getDb()
			.select({
				clientId: requests.clientId,
				label: clientKeys.label,
				requests: sql<number>`COUNT(*)`,
				inputTokens: sql<number>`COALESCE(SUM(${requests.inputTokens}), 0)`,
				outputTokens: sql<number>`COALESCE(SUM(${requests.outputTokens}), 0)`,
				cacheReadTokens: sql<number>`COALESCE(SUM(${requests.cacheReadTokens}), 0)`,
				errors: sql<number>`SUM(CASE WHEN ${requests.source} = 'error' THEN 1 ELSE 0 END)`,
				lastRequestAt: sql<number | null>`MAX(${requests.timestamp})`
			})
			.from(requests)
			.leftJoin(clientKeys, eq(clientKeys.id, requests.clientId))
			.where(sql`${requests.timestamp} >= ${since} AND ${requests.timestamp} <= ${until}`)
			.groupBy(requests.clientId)
			.orderBy(sql`COUNT(*) DESC`)
			.all();
	}
}
