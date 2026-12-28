export interface TokenInfo {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	isExpired: boolean;
}

export interface TokenRefreshResponse {
	access_token: string;
	refresh_token: string;
	expires_in: number;
	token_type: string;
	scope: string;
}

export interface AnthropicMessage {
	role: 'user' | 'assistant';
	content: string | ContentBlock[];
}

export interface ContentBlock {
	type: 'text' | 'image' | 'tool_use' | 'tool_result';
	text?: string;
	source?: ImageSource;
	id?: string;
	name?: string;
	input?: unknown;
	tool_use_id?: string;
	content?: string | ContentBlock[];
	cache_control?: { type: string; ttl?: number };
}

export interface ImageSource {
	type: 'base64' | 'url';
	media_type?: string;
	data?: string;
	url?: string;
}

export type ThinkingEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ThinkingConfig {
	type: 'enabled' | 'adaptive' | 'disabled';
	budget_tokens?: number;
	display?: 'summarized' | 'omitted' | 'updates';
}

export interface ContextManagement {
	edits: { type: 'clear_thinking_20251015'; keep: 'all' }[];
}

export interface OutputConfig {
	effort?: ThinkingEffort;
}

export interface AnthropicRequest {
	model: string;
	max_tokens: number;
	messages: AnthropicMessage[];
	system?: string | ContentBlock[];
	temperature?: number;
	top_p?: number;
	top_k?: number;
	stream?: boolean;
	stop_sequences?: string[];
	metadata?: { user_id?: string };
	tools?: Tool[];
	tool_choice?: ToolChoice;
	reasoning_budget?: number | string;
	thinking?: ThinkingConfig;
	output_config?: OutputConfig;
	context_management?: ContextManagement;
	/** Automatic prompt caching: Anthropic places the breakpoint on the last cacheable block. */
	cache_control?: { type: string; ttl?: number };
}

/** Anthropic server tools, such as `web_search_20250305`, have no `description` or `input_schema`. */
export interface Tool {
	name: string;
	description?: string;
	input_schema?: Record<string, unknown>;
}

export interface ToolChoice {
	type: 'auto' | 'any' | 'tool';
	name?: string;
}

export type AnthropicStopReason =
	| 'end_turn'
	| 'max_tokens'
	| 'stop_sequence'
	| 'tool_use'
	| 'pause_turn'
	| 'refusal'
	| 'model_context_window_exceeded';

export interface AnthropicRefusalDetails {
	type?: string;
	category?: string | null;
	explanation?: string | null;
}

export interface AnthropicResponse {
	id: string;
	type: 'message';
	role: 'assistant';
	content: ContentBlock[];
	model: string;
	stop_reason: AnthropicStopReason | null;
	stop_sequence: string | null;
	stop_details?: AnthropicRefusalDetails | null;
	usage: {
		input_tokens: number;
		output_tokens: number;
	};
}

export interface AnthropicError {
	type: 'error';
	error: {
		type: string;
		message: string;
	};
}
