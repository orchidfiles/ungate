import { postExtensionMessage } from '$shared/vscode';

import type { ExtensionToWebview, LogEntry, LogSource } from '@ungate/shared/frontend';

const MAX_LOG_ENTRIES = 500;

interface LogsStore {
	readonly logs: Record<LogSource, LogEntry[]>;
	clear(source: LogSource): void;
	copy(source: LogSource): Promise<void>;
}

const logs = $state<Record<LogSource, LogEntry[]>>({ api: [], tunnel: [], proxy: [] });

function handleMessage(event: MessageEvent): void {
	const message = event.data as ExtensionToWebview;

	if (message.type === 'log') {
		logs[message.source] = trimLogEntries([...logs[message.source], message.entry]);
	}

	if (message.type === 'log-bulk') {
		logs[message.source] = trimLogEntries([...logs[message.source], ...message.entries]);
	}

	if (message.type === 'logs-cleared') {
		logs[message.source] = [];
	}
}

function trimLogEntries(entries: LogEntry[]): LogEntry[] {
	if (entries.length <= MAX_LOG_ENTRIES) {
		return entries;
	}

	return entries.slice(-MAX_LOG_ENTRIES);
}

window.addEventListener('message', handleMessage);

function clear(source: LogSource): void {
	logs[source] = [];
	postExtensionMessage({ type: 'clear-logs', source });
}

async function copy(source: LogSource): Promise<void> {
	await navigator.clipboard.writeText(formatLogs(logs[source]));
}

function formatLogs(entries: LogEntry[]): string {
	return entries.map((entry) => `${new Date(entry.timestamp).toISOString()} [${entry.level}] ${entry.message}`).join('\n');
}

export function getLogsStore(): LogsStore {
	const store: LogsStore = {
		get logs() {
			return logs;
		},
		clear,
		copy
	};

	return store;
}
