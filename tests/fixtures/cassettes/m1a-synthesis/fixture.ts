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
	// The main synthesis connection is deliberately text-only, like the common
	// production configuration: crop-bearing entity cards must reach the
	// vision connection instead — authored on this one, pi-ai would replace
	// the crop images with an omission placeholder and write the appearance
	// card blind. Every crop test asserting image blocks would fail if the
	// wiring regressed back onto the director.
	vision: false,
}

/**
 * Vision connection crop-bearing entity cards run on (spec「插图人物参考」):
 * the production resolves it from the vision-validated `illustration-screening`
 * role. The cassette keys on the request body, so the vision model id must
 * differ from the main one — the crop-bearing card requests replay against
 * their own rows instead of collapsing onto the text-only card's key.
 */
export const visionConnection: TextConnection = {
	...connection,
	model: 'offline-synthesis-visual',
	vision: true,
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

/** Deterministic 1×1 PNG bytes the fixture crops are written from — generated
 * once with sharp, embedded so cassette requests byte-match across machines. */
export const cropPngBase64 =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg=='

/** Project-relative crop paths the persisted crop index points at. */
export const adaCropFullBodyPath =
	'source/imports/illustrations/crops/illustration-1-ada-body.png'
export const adaCropFacePath =
	'source/imports/illustrations/crops/illustration-1-ada-face.png'

export async function seed(
	root: string,
	crossVolume = false,
	// The crop index lands only after the crop pass recognizes characters —
	// a volume's first synthesis honestly runs without it. Tests reproducing
	// that real order seed with `crops: false` and write the index themselves
	// at the moment the crop pass would have completed.
	{ crops = true }: { crops?: boolean } = {},
) {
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
	// Illustration crops (spec「插图人物参考」): Ada's card runs read the
	// cropped references through the vision model, so every project the
	// cassette drives carries her full-body and face crop plus the persisted
	// crop index the synthesis wiring resolves them from. The bytes are a
	// deterministic 1×1 PNG — the cassette's request hash pins exactly them.
	if (crops) await writeCropArtifacts(root)
	for (const preview of previews)
		await project.write(projectFiles.preview(preview.chapterId), preview)
}

/** The persisted crop index exactly as the crop pass writes it once it
 * recognizes Ada — factored out so tests reproducing the real preparation
 * order (synthesis first, crops landing afterwards) write the identical
 * document at that later moment. */
export async function writeCropArtifacts(root: string) {
	using project = await Project.open(root)
	await project.writeFile(
		adaCropFullBodyPath,
		Buffer.from(cropPngBase64, 'base64'),
	)
	await project.writeFile(adaCropFacePath, Buffer.from(cropPngBase64, 'base64'))
	await project.writeFile(
		'source/imports/illustrations/crops/index.json',
		JSON.stringify({
			formatVersion: 1,
			illustrations: [],
			characters: [
				{
					characterId: 'ada',
					bodyCropPath: adaCropFullBodyPath,
					faceCropPath: adaCropFacePath,
					sourceIllustrationId: 'illustration-1',
					sourceCachePath: 'source/imports/illustrations/illustration-1.png',
					bodyBox: { x: 0, y: 0, width: 1, height: 1 },
					faceBox: { x: 0, y: 0, width: 1, height: 1 },
					colorMode: 'color',
					confidence: 0.9,
				},
			],
			failures: [],
		}),
	)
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
	figure: { gender: 'female', age: 'adult' },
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
