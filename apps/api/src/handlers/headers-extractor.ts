import { logger } from 'src/utils/logger';

import type { IncomingHttpHeaders } from 'node:http';

export class HeadersExtractor {
	public static logRequest(headers: IncomingHttpHeaders, endpoint: string): void {
		const userAgent = headers['user-agent'] ?? 'none';
		const cfRay = headers['cf-ray'] ?? 'none';

		logger.log(`[${endpoint}] User-Agent: ${userAgent} | CF-Ray: ${String(cfRay)}`);
	}
}
