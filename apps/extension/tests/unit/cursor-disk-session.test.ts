import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { CursorBridge } from '../../src/cursor/cursor-bridge';
import { CursorDiskSession } from '../../src/cursor/cursor-disk-session';
import { CursorSession } from '../../src/cursor/cursor-session';
import { CursorSessionCodec } from '../../src/cursor/cursor-session-codec';

/** Cursor 3.29.9 `Gpe` checksum, transcribed verbatim from extensionHostProcess.js. */
function referenceChecksum(machineId: string, macMachineId: string | undefined, nowMs: number): string {
	const P = Math.floor(nowMs / 1e6);
	const D = new Uint8Array([(P >> 40) & 255, (P >> 32) & 255, (P >> 24) & 255, (P >> 16) & 255, (P >> 8) & 255, P & 255]);
	let t = 165;
	for (let r = 0; r < D.length; r++) {
		D[r] = (D[r] ^ t) + (r % 256);
		t = D[r];
	}
	const B = Buffer.from(D).toString('base64url');

	return macMachineId === undefined ? `${B}${machineId}` : `${B}${machineId}/${macMachineId}`;
}

function jwt(expSeconds: number): string {
	const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

	return `${part({ alg: 'HS256' })}.${part({ exp: expSeconds })}.sig`;
}

const NOW = 1_794_300_000_000;
const STORAGE = JSON.stringify({ 'telemetry.machineId': 'mid', 'telemetry.macMachineId': 'mac' });

function disk(items: Record<string, string>, storage = STORAGE, decryptToken?: (value: string) => Promise<string | null>) {
	const readItem = vi.fn((_db: string, key: string) => Promise.resolve(items[key] ?? null));
	const session = new CursorDiskSession({
		stateDbPath: '/db',
		storageJsonPath: '/storage.json',
		cursorVersion: '3.29.9',
		readItem,
		decryptToken,
		now: () => NOW,
		readFile: () => storage
	});

	return { session, readItem };
}

describe('CursorSessionCodec.getChecksum', () => {
	it('matches Cursor byte for byte, including the shift-count wraparound', () => {
		for (const now of [0, NOW, 1_700_000_000_000, 2 ** 45]) {
			expect(CursorSessionCodec.getChecksum('mid', 'mac', now)).toBe(referenceChecksum('mid', 'mac', now));
			expect(CursorSessionCodec.getChecksum('mid', undefined, now)).toBe(referenceChecksum('mid', undefined, now));
		}
	});
});

describe('CursorSessionCodec.getTokenExpiryMs', () => {
	it('reads exp and tolerates garbage', () => {
		expect(CursorSessionCodec.getTokenExpiryMs(jwt(100))).toBe(100_000);
		expect(CursorSessionCodec.getTokenExpiryMs('nope')).toBeNull();
		expect(CursorSessionCodec.getTokenExpiryMs('a.!!!.c')).toBeNull();
	});
});

