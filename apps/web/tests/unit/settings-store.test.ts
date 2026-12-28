import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { getSettingsStore } from '../../src/features/settings/settings-store.svelte';
import type { ApiStatus } from '@ungate/shared/frontend';

const updateSettings = vi.fn();
const postExtensionMessage = vi.fn();

vi.mock('$shared/api', () => ({ Api: { updateSettings, fetchSettings: vi.fn() } }));
vi.mock('$shared/vscode', () => ({ postExtensionMessage }));

let store: ReturnType<typeof getSettingsStore>;

function report(status: ApiStatus): void {
	window.dispatchEvent(new MessageEvent('message', { data: { type: 'api-status', status } }));
}

beforeEach(async () => {
	vi.resetModules();
	vi.useFakeTimers();
	vi.stubGlobal('window', new EventTarget());
	updateSettings.mockResolvedValue(undefined);
	const module = await import('../../src/features/settings/settings-store.svelte');
	store = module.getSettingsStore();
	await store.saveAndRestart({});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('settings store restart', () => {
	it('keeps restarting until the API has gone down and is running again', async () => {
		expect(postExtensionMessage).toHaveBeenCalledWith({ type: 'restart-server' });
		await vi.advanceTimersByTimeAsync(3_000);
		// The old API is still reported as running until the restart begins.
		report('running');
		expect(store.restarting).toBe(true);

		report('stopped');
		report('starting');
		expect(store.restarting).toBe(true);
		expect(store.statusMessage).toBe('Restarting server...');

		report('running');
		expect(store.restarting).toBe(false);
		expect(store.statusMessage).toBe('Server restarted');

		await vi.advanceTimersByTimeAsync(60_000);
		expect(store.statusMessage).toBe('Server restarted');
	});

	it('says so when the API fails to start', () => {
		report('stopped');
		report('error');

		expect(store.restarting).toBe(false);
		expect(store.statusMessage).toBe('Server failed to restart. Check the API logs.');
	});

	it('does not blame a finished restart for a later API failure', () => {
		report('stopped');
		report('running');
		report('error');

		expect(store.statusMessage).toBe('Server restarted');
	});

	it('stops waiting when no status arrives', async () => {
		await vi.advanceTimersByTimeAsync(30_000);

		expect(store.restarting).toBe(false);
		expect(store.statusMessage).toBe('The server has not confirmed the restart. Check the API logs.');
	});
});
