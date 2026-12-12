import { deflateRawSync } from 'node:zlib';

import { Crc32 } from 'src/utils/crc32';

export interface ZipFixtureEntry {
	readonly name: string;
	readonly data?: Buffer;
	readonly method?: number;
	readonly flags?: number;
	readonly extra?: Buffer;
	/** Overrides the recorded uncompressed size, e.g. to forge a mismatch. */
	readonly uncompressedSize?: number;
	/** Overrides the recorded CRC-32. */
	readonly crc?: number;
}

const FLAG_DATA_DESCRIPTOR = 0x8;

/** Builds small ZIP archives byte by byte so tests control every header field. */
export class ZipFixture {
	static build(entries: ZipFixtureEntry[]): Buffer {
		const locals: Buffer[] = [];
		const centrals: Buffer[] = [];
		let offset = 0;

		for (const entry of entries) {
			const data = entry.data ?? Buffer.alloc(0);
			const method = entry.method ?? 0;
			const flags = entry.flags ?? 0;
			const extra = entry.extra ?? Buffer.alloc(0);
			const name = Buffer.from(entry.name);
			const payload = method === 8 ? deflateRawSync(data) : data;
			const crc = entry.crc ?? Crc32.compute(data);
			const uncompressedSize = entry.uncompressedSize ?? data.length;
			const usesDescriptor = (flags & FLAG_DATA_DESCRIPTOR) !== 0;

			const local = Buffer.alloc(30);
			local.writeUInt32LE(0x04034b50, 0);
			local.writeUInt16LE(20, 4);
			local.writeUInt16LE(flags, 6);
			local.writeUInt16LE(method, 8);
			local.writeUInt32LE(usesDescriptor ? 0 : crc, 14);
			local.writeUInt32LE(usesDescriptor ? 0 : payload.length, 18);
			local.writeUInt32LE(usesDescriptor ? 0 : uncompressedSize, 22);
			local.writeUInt16LE(name.length, 26);
			local.writeUInt16LE(extra.length, 28);

			const parts = [local, name, extra, payload];

			if (usesDescriptor) {
				const descriptor = Buffer.alloc(16);
				descriptor.writeUInt32LE(0x08074b50, 0);
				descriptor.writeUInt32LE(crc, 4);
				descriptor.writeUInt32LE(payload.length, 8);
				descriptor.writeUInt32LE(uncompressedSize, 12);
				parts.push(descriptor);
			}

			const localRecord = Buffer.concat(parts);

			const central = Buffer.alloc(46);
			central.writeUInt32LE(0x02014b50, 0);
			central.writeUInt16LE(20, 4);
			central.writeUInt16LE(20, 6);
			central.writeUInt16LE(flags, 8);
			central.writeUInt16LE(method, 10);
			central.writeUInt32LE(crc, 16);
			central.writeUInt32LE(payload.length, 20);
			central.writeUInt32LE(uncompressedSize, 24);
			central.writeUInt16LE(name.length, 28);
			central.writeUInt16LE(extra.length, 30);
			central.writeUInt32LE(offset, 42);

			locals.push(localRecord);
			centrals.push(Buffer.concat([central, name, extra]));
			offset += localRecord.length;
		}

		const directory = Buffer.concat(centrals);
		const eocd = Buffer.alloc(22);
		eocd.writeUInt32LE(0x06054b50, 0);
		eocd.writeUInt16LE(entries.length, 8);
		eocd.writeUInt16LE(entries.length, 10);
		eocd.writeUInt32LE(directory.length, 12);
		eocd.writeUInt32LE(offset, 16);

		return Buffer.concat([...locals, directory, eocd]);
	}
}
