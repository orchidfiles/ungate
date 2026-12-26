import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

import * as vscode from 'vscode';

import { config } from './runtime-state/config';

const execFileAsync = promisify(cp.execFile);
const trustCheckIntervalMs = 10 * 60 * 1000;

interface TrustedCertificate {
	modifiedAt: number | undefined;
	expiresAt: number;
}

/** Points Cursor's `http.proxy` at the local proxy and never touches a proxy the user configured. */
export class CursorProxySetting {
	private readonly url = `http://127.0.0.1:${config.cursorProxy.port}`;
	private trusted: TrustedCertificate | null = null;

	/** Returns the reason the setting cannot be applied, or null once it points at the local proxy. */
	public async apply(): Promise<string | null> {
		const current = this.getCurrent();

		if (current && current !== this.url) {
			return 'Cursor already uses another http.proxy; remove it from settings.json first';
		}

		if (process.platform !== 'darwin') {
			if (current === this.url) {
				return null;
			}

			return 'Installing the certificate is supported only on macOS so far';
		}

		const certificatePath = path.join(config.baseDir, 'cursor-proxy', 'ca.pem');
		const isTrusted = await this.isTrusted(certificatePath);

		if (!isTrusted) {
			// Cursor rejects the proxy's certificate, so leaving the setting would cut it off from its server.
			await this.remove();

			return `Trust the local certificate in a terminal: security add-trusted-cert -r trustRoot -p ssl -k "$HOME/Library/Keychains/login.keychain-db" "${certificatePath}"`;
		}

		if (current !== this.url) {
			await this.update(this.url);
		}

		return null;
	}

	public async remove(): Promise<void> {
		if (this.getCurrent() === this.url) {
			await this.update(undefined);
		}
	}

	private getCurrent(): string | undefined {
		return vscode.workspace.getConfiguration('http').inspect<string>('proxy')?.globalValue;
	}

	private async update(value: string | undefined): Promise<void> {
		await vscode.workspace.getConfiguration('http').update('proxy', value, vscode.ConfigurationTarget.Global);
	}

	/** `apply` runs every few seconds, so a positive answer is reused for the same certificate file. */
	private async isTrusted(certificatePath: string): Promise<boolean> {
		const modifiedAt = fs.statSync(certificatePath, { throwIfNoEntry: false })?.mtimeMs;

		if (this.trusted && this.trusted.modifiedAt === modifiedAt && Date.now() < this.trusted.expiresAt) {
			return true;
		}

		this.trusted = null;

		try {
			await execFileAsync('security', ['verify-cert', '-c', certificatePath, '-p', 'ssl', '-l', '-L']);
			this.trusted = { modifiedAt, expiresAt: Date.now() + trustCheckIntervalMs };

			return true;
		} catch {
			return false;
		}
	}
}
