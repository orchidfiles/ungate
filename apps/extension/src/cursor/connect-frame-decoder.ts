import * as zlib from 'node:zlib';

import { ConnectProtocolError } from './connect-protocol-error';

/** Connect envelope flag bits. */
export const CONNECT_FLAG_COMPRESSED = 0x01;
export const CONNECT_FLAG_END_STREAM = 0x02;

/** One decoded frame never needs more than this; anything bigger is a protocol error. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export interface ConnectFrame {
	flags: number;
	/** Parsed JSON payload. */
	message: unknown;
}

/** Incremental Connect envelope decoder: tolerates frames split across any chunk boundary. */
export class ConnectFrameDecoder {
	private buffer = Buffer.alloc(0);

	push(chunk: Buffer): ConnectFrame[] {
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		const frames: ConnectFrame[] = [];

		while (this.buffer.length >= 5) {
			const flags = this.buffer.readUInt8(0);
			const length = this.buffer.readUInt32BE(1);

			if (length > MAX_FRAME_BYTES) {
				throw new ConnectProtocolError('Connect frame exceeds size limit');
			}

			if (this.buffer.length < 5 + length) {
				break;
			}

			let payload = this.buffer.subarray(5, 5 + length);
			this.buffer = this.buffer.subarray(5 + length);

			if (flags & CONNECT_FLAG_COMPRESSED) {
				payload = zlib.gunzipSync(payload, { maxOutputLength: MAX_FRAME_BYTES });
			}

			const text = payload.toString('utf8');
			let message: unknown;

			try {
				message = text.length === 0 ? {} : JSON.parse(text);
			} catch {
				throw new ConnectProtocolError('Connect frame is not valid JSON');
			}

			frames.push({ flags, message });
		}

		return frames;
	}

	/** Bytes left over after the stream ended; a non-zero value means a truncated frame. */
	pendingBytes(): number {
		return this.buffer.length;
	}
}
