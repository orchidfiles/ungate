import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import journal from '../../../drizzle/meta/_journal.json';

const { entries } = journal;

describe('migrations journal', () => {
	it('numbers entries in order and lists every SQL file once', () => {
		const files = readdirSync(join(import.meta.dirname, '../../../drizzle')).filter((file) => file.endsWith('.sql'));

		expect(entries.map(({ idx }) => idx)).toEqual(entries.map((_, index) => index));
		expect(entries.map(({ tag }) => `${tag}.sql`)).toEqual(files.sort());
	});

	// Drizzle runs a migration only when its `when` is above the last applied one, and skips it silently otherwise.
	it('gives every migration a later `when` than the one before it', () => {
		const outOfOrder = entries.filter((entry, index) => index > 0 && entry.when <= entries[index - 1].when);

		expect(outOfOrder.map(({ tag }) => tag)).toEqual([]);
	});
});
