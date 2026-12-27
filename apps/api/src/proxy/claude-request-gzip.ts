import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { logger } from 'src/utils/logger';

type RequestHeaders = Record<string, string>;
type SendRequest = (body: string | Uint8Array<ArrayBuffer>, headers: RequestHeaders) => Promise<Response>;

const minCompressedChars = 4096;
const invalidJsonMessages = [
	'The request body is not valid JSON',
	'Failed to parse request: could not parse request body as JSON'
];
const compress = promisify(gzip);

/** Pauses after consecutive rejections; the last one repeats. */
const pausesMs = [30_000, 120_000, 600_000, 1_800_000];

/**
 * Compresses large Claude request bodies. When a compressed body is rejected because of its encoding, it is sent
 * again uncompressed and compression pauses. After the pause one request tries it again while the others stay
 * uncompressed: success turns compression back on, another rejection starts a longer pause.
 */
export class ClaudeRequestGzip {
	/** Consecutive rejections; 0 means compression is on. */
	private rejections = 0;
	private pausedUntil = 0;
	private isRetrying = false;

	public async send(payload: string, headers: RequestHeaders, request: SendRequest): Promise<Response> {
		if (payload.length < minCompressedChars || !this.canCompress()) {
			return await request(payload, headers);
		}

		if (this.rejections === 0) {
			return await this.sendCompressed(payload, headers, request);
		}

		this.isRetrying = true;

		try {
			return await this.sendCompressed(payload, headers, request);
		} finally {
			this.isRetrying = false;
		}
	}

	private canCompress(): boolean {
		if (this.rejections === 0) {
			return true;
		}

		return !this.isRetrying && Date.now() >= this.pausedUntil;
	}

	private async sendCompressed(payload: string, headers: RequestHeaders, request: SendRequest): Promise<Response> {
		const rejectionsAtStart = this.rejections;
		const compressed = await compress(payload);
		const response = await request(new Uint8Array(compressed), { ...headers, 'Content-Encoding': 'gzip' });
		const isCompressedRejected = await this.isEncodingRejection(response);

		if (!isCompressedRejected) {
			this.recordSuccess(rejectionsAtStart);

			return response;
		}

		await response.body?.cancel().catch(() => undefined);
		const uncompressedResponse = await request(payload, headers);
		const isUncompressedRejected = await this.isEncodingRejection(uncompressedResponse);

		// The same rejection without gzip means that compression is not the cause.
		if (!isUncompressedRejected) {
			this.recordRejection(rejectionsAtStart, response.status);
		}

		return uncompressedResponse;
	}

	/** Ignores a request that started before the current pause: its result says nothing about the pause. */
	private recordSuccess(rejectionsAtStart: number): void {
		if (this.rejections === 0 || this.rejections !== rejectionsAtStart) {
			return;
		}

		this.rejections = 0;
		logger.log('Claude request gzip works again');
	}

	/** Parallel requests rejected together count once, otherwise they would skip the short pauses. */
	private recordRejection(rejectionsAtStart: number, status: number): void {
		if (this.rejections !== rejectionsAtStart) {
			return;
		}

		const pauseMs = pausesMs[Math.min(this.rejections, pausesMs.length - 1)];
		this.rejections += 1;
		this.pausedUntil = Date.now() + pauseMs;
		logger.error(`Claude request gzip rejected with status ${status}, sending uncompressed for ${pauseMs / 1000}s`);
	}

	/** Ordinary Anthropic errors must not match: they would be sent twice and pause compression. */
	private async isEncodingRejection(response: Response): Promise<boolean> {
		if (response.status === 415) {
			return true;
		}

		if (response.status !== 400 && response.status !== 403) {
			return false;
		}

		const isFromAnthropic = response.headers.get('request-id')?.startsWith('req_') === true || response.headers.has('cf-ray');

		if (!isFromAnthropic) {
			return true;
		}

		if (response.status === 403) {
			return false;
		}

		const text = await response
			.clone()
			.text()
			.catch(() => '');

		return invalidJsonMessages.some((message) => text.includes(message));
	}
}
