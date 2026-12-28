import { Api } from '$shared/api';
import { postExtensionMessage } from '$shared/vscode';

import type { AppSettings, ExtensionToWebview } from '@ungate/shared/frontend';

/** Above the longest restart: the extension gives open streams 10 s and the exit 6 s, then the API starts. */
const RESTART_TIMEOUT_MS = 30_000;

interface SettingsStore {
	readonly settings: AppSettings | null;
	readonly loading: boolean;
	readonly saving: boolean;
	readonly saved: boolean;
	readonly restarting: boolean;
	readonly error: string | null;
	readonly statusMessage: string | null;
	load(): Promise<void>;
	save(update: Partial<AppSettings>): Promise<void>;
	saveAndRestart(update: Partial<AppSettings>): Promise<void>;
	resetStatus(): void;
	completeRestart(): void;
}

let settings = $state<AppSettings | null>(null);
let loading = $state(false);
let error = $state<string | null>(null);
let saving = $state(false);
let saved = $state(false);
let restarting = $state(false);
let statusMessage = $state<string | null>(null);
let savedTimer: ReturnType<typeof setTimeout> | null = null;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
/** The old API is reported as running until it stops, so `running` counts only after another status. */
let wentDown = false;

function handleMessage(event: MessageEvent): void {
	const message = event.data as ExtensionToWebview;

	if (!restarting || message.type !== 'api-status') {
		return;
	}

	if (message.status === 'error') {
		endRestart('Server failed to restart. Check the API logs.');
	} else if (message.status !== 'running') {
		wentDown = true;
	} else if (wentDown) {
		completeRestart();
	}
}

window.addEventListener('message', handleMessage);

function extractError(e: unknown): string {
	if (e instanceof Error) {
		return e.message;
	}

	return String(e);
}

async function load(): Promise<void> {
	loading = true;
	error = null;

	try {
		settings = await Api.fetchSettings();
	} catch (e) {
		error = extractError(e);
	}

	loading = false;
}

async function save(update: Partial<AppSettings>): Promise<void> {
	saving = true;
	error = null;
	statusMessage = null;
	saved = false;

	try {
		await Api.updateSettings(update);
		settings = { ...settings!, ...update };
		saved = true;

		if (savedTimer) clearTimeout(savedTimer);
		savedTimer = setTimeout(() => {
			saved = false;
			if (!restarting) {
				statusMessage = null;
			}
		}, 2000);
	} catch (e) {
		error = extractError(e);
		statusMessage = 'Failed to save settings';
	}

	saving = false;
}

async function saveAndRestart(update: Partial<AppSettings>): Promise<void> {
	await save(update);

	if (error) {
		return;
	}

	restarting = true;
	wentDown = false;
	statusMessage = 'Restarting server...';
	postExtensionMessage({ type: 'restart-server' });

	if (restartTimer) {
		clearTimeout(restartTimer);
	}

	restartTimer = setTimeout(() => {
		endRestart('The server has not confirmed the restart. Check the API logs.');
	}, RESTART_TIMEOUT_MS);
}

function resetStatus(): void {
	statusMessage = null;
	error = null;
}

function endRestart(message: string): void {
	if (restartTimer) {
		clearTimeout(restartTimer);
		restartTimer = null;
	}

	restarting = false;
	statusMessage = message;
}

function completeRestart(): void {
	endRestart('Server restarted');
}

export function getSettingsStore(): SettingsStore {
	const store: SettingsStore = {
		get settings() {
			return settings;
		},
		get loading() {
			return loading;
		},
		get saving() {
			return saving;
		},
		get saved() {
			return saved;
		},
		get restarting() {
			return restarting;
		},
		get error() {
			return error;
		},
		get statusMessage() {
			return statusMessage;
		},
		load,
		save,
		saveAndRestart,
		resetStatus,
		completeRestart
	};

	return store;
}
