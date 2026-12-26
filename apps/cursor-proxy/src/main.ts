import { CursorProxyApp } from './cursor-proxy-app';
import { ProxyLog } from './proxy-log';

new CursorProxyApp().start().catch((error: unknown) => {
	ProxyLog.error(`failed to start: ${String(error)}`);
	process.exit(1);
});
