import { Transform, type TransformCallback } from 'node:stream';

import { AgentMessageRewriter } from './agent-message-rewriter';
import { ConnectFrameReader } from './connect-frame-reader';
import { ProtobufWire } from './protobuf-wire';
import { ProxyLog } from './proxy-log';

import type { ConnectFrame } from './connect-frame';
import type { UngateEndpoint } from './ungate-endpoint';

/**
 * Applies AgentMessageRewriter to one Connect stream of agent.v1.AgentClientMessage (HTTP/2 transport).
 * Frames of other models and frames that cannot be parsed are forwarded byte for byte. The stream fails when
 * a request for a Claude model cannot be rewritten.
 */
export class AgentRequestRewriter extends Transform {
	private readonly reader = new ConnectFrameReader();
	private readonly messageRewriter: AgentMessageRewriter;

	constructor(endpoint: UngateEndpoint) {
		super();
		this.messageRewriter = new AgentMessageRewriter(endpoint);
	}

	public override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
		this.forwardFrames(this.reader.push(chunk)).then(
			() => callback(),
			(error: Error) => callback(error)
		);
	}

	public override _flush(callback: TransformCallback): void {
		this.push(this.reader.getRemainder());
		callback();
	}

	private async forwardFrames(frames: ConnectFrame[]): Promise<void> {
		for (const frame of frames) {
			const forwarded = await this.rewriteFrame(frame);
			this.push(forwarded);
		}
	}

	private async rewriteFrame(frame: ConnectFrame): Promise<Buffer> {
		const message = this.readMessage(frame);

		if (message === undefined) {
			return frame.raw;
		}

		const rewritten = await this.messageRewriter.rewrite(message);

		if (rewritten === undefined) {
			return frame.raw;
		}

		return frame.encode(rewritten);
	}

	private readMessage(frame: ConnectFrame): Buffer | undefined {
		try {
			const message = frame.getMessage();
			ProtobufWire.readFields(message);

			return message;
		} catch (error) {
			ProxyLog.warn(`[agent] unreadable request frame forwarded unchanged: ${String(error)}`);

			return undefined;
		}
	}
}
