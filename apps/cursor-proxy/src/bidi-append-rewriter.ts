import { gunzipSync, gzipSync } from 'node:zlib';

import { AgentMessageRewriter } from './agent-message-rewriter';
import { ProtobufWire, type WireField } from './protobuf-wire';

import type { UngateEndpoint } from './ungate-endpoint';

/** aiserver.v1.BidiAppendRequest carries the message either as hex text or as bytes. */
const appendField = { hexData: 1, binaryData: 4 } as const;

/**
 * Applies AgentMessageRewriter to the body of one aiserver.v1.BidiAppendRequest, which Cursor sends
 * instead of the Run stream when HTTP/2 is off. Bodies that need no change are returned as is.
 */
export class BidiAppendRewriter {
	private readonly messageRewriter: AgentMessageRewriter;

	constructor(endpoint: UngateEndpoint) {
		this.messageRewriter = new AgentMessageRewriter(endpoint);
	}

	public async rewrite(body: Buffer, encoding: string | undefined): Promise<Buffer> {
		const isCompressed = encoding === 'gzip';
		const fields = this.readFields(body, isCompressed);
		const parts: Buffer[] = [];
		let isChanged = false;

		for (const field of fields) {
			const replacement = await this.rewriteField(field);
			parts.push(replacement ?? field.raw);
			isChanged ||= replacement !== undefined;
		}

		if (!isChanged) {
			return body;
		}

		const rewritten = Buffer.concat(parts);

		if (isCompressed) {
			return gzipSync(rewritten);
		}

		return rewritten;
	}

	private async rewriteField(field: WireField): Promise<Buffer | undefined> {
		if (field.number === appendField.binaryData) {
			const message = await this.messageRewriter.rewrite(field.payload);

			return message && ProtobufWire.encodeBytes(field.number, message);
		}

		if (field.number === appendField.hexData) {
			const message = await this.messageRewriter.rewrite(Buffer.from(field.payload.toString('latin1'), 'hex'));

			return message && ProtobufWire.encodeString(field.number, message.toString('hex'));
		}

		return undefined;
	}

	/** An unreadable body has no fields to change, so it is forwarded unchanged. */
	private readFields(body: Buffer, isCompressed: boolean): WireField[] {
		try {
			if (isCompressed) {
				return ProtobufWire.readFields(gunzipSync(body));
			}

			return ProtobufWire.readFields(body);
		} catch {
			return [];
		}
	}
}
