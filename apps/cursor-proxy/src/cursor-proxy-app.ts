import { connect } from 'node:http2';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CertificateAuthority } from './certificate-authority';
import { FeatureFlagPatcher } from './feature-flag-patcher';
import { InterceptingProxy, type ResponsePatcher } from './intercepting-proxy';
import { ProxyLog } from './proxy-log';
import { UngateEndpoint } from './ungate-endpoint';

const hosts = ['api2.cursor.sh', 'agentn.global.api5.cursor.sh'];
const defaultPort = 4790;
/**
 * With this flag on and no OpenAI key set in Cursor, turns go to InferenceService, which has no field for
 * credentials. With it off they go to AgentService/Run, where the proxy adds the Ungate key and address.
 */
const localLoopFlag = 'agent_host_local_loop';
const clientCheckIntervalMs = 2000;
/** Long enough to survive a window reload and a Cursor restart. */
const missedClientChecksBeforeExit = 10;

export class CursorProxyApp {
	private readonly endpoint: UngateEndpoint;
	private missedClientChecks = 0;

	constructor(private readonly directory = join(homedir(), '.ungate')) {
		this.endpoint = new UngateEndpoint(directory);
	}

	public async start(): Promise<void> {
		const port = Number(process.env.CURSOR_PROXY_PORT ?? defaultPort);
		const authority = new CertificateAuthority(join(this.directory, 'cursor-proxy'), hosts);
		const proxy = new InterceptingProxy({
			hosts,
			connectUpstream: (host) => connect(`https://${host}`),
			responsePatchers: new Map<string, ResponsePatcher>([
				['/aiserver.v1.AnalyticsService/BootstrapStatsig', new FeatureFlagPatcher(localLoopFlag)]
			]),
			agentPath: '/agent.v1.AgentService/Run',
			appendPath: '/aiserver.v1.BidiService/BidiAppend',
			endpoint: this.endpoint,
			certificate: authority.getServerCertificate()
		});

		await proxy.listen(port);
		ProxyLog.info(`listening on http://127.0.0.1:${port}, decrypting only ${hosts.join(', ')}`);
		setInterval(() => this.exitWithoutClients(), clientCheckIntervalMs);
	}

	/** Counts checks instead of elapsed time, so waking from sleep does not stop the proxy at once. */
	private exitWithoutClients(): void {
		if (this.endpoint.hasLiveClients()) {
			this.missedClientChecks = 0;

			return;
		}

		this.missedClientChecks += 1;

		if (this.missedClientChecks >= missedClientChecksBeforeExit) {
			ProxyLog.info('no open Cursor windows, stopping');
			process.exit(0);
		}
	}
}
