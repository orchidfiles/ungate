<script lang="ts">
import IconRotateCcw from 'virtual:icons/lucide/rotate-ccw';

import { getCursorProxyStore } from './cursor-proxy-store.svelte';

const store = getCursorProxyStore();

const statusDotClass: Record<string, string> = {
	stopped: 'bg-surface-400',
	starting: 'bg-warning-500 animate-pulse',
	running: 'bg-success-500',
	error: 'bg-error-500'
};

function handleEnabledChange(event: Event): void {
	const target = event.currentTarget as HTMLInputElement;
	store.setEnabled(target.checked);
}
</script>

<div class="card preset-tonal-surface border border-surface-700/30 p-5 space-y-4">
	<div class="flex items-center justify-between">
		<p class="text-sm font-semibold">Cursor proxy (experimental)</p>
		<div class="flex items-center gap-2">
			<span class="size-2 rounded-full {statusDotClass[store.state.status]}"></span>
			<span class="text-xs text-surface-400 capitalize">{store.state.status}</span>
		</div>
	</div>

	<label class="flex items-start gap-3 cursor-pointer">
		<input
			class="checkbox mt-0.5"
			type="checkbox"
			checked={store.state.enabled}
			onchange={handleEnabledChange} />
		<span class="text-sm leading-5">Route Cursor through the local proxy</span>
	</label>
	<p class="text-xs text-surface-400">
		Your Cursor chats and login token pass through a proxy on this computer. It needs a trusted local certificate. Cursor may
		treat this as a violation of its terms and restrict your account.
	</p>

	{#if store.state.lastError}
		<div class="card preset-tonal-warning p-3">
			<p class="text-sm break-words">{store.state.lastError}</p>
		</div>
	{/if}

	{#if store.state.enabled}
		<button
			class="btn btn-sm preset-outlined-surface-700 hover:preset-filled-surface-500"
			onclick={() => store.restart()}>
			<IconRotateCcw class="size-4" />
			Restart
		</button>
	{/if}
</div>
