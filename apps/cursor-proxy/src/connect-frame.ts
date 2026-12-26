import { gunzipSync, gzipSync } from 'node:zlib';

export const frameHeaderSize = 5;

const compressedFlag = 1;
const endStreamFlag = 2;

/** One frame of a Connect stream: a flag byte, a 4-byte big-endian length and the payload. */
export class ConnectFrame {
	constructor(public readonly raw: Buffer) {}

	public get isEndStream(): boolean {
		return (this.raw[0] & endStreamFlag) !== 0;
	}

	public getMessage(): Buffer {
		const payload = this.raw.subarray(frameHeaderSize);

		if (this.isCompressed) {
			return gunzipSync(payload);
		}

		return payload;
	}

	/** Encodes `message` with the same flags and compression as this frame. */
	public encode(message: Buffer): Buffer {
		let payload = message;

		if (this.isCompressed) {
			payload = gzipSync(message);
		}

		const header = Buffer.from(this.raw.subarray(0, frameHeaderSize));
		header.writeUInt32BE(payload.length, 1);

		return Buffer.concat([header, payload]);
	}

	private get isCompressed(): boolean {
		return (this.raw[0] & compressedFlag) !== 0;
	}
}
