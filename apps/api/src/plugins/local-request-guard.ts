import type { FastifyReply, FastifyRequest } from 'fastify';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** Headers cloudflared or another reverse proxy adds; their presence means the request is not direct loopback. */
const PROXY_HEADERS = ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'forwarded'];
const DASHBOARD_ORIGIN_PREFIX = 'vscode-webview://';

/**
 * Restricts admin routes (`/auth/*`, `/analytics*`, `/settings*`, `/clients*`) to direct loopback
 * peers so binding extra non-loopback `UNGATE_HOST` addresses or exposing the server through a
 * tunnel never opens account, analytics, settings, or client key endpoints.
 */
export class LocalRequestGuard {
	public static isDirectLocal(request: FastifyRequest): boolean {
		if (!LOOPBACK.has(request.socket.remoteAddress ?? '')) {
			return false;
		}

		if (PROXY_HEADERS.some((header) => request.headers[header] !== undefined)) {
			return false;
		}

		return LocalRequestGuard.isTrustedOrigin(request.headers.origin);
	}

	/** Any website the user opens can reach localhost; only the dashboard webview or a non-browser client may. */
	private static isTrustedOrigin(origin: string | undefined): boolean {
		return origin === undefined || origin.startsWith(DASHBOARD_ORIGIN_PREFIX);
	}

	public static async directLocalOnly(this: void, request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
		if (LocalRequestGuard.isDirectLocal(request)) {
			return;
		}

		return reply.code(403).send({
			error: 'Admin routes accept only direct local requests',
			code: 'forbidden'
		});
	}
}
