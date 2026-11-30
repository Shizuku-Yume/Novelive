import type { TextConnection } from '../../../../packages/creator/src/models/text'
import { Project } from '../../../../packages/creator/src/project'
import {
	type ChapterPreview,
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '../../../../packages/format/src/model'

export const connection: TextConnection = {
	format: 'openai-completions',
	model: 'offline-synthesis',
	contextWindow: 16384,
	baseUrl: 'https://relay.invalid/v1',
	compat: 'auto',
	apiKey: 'offline-placeholder',
}
export const scope = { level: 'series' } as const
export const candidateTower = {
	id: 'tower',
	name: 'Paper Tower',
	description: 'A tower on the shore.',
	status: 'candidate',
} as const
export const chapters = ['c1', 'c2']
export const workId = '00000000-0000-0000-0000-000000000002'
export const confirmed = {
	id: 'ada',
	name: 'Ada',
	aliases: [],
	status: 'confirmed',
	identity: 'Cartographer',
	firstSeenChapter: 'c1',
} as const
export const term = {
	id: 'tower',
	original: 'Paper Tower',
	written: 'Paper Tower',
	category: 'place',
	status: 'confirmed',
	firstSeenChapter: 'c1',
} as const

/**
 * Source paragraphs per chapter. The entity-card verification corpus comes
 * from these exact strings through the project SourceIndex; voice quotes in
 * the cassette replies are verbatim substrings of them.
 */
export const chapterParagraphs: Record<string, { id: string; text: string }[]> =
	{
		c1: [
			{
				id: 'p0001',
				text: 'Ada found a brass key in the sand below Paper Tower.',
			},
			{
				id: 'p0002',
				text: 'Ada: "The tower lock is old, but this key might fit."',
			},
			{
				id: 'p0003',
				text: 'Ada: "Every chart I draw starts from this shore."',
			},
		],
		c2: [
			{
				id: 'p0001',
				text: 'Ada took command of the shore crew and opened the tower gate.',
			},
			{
				id: 'p0002',
				text: 'Ada: "Paper Tower stands open; the sea can come in."',
			},
			{
				id: 'p0003',
				text: 'Bo waited inside the tower hall, watching the tide.',
			},
		],
	}

export const previews: ChapterPreview[] = chapters.map((chapterId, index) => ({
	formatVersion,
	chapterId,
	summary:
		index === 0
			? 'Ada found a key near Paper Tower.'
			: 'Ada took command and opened the tower.',
	characters: [
		{
			name: 'Ada',
			aliases: [],
			description:
				index === 0
					? 'A cartographer who finds the key.'
					: 'She takes command and opens the tower.',
			evidence: chapterParagraphs[chapterId].map(({ id }) => id),
		},
		// Bo appears only in c2 with a single mention: the deterministic
		// importance score lands in the borderline band, so his keep/drop is
		// adjudicated by the model — the cassette exercises that path.
		...(index === 1
			? [
					{
						name: 'Bo',
						aliases: [],
						description: 'A man waiting inside the tower.',
						evidence: ['p0003'],
					},
				]
			: []),
	],
	locations: [
		{
			name: 'Paper Tower',
			aliases: [],
			description: 'A tower on the shore.',
			evidence: ['p0001'],
		},
	],
	timelineNotes: [],
	foreshadowingHints: [],
}))

export const planted = {
	id: 'old-key',
	description: 'The key foreshadows opening the tower.',
	status: 'candidate',
	plantedChapter: 'earlier',
} as const

export async function seed(root: string, crossVolume = false) {
	using project = await Project.create(root, {
		formatVersion,
		seriesId: 'paper',
		title: 'Paper Sea',
		volumeIds: crossVolume ? ['v0', 'v1'] : ['v1'],
	})
	if (crossVolume) {
		const earlierWorkId = '00000000-0000-0000-0000-000000000001'
		await project.write(projectFiles.volume('v0'), {
			formatVersion,
			volumeId: 'v0',
			title: 'First volume',
			workIds: [earlierWorkId],
		})
		await project.write(projectFiles.work('v0', earlierWorkId), {
			formatVersion,
			workId: earlierWorkId,
			title: 'First volume',
			chapterIds: ['earlier'],
			version: 0,
			minReaderVersion: 1,
			appVersion: '0.1.0',
			language: 'en',
			settings: defaultWorkSettings(),
		})
		await project.write(projectFiles.foreshadowing(scope), {
			formatVersion,
			entries: [planted],
		})
	}
	await project.write(projectFiles.volume('v1'), {
		formatVersion,
		volumeId: 'v1',
		title: crossVolume ? 'Second volume' : 'Only volume',
		workIds: [workId],
	})
	await project.write(projectFiles.work('v1', workId), {
		formatVersion,
		workId,
		title: 'Paper Sea',
		chapterIds: chapters,
		version: 0,
		minReaderVersion: 1,
		appVersion: '0.1.0',
		language: 'en',
		settings: defaultWorkSettings(),
	})
	for (const chapterId of chapters) {
		await project.write(
			projectFiles.chapter({ volumeId: 'v1', workId, chapterId }),
			{
				formatVersion,
				chapterId,
				title: chapterId,
				sceneIds: [],
				paragraphIds: chapterParagraphs[chapterId].map(({ id }) => id),
				cg: [],
			},
		)
		await project.writeFile(
			projectFiles.chapterText(chapterId),
			`${chapterParagraphs[chapterId].map(({ text }) => text).join('\n\n')}\n`,
		)
	}
	await project.write(projectFiles.character(scope, 'ada'), {
		formatVersion,
		entries: [{ ...confirmed, aliases: [] }],
	})
	await project.write(projectFiles.glossary(scope), {
		formatVersion,
		entries: [term],
	})
	for (const preview of previews)
		await project.write(projectFiles.preview(preview.chapterId), preview)
}

export const progress = [
	{ chapterId: 'c1', progress: 'Ada finds a key.' },
	{ chapterId: 'c2', progress: 'Ada opens the tower.' },
]

/** The card submission the cassette returns for Ada's entity-card run. */
export const adaCard = {
	aliases: [],
	description: 'A cartographer who takes command of the shore crew.',
	personality: 'Resourceful and decisive.',
	evidence: [
		{ chapterId: 'c1', paragraphId: 'p0001' },
		{ chapterId: 'c2', paragraphId: 'p0001' },
	],
	relations: [],
	voice: {
		samples: [
			{
				chapterId: 'c1',
				paragraphId: 'p0002',
				quote: 'The tower lock is old, but this key might fit.',
			},
			{
				chapterId: 'c1',
				paragraphId: 'p0003',
				quote: 'Every chart I draw starts from this shore.',
			},
		],
		notes: 'Speaks in short practical statements.',
	},
	visual: {
		anchors: ['Carries a brass key', 'Wears a shore crew coat'],
		costumes: [
			{
				id: 'shore-coat',
				description: 'The shore crew coat she wears on the strand.',
			},
		],
	},
}

/** The card submission the cassette returns for the Paper Tower card run. */
export const towerCard = {
	aliases: [],
	description: 'A tower on the shore built over the sea.',
	evidence: [{ chapterId: 'c1', paragraphId: 'p0001' }],
	relations: [],
}

/** The arcs-pass submission: one arc, per-chapter timeline, one glossary term. */
export const arcsSubmission = {
	arcs: [
		{
			id: 'the-key',
			title: 'The key',
			summary: 'Ada finds the key and opens Paper Tower.',
			firstChapterId: 'c1',
			lastChapterId: 'c2',
		},
	],
	timeline: [
		{ id: 'ada_finds_key', chapterId: 'c1', event: 'Ada finds the key.' },
		{
			id: 'ada_opens_tower',
			chapterId: 'c2',
			event: 'Ada opens the tower.',
		},
	],
	foreshadowing: [],
	glossary: [
		{
			id: 'key',
			original: 'brass key',
			written: 'Brass Key',
			category: 'object',
			firstSeenChapter: 'c1',
		},
	],
}
