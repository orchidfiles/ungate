export class RequestCost {
	/**
	 * SQL predicate over a `requests` row (optionally aliased) that is true when its price is unknown:
	 * Cursor requests, and failed requests whose model is routed to Cursor. Failures are stored with
	 * `source = 'error'`, so the model mapping is the only record of which provider they belong to.
	 */
	static unknownCondition(alias?: string): string {
		const prefix = alias ? `${alias}.` : '';

		return `(${prefix}source = 'cursor' OR (${prefix}source = 'error' AND ${prefix}model IN (SELECT id FROM model_mappings WHERE provider = 'cursor')))`;
	}
}
