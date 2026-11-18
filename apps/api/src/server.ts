import cors, { type FastifyCorsOptions } from '@fastify/cors';
import Fastify from 'fastify';

import { logger, setQuietMode } from 'src/utils/logger';

const BODY_LIMIT_BYTES = 256 * 1024 * 1024;

import { getConfig } from './config';
import { getDb } from './database/index';
import { Settings } from './database/settings';
import { MultiHostListener } from './multi-host-listener';
import { bridgeTransport } from './proxy/cursor-bridge-client';
import { cursorBridgeSocketPath, SocketBridgeTransport } from './proxy/cursor-bridge-transport';
import { ApiRoutes } from './routes/api-routes';

/** Addresses that accept connections from `127.0.0.1`, where the dashboard and the extension connect. */
const IPV4_LOOPBACK_HOSTS = new Set(['0.0.0.0', '::', '127.0.0.1']);

/** Dashboard webviews call account routes cross-origin; PATCH/DELETE must pass the preflight. */
export const CORS_OPTIONS: FastifyCorsOptions = { origin: '*', methods: ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'] };

/**
 * Removes the bridge socket when the API stops. A signal is re-raised after cleanup so whoever
 * stopped the API still sees it exit by that signal.
 */
function removeSocketOnShutdown(transport: SocketBridgeTransport): void {
	process.once('exit', () => transport.removeSocketFile());
	for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
		process.once(signal, () => {
			void transport.close().finally(() => process.kill(process.pid, signal));
		});
	}
}

export async function startServer(): Promise<void> {
	globalThis.console.log('[startup] getDb...');
	getDb();

	globalThis.console.log('[startup] Settings.get...');
	const settings = Settings.get();
	const config = getConfig(settings);
	setQuietMode(config.quietMode);

	const app = Fastify({ logger: false, bodyLimit: BODY_LIMIT_BYTES });
	app.decorate('config', config);

	// Oversized bodies are rejected before any route runs. onError observes them without
	// replacing Fastify's default handler, which preserves the standard 413 response.
	app.addHook('onError', (request, _reply, error, done) => {
		if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
			const contentLength = request.headers['content-length'] ?? 'unknown';

			logger.error(`Request body too large: ${contentLength} bytes exceeds the ${BODY_LIMIT_BYTES}-byte limit.`);
		}

		done();
	});

	globalThis.console.log('[startup] register cors...');
	await app.register(cors, CORS_OPTIONS);

	globalThis.console.log('[startup] register plugins...');
	await ApiRoutes.register(app);

	if (!config.hosts.some((host) => IPV4_LOOPBACK_HOSTS.has(host))) {
		globalThis.console.warn(
			'[startup] UNGATE_HOST has no 127.0.0.1, 0.0.0.0 or ::; the dashboard and the extension health check will not reach the API'
		);
	}

	globalThis.console.log(`[startup] listen ${config.hosts.join(',')}:${config.port}...`);
	await new MultiHostListener(app, config.hosts, config.port).listen();

	// After the port is ours, so a second run that fails on the port never replaces a live socket.
	// The leader window retries the socket on every runtime sync.
	if (bridgeTransport instanceof SocketBridgeTransport) {
		const socketPath = cursorBridgeSocketPath(config.port);
		await bridgeTransport.listen(socketPath);
		globalThis.console.log(`[startup] cursor bridge socket ${socketPath}`);
		removeSocketOnShutdown(bridgeTransport);
	}

	// Always print port to stdout — extension parses this to detect the running port.
	// Uses globalThis.console to bypass quiet mode.
	globalThis.console.log(`[ungate] listening on localhost:${config.port}`);
}
