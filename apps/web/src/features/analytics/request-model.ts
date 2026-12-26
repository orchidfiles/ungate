import type { ModelMappingConfig, RequestRecord } from '@ungate/shared/frontend';

export type ConfiguredModel = Pick<ModelMappingConfig, 'id' | 'label' | 'provider' | 'upstreamModel'>;

export type ModelIdentity = Pick<RequestRecord, 'model' | 'mappingId'>;

/**
 * Names for requests that match no configured model: rows recorded before the mapping id was stored and
 * removed mappings. New models do not belong here, their labels come from the model settings.
 */
const LEGACY_MODEL_LABELS: Record<string, string> = {
	'gpt-6-astra': 'GPT-6 Astra',
	// GPT-5.6 OpenAI series
	'gpt-5.6': 'GPT-5.6',
	'gpt-5.6-sol': 'GPT-5.6 Sol',
	'gpt-5.6-terra': 'GPT-5.6 Terra',
	'gpt-5.6-luna': 'GPT-5.6 Luna',
	// 4.8 series (used as-is)
	'claude-opus-4-8': 'Claude Opus 4.8',
	// 4.7 series (used as-is)
	'claude-opus-4-7': 'Claude Opus 4.7',
	// 4.6 series (used as-is)
	'claude-opus-4-6': 'Claude Opus 4.6',
	'claude-sonnet-4-6': 'Claude Sonnet 4.6',
	// 4.5 series: dated variants (these are what normalizeModelName actually stores)
	'claude-opus-4-5-20251101': 'Claude Opus 4.5',
	'claude-sonnet-4-5-20250929': 'Claude Sonnet 4.5',
	'claude-haiku-4-5-20251001': 'Claude Haiku 4.5',
	// 4 series (legacy)
	'claude-opus-4': 'Claude Opus 4',
	'claude-sonnet-4': 'Claude Sonnet 4',
	'claude-haiku-4': 'Claude Haiku 4',
	// 3.5 series
	'claude-opus-3-5': 'Claude Opus 3.5',
	'claude-sonnet-3-5': 'Claude Sonnet 3.5',
	'claude-haiku-3-5': 'Claude Haiku 3.5',
	// 3 series
	'claude-opus-3': 'Claude Opus 3',
	'claude-sonnet-3': 'Claude Sonnet 3',
	'claude-haiku-3': 'Claude Haiku 3',
	// MiniMax
	'MiniMax-Lite': 'MiniMax Lite',
	MiniMax: 'MiniMax'
};

/** Resolves how a recorded request is named, grouped and filtered, using the labels from the model settings. */
export class RequestModel {
	/** Mapping id when known, else the recorded model name. */
	static getKey(request: ModelIdentity): string {
		return request.mappingId ?? request.model;
	}

	static getConfigured(request: ModelIdentity, configured: ConfiguredModel[]): ConfiguredModel | undefined {
		const key = this.getKey(request);

		return configured.find((model) => model.id === key);
	}

	static getName(request: ModelIdentity, configured: ConfiguredModel[]): string {
		const match = this.getConfigured(request, configured);

		if (match) {
			return match.label.trim() || match.id;
		}

		return this.getLegacyName(request.model);
	}

	/** Mapping id or recorded model name; empty when it would repeat the name. */
	static getSlug(request: ModelIdentity, configured: ConfiguredModel[]): string {
		const key = this.getKey(request);

		if (key === this.getName(request, configured)) {
			return '';
		}

		return key;
	}

	static getTitle(request: ModelIdentity, configured: ConfiguredModel[]): string {
		const name = this.getName(request, configured);
		const slug = this.getSlug(request, configured);

		if (!slug) {
			return name;
		}

		return `${name} · ${slug}`;
	}

	/** Names by request key. The slug is added only where several keys share a name, to keep legends short. */
	static getChartNames(requests: ModelIdentity[], configured: ConfiguredModel[]): Map<string, string> {
		const byKey = new Map(requests.map((request) => [this.getKey(request), request]));
		const counts = new Map<string, number>();

		for (const request of byKey.values()) {
			const name = this.getName(request, configured);
			counts.set(name, (counts.get(name) ?? 0) + 1);
		}

		const names = new Map<string, string>();

		for (const [key, request] of byKey) {
			const name = this.getName(request, configured);

			if ((counts.get(name) ?? 0) > 1) {
				names.set(key, this.getTitle(request, configured));
			} else {
				names.set(key, name);
			}
		}

		return names;
	}

	/**
	 * Whether a request belongs to the selected filter value (a request key). OpenAI rows without a mapping
	 * id may hold the upstream name, so they also match every OpenAI mapping of that upstream.
	 */
	static isMatch(request: ModelIdentity, filter: string, configured: ConfiguredModel[]): boolean {
		if (this.getKey(request) === filter) {
			return true;
		}

		if (request.mappingId) {
			return false;
		}

		const selected = configured.find((model) => model.id === filter);

		return selected?.provider === 'openai' && selected.upstreamModel === request.model;
	}

	private static getLegacyName(raw: string): string {
		const label = LEGACY_MODEL_LABELS[raw];

		if (label) {
			return label;
		}

		// "claude-sonnet-5" → "Claude Sonnet 5"
		const genericMatch = /^claude-(opus|sonnet|haiku)-(\d+)$/i.exec(raw);

		if (genericMatch) {
			const [, tier, version] = genericMatch;

			return `Claude ${tier.charAt(0).toUpperCase() + tier.slice(1)} ${version}`;
		}

		const miniMaxMatch = /^MiniMax-([A-Za-z0-9.]+)$/i.exec(raw);

		if (miniMaxMatch) {
			return `MiniMax ${miniMaxMatch[1]}`;
		}

		return raw;
	}
}
