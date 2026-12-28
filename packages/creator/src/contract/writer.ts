import {
	arr,
	bool,
	compile,
	int,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { entityId, workId } from '@novelive/format/model'
import { writerSettings } from './settings'

export const writerPreparationTools = [
	'source_read',
	'source_search',
	'bible_read',
	'bible_search',
	'script_read_chapter',
	'script_read_context',
	'script_search',
	'craft_read',
	'rules_list',
	'writer_config_read',
	'crew_delegate',
] as const

const label = str({ minLength: 1 })
const block = obj({
	id: label,
	name: label,
	enabled: bool(),
	role: oneOf(['system', 'user']),
	position: oneOf(['system_start', 'before_body', 'message_depth', 'end']),
	depth: opt(int({ minimum: 0 })),
	content: str(),
	source: oneOf([
		'custom',
		'style',
		'constraints',
		'notes',
		'bible',
		'source',
		'context',
	]),
})
export type WriterBlock = Static<typeof block>
export const writerPresetSchema = obj({
	id: label,
	name: label,
	writerSettings,
	preparationTools: opt(
		arr(oneOf(writerPreparationTools), { uniqueItems: true }),
	),
	blocks: arr(block),
})
export const writerPreset = compile(writerPresetSchema)
export type WriterPreset = Static<typeof writerPresetSchema>
export const writerCatalogSchema = obj({
	presets: arr(writerPresetSchema),
	defaultId: nullable(label),
})
export type WriterCatalog = Static<typeof writerCatalogSchema>
const selection = obj({ id: nullable(label) })
const trial = obj({
	preset: writerPresetSchema,
	workId: opt(workId),
	chapterId: opt(entityId),
	sceneId: opt(entityId),
	sampleText: opt(label),
})
const comparison = obj({
	beforeText: str(),
	afterText: str(),
	diff: str(),
	validation: obj({ ok: bool(), issues: arr(str()) }),
})
export type WriterComparison = Static<typeof comparison>
export const writerCommands = {
	'writer.presets.list': {
		input: obj({ workId: opt(workId) }),
		output: obj({
			presets: arr(writerPresetSchema),
			defaultId: nullable(label),
			selectedId: nullable(label),
			overrideId: nullable(label),
		}),
	},
	'writer.presets.save': {
		input: obj({ preset: writerPresetSchema }),
		output: writerPresetSchema,
	},
	'writer.presets.copy': {
		input: obj({ id: label, name: label }),
		output: writerPresetSchema,
	},
	'writer.presets.delete': {
		input: obj({ id: label }),
		output: writerCatalogSchema,
	},
	'writer.presets.default': { input: selection, output: writerCatalogSchema },
	'writer.presets.select': {
		input: obj({ workId, id: nullable(label) }),
		output: selection,
	},
	// Native pickers handle paths. Exchange a single UTF-8 JSON file, never an arbitrary host path.
	'writer.presets.import': {
		input: obj({ json: label }),
		output: writerPresetSchema,
	},
	'writer.presets.export': {
		input: obj({ id: label }),
		output: obj({ fileName: label, json: label }),
	},
	'writer.presets.preview': {
		input: trial,
		output: obj({
			messages: arr(
				obj({ role: oneOf(['system', 'user', 'assistant']), content: str() }),
			),
		}),
	},
	'writer.presets.test': { input: trial, output: comparison },
}
