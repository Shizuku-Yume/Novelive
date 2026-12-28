import { isDeepStrictEqual } from 'node:util'
import {
	type Chapter,
	type ChapterRef,
	projectFiles,
} from '@novelive/format/model'
import {
	assignScriptIds,
	type CompiledScene,
	type CompileOptions,
	compileScript,
	type Diagnostic,
	formatScript,
	parseScript,
	type Scene,
} from '@novelive/format/script'
import {
	type ChapterRecord,
	commitDomainWrite,
	type DomainProject,
	isFsError,
	type MessageFocus,
	validateDomainDocument,
} from '../project'
import { advanceSceneRefs, replaceSceneRefs, sceneRefs } from '../publication'
import { chainDelivery, detached, frozenScene, saveDetached } from './chain'
import { type DownstreamConflict, detectActiveDownstream } from './downstream'
import { withChapterWriteLock } from './locks'

export type DomainScriptErrorCode =
	| 'invalid_script'
	| 'scene_not_found'
	| 'chapter_not_found'
	| 'revision_mismatch'

export class DomainScriptError extends Error {
	readonly code: DomainScriptErrorCode
	readonly diagnostics?: readonly Diagnostic[]

	constructor(
		code: DomainScriptErrorCode,
		message: string,
		options?: { diagnostics?: readonly Diagnostic[]; cause?: unknown },
	) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : undefined,
		)
		this.name = 'DomainScriptError'
		this.code = code
		this.diagnostics = options?.diagnostics
	}
}

export interface ValidateSceneScriptOptions {
	customMarks?: Iterable<string>
	compile?: CompileOptions
}

export interface ValidateSceneScriptResult {
	ok: boolean
	scenes: Scene[]
	compiledScenes?: CompiledScene[]
	diagnostics: Diagnostic[]
	errors: Diagnostic[]
	warnings: Diagnostic[]
}

export interface ReadSceneScriptResult {
	sceneId: string
	path: string
	source: string
	scenes: Scene[]
	diagnostics: Diagnostic[]
}

export interface ReadChapterScriptsScene {
	sceneId: string
	path: string
	source: string
	parsed: Scene[]
	diagnostics: Diagnostic[]
}

export interface ReadChapterScriptsResult {
	chapter: Chapter
	chapterRecord: ChapterRecord | undefined
	scenes: ReadChapterScriptsScene[]
}

export interface SaveSceneScriptInput {
	ref: ChapterRef
	sceneId: string
	source: string
	actor?: string
	expectedRevision?: number
	customMarks?: Iterable<string>
	relatedAssetIds?: readonly string[]
	focus?: MessageFocus
	signal?: AbortSignal
	/** 正文删空、并进这一场的场次，从本章去掉。 */
	removed?: readonly string[]
	/** 新场次排在哪一场后面；不填放在章末。 */
	after?: string
	/** 自动为缺少行尾 #xxxx 锚点的台词/旁白行分配稳定 4 位十六进制编号（保留已有编号与旧版同位编号）。 */
	assignLineIds?: boolean
	/** The tool records its change card and proposal in this same synchronous transaction. */
	onRecord?: (saved: SaveSceneScriptResult, sceneIndex: number) => void
}

export interface SaveSceneScriptResult {
	sceneId: string
	path: string
	revision: number
	previousSource: string | undefined
	warnings: Diagnostic[]
	downstreamConflict: DownstreamConflict
	syncEntryIds: string[]
}

function splitDiagnostics(diagnostics: readonly Diagnostic[]) {
	const errors: Diagnostic[] = []
	const warnings: Diagnostic[] = []
	for (const diagnostic of diagnostics) {
		if (diagnostic.code.startsWith('W_')) {
			warnings.push(diagnostic)
		} else {
			errors.push(diagnostic)
		}
	}
	return { errors, warnings }
}
function ensureSceneLineIds(
	source: string,
	parsedScenes: readonly Scene[],
	previousSource?: string,
	customMarks?: Iterable<string>,
): string {
	const missingId = parsedScenes.some((scene) =>
		scene.lines.some((line) => line.type !== 'action' && !line.id),
	)
	if (!missingId) return source
	const previous = previousSource
		? parseScript(previousSource, {
				customMarks: customMarks ? Array.from(customMarks) : undefined,
			}).scenes
		: []
	const assigned = assignScriptIds(parsedScenes, { previous })
	return formatScript(assigned.scenes)
}

