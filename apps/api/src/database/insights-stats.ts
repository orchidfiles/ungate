/** Statistics and grouping that `UsageInsightsQuery` applies to rows after SQLite has aggregated them. */
export class InsightsStats {
	/** `sorted` must be in ascending order. */
	static percentile(sorted: number[], p: number): number | null {
		if (sorted.length === 0) return null;
		const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));

		return sorted[index];
	}

	static median(values: number[]): number | null {
		if (values.length === 0) return null;
		const sorted = [...values].sort((a, b) => a - b);
		const mid = Math.floor(sorted.length / 2);

		return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
	}

	/** 1 − Gini over token shares: 1 = perfectly even pool, → 0 = one account does all the work. */
	static poolBalance(tokens: number[]): number | null {
		const values = tokens.filter((value) => value >= 0);
		const total = values.reduce((sum, value) => sum + value, 0);
		if (values.length < 2 || total === 0) return null;

		const sorted = [...values].sort((a, b) => a - b);
		const n = sorted.length;
		const weighted = sorted.reduce((sum, value, index) => sum + (index + 1) * value, 0);
		const gini = (2 * weighted) / (n * total) - (n + 1) / n;
		// Normalize so the maximum possible Gini for n accounts ((n-1)/n) maps to 0.
		const normalized = gini / ((n - 1) / n);

		return Math.max(0, Math.min(1, 1 - normalized));
	}

	/** Groups error text by its leading phrase (before ':' / '(' / digits) so similar errors aggregate. */
	static errorKey(error: string): string {
		const head = error
			.split(/[:(\n]/)[0]
			.replace(/\b\d[\d.,]*\b/g, 'N')
			.replace(/\s+/g, ' ')
			.trim();

		return (head || 'error').slice(0, 80);
	}
}
