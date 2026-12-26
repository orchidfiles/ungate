<script lang="ts">
import IconExternalLink from 'virtual:icons/lucide/external-link';
import IconLoader from 'virtual:icons/lucide/loader-circle';

import { Api } from '$shared/api';

import { getSettingsUiStore } from '../settings/settings-ui-store.svelte';

import { accountStores } from './account-store.svelte';
import AccountManager from './AccountManager.svelte';

import type { GeminiOAuthClientStatus } from '@ungate/shared/frontend';

const store = accountStores.gemini;
const uiStore = getSettingsUiStore();

let client = $state<GeminiOAuthClientStatus | null>(null);
let clientId = $state('');
let clientSecret = $state('');
let clientBusy = $state(false);
let clientError = $state<string | null>(null);

async function runClientAction(action: () => Promise<GeminiOAuthClientStatus>): Promise<void> {
	clientBusy = true;
	clientError = null;

	try {
		client = await action();
		clientId = '';
		clientSecret = '';
	} catch (error) {
		clientError = Api.errorMessage(error);
	} finally {
		clientBusy = false;
	}
}

$effect(() => {
	void runClientAction(() => Api.geminiClientStatus());
});

// Keep the provider tab indicator in sync with polled account state (automatic switches, other windows).
$effect(() => {
	uiStore.setAuthorized('gemini', store.authorized);
});
</script>

<div class="card preset-tonal-surface border border-surface-700/30 p-5">
	<AccountManager
		store={store}
		providerName="Gemini"
		providerSite="accounts.google.com">
		{#snippet loginPanel()}
			<div class="space-y-3">
				<div class="flex items-center gap-2 text-sm text-surface-400">
					<IconLoader class="size-4 animate-spin" />
					{#if store.login.resumed}
						Waiting for the pending Google login to finish in the browser...
					{:else}
						Waiting for authorization in the browser...
					{/if}
				</div>
				<div class="flex flex-wrap items-center gap-3">
					{#if store.login.authUrl}
						<a
							href={store.login.authUrl}
							target="_blank"
							rel="noopener noreferrer"
							class="anchor flex items-center gap-1 text-sm">
							<IconExternalLink class="size-3.5" />
							Open authorization page again
						</a>
					{/if}
					<button
						class="btn btn-sm preset-outlined-surface-700 hover:preset-filled-surface-500"
						type="button"
						onclick={() => void store.cancelLogin()}>
						{store.login.resumed ? 'Cancel that login' : 'Cancel'}
					</button>
				</div>
			</div>
		{/snippet}
	</AccountManager>
	<div class="mt-4 space-y-3 border-t border-surface-700/30 pt-4">
		<p class="text-sm font-semibold">OAuth client</p>
		{#if client?.source}
			<p class="break-all text-xs text-surface-400">
				<span class="font-mono">{client.clientId}</span>
				{client.source === 'environment' ? '(from the API environment)' : '(saved here)'}
			</p>
		{:else if client}
			<p class="text-xs text-surface-400"
				>Sign-in needs your own Antigravity-compatible OAuth client. Ungate does not include one.</p>
		{/if}
		{#if client?.source === 'dashboard'}
			<button
				class="btn btn-sm preset-outlined-surface-700"
				type="button"
				disabled={clientBusy}
				onclick={() => void runClientAction(() => Api.geminiClientRemove())}>Remove client</button>
		{:else if client}
			<form
				class="space-y-2"
				onsubmit={(event) => {
					event.preventDefault();
					void runClientAction(() => Api.geminiClientSave(clientId, clientSecret));
				}}>
				<input
					class="input text-sm font-mono"
					type="text"
					aria-label="Client ID"
					placeholder="Client ID (….apps.googleusercontent.com)"
					autocomplete="off"
					bind:value={clientId} />
				<input
					class="input text-sm font-mono"
					type="password"
					aria-label="Client secret"
					placeholder="Client secret"
					autocomplete="off"
					bind:value={clientSecret} />
				<button
					class="btn btn-sm preset-filled-primary-500"
					type="submit"
					disabled={clientBusy || !clientId.trim() || !clientSecret.trim()}>Save client</button>
			</form>
		{/if}
		{#if clientError}
			<p class="text-xs text-error-400">{clientError}</p>
		{/if}
	</div>
	<p class="mt-4 text-xs text-surface-400">
		Signs in with Google through Antigravity, not the retired consumer Gemini CLI flow. This integration is experimental and not
		endorsed by Google. Google's terms prohibit third-party use of Antigravity OAuth; using it may result in account suspension.
		Existing Gemini CLI accounts must reconnect with Antigravity.
	</p>
</div>
