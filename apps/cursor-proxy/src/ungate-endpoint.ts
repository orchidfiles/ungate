import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { TunnelDns } from './tunnel-dns';

export interface EndpointCredentials {
	apiKey: string;
	baseUrl: string;
}

interface RuntimeState {
	api?: { status?: string; port?: number | null };
	tunnel?: { status?: string; url?: string | null };
	clients?: Record<string, { lastSeenAt?: number }>;
}

const settingsTimeoutMs = 3000;
/** Same limit as `staleClientMs` in the extension. */
const staleClientMs = 5000;

/** Sent when Ungate has no API key: Cursor needs a non-empty key, and Ungate then accepts any value. */
const placeholderKey = 'ungate';

/** Reads the public address and API key of the local Ungate. Never log the returned key. */
export class UngateEndpoint {
	private readonly tunnelDns = new TunnelDns();

	constructor(private readonly directory: string) {}

	/** Reads fresh values on every call, because the tunnel URL changes on restart. */
	public async getCredentials(): Promise<EndpointCredentials> {
		const { api, tunnel } = this.readState();

		if (api?.status !== 'running' || !api.port) {
			throw new Error('the Ungate API is not running');
		}

		if (tunnel?.status !== 'running' || !tunnel.url) {
			throw new Error('the Ungate tunnel is not running');
		}

		await this.tunnelDns.waitForRecord(tunnel.url);
		const credentials: EndpointCredentials = { apiKey: await this.getApiKey(api.port), baseUrl: `${tunnel.url}/v1` };

		return credentials;
	}

	/** An unreadable state counts as live: a half-written file must not stop the proxy. */
	public hasLiveClients(): boolean {
		try {
			const clients = Object.values(this.readState().clients ?? {});

			return clients.some((client) => Date.now() - (client.lastSeenAt ?? 0) <= staleClientMs);
		} catch {
			return true;
		}
	}

	private readState(): RuntimeState {
		return JSON.parse(readFileSync(join(this.directory, 'runtime-state.json'), 'utf8')) as RuntimeState;
	}

	private async getApiKey(port: number): Promise<string> {
		const response = await fetch(`http://127.0.0.1:${port}/settings`, { signal: AbortSignal.timeout(settingsTimeoutMs) });

		if (!response.ok) {
			throw new Error(`the Ungate API returned ${response.status} for its settings`);
		}

		const settings: unknown = await response.json();
		const { apiKey } = settings as { apiKey?: string | null };

		if (!apiKey) {
			return placeholderKey;
		}

		return apiKey;
	}
}
