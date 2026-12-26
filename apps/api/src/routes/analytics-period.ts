import { hoursToMilliseconds } from 'date-fns';

import type { Period } from '@ungate/shared';

const PERIOD_OFFSETS: Record<Exclude<Period, 'all'>, number> = {
	hour: hoursToMilliseconds(1),
	day: hoursToMilliseconds(24),
	week: hoursToMilliseconds(24 * 7),
	month: hoursToMilliseconds(24 * 30)
};

interface PeriodWindow {
	period: Period;
	since: number;
	until: number;
}

export class AnalyticsPeriod {
	/** The analytics window for the `?period=` of a request; unknown values mean the last day. */
	static getWindow(query: unknown): PeriodWindow {
		const period = this.getPeriod((query as Record<string, string | undefined>).period);
		const until = Date.now();
		const window: PeriodWindow = { period, since: 0, until };

		if (period !== 'all') {
			window.since = until - PERIOD_OFFSETS[period];
		}

		return window;
	}

	private static getPeriod(value: string | undefined): Period {
		if (value === 'hour' || value === 'day' || value === 'week' || value === 'month' || value === 'all') {
			return value;
		}

		return 'day';
	}
}