describe('CursorDiskSession', () => {
	it('uses decrypted tokens in memory and clears them on sign-out', async () => {
		const token = jwt(NOW / 1000 + 3600);
		const items: Record<string, string> = { 'cursorAuth/accessToken': 'cursor-safe-storage:v1:encrypted' };
		const decryptToken = vi.fn(() => Promise.resolve(token));
		const { session } = disk(items, STORAGE, decryptToken);
		await session.refresh();
		expect(session.current()?.token).toBe(token);
		expect(session.tokenEncrypted()).toBe(false);
		delete items['cursorAuth/accessToken'];
		await session.refresh(true);
		expect(session.current()).toBeNull();
		expect(decryptToken).toHaveBeenCalledOnce();
	});

	it('throttles unavailable keyring reads, deduplicates loads, and permits forced recovery', async () => {
		const token = jwt(NOW / 1000 + 3600);
		const decryptToken = vi.fn<() => Promise<string | null>>().mockResolvedValue(null);
		const { session } = disk({ 'cursorAuth/accessToken': 'cursor-safe-storage:v1:encrypted' }, STORAGE, decryptToken);
		await Promise.all([session.refresh(), session.refresh()]);
		await session.refresh();
		expect(decryptToken).toHaveBeenCalledOnce();
		expect(session.tokenEncrypted()).toBe(true);
		decryptToken.mockResolvedValue(token);
		await session.refresh(true);
		expect(session.current()?.token).toBe(token);
		expect(session.tokenEncrypted()).toBe(false);
	});

	it('decrypts an unchanged stored token once and a rotated one again', async () => {
		const items: Record<string, string> = { 'cursorAuth/accessToken': 'cursor-safe-storage:v1:first' };
		const tokens: Record<string, string> = {
			'cursor-safe-storage:v1:first': jwt(NOW / 1000 + 3600),
			'cursor-safe-storage:v1:second': jwt(NOW / 1000 + 7200)
		};
		const decryptToken = vi.fn((value: string) => Promise.resolve(tokens[value]));
		const { session } = disk(items, STORAGE, decryptToken);
		await session.refresh();
		await session.refresh(true);
		expect(decryptToken).toHaveBeenCalledTimes(1);
		expect(session.current()?.token).toBe(tokens['cursor-safe-storage:v1:first']);

		items['cursorAuth/accessToken'] = 'cursor-safe-storage:v1:second';
		await session.refresh(true);
		expect(decryptToken).toHaveBeenCalledTimes(2);
		expect(session.current()?.token).toBe(tokens['cursor-safe-storage:v1:second']);
	});

	it('forgets the decrypted token on sign-out', async () => {
		const items: Record<string, string> = { 'cursorAuth/accessToken': 'cursor-safe-storage:v1:first' };
		const decryptToken = vi.fn(() => Promise.resolve(jwt(NOW / 1000 + 3600)));
		const { session } = disk(items, STORAGE, decryptToken);
		await session.refresh();
		delete items['cursorAuth/accessToken'];
		await session.refresh(true);
		items['cursorAuth/accessToken'] = 'cursor-safe-storage:v1:first';
		await session.refresh(true);
		expect(decryptToken).toHaveBeenCalledTimes(2);
	});

	it('forgets a decrypted session at once and decrypts it again on the next read', async () => {
		const token = jwt(NOW / 1000 + 3600);
		const decryptToken = vi.fn(() => Promise.resolve(token));
		const { session } = disk({ 'cursorAuth/accessToken': 'cursor-safe-storage:v1:first' }, STORAGE, decryptToken);
		await session.refresh();
		expect(session.current()?.token).toBe(token);

		session.forget();
		expect(session.current()).toBeNull();

		await session.refresh();
		expect(session.current()?.token).toBe(token);
		expect(decryptToken).toHaveBeenCalledTimes(2);
	});

	it('ignores a load that was still running when the session was forgotten', async () => {
		const token = jwt(NOW / 1000 + 3600);
		let finishFirst: (value: string | null) => void = () => {};
		const decryptToken = vi
			.fn<() => Promise<string | null>>()
			.mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
			.mockResolvedValue(token);
		const { session } = disk({ 'cursorAuth/accessToken': 'cursor-safe-storage:v1:first' }, STORAGE, decryptToken);
		const stale = session.refresh();
		await vi.waitFor(() => expect(decryptToken).toHaveBeenCalledTimes(1));

		session.forget();
		await session.refresh();
		finishFirst(null);
		await stale;
		expect(session.current()?.token).toBe(token);
		expect(session.tokenEncrypted()).toBe(false);
	});

	it('joins the newer load after a forgotten one finishes first', async () => {
		const token = jwt(NOW / 1000 + 3600);
		const finish: ((value: string | null) => void)[] = [];
		const decryptToken = vi.fn(() => new Promise<string | null>((resolve) => finish.push(resolve)));
		const { session } = disk({ 'cursorAuth/accessToken': 'cursor-safe-storage:v1:first' }, STORAGE, decryptToken);
		const stale = session.refresh();
		await vi.waitFor(() => expect(finish).toHaveLength(1));
		session.forget();
		const newer = session.refresh();
		await vi.waitFor(() => expect(finish).toHaveLength(2));

		finish[0](null);
		await stale;
		const joined = session.refresh();
		await new Promise((resolve) => setImmediate(resolve));
		expect(decryptToken).toHaveBeenCalledTimes(2);

		finish[1](token);
		await Promise.all([newer, joined]);
		expect(session.current()?.token).toBe(token);
	});

	it('treats a decrypted but expired token as signed out, not as locked', async () => {
		const { session } = disk({ 'cursorAuth/accessToken': 'cursor-safe-storage:v1:old' }, STORAGE, () =>
			Promise.resolve(jwt(NOW / 1000 - 10))
		);
		await session.refresh();
		expect(session.current()).toBeNull();
		expect(session.tokenEncrypted()).toBe(false);
	});

	it('keeps the encrypted status when the decryptor rejects', async () => {
		const { session } = disk({ 'cursorAuth/accessToken': 'cursor-safe-storage:v1:encrypted' }, STORAGE, () =>
			Promise.reject(new Error('keyring'))
		);
		await session.refresh();
		expect(session.current()).toBeNull();
		expect(session.tokenEncrypted()).toBe(true);
	});

	it('loads a snapshot and builds IDE-shaped headers', async () => {
		const token = jwt(NOW / 1000 + 3600);
		const { session } = disk({
			'cursorAuth/accessToken': token,
			'cursorAuth/stripeMembershipType': 'unified_ultra',
			'cursorAuth/storedServerBackendUrl': 'https://api2.cursor.sh',
			'cursorai/donotchange/privacyMode': 'true'
		});
		await session.refresh();
		const snap = session.current();
		expect(snap).toMatchObject({ token, membershipType: 'unified_ultra', privacyMode: true, machineId: 'mid' });

		const headers = session.headers(snap!, 'req-1');
		expect(headers).toMatchObject({
			'x-cursor-checksum': referenceChecksum('mid', 'mac', NOW),
			'x-cursor-client-version': '3.29.9',
			'x-ghost-mode': 'true',
			'x-request-id': 'req-1'
		});
		expect(headers.authorization).toBeUndefined();
	});

	it('treats an expired token or missing machine id as signed out', async () => {
		const expired = disk({ 'cursorAuth/accessToken': jwt(NOW / 1000 - 10) });
		await expired.session.refresh();
		expect(expired.session.current()).toBeNull();

		const noIds = disk({ 'cursorAuth/accessToken': jwt(NOW / 1000 + 3600) }, '{}');
		await noIds.session.refresh();
		expect(noIds.session.current()).toBeNull();
	});

	it('throttles reads unless forced', async () => {
		const { session, readItem } = disk({ 'cursorAuth/accessToken': jwt(NOW / 1000 + 3600) });
		await session.refresh();
		await session.refresh();
		expect(readItem).toHaveBeenCalledTimes(4);
		await session.refresh(true);
		expect(readItem).toHaveBeenCalledTimes(8);
	});
});

