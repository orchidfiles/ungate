<script lang="ts">
import { type LogSource, sleep } from '@ungate/shared/frontend';

import { Formatter } from '$shared/formatter';

import { getLogsStore } from './logs-store.svelte';

const store = getLogsStore();

const levelClasses: Record<string, string> = {
	info: 'text-surface-400',
	warn: 'text-warning-500',
	error: 'text-error-500'
};

const sections: { source: LogSource; title: string }[] = [
	{ source: 'api', title: 'API Logs' },
	{ source: 'tunnel', title: 'Tunnel Logs' },
	{ source: 'proxy', title: 'Cursor Proxy Logs' }
];

const copied = $state<Record<LogSource, boolean>>({ api: false, tunnel: false, proxy: false });

async function handleCopy(source: LogSource): Promise<void> {
	await store.copy(source);
	copied[source] = true;
	await sleep(1200);
	copied[source] = false;
}
</script>

<div class="space-y-6">
	{#each sections as { source, title }}
		<div class="space-y-2">
			<div class="flex items-center justify-between">
				<p class="text-sm font-semibold">{title}</p>
				<div class="flex items-center gap-2">
					<button
						class="btn btn-sm preset-tonal-surface"
						onclick={() => void handleCopy(source)}>
						{copied[source] ? 'Copied' : 'Copy logs'}
					</button>
					<button
						class="btn btn-sm preset-tonal-surface"
						onclick={() => store.clear(source)}>
						Clear
					</button>
				</div>
			</div>
			<div class="card preset-tonal-surface border border-surface-700/30 p-4 font-mono text-xs overflow-auto max-h-[35vh]">
				{#if store.logs[source].length === 0}
					<p class="text-surface-400 text-center py-8">No log entries</p>
				{:else}
					{#each store.logs[source] as entry}
						<div class="py-0.5 flex gap-3">
							<span class="text-surface-500 shrink-0">{Formatter.date(entry.timestamp)}</span>
							<span class="uppercase w-12 shrink-0 {levelClasses[entry.level] || 'text-surface-400'}">{entry.level}</span>
							<span class="text-surface-200 break-all">{entry.message}</span>
						</div>
					{/each}
				{/if}
			</div>
		</div>
	{/each}
</div>
