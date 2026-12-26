import { logger } from 'src/utils/logger';

import type { IncomingHttpHeaders } from 'node:http';

export class HeadersExtractor {
	public static extractAnthropicHeaders(headers: IncomingHttpHeaders): Record<string, string> {
		const result: Record<string, string> = {};
		const passthrough = ['anthropic-version', 'anthropic-beta'];

		for (const key of passthrough) {
			const value = headers[key];

			if (value) {
				result[key] = Array.isArray(value) ? value.join(', ') : value;
			}
		}

		result['anthropic-version'] ??= '2023-06-01';

		return result;
	}

	public static logRequest(headers: IncomingHttpHeaders, endpoint: string): void {
		const userAgent = headers['user-agent'] ?? 'none';
		const cfRay = headers['cf-ray'] ?? 'none';

		logger.log(`[${endpoint}] User-Agent: ${userAgent} | CF-Ray: ${String(cfRay)}`);
	}
}
