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

const apiTimeoutMs = 3000;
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

	/**
	 * False only when no Claude account is saved. An account that is cooling down or needs a new login counts:
	 * its requests must fail in Ungate instead of being billed to the Cursor plan. Rejects when the API cannot answer.
	 */
	public async hasClaudeAccount(): Promise<boolean> {
		const { api } = this.readState();

		if (api?.status !== 'running' || !api.port) {
			throw new Error('the Ungate API is not running');
		}

		const body = await this.readApi(api.port, '/auth/claude/accounts', 'Claude accounts');
		const { accounts } = body as { accounts: unknown[] };

		return accounts.length > 0;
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
		const settings = await this.readApi(port, '/settings', 'settings');
		const { apiKey } = settings as { apiKey?: string | null };

		if (!apiKey) {
			return placeholderKey;
		}

		return apiKey;
	}

	private async readApi(port: number, path: string, subject: string): Promise<unknown> {
		const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(apiTimeoutMs) });

		if (!response.ok) {
			throw new Error(`the Ungate API returned ${response.status} for its ${subject}`);
		}

		return await response.json();
	}
}
