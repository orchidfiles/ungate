import { ProtobufWire } from './protobuf-wire';

export interface CatalogPatchOptions {
	sourceModel: string;
	model: string;
	label: string;
}

const responseField = { modelNames: 1, models: 2 } as const;
const modelField = {
	name: 1,
	clientDisplayName: 17,
	serverModelName: 18,
	isUserAdded: 23,
	inputboxShortModelName: 24,
	variants: 30,
	legacySlugs: 36,
	idAliases: 37
} as const;
const variantField = { stringRepresentation: 9, legacySlug: 11 } as const;

/** Adds a copy of a built-in model to a binary aiserver.v1.AvailableModelsResponse. */
export class CatalogPatcher {
	constructor(private readonly options: CatalogPatchOptions) {}

	public patch(response: Buffer): Buffer {
		const { model, sourceModel } = this.options;
		const parts: Buffer[] = [];
		let source: Buffer | undefined;

		for (const field of ProtobufWire.readFields(response)) {
			if (field.number === responseField.modelNames && field.payload.toString('utf8') === model) {
				continue;
			}

			if (field.number === responseField.models) {
				const name = this.getModelName(field.payload);

				if (name === model) {
					continue;
				}

				if (name === sourceModel) {
					source = field.payload;
				}
			}

			parts.push(field.raw);
		}

		if (source === undefined) {
			throw new Error(`${sourceModel} is not in the catalog`);
		}

		parts.push(ProtobufWire.encodeString(responseField.modelNames, model));
		parts.push(ProtobufWire.encodeBytes(responseField.models, this.cloneModel(source)));

		return Buffer.concat(parts);
	}

	private getModelName(model: Buffer): string | undefined {
		const field = ProtobufWire.readFields(model).find((item) => item.number === modelField.name);

		return field?.payload.toString('utf8');
	}

	private cloneModel(source: Buffer): Buffer {
		const { model, label } = this.options;
		const replacements = new Map<number, Buffer>([
			[modelField.name, ProtobufWire.encodeString(modelField.name, model)],
			[modelField.clientDisplayName, ProtobufWire.encodeString(modelField.clientDisplayName, label)],
			[modelField.serverModelName, ProtobufWire.encodeString(modelField.serverModelName, model)],
			[modelField.isUserAdded, ProtobufWire.encodeBoolean(modelField.isUserAdded, true)],
			[modelField.inputboxShortModelName, ProtobufWire.encodeString(modelField.inputboxShortModelName, label)]
		]);
		const dropped = new Set<number>([...replacements.keys(), modelField.legacySlugs, modelField.idAliases]);
		const parts = [...replacements.values()];

		for (const field of ProtobufWire.readFields(source)) {
			if (dropped.has(field.number)) {
				continue;
			}

			if (field.number === modelField.variants) {
				parts.push(ProtobufWire.encodeBytes(modelField.variants, this.cloneVariant(field.payload)));
			} else {
				parts.push(field.raw);
			}
		}

		return Buffer.concat(parts);
	}

	private cloneVariant(source: Buffer): Buffer {
		const { model, sourceModel } = this.options;
		const parts: Buffer[] = [];

		for (const field of ProtobufWire.readFields(source)) {
			if (field.number === variantField.legacySlug) {
				continue;
			}

			if (field.number === variantField.stringRepresentation) {
				const value = field.payload.toString('utf8').replace(sourceModel, model);
				parts.push(ProtobufWire.encodeString(field.number, value));
			} else {
				parts.push(field.raw);
			}
		}

		return Buffer.concat(parts);
	}
}
