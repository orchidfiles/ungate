import {
	detectProviderBySourceOrModel,
	getProviderLabel,
	type AnalyticsSummary,
	type ClientUsage,
	type ModelMappingProvider,
	type Period,
	type RequestRecord,
	type TokenSeriesPoint
} from '@ungate/shared/frontend';
import { SvelteSet } from 'svelte/reactivity';

import { Api } from '$shared/api';
import { DEFAULTS } from '$shared/constants';

import { insightsStore } from './insights/insights-store.svelte';
import { RequestModel, type ConfiguredModel } from './request-model';

interface AnalyticsStore {
	readonly summary: AnalyticsSummary | null;
	readonly requests: RequestRecord[];
	readonly filteredRequests: RequestRecord[];
	readonly tokenSeries: TokenSeriesPoint[];
	readonly clientUsage: ClientUsage[];
	readonly availableProviders: ProviderOption[];
	readonly availableModels: ModelOption[];
	/** Models from the settings; the source of the labels shown for requests. */
	readonly configuredModels: ConfiguredModel[];
	period: Period;
	requestLimit: number;
	providerFilter: ProviderFilter;
	modelFilter: string;
	readonly loading: boolean;
	readonly error: string | null;
	load(): Promise<void>;
	reset(): Promise<void>;
}

export type ProviderFilter = 'all' | ModelMappingProvider;

let summary = $state<AnalyticsSummary | null>(null);
let requests = $state<RequestRecord[]>([]);
let tokenSeries = $state<TokenSeriesPoint[]>([]);
let clientUsage = $state<ClientUsage[]>([]);
let configuredModels = $state<ConfiguredModel[]>([]);
let period = $state<Period>(DEFAULTS.period);
let requestLimit = $state(DEFAULTS.requestLimit);
let providerFilter = $state<ProviderFilter>('all');
let modelFilter = $state('');
let loading = $state(false);
let error = $state<string | null>(null);

const detectProviderBySourceOrModelTyped = detectProviderBySourceOrModel as (
	source: RequestRecord['source'],
	model: string
) => ModelMappingProvider;
const apiTyped = Api as {
	fetchTokenSeries(selectedPeriod: Period): Promise<{ period: Period; series: TokenSeriesPoint[] }>;
};

function extractError(e: unknown): string {
	if (e instanceof Error) {
		return e.message;
	}

	return String(e);
}

async function loadSummary(): Promise<void> {
	try {
		summary = await Api.fetchAnalytics(period);
	} catch (e) {
		error = extractError(e);
	}
}

async function loadRequests(): Promise<void> {
	try {
		const data = await Api.fetchRequests(100);
		requests = data.requests;
	} catch (e) {
		error = extractError(e);
	}
}

async function loadTokenSeries(): Promise<void> {
	try {
		const data = await apiTyped.fetchTokenSeries(period);
		tokenSeries = data.series;
	} catch (e) {
		error = extractError(e);
	}
}

async function loadClientUsage(): Promise<void> {
	try {
		clientUsage = (await Api.fetchClientUsage(period)).clients;
	} catch (e) {
		error = extractError(e);
	}
}

async function loadConfiguredModels(): Promise<void> {
	try {
		const settings = await Api.fetchSettings();
		configuredModels = settings.models
			.filter((model) => model.id.trim().length > 0)
			.map((model) => ({
				id: model.id,
				label: model.label,
				upstreamModel: model.upstreamModel,
				provider: model.provider
			}));
	} catch {
		configuredModels = [];
	}
}

async function load(): Promise<void> {
	loading = true;
	error = null;
	await Promise.all([
		loadSummary(),
		loadRequests(),
		loadConfiguredModels(),
		loadTokenSeries(),
		loadClientUsage(),
		insightsStore.load(period)
	]);
	loading = false;
}

async function reset(): Promise<void> {
	await Api.resetAnalytics();
	await load();
}

function filteredRequests(): RequestRecord[] {
	let result = requests;

	if (providerFilter !== 'all') {
		result = result.filter((r) => resolveProviderByRecord(r) === providerFilter);
	}

	if (modelFilter) {
		result = result.filter((r) => RequestModel.isMatch(r, modelFilter, configuredModels));
	}

	return result.slice(0, requestLimit);
}

export interface ModelOption {
	value: string;
	label: string;
}

export interface ProviderOption {
	value: ProviderFilter;
	label: string;
}

const PROVIDER_OPTIONS: ProviderOption[] = [
	{ value: 'all', label: 'All Providers' },
	{ value: 'claude', label: getProviderLabel('claude') },
	{ value: 'openai', label: getProviderLabel('openai') },
	{ value: 'minimax', label: getProviderLabel('minimax') },
	{ value: 'cursor', label: getProviderLabel('cursor') },
	{ value: 'gemini', label: getProviderLabel('gemini') }
];

function availableModels(): ModelOption[] {
	const seen = new SvelteSet<string>();
	const models: ModelOption[] = [];

	for (const model of configuredModels) {
		if (providerFilter !== 'all' && model.provider !== providerFilter) {
			continue;
		}

		if (!seen.has(model.id)) {
			seen.add(model.id);
			models.push({
				value: model.id,
				label: RequestModel.getTitle({ model: model.id }, configuredModels)
			});
		}
	}

	for (const r of requests) {
		if (providerFilter !== 'all' && resolveProviderByRecord(r) !== providerFilter) {
			continue;
		}

		const key = RequestModel.getKey(r);

		if (!seen.has(key)) {
			seen.add(key);
			models.push({ value: key, label: RequestModel.getTitle(r, configuredModels) });
		}
	}

	return models;
}

function resolveProviderByRecord(record: RequestRecord): ModelMappingProvider {
	const configured = RequestModel.getConfigured(record, configuredModels);

	if (configured) {
		return configured.provider;
	}

	return detectProviderBySourceOrModelTyped(record.source, record.model);
}

function validateModelFilter(): void {
	if (!modelFilter) {
		return;
	}

	const hasCurrentModel = availableModels().some((model) => model.value === modelFilter);
	if (!hasCurrentModel) {
		modelFilter = '';
	}
}

export function getAnalyticsStore(): AnalyticsStore {
	const store: AnalyticsStore = {
		get summary() {
			return summary;
		},
		get requests() {
			return requests;
		},
		get filteredRequests() {
			return filteredRequests();
		},
		get availableProviders() {
			return PROVIDER_OPTIONS;
		},
		get availableModels() {
			return availableModels();
		},
		get configuredModels() {
			return configuredModels;
		},
		get period() {
			return period;
		},
		set period(v: Period) {
			period = v;
			void loadSummary();
			void loadTokenSeries();
			void loadClientUsage();
			void insightsStore.load(v);
		},
		get tokenSeries() {
			return tokenSeries;
		},
		get clientUsage() {
			return clientUsage;
		},
		get requestLimit() {
			return requestLimit;
		},
		set requestLimit(v: number) {
			requestLimit = v;
		},
		get providerFilter() {
			return providerFilter;
		},
		set providerFilter(v: ProviderFilter) {
			providerFilter = v;
			validateModelFilter();
		},
		get modelFilter() {
			return modelFilter;
		},
		set modelFilter(v: string) {
			modelFilter = v;
		},
		get loading() {
			return loading;
		},
		get error() {
			return error;
		},
		load,
		reset
	};

	return store;
}
