import { ProtobufWire, type WireField } from './protobuf-wire';
import { ProxyLog } from './proxy-log';

import type { UngateEndpoint } from './ungate-endpoint';

interface MessageLayout {
	name: string;
	conversationId: number;
	requestedModel: number;
}

/** Parsed levels of a message that selects the model, outermost first. */
interface ModelSelection {
	layout: MessageLayout;
	messageFields: WireField[];
	request: WireField;
	requestFields: WireField[];
	requestedModel: WireField;
	modelFields: WireField[];
	modelId: WireField;
	/** Name for Ungate without the effort. */
	ungateModel: string;
}

/** Keyed by the field number inside agent.v1.AgentClientMessage. */
const layouts = new Map<number, MessageLayout>([
	[1, { name: 'run', conversationId: 5, requestedModel: 9 }],
	[8, { name: 'prewarm', conversationId: 2, requestedModel: 9 }]
]);
const requestedModelField = { modelId: 1, parameters: 3, apiKeyCredentials: 4 } as const;
/** The `credentials` oneof of agent.v1.RequestedModel: API key, Azure, Bedrock. */
const credentialFields = new Set([4, 5, 6]);
const apiKeyCredentialsField = { apiKey: 1, baseUrl: 2 } as const;
const parameterField = { id: 1, value: 2 } as const;
/** The catalog names the effort parameter differently across models. */
const effortParameters = new Set(['reasoning_effort', 'effort', 'reasoning']);
/** Ungate reads the effort from the end of the model name. */
const effortLevels = ['low', 'medium', 'high', 'xhigh', 'max'];
const effortAliases = new Map([['extra-high', 'xhigh']]);
const defaultEffort = 'medium';
const claudePrefix = 'claude-';
/** Matches ids equal to the Anthropic ones, such as `claude-opus-5-6`: Ungate restores them by adding `claude-`. */
const builtInClaudePattern = /^claude-([a-z]+(?:-\d+)+)$/;
/** Ungate resolves names with this prefix without its model table. */
const builtInPrefix = 'ungate2-';
/** Anthropic rejects adaptive thinking on these, so Ungate must get their names without an effort. */
const modelsWithoutEffort = new Set(['ungate2-opus-4-5', 'ungate2-haiku-4-5', 'ungate2-sonnet-4']);

/**
 * Rewrites one agent.v1.AgentClientMessage: a built-in `claude-<name>` becomes `ungate2-<name>-<effort>`,
 * because Cursor's server drops the effort before calling the base URL.
 * The Ungate key and tunnel URL replace whatever credentials Cursor sent, so its OpenAI key setting is not needed.
 * Logs only model, effort and conversation id: the messages also carry chat text and API credentials.
 */
export class AgentMessageRewriter {
	constructor(private readonly endpoint: UngateEndpoint) {}

	/**
	 * Returns undefined when the message selects a model Ungate does not serve or Ungate has no Claude account.
	 * Rejects when Ungate is unavailable: the caller must fail the request, because forwarding it would bill the
	 * Cursor plan.
	 */
	public async rewrite(message: Buffer): Promise<Buffer | undefined> {
		const selection = this.findSelection(message);

		if (selection === undefined) {
			return undefined;
		}

		const { layout, messageFields, request, requestFields, requestedModel, modelFields, modelId, ungateModel } = selection;
		const cursorModel = modelId.payload.toString('utf8');
		const conversationId = this.getString(requestFields, layout.conversationId);
		const hasClaudeAccount = await this.endpoint.hasClaudeAccount();

		if (!hasClaudeAccount) {
			ProxyLog.info(`[agent] ${layout.name} ${conversationId}: no Claude account in Ungate, ${cursorModel} sent to Cursor`);

			return undefined;
		}

		let name = ungateModel;

		if (!modelsWithoutEffort.has(ungateModel)) {
			let effort = this.getEffort(modelFields);

			if (effort === undefined || !effortLevels.includes(effort)) {
				ProxyLog.warn(`[agent] ${layout.name} ${conversationId}: no known effort for ${cursorModel}, using ${defaultEffort}`);
				effort = defaultEffort;
			}

			name = `${ungateModel}-${effort}`;
		}

		const keptFields = modelFields.filter((field) => !credentialFields.has(field.number));
		const credentials = await this.encodeCredentials();
		const newModel = Buffer.concat([
			this.replace(keptFields, modelId, ProtobufWire.encodeString(modelId.number, name)),
			credentials
		]);
		const newRequest = this.replace(requestFields, requestedModel, ProtobufWire.encodeBytes(requestedModel.number, newModel));
		const hadCredentials = keptFields.length < modelFields.length;

		ProxyLog.info(
			`[agent] ${layout.name} ${conversationId}: ${cursorModel} -> ${name}, Ungate credentials set, sent by Cursor: ${hadCredentials}`
		);

		return this.replace(messageFields, request, ProtobufWire.encodeBytes(request.number, newRequest));
	}

