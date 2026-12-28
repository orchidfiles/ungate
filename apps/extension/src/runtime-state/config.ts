import * as os from 'node:os';
import * as path from 'node:path';

const baseDir = path.join(os.homedir(), '.ungate');

export const config = {
	baseDir,
	paths: {
		stateFilePath: path.join(baseDir, 'runtime-state.json'),
		lockPath: path.join(baseDir, 'runtime-state.lock'),
		sharedLogPath: path.join(baseDir, 'extension.log'),
		cloudflaredLogPath: path.join(baseDir, 'cloudflared.log'),
		cursorProxyLogPath: path.join(baseDir, 'cursor-proxy.log')
	},
	cursorProxy: {
		port: 4790,
		logFollowIntervalMs: 250,
		// Pauses between automatic restarts; after the last one the user decides.
		restartDelaysMs: [1000, 5000, 15000],
		// Uptime after which earlier crashes no longer count towards that limit.
		stableAfterMs: 60000
	},
	runtimeState: {
		// Max age for a client heartbeat before the window is considered stale.
		staleClientMs: 5000,
		// Max time to wait for lock acquisition before forcing lock recovery.
		lockTimeoutMs: 1500,
		// Minimum interval between heartbeat writes for the same window.
		heartbeatThrottleMs: 2000
	},
	apiServer: {
		// Interval between API /health checks while process is running.
		healthCheckIntervalMs: 1000,
		// Grace period before stopping API when no live windows remain.
		noClientsGracePeriodMs: 3000,
		// Delay before spawning API again after restart/clean exit.
		restartDelayMs: 500,
		// How long a stopping API may finish open streams before a second SIGTERM makes it cut them.
		drainTimeoutMs: 10000,
		// How long after the second SIGTERM the API has to exit before SIGKILL. An API that stopped
		// answering gets both SIGTERMs at once.
		// Must stay above the API's own 4 s limit for closing connections after the cut.
		killGraceMs: 6000,
		// Request timeout for periodic API health checks.
		healthCheckRequestTimeoutMs: 2000,
		// Consecutive missed /health probes before the API is treated as down.
		// A miss does not latch startSuppressed; the leader may start the API again.
		healthCheckFailureLimit: 3,
		// Request timeout used when validating an existing API port.
		portHealthRequestTimeoutMs: 1500,
		// Another window's `starting` state is left alone until this age.
		startingStateTimeoutMs: 10000
	},
	tunnelManager: {
		// Interval for checking if tunnel should auto-stop without live windows.
		autoStopCheckIntervalMs: 1500,
		// Quick tunnels requested in one start before giving up on a hostname that passes the word filter.
		hostnameMaxAttempts: 5,
		// Pause before asking Cloudflare for another quick tunnel; creation is rate-limited with HTTP 429.
		hostnameRerollDelayMs: 2000,
		// Backoff after cloudflared exits before a URL, or after a running tunnel exits outside stop().
		startRetryDelaysMs: [5000, 15000, 30000, 60000],
		// Used once the sequence above is exhausted, and for any attempt whose log contains `status 429`.
		startRetryLongDelayMs: 120000,
		quickTunnelPollIntervalMs: 250,
		logFollowIntervalMs: 250,
		livenessIntervalMs: 1000,
		// Every Nth liveness tick also reads the command line to catch a reused pid; the rest use signal 0.
		livenessCommandCheckEvery: 30,
		quickTunnelReadyTimeoutMs: 30000,
		quickTunnelProbeTimeoutMs: 1000,
		quickTunnelAdoptAttempts: 5
	},
	extensionController: {
		// Interval between heartbeat updates from the current window.
		heartbeatIntervalMs: 2000,
		// Interval for pulling shared runtime state and syncing UI/actions.
		runtimeSyncIntervalMs: 2000
	},
	openAiKeyFix: {
		// Delay before first key-fix check after monitor startup.
		initialCheckMs: 3000,
		// Debounce delay for filesystem-triggered key-fix checks.
		debounceMs: 1000,
		// Periodic polling interval for key-fix consistency checks.
		pollMs: 5000
	}
};
