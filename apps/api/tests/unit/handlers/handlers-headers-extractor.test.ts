import { afterEach, describe, expect, it, vi } from 'vitest';

import { HeadersExtractor } from 'src/handlers/headers-extractor';
import { logger } from 'src/utils/logger';

describe('headers-extractor', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('logs a request as one line without other headers', () => {
		const log = vi.spyOn(logger, 'log').mockImplementation(() => undefined);

		HeadersExtractor.logRequest(
			{ 'user-agent': 'Cursor/1.0', 'cf-ray': 'abc-AMS', authorization: 'Bearer secret', 'cf-connecting-ip': '1.2.3.4' },
			'OpenAI /v1/chat/completions'
		);

		expect(log.mock.calls).toEqual([['[OpenAI /v1/chat/completions] User-Agent: Cursor/1.0 | CF-Ray: abc-AMS']]);
	});
});
