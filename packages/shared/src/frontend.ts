export * from './types';
export * from './constants';
export * from './guards';
export * from './helpers/model-provider';
export * from './helpers/ngrok-auth-token';
export * from './helpers/ngrok-domain';
export * from './helpers/claude-cli';
export * from './helpers/provider-labels';
export * from './helpers/utils';
export * from './schemas';

import type { DashboardPlacement } from './constants';
import type { ApiStatus, LogEntry, TunnelProvider, TunnelState } from './types';

export type ExtensionToWebview =
	| { type: 'port'; port: number | null }
	| { type: 'api-status'; status: ApiStatus }
	| { type: 'tunnel-status'; state: TunnelState }
	| { type: 'key-fix-state'; enabled: boolean }
	| { type: 'auto-tunnel-state'; enabled: boolean }
	| { type: 'tunnel-config'; provider: TunnelProvider; tokenSet: boolean; domain: string | null }
	| { type: 'dashboard-placement-state'; placement: DashboardPlacement }
	| { type: 'cursor-provider-state'; enabled: boolean; billingGuard: boolean }
	| { type: 'log'; source: 'api' | 'tunnel'; entry: LogEntry }
	| { type: 'log-bulk'; source: 'api' | 'tunnel'; entries: LogEntry[] }
	| { type: 'logs-cleared'; source: 'api' | 'tunnel' };

export type WebviewToExtension =
	| { type: 'webview-ready' }
	| { type: 'restart-server' }
	| { type: 'start-tunnel' }
	| { type: 'stop-tunnel' }
	| { type: 'restart-tunnel' }
	| { type: 'set-key-fix-enabled'; enabled: boolean }
	| { type: 'set-auto-tunnel-enabled'; enabled: boolean }
	| { type: 'set-tunnel-provider'; provider: TunnelProvider }
	| { type: 'set-ngrok-auth-token'; token: string }
	| { type: 'set-dashboard-placement'; placement: DashboardPlacement }
	| { type: 'set-ngrok-domain'; domain: string | null }
	| { type: 'set-cursor-provider-enabled'; enabled: boolean }
	| { type: 'set-cursor-billing-guard'; enabled: boolean }
	| { type: 'clear-logs'; source: 'api' | 'tunnel' };
