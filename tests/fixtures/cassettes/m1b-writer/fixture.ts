import type { ContextPack } from '../../../../packages/creator/src/context/index.js'
import type { TextConnection } from '../../../../packages/creator/src/models/text'
import {
	type ReviewOptions,
	reviewChapter,
	type WriteChapterInput,
	type WriteOptions,
	writeChapterScript,
} from '../../../../packages/creator/src/pipeline/writing'
import { defaultWorkSettings } from '../../../../packages/format/src/model'

/**
 * One fictional chapter and the writer/reviewer connection settings for the
 * synthetic writer cassette. The pipeline is the kernel-era two-step writer
 * (spec §4.3/§4.4): `chapter.plan` once, `scene.write` per scene, then
 * fidelity/style review lanes. Every model reply is authored in `author.ts`;
 * the cassette is not a provider recording.
 */

export const paragraphs = [
	{ id: 'p0001', text: 'At dusk, a paper boat drifted under the bridge.' },
	{ id: 'p0002', text: 'The river carried it past the silent pier.' },
	{
		id: 'p0003',
		text: 'By the first lamplight, it turned toward the open sea.',
	},
]

export const sceneOneNvs = [
	'scene Paper Boat',
	'source p0001-p0002',
	'',
	': At dusk, a paper boat drifted under the bridge.',
	': The river carried it past the silent pier.',
].join('\n')

export const sceneTwoNvs = [
	'scene Lamplight',
	'source p0003-p0003',
	'',
	': By the first lamplight, it turned toward the open sea.',
].join('\n')

const contextPack: ContextPack = {
	chapterId: 'ch0001',
	characters: { voice: [], visual: [] },
	relations: [],
	terms: [],
	locations: [],
	rules: { requirements: '', work: [], chapter: [] },
}

export function chapterInput(): WriteChapterInput {
	return {
		workId: 'work-fixture',
		chapterId: 'ch0001',
		language: 'en',
		paragraphs,
		contextPack,
		settings: {
			...defaultWorkSettings(),
			fidelityReview: true,
			styleReview: true,
		},
		proposeMarks: true,
		preset: { style: '', constraints: '', replacements: [] },
	}
}

export const writer = 'devin-swe-2-1'
export const reviewer = 'deepseek-v4.1-flash'
export const contextWindow = 16384

function connection(
	endpoint: Pick<TextConnection, 'baseUrl' | 'apiKey'>,
	model: string,
	maxOutputTokens?: number,
): TextConnection {
	return {
		...endpoint,
		format: 'openai-completions',
		model,
		contextWindow,
		...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
		compat: 'auto',
	}
}

/**
 * One bag of options structurally satisfying both `WriteOptions` (through
 * `connection`) and `ReviewOptions` (through `writer`/`reviewer`); the two
 * pipelines pick the fields they own.
 */
export type FixtureOptions = WriteOptions & ReviewOptions

export function fixtureOptions(
	fetch: typeof globalThis.fetch,
	endpoint: Pick<TextConnection, 'baseUrl' | 'apiKey'> = {
		baseUrl: 'https://relay.invalid/v1',
		apiKey: 'offline-placeholder',
	},
	maxOutputTokens?: number,
): FixtureOptions {
	let id = 0
	const script = {
		assets: [],
		speakers: [] as string[],
		customMarks: [] as string[],
		makeId: (size: number) => (++id).toString(16).padStart(size, '0'),
	}
	return {
		fetch,
		connection: connection(endpoint, writer, maxOutputTokens),
		writer: connection(endpoint, writer, maxOutputTokens),
		reviewer: connection(endpoint, reviewer),
		script,
	} as FixtureOptions
}

/**
 * Drive the whole recorded flow: write the chapter, then review the draft —
 * the exact sequence the cassette covers.
 */
export async function runRecording(options: FixtureOptions) {
	const input = chapterInput()
	const result = await writeChapterScript(input, options)
	const review = await reviewChapter(
		{
			chapterId: input.chapterId,
			language: input.language,
			paragraphs: input.paragraphs,
			settings: input.settings,
		},
		{ scenes: result.compiled },
		options,
	)
	return { write: result, review }
}