	/** Messages of other services share the transport, so data that does not parse is not an agent message. */
	private findSelection(message: Buffer): ModelSelection | undefined {
		try {
			return this.parseSelection(message);
		} catch {
			return undefined;
		}
	}

	private parseSelection(message: Buffer): ModelSelection | undefined {
		const messageFields = ProtobufWire.readFields(message);
		const request = messageFields.find((field) => layouts.has(field.number));
		const layout = request && layouts.get(request.number);

		if (request === undefined || layout === undefined) {
			return undefined;
		}

		const requestFields = ProtobufWire.readFields(request.payload);
		const requestedModel = this.findField(requestFields, layout.requestedModel);

		if (requestedModel === undefined) {
			return undefined;
		}

		const modelFields = ProtobufWire.readFields(requestedModel.payload);
		const modelId = this.findField(modelFields, requestedModelField.modelId);

		if (modelId === undefined) {
			return undefined;
		}

		const ungateModel = this.getUngateModel(modelId.payload.toString('utf8'));

		if (ungateModel === undefined) {
			return undefined;
		}

		return { layout, messageFields, request, requestFields, requestedModel, modelFields, modelId, ungateModel };
	}

	private getUngateModel(cursorModel: string): string | undefined {
		const builtInName = builtInClaudePattern.exec(cursorModel)?.[1];

		if (builtInName === undefined) {
			if (cursorModel.startsWith(claudePrefix)) {
				ProxyLog.warn(`[agent] ${cursorModel} is not supported by Ungate, sent to Cursor`);
			}

			return undefined;
		}

		return `${builtInPrefix}${builtInName}`;
	}

	private async encodeCredentials(): Promise<Buffer> {
		const { apiKey, baseUrl } = await this.endpoint.getCredentials();
		const payload = Buffer.concat([
			ProtobufWire.encodeString(apiKeyCredentialsField.apiKey, apiKey),
			ProtobufWire.encodeString(apiKeyCredentialsField.baseUrl, baseUrl)
		]);

		return ProtobufWire.encodeBytes(requestedModelField.apiKeyCredentials, payload);
	}

	private getEffort(modelFields: WireField[]): string | undefined {
		for (const field of modelFields) {
			if (field.number === requestedModelField.parameters) {
				const parameter = ProtobufWire.readFields(field.payload);

				if (effortParameters.has(this.getString(parameter, parameterField.id) ?? '')) {
					const value = this.getString(parameter, parameterField.value) ?? '';

					return effortAliases.get(value) ?? value;
				}
			}
		}

		return undefined;
	}

	private replace(fields: WireField[], target: WireField, replacement: Buffer): Buffer {
		const parts = fields.map((field) => {
			if (field === target) {
				return replacement;
			}

			return field.raw;
		});

		return Buffer.concat(parts);
	}

	private getString(fields: WireField[], fieldNumber: number): string | undefined {
		return this.findField(fields, fieldNumber)?.payload.toString('utf8');
	}

	private findField(fields: WireField[], fieldNumber: number): WireField | undefined {
		return fields.find((field) => field.number === fieldNumber);
	}
}
