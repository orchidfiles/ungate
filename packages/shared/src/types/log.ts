import type { LogLevel } from './runtime';
import type { logSourceSchema } from '../schemas/runtime';
import type { z } from 'zod';

export type LogSource = z.infer<typeof logSourceSchema>;

export interface LogEntry {
	timestamp: number;
	level: LogLevel;
	message: string;
}
