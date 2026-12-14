export interface ProxyConfig {
	port: number;
	/**
	 * Addresses to listen on, from `HOST` (comma-separated); defaults to `['0.0.0.0']` when unset.
	 * Do not place `0.0.0.0` (or `::`) first in a multi-address list: wildcard binds occupy the
	 * port across interfaces, so subsequent addresses fail with `EADDRINUSE`.
	 */
	hosts: string[];
	apiKey?: string;
	quietMode: boolean;
}

export * from './anthropic';
export * from './auth';
export * from './openai';
export * from './proxy';

export type { RequestSource } from '@ungate/shared';
