import { ProtobufWire } from './protobuf-wire';

interface FeatureFlagConfig {
	feature_gates?: Record<string, { value?: boolean } | undefined>;
}

const configField = 1;

/** Turns one feature flag off in a binary aiserver.v1.BootstrapStatsigResponse. */
export class FeatureFlagPatcher {
	constructor(private readonly flag: string) {}

	public patch(response: Buffer): Buffer {
		const fields = ProtobufWire.readFields(response);
		const configPayload = fields.find((field) => field.number === configField)?.payload;

		if (configPayload === undefined) {
			throw new Error('the response has no config');
		}

		const config = JSON.parse(configPayload.toString('utf8')) as FeatureFlagConfig;
		const gate = config.feature_gates?.[this.getHashedName()] ?? config.feature_gates?.[this.flag];

		if (gate === undefined) {
			throw new Error(`${this.flag} is not in the response`);
		}

		gate.value = false;
		const parts = fields.map((field) => {
			if (field.number === configField) {
				return ProtobufWire.encodeString(configField, JSON.stringify(config));
			}

			return field.raw;
		});

		return Buffer.concat(parts);
	}

	/** Cursor's server sends flag names as unsigned 32-bit djb2 hashes. */
	private getHashedName(): string {
		let hash = 0;

		for (const character of this.flag) {
			hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
		}

		return String(hash);
	}
}
