import { describe, expect, it } from 'vitest';

import { FeatureFlagPatcher } from 'src/feature-flag-patcher';
import { ProtobufWire } from 'src/protobuf-wire';

describe('FeatureFlagPatcher', () => {
	const patcher = new FeatureFlagPatcher('agent_host_local_loop');
	/** djb2 hash of the flag name, as observed in a real response. */
	const flagId = '1967931573';
	const generatedAt = Buffer.from([16, 42]);

	const createResponse = (config: unknown): Buffer =>
		Buffer.concat([ProtobufWire.encodeString(1, JSON.stringify(config)), generatedAt]);

	it('turns off only the given flag and keeps everything else', () => {
		const config = {
			feature_gates: { [flagId]: { name: flagId, value: true, rule_id: 'rule' }, 7: { name: '7', value: true } },
			dynamic_configs: { 1: { value: { limit: 5 } } },
			hash_used: 'djb2'
		};
		const expected = structuredClone(config);
		expected.feature_gates[flagId].value = false;

		expect(patcher.patch(createResponse(config))).toEqual(createResponse(expected));
	});

	it('finds the flag by its plain name when names are not hashed', () => {
		const config = { feature_gates: { agent_host_local_loop: { value: true } }, hash_used: 'none' };

		expect(patcher.patch(createResponse(config))).toEqual(
			createResponse({ feature_gates: { agent_host_local_loop: { value: false } }, hash_used: 'none' })
		);
	});

	it('fails when the flag is missing, so the change is visible in the log', () => {
		expect(() => patcher.patch(createResponse({ feature_gates: {} }))).toThrow('agent_host_local_loop is not in the response');
		expect(() => patcher.patch(generatedAt)).toThrow('the response has no config');
	});
});
