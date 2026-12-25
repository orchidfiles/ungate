import { MINIMAX_BASE_URLS, type AppSettings } from '@ungate/shared';

import { CLAUDE_CODE_OPUS_PACKET } from './proxy/claude-code-packet';

import type { ProxyConfig } from './types';

export const config = {
	claude: {
		clientId: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
		oauth: {
			tokenUrl: 'https://console.anthropic.com/v1/oauth/token',
			redirectUri: 'https://console.anthropic.com/oauth/code/callback'
		}
	},
	anthropic: {
		apiUrl: 'https://api.anthropic.com',
		/** Subscription usage (what Claude Code `/usage` shows). */
		usageUrl: 'https://api.anthropic.com/api/oauth/usage',
		usageBeta: 'oauth-2025-04-20',
		/** Subscription tier (`organization.rate_limit_tier`); same token and beta as usage. */
		profileUrl: 'https://api.anthropic.com/api/oauth/profile',
		betas: CLAUDE_CODE_OPUS_PACKET.betas
	},
	minimax: {
		baseUrlGlobal: MINIMAX_BASE_URLS.global,
		baseUrlChina: MINIMAX_BASE_URLS.china
	},
	claudeCode: {
		systemPrompt: CLAUDE_CODE_OPUS_PACKET.identity
	},
	openai: {
		oauth: {
			authorizeUrl: 'https://auth.openai.com/oauth/authorize',
			tokenUrl: 'https://auth.openai.com/oauth/token',
			redirectUri: 'http://localhost:1455/auth/callback',
			clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
			scope: 'openid profile email offline_access',
			codeChallengeMethod: 'S256',
			extraParams: {
				id_token_add_organizations: 'true',
				codex_cli_simplified_flow: 'true',
				originator: 'codex_cli_rs'
			}
		},
		codexUrl: 'https://chatgpt.com/backend-api/codex',
		/** Subscription usage (what Codex `/status` shows). */
		usageUrl: 'https://chatgpt.com/backend-api/wham/usage'
	}
} as const;

export type Config = ProxyConfig;

export function getConfig(settings: AppSettings): ProxyConfig {
	let envPort: number | undefined;

	if (process.env.PORT) {
		const parsed = parseInt(process.env.PORT, 10);

		if (!Number.isNaN(parsed)) {
			envPort = parsed;
		}
	}

	const hosts = (process.env.UNGATE_HOST ?? '')
		.split(',')
		.map((host) => host.trim())
		.filter((host) => host !== '');

	return {
		port: envPort ?? settings.port,
		hosts: hosts.length > 0 ? hosts : ['0.0.0.0'],
		apiKey: settings.apiKey ?? undefined,
		quietMode: settings.quiet
	};
}
