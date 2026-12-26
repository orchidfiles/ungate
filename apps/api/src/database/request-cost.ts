import type { RequestSource } from '@ungate/shared';

export class RequestCost {
	/** Providers without known prices; their `estimated_cost` is a 0 placeholder, not a price. */
	static isUnknownSource(source: string): boolean {
		const unknown: RequestSource[] = ['cursor', 'gemini'];

		return unknown.some((candidate) => candidate === source);
	}

	/**
	 * SQL predicate over a `requests` row (optionally aliased) that is true when its price is unknown:
	 * Cursor and Gemini requests, and failed requests whose model is routed to them. Failures are stored with
	 * `source = 'error'`, so the model mapping is the only record of which provider they belong to.
	 */
	static unknownCondition(alias?: string): string {
		const prefix = alias ? `${alias}.` : '';

		return `(${prefix}source IN ('cursor', 'gemini') OR (${prefix}source = 'error' AND ${prefix}model IN (SELECT id FROM model_mappings WHERE provider IN ('cursor', 'gemini'))))`;
	}
}
