import { config } from './runtime-state/config';

interface QuickTunnelBody {
	hostname: string;
}

/** Reads the quick-tunnel hostname that cloudflared reports on its local metrics server. */
export class QuickTunnelMetrics {
	public static async readHostname(metricsPort: number, attempts = 1): Promise<string | null> {
		for (let attempt = 0; attempt < attempts; attempt++) {
			const hostname = await this.readHostnameOnce(metricsPort);

			if (hostname) {
				return hostname;
			}

			if (attempt + 1 < attempts) {
				await this.delay(config.tunnelManager.quickTunnelPollIntervalMs);
			}
		}

		return null;
	}

	public static hostnameMatches(recordedUrl: string, reportedHostname: string): boolean {
		const recorded = this.hostnameOf(recordedUrl);
		const reported = this.hostnameOf(reportedHostname);

		if (!recorded || !reported) {
			return false;
		}

		return recorded === reported;
	}

	public static urlForHostname(hostname: string): string {
		if (hostname.includes('://')) {
			return hostname;
		}

		return `https://${hostname}`;
	}

	public static hostnameOf(value: string): string | null {
		const trimmed = value.trim();

		if (!trimmed) {
			return null;
		}

		try {
			const hostname = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`).hostname;

			return hostname.toLowerCase() || null;
		} catch {
			return null;
		}
	}

	private static async readHostnameOnce(metricsPort: number): Promise<string | null> {
		try {
			const response = await fetch(`http://127.0.0.1:${metricsPort}/quicktunnel`, {
				signal: AbortSignal.timeout(config.tunnelManager.quickTunnelProbeTimeoutMs)
			});

			if (!response.ok) {
				return null;
			}

			const body: unknown = await response.json();

			if (!this.isQuickTunnelBody(body)) {
				return null;
			}

			const hostname = body.hostname.trim();

			return hostname || null;
		} catch {
			return null;
		}
	}

	private static isQuickTunnelBody(body: unknown): body is QuickTunnelBody {
		if (typeof body !== 'object' || body === null || !('hostname' in body)) {
			return false;
		}

		return typeof body.hostname === 'string';
	}

	private static delay(ms: number): Promise<void> {
		return new Promise((resolve) => {
			setTimeout(resolve, ms);
		});
	}
}
