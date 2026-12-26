import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CertificateAuthority } from 'src/certificate-authority';

const dayMs = 24 * 60 * 60 * 1000;

describe('CertificateAuthority', () => {
	let directory = '';

	/** Returns the CA certificate the proxy would use after starting `days` from now. */
	const issue = (days = 0, hosts = ['api2.cursor.sh']): string => {
		vi.setSystemTime(Date.now() + days * dayMs);
		new CertificateAuthority(directory, hosts).getServerCertificate();
		vi.setSystemTime(Date.now() - days * dayMs);

		return readFileSync(join(directory, 'ca.pem'), 'utf8');
	};

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		directory = mkdtempSync(join(tmpdir(), 'certificate-authority-test-'));
	});

	afterEach(() => {
		vi.useRealTimers();
		rmSync(directory, { recursive: true, force: true });
	});

	it('issues certificates valid for one year', () => {
		const { cert } = new CertificateAuthority(directory, ['api2.cursor.sh']).getServerCertificate();
		const authority = new X509Certificate(readFileSync(join(directory, 'ca.pem')));
		const server = new X509Certificate(cert);

		for (const certificate of [authority, server]) {
			expect(Math.round((Date.parse(certificate.validTo) - Date.now()) / dayMs)).toBe(365);
		}

		expect(server.verify(authority.publicKey)).toBe(true);
	});

	it('keeps a certificate that is valid for more than 14 days', () => {
		expect(issue(350)).toBe(issue());
	});

	it('replaces a certificate in its last 14 days', () => {
		const first = issue();

		expect(issue(352)).not.toBe(first);
	});

	it('replaces a certificate issued for other hosts', () => {
		const first = issue();

		expect(issue(0, ['api2.cursor.sh', 'other.cursor.sh'])).not.toBe(first);
	});
});
