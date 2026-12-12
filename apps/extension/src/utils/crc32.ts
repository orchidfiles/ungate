/** CRC-32 (IEEE 802.3) as used by ZIP. `zlib.crc32` needs Node 22.2, newer than older extension hosts. */
export class Crc32 {
	private static table: Uint32Array | null = null;

	static compute(data: Uint8Array): number {
		const table = this.getTable();
		let crc = 0xffffffff;

		for (const byte of data) {
			crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
		}

		return (crc ^ 0xffffffff) >>> 0;
	}

	private static getTable(): Uint32Array {
		if (this.table) {
			return this.table;
		}

		const table = new Uint32Array(256);

		for (let index = 0; index < 256; index++) {
			let value = index;

			for (let bit = 0; bit < 8; bit++) {
				value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
			}

			table[index] = value >>> 0;
		}

		this.table = table;

		return table;
	}
}