describe('CursorSession with a blocked vscode.cursor API', () => {
	const blocked = () => {
		throw new Error("Extension 'orchidfiles.ungate' CANNOT use API proposal: cursor.");
	};

	it('falls back to the disk session and stops calling the API after the first rejection', async () => {
		const token = jwt(NOW / 1000 + 3600);
		const getCursorAuthToken = vi.fn(blocked);
		const { session: diskSession } = disk({
			'cursorAuth/accessToken': token,
			'cursorAuth/stripeMembershipType': 'unified_ultra'
		});
		const session = new CursorSession(
			{ getCursorAuthToken, getAllRequestHeadersExceptAccessToken: blocked, membershipType: blocked },
			diskSession
		);

		const signedIn = await session.ensureSignedIn();
		expect(signedIn).toBe(true);
		expect(session.hasApi()).toBe(true);
		expect(session.membershipType()).toBe('unified_ultra');
		const creds = session.credentials('req-2');
		expect(creds?.headers.authorization).toBe(`Bearer ${token}`);
		expect(creds?.headers['x-cursor-checksum']).toBeDefined();
		expect(creds?.backendUrl).toBe('https://api2.cursor.sh');
		expect(getCursorAuthToken).toHaveBeenCalledTimes(1);
	});

	it('never sends a safeStorage-encrypted token as a bearer and reports why', async () => {
		const { session: diskSession } = disk({
			'cursorAuth/accessToken': 'cursor-safe-storage:djEwAAAA',
			'cursorAuth/stripeMembershipType': 'unified_ultra'
		});
		const session = new CursorSession(
			{ getCursorAuthToken: blocked, getAllRequestHeadersExceptAccessToken: blocked },
			diskSession
		);
		const signedIn = await session.ensureSignedIn();
		expect(signedIn).toBe(false);
		expect(diskSession.current()).toBeNull();
		expect(session.credentials()).toBeNull();
		expect(session.tokenEncrypted()).toBe(true);

		const bridge = new CursorBridge({ session, isEnabled: () => true });
		bridge.attach(Object.assign(new EventEmitter(), { send: () => true, connected: true }) as never);
		expect(bridge.status()).toMatchObject({ connected: false, reason: 'token_encrypted' });
	});

	it.each([
		{ token: 'cursor-safe-storage:djEwAAAA', enabled: true, reason: 'token_encrypted', kind: 'token_encrypted' },
		{ token: '', enabled: true, reason: 'not_signed_in', kind: 'auth' },
		{ token: 'cursor-safe-storage:djEwAAAA', enabled: false, reason: 'disabled', kind: 'disabled' }
	])('fails model discovery locally for $reason without transport or credentials', async ({ token, enabled, reason, kind }) => {
		const { session: diskSession, readItem } = disk({ 'cursorAuth/accessToken': token });
		const session = new CursorSession(
			{ getCursorAuthToken: blocked, getAllRequestHeadersExceptAccessToken: blocked },
			diskSession
		);
		const credentials = vi.spyOn(session, 'credentials');
		const connect = vi.fn();
		const send = vi.fn(() => true);
		const bridge = new CursorBridge({ session, isEnabled: () => enabled, connect, retryDelaysMs: [0, 0] });
		bridge.attach(Object.assign(new EventEmitter(), { send, connected: true }) as never);
		bridge.handle({ channel: 'ungate.cursor-bridge', kind: 'listModels', id: 'discovery' });
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
		expect(send).toHaveBeenCalledWith(
			expect.objectContaining({ kind: 'models', models: [], error: expect.objectContaining({ kind }) })
		);
		expect(bridge.status()).toMatchObject({ connected: false, reason });
		expect(connect).not.toHaveBeenCalled();
		expect(credentials).not.toHaveBeenCalled();
		expect(JSON.stringify(send.mock.calls)).not.toContain('cursor-safe-storage:');
		expect(readItem.mock.calls.length > 0).toBe(enabled);
	});

	it('retries the keyring as soon as the user reconnects the provider', async () => {
		const decryptToken = vi.fn<() => Promise<string | null>>().mockResolvedValue(null);
		const { session: diskSession } = disk({ 'cursorAuth/accessToken': 'cursor-safe-storage:v1:locked' }, STORAGE, decryptToken);
		const session = new CursorSession(
			{ getCursorAuthToken: blocked, getAllRequestHeadersExceptAccessToken: blocked },
			diskSession
		);
		const send = vi.fn(() => true);
		const bridge = new CursorBridge({ session, isEnabled: () => true });
		bridge.attach(Object.assign(new EventEmitter(), { send, connected: true }) as never);
		const requestStatus = async (id: string) => {
			bridge.handle({ channel: 'ungate.cursor-bridge', kind: 'status', id });
			await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ id })));
		};

		await requestStatus('locked');
		decryptToken.mockResolvedValue(jwt(NOW / 1000 + 3600));
		await requestStatus('throttled');
		expect(bridge.status()).toMatchObject({ reason: 'token_encrypted' });

		bridge.disconnectProvider();
		await requestStatus('reconnected');
		expect(bridge.status()).toMatchObject({ connected: true, reason: 'ok' });
		expect(decryptToken).toHaveBeenCalledTimes(2);
	});

	it('reports signed out when neither source has a token', async () => {
		const { session: diskSession } = disk({});
		const session = new CursorSession(
			{ getCursorAuthToken: blocked, getAllRequestHeadersExceptAccessToken: blocked },
			diskSession
		);
		const signedIn = await session.ensureSignedIn();
		expect(signedIn).toBe(false);
		expect(session.credentials()).toBeNull();
	});
});
