import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ServerCertificate {
	key: Buffer;
	cert: Buffer;
}

const validityDays = '365';
const renewBeforeMs = 14 * 24 * 60 * 60 * 1000;

/**
 * Local CA restricted by name constraints to the given hosts, so a leaked key cannot impersonate other sites.
 * The CA is replaced when it is about to expire or was issued for other hosts; the user has to trust the new one.
 */
export class CertificateAuthority {
	public readonly certificatePath: string;
	private readonly keyPath: string;
	private readonly configPath: string;

	constructor(
		private readonly directory: string,
		private readonly hosts: string[]
	) {
		this.certificatePath = join(directory, 'ca.pem');
		this.keyPath = join(directory, 'ca.key');
		this.configPath = join(directory, 'ca.cnf');
	}

	public getServerCertificate(): ServerCertificate {
		mkdirSync(this.directory, { recursive: true, mode: 0o700 });

		if (!this.hasUsableAuthority()) {
			this.createAuthority();
		}

		return this.createServerCertificate();
	}

	private hasUsableAuthority(): boolean {
		if (![this.certificatePath, this.keyPath, this.configPath].every((path) => existsSync(path))) {
			return false;
		}

		if (readFileSync(this.configPath, 'utf8') !== this.getAuthorityConfig()) {
			return false;
		}

		const { validTo } = new X509Certificate(readFileSync(this.certificatePath));

		return Date.parse(validTo) - Date.now() > renewBeforeMs;
	}

	/** Contains the hosts, so comparing it with the saved copy detects a changed host list. */
	private getAuthorityConfig(): string {
		const lines = [
			'[req]',
			'distinguished_name = subject',
			'x509_extensions = extensions',
			'prompt = no',
			'[subject]',
			'CN = Ungate Cursor Proxy (local prototype)',
			'[extensions]',
			'basicConstraints = critical, CA:TRUE, pathlen:0',
			'keyUsage = critical, keyCertSign, cRLSign',
			'subjectKeyIdentifier = hash',
			`nameConstraints = critical, ${this.hosts.map((host) => `permitted;DNS:${host}`).join(', ')}`,
			''
		];

		return lines.join('\n');
	}

	private createAuthority(): void {
		writeFileSync(this.configPath, this.getAuthorityConfig());
		this.createKey(this.keyPath);
		this.openssl([
			'req',
			'-x509',
			'-new',
			'-sha256',
			'-days',
			validityDays,
			'-key',
			this.keyPath,
			'-config',
			this.configPath,
			'-out',
			this.certificatePath
		]);
	}

	private createServerCertificate(): ServerCertificate {
		const keyPath = join(this.directory, 'server.key');
		const requestPath = join(this.directory, 'server.csr');
		const extensionsPath = join(this.directory, 'server.cnf');
		const certificatePath = join(this.directory, 'server.pem');
		const extensions = [
			'basicConstraints = critical, CA:FALSE',
			'keyUsage = critical, digitalSignature',
			'extendedKeyUsage = serverAuth',
			`subjectAltName = ${this.hosts.map((host) => `DNS:${host}`).join(', ')}`,
			'authorityKeyIdentifier = keyid',
			''
		];

		writeFileSync(extensionsPath, extensions.join('\n'));
		this.createKey(keyPath);
		this.openssl(['req', '-new', '-sha256', '-key', keyPath, '-subj', `/CN=${this.hosts[0]}`, '-out', requestPath]);
		this.openssl([
			'x509',
			'-req',
			'-sha256',
			'-days',
			validityDays,
			'-in',
			requestPath,
			'-CA',
			this.certificatePath,
			'-CAkey',
			this.keyPath,
			'-set_serial',
			String(Date.now()),
			'-extfile',
			extensionsPath,
			'-out',
			certificatePath
		]);

		return { key: readFileSync(keyPath), cert: readFileSync(certificatePath) };
	}

	private createKey(path: string): void {
		this.openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', path]);
		chmodSync(path, 0o600);
	}

	private openssl(args: string[]): void {
		execFileSync('openssl', args, { stdio: 'pipe' });
	}
}
