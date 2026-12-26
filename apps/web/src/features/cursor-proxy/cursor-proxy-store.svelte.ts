import { postExtensionMessage } from '$shared/vscode';

import type { ExtensionToWebview, RuntimeCursorProxyState } from '@ungate/shared/frontend';

interface CursorProxyStore {
	readonly state: RuntimeCursorProxyState;
	setEnabled(enabled: boolean): void;
	restart(): void;
}

let proxyState = $state<RuntimeCursorProxyState>({ enabled: false, status: 'stopped', pid: null, lastError: null });

function handleMessage(event: MessageEvent): void {
	const message = event.data as ExtensionToWebview;

	if (message.type === 'cursor-proxy-state') {
		proxyState = message.state;
	}
}

window.addEventListener('message', handleMessage);

function setEnabled(enabled: boolean): void {
	postExtensionMessage({ type: 'set-cursor-proxy-enabled', enabled });
}

function restart(): void {
	postExtensionMessage({ type: 'restart-cursor-proxy' });
}

export function getCursorProxyStore(): CursorProxyStore {
	const store: CursorProxyStore = {
		get state() {
			return proxyState;
		},
		setEnabled,
		restart
	};

	return store;
}