export function validateSceneScript(
	nvsSource: string,
	options?: ValidateSceneScriptOptions,
): ValidateSceneScriptResult {
	if (options?.compile) {
		const compileOptions: CompileOptions = options.customMarks
			? {
					...options.compile,
					customMarks: options.compile.customMarks ?? options.customMarks,
				}
			: options.compile
		const compiled = compileScript(nvsSource, compileOptions)
		const { errors, warnings } = splitDiagnostics(compiled.diagnostics)
		if (compiled.ok) {
			return {
				ok: errors.length === 0,
				scenes: compiled.scenes.map((item) => item.scene),
				compiledScenes: compiled.scenes,
				diagnostics: compiled.diagnostics,
				errors,
				warnings,
			}
		}
		const parsed = parseScript(nvsSource, {
			customMarks: compileOptions.customMarks,
		})
		return {
			ok: false,
			scenes: parsed.scenes,
			diagnostics: compiled.diagnostics,
			errors,
			warnings,
		}
	}

	const parsed = parseScript(nvsSource, { customMarks: options?.customMarks })
	const { errors, warnings } = splitDiagnostics(parsed.diagnostics)
	return {
		ok: errors.length === 0,
		scenes: parsed.scenes,
		diagnostics: parsed.diagnostics,
		errors,
		warnings,
	}
}

async function readSceneText(
	project: DomainProject,
	scenePath: string,
): Promise<string | undefined> {
	try {
		const raw = await project.readFile(scenePath)
		return raw.toString('utf8')
	} catch (error) {
		if (isFsError(error, 'ENOENT')) {
			return undefined
		}
		throw error
	}
}

export async function readSceneScript(
	project: DomainProject,
	ref: ChapterRef,
	sceneId: string,
): Promise<ReadSceneScriptResult> {
	const path = projectFiles.scene(ref, sceneId)
	const source =
		frozenScene(project, ref, sceneId) ?? (await readSceneText(project, path))
	if (source === undefined) {
		throw new DomainScriptError(
			'scene_not_found',
			`Scene "${sceneId}" not found at ${path}`,
		)
	}
	const { scenes, diagnostics } = parseScript(source)
	return {
		sceneId,
		path,
		source,
		scenes,
		diagnostics,
	}
}

export async function readChapterScripts(
	project: DomainProject,
	ref: ChapterRef,
): Promise<ReadChapterScriptsResult> {
	const chapter =
		detached(project, ref)?.snapshot?.chapter ??
		(await project.readOptional(projectFiles.chapter(ref)))
	if (!chapter) {
		throw new DomainScriptError(
			'chapter_not_found',
			`Chapter "${ref.chapterId}" not found`,
		)
	}
	const chapterRecord = project.store.getChapter(ref.workId, ref.chapterId)
	const scenes = await Promise.all(
		chapter.sceneIds.map(async (sceneId) => {
			const scene = await readSceneScript(project, ref, sceneId)
			return {
				sceneId: scene.sceneId,
				path: scene.path,
				source: scene.source,
				parsed: scene.scenes,
				diagnostics: scene.diagnostics,
			}
		}),
	)
	return {
		chapter,
		chapterRecord,
		scenes,
	}
}

function checkedScript(source: string, customMarks?: Iterable<string>) {
	const validation = validateSceneScript(source, {
		customMarks,
	})
	if (!validation.ok) {
		throw new DomainScriptError(
			'invalid_script',
			validation.errors[0]?.message ?? 'Invalid scene script',
			{ diagnostics: validation.diagnostics },
		)
	}
	return validation
}

type SceneReplacement = Pick<
	SaveSceneScriptInput,
	'ref' | 'sceneId' | 'source' | 'customMarks' | 'actor'
> & { previousSource: string }

function sameStaging(before: string, after: string) {
	const actions = /^[^\S\r\n]*@(?!caption\b).*$/gm
	return isDeepStrictEqual(before.match(actions), after.match(actions))
}

/** 名牌和正文替换不动演出指令，沿用编译后的素材编号。 */
export function prepareSceneReplacement(
	project: DomainProject,
	input: SceneReplacement,
) {
	const { ref, sceneId, source } = input
	const validation = checkedScript(source, input.customMarks)
	const keepRefs = sameStaging(input.previousSource, source)
	return {
		path: projectFiles.scene(ref, sceneId),
		record() {
			if (detached(project, ref))
				throw new DomainScriptError(
					'revision_mismatch',
					'当前执行已与现稿分离，请重新读取剧本。',
				)
			return recordSceneScript(
				project,
				input,
				validation,
				keepRefs,
				input.previousSource,
			)
		},
	}
}

