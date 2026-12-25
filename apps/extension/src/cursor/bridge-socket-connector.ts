import * as net from 'node:net';

import { BridgeSocket } from './bridge-socket';

export class BridgeSocketConnector {
	/** Connects to `path`; rejects when no API serves a bridge there. */
	static connect(path: string): Promise<BridgeSocket> {
		return new Promise((resolve, reject) => {
			const socket = net.createConnection(path);
			socket.once('error', reject);
			socket.once('connect', () => {
				socket.off('error', reject);
				resolve(new BridgeSocket(socket));
			});
		});
	}
}
