export type SubscriptionProvider = 'claude' | 'openai' | 'gemini';
export type AccountAvailability = 'available' | 'cooling_down' | 'needs_login';

/** Safe for dashboards: never includes OAuth tokens. Times are Unix milliseconds. */
export interface SubscriptionAccount {
	id: string;
	provider: SubscriptionProvider;
	label: string;
	email: string | null;
	providerUserId: string | null;
	providerAccountId: string | null;
	createdAt: number;
	updatedAt: number;
	active: boolean;
	availability: AccountAvailability;
	cooldownUntil: number | null;
	cooldownReason: string | null;
	cooldownEstimated: boolean;
	/** Models out of quota on this account while the account itself stays usable (Gemini). */
	modelCooldowns: AccountModelCooldown[];
	/** Last known subscription usage; null until a usage fetch or proxied response reported it. */
	usage: AccountUsage | null;
}

export interface AccountModelCooldown {
	/** Upstream model name. */
	model: string;
	until: number;
	reason: string;
	estimated: boolean;
}

/** One subscription rate-limit window (e.g. Claude's 5-hour window, ChatGPT's weekly window). */
export interface UsageWindow {
	/** '5h' | '7d' | '7d_opus' | '7d_sonnet' | … for Claude; 'primary' | 'secondary' for ChatGPT; the Code Assist model id for Gemini. */
	id: string;
	/** Human-readable name, e.g. "5-hour", "Weekly", "Weekly (Opus)". */
	label: string;
	/** 0–100. */
	usedPercent: number;
	/** Unix ms when the window resets, when known. */
	resetsAt: number | null;
	windowMinutes: number | null;
}

export interface AccountUsage {
	windows: UsageWindow[];
	planType: string | null;
	/** Where the most recent update came from. */
	source: 'endpoint' | 'headers';
	/** Unix ms of the most recent update. */
	updatedAt: number;
	/** Last live-fetch error; previously known windows are kept. */
	error: string | null;
}

export interface AccountUsageRefreshRequest {
	accountId?: string;
	/** Skips the per-account throttle; for explicit user actions, not background polling. */
	force?: boolean;
}

export interface AccountPolicy {
	provider: SubscriptionProvider;
	activeAccountId: string | null;
	autoSwitch: boolean;
	revision: number;
	lastSwitchReason: string | null;
}

export interface AccountListResponse {
	accounts: SubscriptionAccount[];
	policy: AccountPolicy;
}

export interface AccountRenameRequest {
	label: string;
}
export interface AccountSelectRequest {
	revision?: number;
}
export interface AccountPolicyRequest {
	autoSwitch: boolean;
	revision?: number;
}
export interface AccountLoginStartRequest {
	accountId?: string;
}
export interface AccountLoginStartResponse {
	authUrl: string;
	sessionId: string;
}
export interface AccountLoginCompleteRequest {
	code: string;
	sessionId: string;
}
export interface AccountLoginCompleteResponse {
	ok: boolean;
	email?: string;
	accountId?: string;
	error?: string;
}
export type AccountLoginState = 'pending' | 'succeeded' | 'failed' | 'cancelled';
export interface AccountLoginSession {
	sessionId: string;
	provider: SubscriptionProvider;
	status: AccountLoginState;
	/** Local account ID saved or updated by a succeeded login. */
	accountId?: string;
	/** Present when the login was started as a reconnect of this local account. */
	reconnectAccountId?: string;
	error?: string;
	expiresAt: number;
}
/** Google OAuth client used for Gemini sign-in; the secret is never returned. */
export interface GeminiOAuthClientStatus {
	source: 'dashboard' | 'environment' | null;
	clientId: string | null;
}

export type AccountErrorCode =
	| 'invalid_request'
	| 'account_not_found'
	| 'session_not_found'
	| 'account_unavailable'
	| 'revision_conflict'
	| 'login_pending'
	| 'login_start_failed'
	| 'login_not_configured';
/** Error body of every account/session endpoint. `pendingSessionId` accompanies `login_pending` (409). */
export interface AccountErrorResponse {
	error: string;
	code: AccountErrorCode;
	pendingSessionId?: string;
}
