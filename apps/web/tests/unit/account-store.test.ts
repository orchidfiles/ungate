import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccountStore } from '../../src/features/auth/account-store.svelte';
import type { AccountListResponse } from '@ungate/shared/frontend';

const accountList = vi.fn();
const accountUsageRefresh = vi.fn();
const accountSelect = vi.fn();
const accountLoginStart = vi.fn();
const accountLoginComplete = vi.fn();

vi.mock('$shared/api', () => ({
	Api: { accountList, accountUsageRefresh, accountSelect, accountLoginStart, accountLoginComplete, errorMessage: String }
}));
vi.mock('$shared/vscode', () => ({ postExtensionMessage: vi.fn() }));

const listOf = (label: string): AccountListResponse =>
	({ accounts: [{ id: 'a', label, active: true }], policy: { revision: 1 } }) as unknown as AccountListResponse;

let store: AccountStore;
let detach: (() => void) | undefined;

beforeEach(async () => {
	vi.useFakeTimers();
	vi.stubGlobal('window', new EventTarget());
	vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
	accountList.mockResolvedValue(listOf('initial'));
	const module = await import('../../src/features/auth/account-store.svelte');
	store = new module.AccountStore('claude');
});

afterEach(() => {
	detach?.();
	detach = undefined;
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('AccountStore usage refresh', () => {
	it('shows and keeps polling the account list while the provider usage request is pending', async () => {
		accountUsageRefresh.mockReturnValue(new Promise(() => {}));
		detach = store.attach();
		await vi.advanceTimersByTimeAsync(0);

		expect(store.usageBusy).toBe(true);
		expect(store.loaded).toBe(true);
		expect(store.accounts[0].label).toBe('initial');

		accountList.mockResolvedValue(listOf('polled'));
		await vi.advanceTimersByTimeAsync(5000);
		expect(store.accounts[0].label).toBe('polled');
	});

	it('reloads the list once usage arrives', async () => {
		let finish: (value: AccountListResponse) => void = () => {};
		accountUsageRefresh.mockReturnValue(new Promise<AccountListResponse>((resolve) => (finish = resolve)));
		detach = store.attach();
		await vi.advanceTimersByTimeAsync(0);

		accountList.mockResolvedValue(listOf('with usage'));
		finish(listOf('with usage'));
		await vi.advanceTimersByTimeAsync(0);

		expect(store.usageBusy).toBe(false);
		expect(store.accounts[0].label).toBe('with usage');
	});

	it('keeps the result of an account change when usage arrives during it', async () => {
		let finishUsage: (value: AccountListResponse) => void = () => {};
		let finishSelect: (value: AccountListResponse) => void = () => {};
		accountUsageRefresh.mockReturnValue(new Promise<AccountListResponse>((resolve) => (finishUsage = resolve)));
		accountSelect.mockReturnValue(new Promise<AccountListResponse>((resolve) => (finishSelect = resolve)));
		detach = store.attach();
		await vi.advanceTimersByTimeAsync(0);

		const selecting = store.select(store.accounts[0]);
		finishUsage(listOf('usage'));
		await vi.advanceTimersByTimeAsync(0);
		expect(store.usageBusy).toBe(false);

		finishSelect(listOf('selected'));
		await selecting;
		expect(store.accounts[0].label).toBe('selected');
	});

	it('fetches usage every 5 minutes while visible and attached', async () => {
		accountUsageRefresh.mockClear();
		accountUsageRefresh.mockResolvedValue(listOf('usage'));
		detach = store.attach();
		await vi.advanceTimersByTimeAsync(299_999);
		expect(accountUsageRefresh).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(1);
		expect(accountUsageRefresh).toHaveBeenCalledTimes(2);

		Object.assign(document, { visibilityState: 'hidden' });
		await vi.advanceTimersByTimeAsync(300_000);
		expect(accountUsageRefresh).toHaveBeenCalledTimes(2);

		Object.assign(document, { visibilityState: 'visible' });
		detach();
		await vi.advanceTimersByTimeAsync(600_000);
		expect(accountUsageRefresh).toHaveBeenCalledTimes(2);
	});

	it('fetches usage when the tab becomes visible', async () => {
		accountUsageRefresh.mockClear();
		accountUsageRefresh.mockResolvedValue(listOf('usage'));
		detach = store.attach();
		await vi.advanceTimersByTimeAsync(0);

		Object.assign(document, { visibilityState: 'hidden' });
		document.dispatchEvent(new Event('visibilitychange'));
		expect(accountUsageRefresh).toHaveBeenCalledTimes(1);

		Object.assign(document, { visibilityState: 'visible' });
		document.dispatchEvent(new Event('visibilitychange'));
		expect(accountUsageRefresh).toHaveBeenCalledTimes(2);
	});

	it('does not repeat a background usage request that is still pending', async () => {
		accountUsageRefresh.mockClear();
		accountUsageRefresh.mockReturnValue(new Promise(() => {}));
		detach = store.attach();
		await vi.advanceTimersByTimeAsync(0);

		document.dispatchEvent(new Event('visibilitychange'));
		window.dispatchEvent(new Event('focus'));
		await vi.advanceTimersByTimeAsync(0);

		expect(accountUsageRefresh).toHaveBeenCalledTimes(1);
	});

	it('reports a failed usage request and stops showing it as busy', async () => {
		accountUsageRefresh.mockRejectedValue(new Error('down'));

		await store.refreshUsage();

		expect(store.loadError).toBe('Cannot refresh usage: Error: down');
		expect(store.usageBusy).toBe(false);
	});

	it('fetches usage for a newly saved account even while a background refresh is pending', async () => {
		accountUsageRefresh.mockReturnValue(new Promise(() => {}));
		accountLoginStart.mockResolvedValue({ sessionId: 's', authUrl: 'https://example.com' });
		accountLoginComplete.mockResolvedValue({ ok: true, accountId: 'a' });
		detach = store.attach();
		await store.startLogin();
		await store.completeWithCode('code#s');

		expect(accountUsageRefresh).toHaveBeenLastCalledWith('claude', { accountId: 'a', force: true });
	});
});
