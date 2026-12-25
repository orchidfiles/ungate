import { EventEmitter } from 'node:events';

import type { BridgeTransport } from './cursor-bridge-transport';

/** The private IPC channel of an API the extension spawned itself. */
export class ProcessBridgeTransport extends EventEmitter implements BridgeTransport {
	constructor(private readonly child: NodeJS.Process = process) {
		super();
		child.on('message', (message) => this.emit('message', message));
		child.on('disconnect', () => this.emit('disconnect'));
	}

	isConnected(): boolean {
		return typeof this.child.send === 'function' && this.child.connected;
	}

	send(message: unknown): void {
		if (!this.child.send) throw new Error('No IPC channel');
		this.child.send(message as never);
	}
}
