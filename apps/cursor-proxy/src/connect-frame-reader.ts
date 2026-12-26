import { ConnectFrame, frameHeaderSize } from './connect-frame';

/** Splits the chunks of one Connect stream into complete frames. */
export class ConnectFrameReader {
	private chunks: Buffer[] = [];
	private size = 0;
	private expected = frameHeaderSize;

	public push(chunk: Buffer): ConnectFrame[] {
		const frames: ConnectFrame[] = [];
		this.chunks.push(chunk);
		this.size += chunk.length;

		while (this.size >= this.expected) {
			const buffer = Buffer.concat(this.chunks);
			const end = frameHeaderSize + buffer.readUInt32BE(1);
			this.chunks = [buffer];

			if (buffer.length < end) {
				this.expected = end;
				break;
			}

			frames.push(new ConnectFrame(buffer.subarray(0, end)));
			this.chunks = [buffer.subarray(end)];
			this.size = buffer.length - end;
			this.expected = frameHeaderSize;
		}

		return frames;
	}

	/** Bytes of an incomplete last frame. */
	public getRemainder(): Buffer {
		return Buffer.concat(this.chunks);
	}
}
