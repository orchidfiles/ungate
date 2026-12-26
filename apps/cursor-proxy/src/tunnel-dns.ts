import { ProxyLog } from './proxy-log';

interface DnsAnswer {
	Answer?: unknown[];
}

const quickTunnelSuffix = '.trycloudflare.com';
/** DNS over HTTPS, because some networks block direct queries to public DNS servers. */
const resolvers = ['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve'];
const pollIntervalMs = 2000;
const requestTimeoutMs = 4000;
const maxWaitMs = 180_000;

/**
 * Holds requests until the hostname of a new quick tunnel is in public DNS. If Cursor's server asks for it earlier,
 * the request fails and the missing record can stay cached there.
 */
export class TunnelDns {
	/** One wait per hostname; a successful one stays, so later requests are not checked again. */
	private readonly waits = new Map<string, Promise<void>>();

	public async waitForRecord(url: string): Promise<void> {
		const { hostname } = new URL(url);

		if (!hostname.endsWith(quickTunnelSuffix)) {
			return;
		}

		let wait = this.waits.get(hostname);

		if (wait === undefined) {
			wait = this.poll(hostname);
			this.waits.set(hostname, wait);
		}

		try {
			await wait;
		} catch (error) {
			this.waits.delete(hostname);

			throw error;
		}
	}

	private async poll(hostname: string): Promise<void> {
		const startedAt = Date.now();
		let isWaiting = false;

		while (Date.now() - startedAt < maxWaitMs) {
			const results = await Promise.all(resolvers.map((resolver) => this.canUse(resolver, hostname)));

			if (results.every(Boolean)) {
				if (isWaiting) {
					ProxyLog.info(`[tunnel] address is in DNS after ${Math.round((Date.now() - startedAt) / 1000)}s`);
				}

				return;
			}

			if (!isWaiting) {
				isWaiting = true;
				ProxyLog.info('[tunnel] the new address is not in DNS yet, holding requests');
			}

			await new Promise((resolve) => {
				setTimeout(resolve, pollIntervalMs);
			});
		}

		throw new Error('the new Ungate tunnel address is not in DNS yet, try again in a minute');
	}

	/** An unreachable resolver counts as usable: a blocked check must not block the chat. */
	private async canUse(resolver: string, hostname: string): Promise<boolean> {
		try {
			const response = await fetch(`${resolver}?name=${hostname}&type=A`, {
				headers: { accept: 'application/dns-json' },
				signal: AbortSignal.timeout(requestTimeoutMs)
			});

			if (!response.ok) {
				return true;
			}

			const body: unknown = await response.json();
			const { Answer: answer } = body as DnsAnswer;

			return answer !== undefined && answer.length > 0;
		} catch {
			return true;
		}
	}
}
