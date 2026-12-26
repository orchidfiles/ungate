import { z } from 'zod';

export const runtimeApiStatusSchema = z.enum(['starting', 'running', 'stopped', 'error']);
export const runtimeTunnelStatusSchema = z.enum(['starting', 'running', 'installing', 'stopped', 'error']);
export const runtimeCommandActionSchema = z.enum([
	'start-tunnel',
	'stop-tunnel',
	'restart-tunnel',
	'restart-api',
	'restart-cursor-proxy',
	'clear-logs'
]);
export const runtimeLogLevelSchema = z.enum(['info', 'warn', 'error']);

export const LOG_SOURCES = ['api', 'tunnel', 'proxy'] as const;

export const logSourceSchema = z.enum(LOG_SOURCES);

export const runtimeCommandSchema = z.object({
	id: z.string(),
	action: runtimeCommandActionSchema,
	createdAt: z.number(),
	originWindowId: z.string(),
	payload: z
		.object({
			port: z.number().optional(),
			logSource: logSourceSchema.optional()
		})
		.optional()
});

export const runtimeClientEntrySchema = z.object({
	lastSeenAt: z.number()
});

export const runtimeApiStateSchema = z.object({
	pid: z.number().nullable(),
	port: z.number().nullable(),
	status: runtimeApiStatusSchema,
	lastSeenAt: z.number(),
	lastError: z.string().nullable(),
	ownerWindowId: z.string().nullable(),
	startSuppressed: z.boolean().optional()
});

/** `offensive-hostname`: the provider assigned a hostname the word filter rejects and it cannot be rerolled. */
export const TUNNEL_WARNINGS = ['offensive-hostname'] as const;

export const runtimeTunnelWarningSchema = z.enum(TUNNEL_WARNINGS);

export const runtimeTunnelStateSchema = z.object({
	status: runtimeTunnelStatusSchema,
	url: z.string().nullable(),
	lastSeenAt: z.number(),
	lastError: z.string().nullable(),
	ownerWindowId: z.string().nullable(),
	// State files written before hostname screening have no `warning`.
	warning: runtimeTunnelWarningSchema.nullable().default(null),
	// Detached cloudflared. Absent on state files written before the process was split from the extension host.
	pid: z.number().nullable().default(null),
	metricsPort: z.number().nullable().default(null)
});

export const runtimeKeyFixStateSchema = z.object({
	enabled: z.boolean()
});

export const runtimeAutoTunnelStateSchema = z.object({
	enabled: z.boolean(),
	lastAppliedUrl: z.string().nullable()
});

export const runtimeCursorProviderStateSchema = z.object({
	enabled: z.boolean(),
	// Blocks Cursor inference because subscription-only billing cannot be guaranteed. Files written before it existed keep the block.
	billingGuard: z.boolean().default(true)
});

export const runtimeCursorProxyStatusSchema = z.enum(['stopped', 'starting', 'running', 'error']);

/** Local proxy between Cursor and its server. `pid` lets another window adopt the detached process. */
export const runtimeCursorProxyStateSchema = z.object({
	enabled: z.boolean(),
	status: runtimeCursorProxyStatusSchema,
	pid: z.number().nullable(),
	lastError: z.string().nullable()
});

/** `quick` is the Cloudflare quick tunnel. `ngrok` keeps one account dev domain across restarts. */
export const TUNNEL_PROVIDERS = ['quick', 'ngrok'] as const;

export const runtimeTunnelProviderSchema = z.enum(TUNNEL_PROVIDERS);

export const runtimeStateSchema = z.object({
	api: runtimeApiStateSchema,
	tunnel: runtimeTunnelStateSchema,
	keyFix: runtimeKeyFixStateSchema,
	// State files written before auto-tunnel existed have no `autoTunnel`; the default keeps them parseable.
	autoTunnel: runtimeAutoTunnelStateSchema.default({ enabled: false, lastAppliedUrl: null }),
	// Opt-in for routing requests through the signed-in Cursor session; off unless the user connects.
	cursorProvider: runtimeCursorProviderStateSchema.default({ enabled: false, billingGuard: true }),
	// Off unless the user turns it on: it decrypts Cursor's own traffic on this machine.
	cursorProxy: runtimeCursorProxyStateSchema.default({ enabled: false, status: 'stopped', pid: null, lastError: null }),
	// State files written before ngrok existed have no `tunnelProvider`; quick keeps their rotating URL.
	tunnelProvider: runtimeTunnelProviderSchema.default('quick'),
	// Optional domain the user owns at ngrok, passed as `--url`. Null keeps the account's dev domain.
	ngrokDomain: z.string().nullable().default(null),
	clients: z.record(z.string(), runtimeClientEntrySchema),
	commands: z.array(runtimeCommandSchema)
});
