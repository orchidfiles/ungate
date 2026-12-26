type ProxyLogLevel = 'info' | 'warn' | 'error';

/**
 * Writes one JSON object per line. The extension follows this output and shows it as the `proxy` log source.
 * Never pass chat text, tokens or API keys here.
 */
export class ProxyLog {
	public static info(message: string): void {
		this.write('info', message);
	}

	public static warn(message: string): void {
		this.write('warn', message);
	}

	public static error(message: string): void {
		this.write('error', message);
	}

	private static write(level: ProxyLogLevel, message: string): void {
		process.stdout.write(`${JSON.stringify({ level, message })}\n`);
	}
}