function recordSceneScript(
	project: DomainProject,
	input: SaveSceneScriptInput,
	validation: ValidateSceneScriptResult,
	keepRefs: boolean,
	previousSource?: string,
) {
	const { ref, sceneId, removed = [] } = input
	const scenePath = projectFiles.scene(ref, sceneId)
	const revision = project.store.bumpChapterRevision(ref.workId, ref.chapterId)
	if (keepRefs) advanceSceneRefs(project.database, ref, revision)
	else
		replaceSceneRefs(
			project.database,
			ref,
			revision,
			sceneId,
			validation.scenes.flatMap((s) => sceneRefs(s, sceneId)),
		)
	for (const id of removed)
		replaceSceneRefs(project.database, ref, revision, id, [])
	const downstreamConflict = detectActiveDownstream(
		project,
		ref.workId,
		ref.chapterId,
		{ relatedAssetIds: input.relatedAssetIds },
	)

	const summary: Record<string, unknown> = {
		kind: 'script_saved',
		chapterId: ref.chapterId,
		sceneId,
		revision,
	}
	if (downstreamConflict.requiresProducerDecision) {
		summary.downstreamConflict = downstreamConflict
	}

	const syncEntries = project.store.emitSyncEntry({
		workId: ref.workId,
		targetRole: 'writer',
		anchorKind: 'chapter',
		anchorId: ref.chapterId,
		actor: input.actor ?? 'user',
		summary,
		focus: input.focus,
		alsoNotifyProducer: downstreamConflict.requiresProducerDecision,
	})

	const result = {
		sceneId,
		path: scenePath,
		revision,
		previousSource,
		warnings: validation.warnings,
		downstreamConflict,
		syncEntryIds: syncEntries.map((entry) => entry.entryId),
	}
	return result
}

export function saveSceneScript(
	project: DomainProject,
	input: SaveSceneScriptInput,
): Promise<SaveSceneScriptResult> {
	const { ref, sceneId, source } = input
	return withChapterWriteLock(project, ref.workId, ref.chapterId, async () => {
		input.signal?.throwIfAborted()
		const chapterRecord = project.store.getChapter(ref.workId, ref.chapterId)
		const chapterDoc = await project.readOptional(projectFiles.chapter(ref))
		if (!chapterRecord && !chapterDoc) {
			throw new DomainScriptError(
				'chapter_not_found',
				`Chapter "${ref.chapterId}" not found in work "${ref.workId}"`,
			)
		}

		if (input.expectedRevision !== undefined) {
			const currentRevision = chapterRecord?.revision ?? 0
			if (currentRevision !== input.expectedRevision) {
				throw new DomainScriptError(
					'revision_mismatch',
					`Expected chapter "${ref.chapterId}" revision ${input.expectedRevision}, got ${currentRevision}`,
				)
			}
		}

		const validation = checkedScript(source, input.customMarks)
		const scenePath = projectFiles.scene(ref, sceneId)
		const previousSource = await readSceneText(project, scenePath)
		const persistedSource = input.assignLineIds
			? ensureSceneLineIds(
					source,
					validation.scenes,
					previousSource,
					input.customMarks,
				)
			: source

		const removed = input.removed ?? []
		const output = await saveDetached(
			project,
			ref,
			sceneId,
			persistedSource,
			removed,
		)
		if (output)
			return {
				...output,
				sceneId,
				warnings: validation.warnings,
				syncEntryIds: [],
				downstreamConflict: {
					workId: ref.workId,
					chapterId: ref.chapterId,
					chapterRevision: output.revision,
					activeSessions: [],
					requiresProducerDecision: false,
				},
			}

		const keepRefs =
			previousSource !== undefined &&
			!removed.length &&
			sameStaging(previousSource, persistedSource)
		const files = new Map([[scenePath, persistedSource]])
		let sceneIndex = chapterDoc?.sceneIds.indexOf(sceneId) ?? -1
		if (chapterDoc && (sceneIndex < 0 || removed.length)) {
			const file = projectFiles.chapter(ref)
			const sceneIds = chapterDoc.sceneIds.filter((id) => !removed.includes(id))
			if (sceneIndex < 0) {
				const at = input.after ? sceneIds.indexOf(input.after) : -1
				sceneIds.splice(at < 0 ? sceneIds.length : at + 1, 0, sceneId)
			}
			sceneIndex = sceneIds.indexOf(sceneId)
			const next = validateDomainDocument(file, { ...chapterDoc, sceneIds })
			files.set(file.path, `${JSON.stringify(next, null, '\t')}\n`)
		}

		const advance = chainDelivery(
			project,
			ref,
			sceneId,
			persistedSource,
			files,
			removed,
		)
		return commitDomainWrite(project, {
			files,
			record() {
				input.signal?.throwIfAborted()
				if (!chapterRecord && chapterDoc) {
					project.store.upsertChapter({
						workId: ref.workId,
						chapterId: ref.chapterId,
						volumeId: ref.volumeId,
						title: chapterDoc.title,
						seq: 0,
						status: 'writing',
						published: chapterDoc.published ?? false,
					})
				}

				const result = recordSceneScript(
					project,
					input,
					validation,
					keepRefs,
					previousSource,
				)
				input.onRecord?.(result, sceneIndex)
				advance?.(result.revision)
				return result
			},
		})
	})
}
