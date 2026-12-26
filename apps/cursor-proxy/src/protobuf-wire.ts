export interface WireField {
	number: number;
	/** Tag, length prefix and payload exactly as received. */
	raw: Buffer;
	/** Length-delimited content; empty for the other wire types. */
	payload: Buffer;
}

interface Varint {
	value: number;
	next: number;
}

const wireType = { varint: 0, fixed64: 1, lengthDelimited: 2, fixed32: 5 } as const;

/**
 * Edits protobuf messages without a schema. Untouched fields keep their original bytes,
 * so fields added by newer Cursor versions survive.
 */
export class ProtobufWire {
	public static readFields(message: Buffer): WireField[] {
		const fields: WireField[] = [];
		let offset = 0;

		while (offset < message.length) {
			const start = offset;
			const tag = this.readVarint(message, offset);
			const type = tag.value % 8;
			let payload: Buffer = Buffer.alloc(0);
			offset = tag.next;

			if (type === wireType.varint) {
				offset = this.readVarint(message, offset).next;
			} else if (type === wireType.fixed64) {
				offset += 8;
			} else if (type === wireType.fixed32) {
				offset += 4;
			} else if (type === wireType.lengthDelimited) {
				const length = this.readVarint(message, offset);
				offset = length.next + length.value;
				payload = message.subarray(length.next, offset);
			} else {
				throw new Error(`Unsupported protobuf wire type ${type}`);
			}

			if (offset > message.length) {
				throw new Error('Truncated protobuf message');
			}

			fields.push({ number: Math.floor(tag.value / 8), raw: message.subarray(start, offset), payload });
		}

		return fields;
	}

	public static encodeBytes(fieldNumber: number, payload: Buffer): Buffer {
		const tag = this.encodeVarint(fieldNumber * 8 + wireType.lengthDelimited);

		return Buffer.concat([tag, this.encodeVarint(payload.length), payload]);
	}

	public static encodeString(fieldNumber: number, value: string): Buffer {
		return this.encodeBytes(fieldNumber, Buffer.from(value, 'utf8'));
	}

	public static encodeBoolean(fieldNumber: number, value: boolean): Buffer {
		return Buffer.concat([this.encodeVarint(fieldNumber * 8 + wireType.varint), this.encodeVarint(Number(value))]);
	}

	private static encodeVarint(value: number): Buffer {
		const bytes: number[] = [];
		let rest = value;

		while (rest > 127) {
			bytes.push((rest % 128) + 128);
			rest = Math.floor(rest / 128);
		}

		bytes.push(rest);

		return Buffer.from(bytes);
	}

	private static readVarint(message: Buffer, start: number): Varint {
		let value = 0;
		let multiplier = 1;

		for (let offset = start; offset < message.length && offset < start + 10; offset++) {
			const byte = message[offset];
			value += (byte % 128) * multiplier;
			multiplier *= 128;

			if (byte < 128) {
				return { value, next: offset + 1 };
			}
		}

		throw new Error('Invalid protobuf varint');
	}
}
