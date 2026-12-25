export class CursorSessionCodec {
	/** JWT `exp` in milliseconds since the epoch, or null when it cannot be read. */
	static getTokenExpiryMs(token: string): number | null {
		const payload = token.split('.')[1];
		if (!payload) return null;

		try {
			const parsed: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
			const exp = (parsed as { exp?: unknown }).exp;

			return typeof exp === 'number' ? exp * 1000 : null;
		} catch {
			return null;
		}
	}

	/** Cursor's `x-cursor-checksum`: an obfuscated coarse timestamp followed by the machine ids. */
	static getChecksum(machineId: string, macMachineId: string | undefined, nowMs: number): string {
		const t = Math.floor(nowMs / 1e6);
		// Bit-for-bit copy of Cursor's code: JS masks shift counts to 5 bits, so `>> 40` is `>> 8`
		// and `>> 32` is `>> 0`. The server validates this exact quirk, so do not "fix" it.

		const bytes = new Uint8Array([(t >> 40) & 255, (t >> 32) & 255, (t >> 24) & 255, (t >> 16) & 255, (t >> 8) & 255, t & 255]);

		let key = 165;
		for (let i = 0; i < bytes.length; i++) {
			bytes[i] = ((bytes[i] ^ key) + (i % 256)) & 255;
			key = bytes[i];
		}
		const prefix = Buffer.from(bytes).toString('base64url');

		return macMachineId === undefined ? `${prefix}${machineId}` : `${prefix}${machineId}/${macMachineId}`;
	}
}
