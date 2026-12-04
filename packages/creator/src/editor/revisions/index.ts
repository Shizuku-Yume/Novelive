import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
	type AssetRegistry,
	type ImageJobResult,
	projectFiles,
} from '@novelive/format/model'
import { formatScene, parseScript, type Scene } from '@novelive/format/script'
import { actionNames } from '../../../../format/src/script/grammar'
import type { AgentEvent } from '../../agent/index.js'
import { pool } from '../../agent/index.js'
import { withAgentWorkflow } from '../../agent/trace-context.js'
import type { CommitApproval } from '../../chat/tools'
import type { CommandInput, CommandOutput } from '../../contract'
import type {
	PendingResult,
	RewriteProposal,
	RewriteRequest,
} from '../../contract/editor'
import type { Project } from '../../project'
import { defaultImageConcurrency } from '../../scheduler/chapter'
import { existing } from '../../synthesis/patch'
import type { ProjectEditor } from '../history'
import {
	contentRevision,
	recordHistory,
	recoverOwnerAuditedWrites,
	withResourceLock,
	writeAuditedFiles,
} from '../history/storage'

/** The production session pieces that revisions reuse: writer, artist and scheduler. */
export interface RevisionWorker {
	rewriteScene(
		chapterId: string,
		scene: { sourceIds: readonly string[]; nvs: string; instruction: string },
		signal: AbortSignal,
		events?: (event: AgentEvent) => void,
	): Promise<Scene>
	redraw(
		assetId: string,
		target: { path: string; instruction?: string },
		signal: AbortSignal,
	): Promise<ImageJobResult>
	adoptImage(
		assetId: string,
		source: string,
		commit: (files: Map<string, string | Uint8Array>) => Promise<void>,
	): Promise<string>
	redo(chapterId: string, commitApproval?: CommitApproval): Promise<unknown>
	/** Configured image concurrency bounding multi-candidate regeneration. */
	imageConcurrency?: number | (() => number | Promise<number>)
}

/**
 * Live progress of one interactive long action, reported through the
 * `action.progress` event the runtime publishes. `turns`/`tokens` stream from
 * the writer run's request events for rewrites; regenerations report their
 * start so the UI can count elapsed time honestly. `done` marks the terminal
 * frame of the action (success, failure or cancel): a creator who navigated
 * away mid-run uses it to re-fetch pending results the moment they exist.
 */
export interface RevisionActionProgress {
	actionId: string
	kind: 'rewrite' | 'regenerate'
	turns: number
	tokens: number
	startedAt: string
	done?: boolean
}

/** Side effects of committed revision writes the runtime wires to creator events. */
export interface RevisionHooks {
	progress?(update: RevisionActionProgress): void
	/** An asset image was swapped for a newly generated one (`bible.changed` reason `asset`). */
	assetReplaced?(assetId: string): void
}

type Snapshot = CommandOutput<'editor.applyRewrite'>
type ImageTarget = CommandInput<'editor.selectImage'>
type Hunk = RewriteProposal['hunks'][number]
type StoredRewrite = { proposal: RewriteProposal; nvs: string }

const idSuffix = /\s+#([0-9a-f]{4})$/
const candidateId = /^[0-9a-f-]{36}$/
const registryFile = projectFiles.assetRegistry({ level: 'series' })
const rewriteFile = (proposalId: string) =>
	`source/production/rewrites/${proposalId}.json`
const candidatePath = (assetId: string, id: string) =>
	`candidates/redraw/${assetId}/${id}.webp`
const candidateDir = (assetId: string) => `candidates/redraw/${assetId}`
const stale = (message: string) => ({ code: 'stale_revision', message })

type PendingRow = {
	pending_id: string
	work_id: string
	kind: 'rewrite' | 'candidates'
	chapter_id: string | null
	scene_id: string | null
	asset_id: string | null
	instruction: string | null
	payload: string
	created_at: number
}

export class CreativeRevisions {
	constructor(
		private readonly project: Project,
		private readonly workId: string,
		private readonly editor: ProjectEditor,
		private readonly worker: RevisionWorker,
		private readonly hooks: RevisionHooks = {},
	) {}

	async rewriteScene(
		request: RewriteRequest,
		signal = new AbortController().signal,
		commitApproval?: CommitApproval,
	): Promise<RewriteProposal> {
		const progress = {
			actionId: randomUUID(),
			startedAt: new Date().toISOString(),
			turns: 0,
			tokens: 0,
		}
		const emit = (done = false) =>
			this.hooks.progress?.({
				actionId: progress.actionId,
				kind: 'rewrite',
				turns: progress.turns,
				tokens: progress.tokens,
				startedAt: progress.startedAt,
				...(done ? { done: true } : {}),
			})
		emit()
		const events = (event: AgentEvent) => {
			if (event.kind !== 'request') return
			const turn = typeof event.turn === 'number' ? event.turn : 0
			progress.turns = Math.max(progress.turns, turn)
			progress.tokens +=
				(typeof event.input === 'number' ? event.input : 0) +
				(typeof event.output === 'number' ? event.output : 0)
			emit()
		}
		const before = await this.currentScene(request)
		const sourceIds = request.sourceIds ?? before.scene.sourceIds
		if (sourceIds.some((id) => !before.scene.sourceIds.includes(id)))
			throw { code: 'not_found', message: '所选原文不属于这个场景。' }
		const rewritten = await this.worker.rewriteScene(
			request.chapterId,
			{ sourceIds, nvs: before.scene.nvs, instruction: request.instruction },
			signal,
			events,
		)
		const after = await this.currentScene(request)
		if (after.scene.nvs !== before.scene.nvs)
			throw stale('场景已改变，请刷新后重试。')
		const hunks = rewriteHunks(before.compiled, rewritten)
		if (!hunks.length)
			throw { code: 'invalid_config', message: '重写结果与当前场景相同。' }
		const { workId, chapterId, sceneId, expectedRevision } = request
		const proposal: RewriteProposal = {
			workId,
			chapterId,
			sceneId,
			proposalId: randomUUID(),
			expectedRevision,
			hunks,
		}
		const path = rewriteFile(proposal.proposalId)
		const content = JSON.stringify({
			proposal,
			nvs: before.scene.nvs,
		} satisfies StoredRewrite)
		if (commitApproval)
			await writeAuditedFiles(this.project, [[path, content]], () =>
				commitApproval(this.project.database, proposal),
			)
		else {
			await this.project.writeFile(path, content)
			this.trackPending({
				kind: 'rewrite',
				chapterId,
				sceneId,
				instruction: request.instruction,
				payload: { proposalId: proposal.proposalId },
			})
		}
		emit(true)
		return proposal
	}

	async applyRewrite(
		input: CommandInput<'editor.applyRewrite'>,
	): Promise<Snapshot> {
		const stored = await existing(
			async () =>
				JSON.parse(
					(
						await this.project.readFile(rewriteFile(input.proposalId))
					).toString(),
				) as StoredRewrite,
		)
		if (!stored) throw { code: 'not_found', message: '找不到这次重写。' }
		const { proposal } = stored
		// A consumed rewrite file (already applied or discarded) is gone for
		// good: a re-click on it reports not_found. When the file still exists
		// but the creator's revision expectation no longer matches the
		// proposal's, the chapter moved underneath and the answer is stale.
		if (!proposal) throw { code: 'not_found', message: '找不到这次重写。' }
		if (
			proposal.workId !== input.workId ||
			proposal.chapterId !== input.chapterId ||
			proposal.sceneId !== input.sceneId
		)
			throw { code: 'not_found', message: '找不到这次重写。' }
		if (input.expectedRevision !== proposal.expectedRevision)
			throw stale('章节已改变，请重新生成重写。')
		const selected = proposal.hunks.filter(({ id }) =>
			input.hunkIds.includes(id),
		)
		if (selected.length !== input.hunkIds.length)
			throw { code: 'not_found', message: '找不到所选的重写差异。' }
		const snapshot = await this.editor.replaceScene(
			{ ...proposal, instruction: '' },
			'rewrite',
			(nvs) => {
				if (nvs !== stored.nvs) throw stale('场景已改变，请重新生成重写。')
				return applyHunks(nvs, selected)
			},
		)
		if (selected.length)
			this.project.database
				.prepare(
					"UPDATE proposal SET payload = json_remove(payload, '$.rewrite') WHERE work_id = ? AND json_extract(payload, '$.rewrite.proposalId') = ?",
				)
				.run(input.workId, input.proposalId)
		// Applied means handled: the persisted rewrite file and any pending
		// entry are consumed so the result never resurfaces as unhandled.
		this.untrackPending('rewrite', input.proposalId)
		await this.project.removeFile(rewriteFile(input.proposalId))
		return snapshot
	}

	async regenerateImage(
		input: CommandInput<'editor.regenerateImage'>,
		signal = new AbortController().signal,
		commitApproval?: CommitApproval,
	): Promise<CommandOutput<'editor.regenerateImage'>> {
		// One regeneration request is one workflow execution in the run
		// history: every candidate draw of the batch shares this workflow id
		// through the journal, however many `count` the creator asked for.
		return withAgentWorkflow(() =>
			this.regenerateImageRuns(input, signal, commitApproval),
		)
	}

	private async regenerateImageRuns(
		input: CommandInput<'editor.regenerateImage'>,
		signal: AbortSignal,
		commitApproval?: CommitApproval,
	): Promise<CommandOutput<'editor.regenerateImage'>> {
		await withResourceLock(this.project, `asset:${input.assetId}`, () =>
			this.checkImage(input),
		)
		const ids = Array.from({ length: input.count }, () => randomUUID())
		const actionId = randomUUID()
		const startedAt = new Date().toISOString()
		const progress = (done: boolean) =>
			this.hooks.progress?.({
				actionId,
				kind: 'regenerate',
				turns: 0,
				tokens: 0,
				startedAt,
				done,
			})
		progress(false)
		// Multiple candidates are independent generations: they run concurrently
		// through one lane pool bounded by the configured image concurrency
		// (spec §2.7), while candidate IDs and ordering stay deterministic.
		const concurrency = this.worker.imageConcurrency
		const limit =
			typeof concurrency === 'function'
				? await concurrency()
				: (concurrency ?? defaultImageConcurrency)
		const lanes = pool(Math.max(1, limit))
		// Contract errors are plain `{ code, message }` objects, which the lane
		// pool marshals into Errors; carry them out as values and rethrow the
		// first failure unchanged so the contract shape survives.
		const failures: { code: string; message: string }[] = []
		try {
			await Promise.all(
				ids.map((id) =>
					lanes.run(async () => {
						const result = await this.worker.redraw(
							input.assetId,
							{
								path: candidatePath(input.assetId, id),
								...(input.instruction
									? { instruction: input.instruction }
									: {}),
							},
							signal,
						)
						if (result.status !== 'drawn')
							failures.push({
								code:
									result.status === 'unsupported' ? 'unsupported' : 'internal',
								message: result.issue,
							})
					}),
				),
			)
		} catch (error) {
			// A cancelled or failed run must not leave half-generated candidate
			// files behind: they cost money to produce but have no outcome the
			// creator can act on once the run itself is gone.
			await this.removeCandidates(input.assetId, ids)
			progress(true)
			throw error
		}
		if (failures.length) {
			await this.removeCandidates(input.assetId, ids)
			progress(true)
			throw failures[0]
		}
		if (ids.length === 1) {
			const result = {
				status: 'applied' as const,
				...(await this.selectImage(
					{ ...input, candidateId: ids[0] },
					commitApproval,
				)),
			}
			progress(true)
			return result
		}
		const candidates = ids.map((id) => ({
			id,
			cachePath: candidatePath(input.assetId, id),
		}))
		const pendingId = commitApproval
			? undefined
			: this.trackPending({
					kind: 'candidates',
					assetId: input.assetId,
					instruction: input.instruction,
					payload: { candidateIds: ids },
				})
		progress(true)
		return {
			status: 'candidates',
			candidates,
			...(pendingId ? { pendingId } : {}),
		}
	}

	async selectImage(
		input: ImageTarget,
		commitApproval?: CommitApproval,
	): Promise<{ revision: string }> {
		const result = await withResourceLock(
			this.project,
			`asset:${input.assetId}`,
			async () => {
				const { assetId } = input
				if (!candidateId.test(input.candidateId))
					throw { code: 'not_found', message: '找不到候选图。' }
				const source = candidatePath(assetId, input.candidateId)
				if (!(await existing(() => this.project.readFile(source))))
					throw { code: 'not_found', message: '找不到候选图。' }
				const { entry, bytes } = await this.checkImage(input)
				const archive = bytes
					? `history/assets/${assetId}/${randomUUID()}.webp`
					: null
				await this.worker.adoptImage(assetId, source, async (files) => {
					if (archive && bytes) files.set(archive, bytes)
					await writeAuditedFiles(
						this.project,
						files,
						() => {
							const db = this.project.database
							db.prepare(
								`UPDATE asset SET status = 'drawn', version = version + 1,
							draw_count = draw_count + 1 WHERE work_id = ? AND asset_key = ?`,
							).run(this.workId, assetId)
							recordHistory(this.project, this.workId, {
								origin: 'agent',
								kind: 'image',
								assetId,
								previous: archive,
								next: entry.path,
							})
							commitApproval?.(db)
						},
						true,
					)
				})
				return { revision: (await this.imageState(assetId)).revision }
			},
		)
		// The picked candidate is installed; every file of its candidate set is
		// consumed (the loser files included) so storage does not grow unbounded.
		const pending = this.pendingForCandidate(input.assetId, input.candidateId)
		await this.removeCandidates(
			input.assetId,
			pending?.candidateIds ?? [input.candidateId],
		)
		if (pending) this.untrackPending('candidates', pending.pendingId)
		this.hooks.assetReplaced?.(input.assetId)
		return result
	}

	async redoChapter(
		input: {
			workId: string
			chapterId: string
			expectedRevision: string
		},
		commitApproval?: CommitApproval,
	) {
		return this.editor.whileCurrent(input, async () => {
			await this.requireRedoSource(input.chapterId)
			return this.worker.redo(input.chapterId, commitApproval)
		})
	}

	async redoChapterRevision(chapterId: string) {
		const revision = await this.chapterRevision(chapterId)
		await this.requireRedoSource(chapterId)
		return revision
	}

	private async requireRedoSource(chapterId: string) {
		const source = await existing(() =>
			this.project.readFile(projectFiles.chapterText(chapterId)),
		)
		if (!source)
			throw { code: 'unsupported', message: '没有章节原文，无法重做。' }
	}

	chapterRevision(chapterId: string) {
		return this.editor
			.snapshot({ workId: this.workId, chapterId })
			.then(({ revision }) => revision)
	}

	async imageRevision(assetId: string) {
		return withResourceLock(
			this.project,
			`asset:${assetId}`,
			async () => (await this.imageState(assetId)).revision,
		)
	}

	/**
	 * Finished rewrite proposals and image candidate sets the creator has not
	 * handled yet (IPC-02). Rows whose backing files vanished (a crash between
	 * file write and row insert, or manual cleanup) are dropped here so the
	 * list only ever offers results that can actually be viewed and applied.
	 */
	async pendingResults(
		input: CommandInput<'editor.pendingResults'>,
	): Promise<CommandOutput<'editor.pendingResults'>> {
		const rows = this.project.database
			.prepare(
				`SELECT * FROM pending_action WHERE work_id = ? ORDER BY created_at`,
			)
			.all(this.workId) as unknown as PendingRow[]
		const results: NonNullable<PendingResult>[] = []
		for (const row of rows) {
			const payload = JSON.parse(row.payload) as {
				proposalId?: string
				candidateIds?: string[]
			}
			if (row.kind === 'rewrite' && payload.proposalId) {
				if (input.chapterId && row.chapter_id !== input.chapterId) continue
				const proposalId = payload.proposalId
				const stored = await existing(
					async () =>
						JSON.parse(
							(await this.project.readFile(rewriteFile(proposalId))).toString(),
						) as StoredRewrite,
				)
				if (!stored) {
					this.untrackPending('rewrite', proposalId)
					continue
				}
				results.push({
					kind: 'rewrite',
					pendingId: row.pending_id,
					chapterId: stored.proposal.chapterId,
					sceneId: stored.proposal.sceneId,
					instruction: row.instruction ?? '',
					createdAt: new Date(row.created_at).toISOString(),
					hunks: stored.proposal.hunks.length,
					proposal: stored.proposal,
				})
				continue
			}
			if (row.kind === 'candidates' && row.asset_id && payload.candidateIds) {
				const present: string[] = []
				for (const id of payload.candidateIds)
					if (
						await existing(() =>
							this.project.readFile(candidatePath(row.asset_id as string, id)),
						)
					)
						present.push(id)
				if (!present.length) {
					this.untrackPending('candidates', row.pending_id)
					continue
				}
				// Surviving files of a partially lost set are paid output: the row
				// stays offered with exactly the candidates that still exist —
				// they are never destroyed silently.
				results.push({
					kind: 'candidates',
					pendingId: row.pending_id,
					assetId: row.asset_id,
					...(row.instruction ? { instruction: row.instruction } : {}),
					createdAt: new Date(row.created_at).toISOString(),
					candidates: present.map((id) => ({
						id,
						cachePath: candidatePath(row.asset_id as string, id),
					})),
				})
			}
		}
		await this.sweepOrphanCandidates(rows)
		return { results: results as PendingResult[] }
	}

	/**
	 * Removes candidate files no pending row references: a crash between
	 * candidate writes and the row insert used to leak them forever. Rows
	 * keep their surviving files referenced, so anything unreferenced here
	 * is genuinely unreferenceable waste.
	 */
	private async sweepOrphanCandidates(rows: readonly PendingRow[]) {
		const referenced = new Set<string>()
		for (const row of rows) {
			if (row.kind !== 'candidates' || !row.asset_id) continue
			const payload = JSON.parse(row.payload) as { candidateIds?: string[] }
			for (const candidate of payload.candidateIds ?? [])
				referenced.add(candidate)
		}
		// Asset keys nest (`ada/uniform/neutral`), so walk the tree: any file
		// named `<uuid>.webp` is a generated candidate; the uuid matching no
		// pending row means the row that owned it never landed (crash mid-run)
		// and the file is unreferenceable waste.
		const sweep = async (dir: string): Promise<void> => {
			const names = await existing(() => this.project.listDirectory(dir))
			for (const name of names ?? []) {
				const uuid = name.replace(/\.webp$/, '')
				if (/\.webp$/.test(name) && candidateId.test(uuid)) {
					if (!referenced.has(uuid))
						await this.project.removeFile(`${dir}/${name}`)
				} else await sweep(`${dir}/${name}`)
			}
		}
		if (await existing(() => this.project.listDirectory('candidates/redraw')))
			await sweep('candidates/redraw')
	}

	async discardPending(
		input: CommandInput<'editor.discardPending'>,
	): Promise<CommandOutput<'editor.discardPending'>> {
		const row = this.project.database
			.prepare(
				'SELECT * FROM pending_action WHERE pending_id = ? AND work_id = ?',
			)
			.get(input.pendingId, this.workId) as unknown as PendingRow | undefined
		if (!row) return { discarded: false }
		const payload = JSON.parse(row.payload) as {
			proposalId?: string
			candidateIds?: string[]
		}
		if (row.kind === 'rewrite' && payload.proposalId) {
			await this.project.removeFile(rewriteFile(payload.proposalId))
			this.untrackPending('rewrite', payload.proposalId)
		}
		if (row.kind === 'candidates' && row.asset_id && payload.candidateIds) {
			await this.removeCandidates(row.asset_id, payload.candidateIds)
			this.untrackPending('candidates', row.pending_id)
		}
		return { discarded: true }
	}

	private trackPending(entry: {
		kind: 'rewrite' | 'candidates'
		chapterId?: string
		sceneId?: string
		assetId?: string
		instruction?: string
		payload: { proposalId?: string; candidateIds?: string[] }
	}) {
		const pendingId = randomUUID()
		this.project.database
			.prepare(
				`INSERT INTO pending_action
				(pending_id, work_id, kind, chapter_id, scene_id, asset_id, instruction, payload, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				pendingId,
				this.workId,
				entry.kind,
				entry.chapterId ?? null,
				entry.sceneId ?? null,
				entry.assetId ?? null,
				entry.instruction ?? null,
				JSON.stringify(entry.payload),
				Date.now(),
			)
		return pendingId
	}

	private untrackPending(kind: 'rewrite' | 'candidates', key: string) {
		if (kind === 'rewrite')
			this.project.database
				.prepare(
					"DELETE FROM pending_action WHERE work_id = ? AND kind = 'rewrite' AND json_extract(payload, '$.proposalId') = ?",
				)
				.run(this.workId, key)
		else
			this.project.database
				.prepare(
					'DELETE FROM pending_action WHERE work_id = ? AND pending_id = ?',
				)
				.run(this.workId, key)
	}

	private pendingForCandidate(assetId: string, candidateId: string) {
		const rows = this.project.database
			.prepare(
				`SELECT * FROM pending_action
				WHERE work_id = ? AND kind = 'candidates' AND asset_id = ?`,
			)
			.all(this.workId, assetId) as unknown as PendingRow[]
		for (const row of rows) {
			const payload = JSON.parse(row.payload) as { candidateIds?: string[] }
			if (payload.candidateIds?.includes(candidateId))
				return { pendingId: row.pending_id, candidateIds: payload.candidateIds }
		}
		return undefined
	}

	private async removeCandidates(assetId: string, ids: readonly string[]) {
		for (const id of ids)
			await this.project.removeFile(candidatePath(assetId, id))
		// The per-asset directory empties with its last candidate; remove it so
		// candidate storage never accumulates hollow folders either.
		const dir = candidateDir(assetId)
		const left = await existing(() => this.project.listDirectory(dir))
		if (left && left.length === 0)
			await this.project.removeFile(dir, { recursive: true })
	}

	private async currentScene(request: RewriteRequest) {
		const current = await this.editor.compiledScene(request, request.sceneId)
		if (current.snapshot.revision !== request.expectedRevision)
			throw stale('章节已改变，请刷新后重试。')
		return current
	}

	private async checkImage(
		input: ImageTarget | CommandInput<'editor.regenerateImage'>,
	) {
		if (input.workId !== this.workId)
			throw { code: 'not_found', message: '工程中找不到这部作品。' }
		await recoverOwnerAuditedWrites(this.project)
		const state = await this.imageState(input.assetId)
		if (state.revision !== input.expectedRevision)
			throw stale('图片已改变，请刷新后重试。')
		return state
	}

	private async imageState(assetId: string) {
		const registry = await existing(() => this.project.read(registryFile))
		const entry: AssetRegistry['entries'][number] | undefined =
			registry?.entries.find(({ id }) => id === assetId)
		if (!entry) throw { code: 'not_found', message: '找不到这张图。' }
		const bytes = await existing(() => this.project.readFile(entry.path))
		const row = this.project.database
			.prepare(
				'SELECT status, version FROM asset WHERE work_id = ? AND asset_key = ?',
			)
			.get(this.workId, assetId)
		return {
			entry,
			bytes,
			revision: contentRevision([
				this.workId,
				entry,
				bytes && createHash('sha256').update(bytes).digest('hex'),
				row ?? null,
			]),
		}
	}
}

type Line = Scene['lines'][number]

function lineText(scene: Scene, line: Line) {
	const { id: _, ...rest } = line as Line & { id?: string }

	return formatScene({ ...scene, lines: [rest as Line] }).split('\n')[3]
}

type Beat = {
	/** Formatted `@`-directive lines preceding the beat's text line, in file order. */
	directives: string[]
	/** The beat's text/wait/caption line formatted without id, plus its id when present. */
	line?: { id?: string; text: string }
}

/**
 * Beat decomposition of a scene: consecutive action lines plus the text,
 * wait or caption line that follows them. Trailing actions form a final
 * line-less beat. Diffing rewrites at beat granularity is what lets stage
 * directions (演出指令) survive the round trip instead of being dropped.
 */
function beatsOf(scene: Scene): Beat[] {
	const beats: Beat[] = []
	let directives: string[] = []
	for (const line of scene.lines) {
		if (line.type === 'action') {
			directives.push(lineText(scene, line))
			continue
		}
		beats.push({
			directives,
			line: {
				...('id' in line && line.id ? { id: line.id } : {}),
				text: lineText(scene, line),
			},
		})
		directives = []
	}
	if (directives.length) beats.push({ directives })
	return beats
}
function sameDirectives(a: readonly string[], b: readonly string[]) {
	return a.length === b.length && a.every((line, index) => line === b[index])
}

/**
 * Hunk diff of one rewritten scene against the current one. Text lines align
 * through the LCS over their formatted content (ids are rewrite-fresh and
 * meaningless); stage directions ride the beat alignment: directives of
 * added/removed beats travel inside the text hunk streams, directives of
 * surviving beats whose text is unchanged but whose directions changed
 * become their own `directiveBeat` hunks, and the trailing line-less block
 * diffs as a `directiveBeat: null` hunk anchored at end of scene.
 */
function rewriteHunks(previous: Scene, rewritten: Scene) {
	const oldBeats = beatsOf(previous)
	const newBeats = beatsOf(rewritten)
	const oldLines = oldBeats.flatMap((beat, beatIndex) =>
		beat.line?.id
			? [{ beatIndex, id: beat.line.id, text: beat.line.text }]
			: [],
	)
	const newLines = newBeats.flatMap((beat, beatIndex) =>
		beat.line ? [{ beatIndex, text: beat.line.text }] : [],
	)
	const old = oldLines
	const next = newLines.map(({ text }) => text)
	const lcs = Array.from({ length: old.length + 1 }, () =>
		new Array<number>(next.length + 1).fill(0),
	)
	for (let i = old.length - 1; i >= 0; i--)
		for (let j = next.length - 1; j >= 0; j--)
			lcs[i][j] =
				old[i].text === next[j]
					? lcs[i + 1][j + 1] + 1
					: Math.max(lcs[i + 1][j], lcs[i][j + 1])
	const taken = new Set(old.map(({ id }) => id))
	const fresh = () => {
		let id: string
		do id = randomBytes(2).toString('hex')
		while (taken.has(id))
		taken.add(id)
		return id
	}
	const hunks: Hunk[] = []
	let anchor: string | null = null
	let removed: typeof old = []
	let added: { beatIndex: number; text: string }[] = []
	const flush = () => {
		if (removed.length || added.length) {
			// Directive lines of added/removed beats ride inside the hunk streams
			// in raw file order: directives precede their beat's text line —
			// but only when they actually changed. A replaced beat whose stage
			// directions are byte-identical before and after is not a directive
			// diff: carrying them would force the apply to drop and re-insert
			// the block, so a partial selection (the creator ticks only some
			// hunks) would silently strip staging the rewrite never touched.
			// Beats pair off in order inside the flush group; leftover beats on
			// either side are pure removals/additions and keep their streams.
			const pairs = Math.min(removed.length, added.length)
			const before = removed.flatMap(({ beatIndex, id, text }, index) => {
				const directives =
					index < pairs &&
					sameDirectives(
						oldBeats[beatIndex].directives,
						newBeats[added[index].beatIndex].directives,
					)
						? []
						: oldBeats[beatIndex].directives
				return [...directives, `${text} #${id}`]
			})
			const after = added.flatMap(({ beatIndex, text }, index) => {
				const directives =
					index < pairs &&
					sameDirectives(
						oldBeats[removed[index].beatIndex].directives,
						newBeats[beatIndex].directives,
					)
						? []
						: newBeats[beatIndex].directives
				return [...directives, `${text} #${fresh()}`]
			})
			hunks.push({
				id: `h${hunks.length + 1}`,
				afterLineId: anchor,
				before,
				after,
			})
		}
		removed = []
		added = []
	}
	let i = 0
	let j = 0
	const matched: { oldBeat: number; newBeat: number; lineId: string }[] = []
	while (i < old.length || j < next.length) {
		if (i < old.length && j < next.length && old[i].text === next[j]) {
			flush()
			matched.push({
				oldBeat: old[i].beatIndex,
				newBeat: newLines[j].beatIndex,
				lineId: old[i].id,
			})
			anchor = old[i].id
			i++
			j++
		} else if (
			j < next.length &&
			(i === old.length || lcs[i][j + 1] >= lcs[i + 1][j])
		) {
			added.push(newLines[j++])
		} else removed.push(old[i++])
	}
	flush()
	// Surviving beats whose text matched but whose stage directions changed:
	// one directive hunk per beat, anchored on the surviving line. The
	// positional `afterLineId` is the beat's own preceding id-bearing line
	// (null at scene start), not the walk's final anchor — apply ignores it
	// for directive hunks, but the UI positions the hunk by it.
	for (const { oldBeat, newBeat, lineId } of matched) {
		const before = oldBeats[oldBeat].directives
		const after = newBeats[newBeat].directives
		if (sameDirectives(before, after)) continue
		const ownAnchor =
			oldLines[oldLines.findIndex(({ id }) => id === lineId) - 1]?.id ?? null
		hunks.push({
			id: `h${hunks.length + 1}`,
			afterLineId: ownAnchor,
			before,
			after,
			directiveBeat: lineId,
		})
	}
	// The trailing line-less directive block diffs as an end-of-scene hunk.
	const oldTrailing = oldBeats.at(-1)?.line
		? []
		: (oldBeats.at(-1)?.directives ?? [])
	const newTrailing = newBeats.at(-1)?.line
		? []
		: (newBeats.at(-1)?.directives ?? [])
	if (!sameDirectives(oldTrailing, newTrailing))
		hunks.push({
			id: `h${hunks.length + 1}`,
			afterLineId: anchor,
			before: oldTrailing,
			after: newTrailing,
			directiveBeat: null,
		})
	return hunks
}
/**
 * Validates one inserted directive line at the format layer: unknown commands
 * and malformed arguments are rejected with the parser's own diagnostic, so a
 * corrupt rewrite application can never write unplayable NVS into a published
 * chapter. Asset references and speakers are validated by the full compile in
 * `replaceScene` right after.
 */
function validateDirectiveLines(lines: readonly string[]) {
	const directives = lines.filter((line) => line.trim().startsWith('@'))
	if (!directives.length) return
	const probe = parseScript(
		`scene probe\nsource p0001\n${directives.join('\n')}\n: 探针\n`,
	)
	const error = probe.diagnostics.find(
		({ code }) => code === 'E_COMMAND' || code === 'E_ARGUMENT',
	)
	if (error)
		throw {
			code: 'invalid_config',
			message: `重写差异里有无效的演出指令：${error.message}`,
		}
}

function isActionLine(raw: string) {
	const match = /^@([^\s]+)(?:\s+|$)/.exec(raw.trim())
	if (!match) return false
	const name = match[1]
	if (name === 'wait' || name === 'caption') return false
	return (actionNames as readonly string[]).includes(name)
}

/**
 * Applies rewrite hunks to the scene NVS. Text lines with `#id` suffixes
 * locate exactly as before; removing a text line also removes the contiguous
 * directive block directly above it (its beat dies with it). Id-less lines in
 * hunk streams are stage directives: they skip positioning (removal is
 * handled by the beat logic) and insert verbatim. `directiveBeat` hunks
 * replace the contiguous directive block above their anchor line after
 * verifying the block still matches the hunk's `before` content.
 */
function applyHunks(nvs: string, hunks: readonly Hunk[]) {
	for (const hunk of hunks) validateDirectiveLines(hunk.after)
	const newline = nvs.includes('\r\n') ? '\r\n' : '\n'
	const raw = nvs.split(/\r?\n/)
	const index = new Map<string, number>()
	for (const [i, line] of raw.entries()) {
		const id = line.trim().match(idSuffix)?.[1]
		if (id) index.set(id, i)
	}
	const at = (id: string) => {
		const position = index.get(id)
		if (position === undefined) throw stale('剧本行已改变，请重新生成重写。')
		return position
	}
	const removed = new Set<number>()
	const inserts = new Map<number, string[]>()
	const insertAt = (position: number, lines: readonly string[]) => {
		if (!lines.length) return
		inserts.set(position, [...(inserts.get(position) ?? []), ...lines])
	}
	/** Contiguous directive block directly above `position`, bottom-up scan. */
	const directiveBlock = (position: number) => {
		const block: number[] = []
		for (let i = position - 1; i >= 0 && isActionLine(raw[i]); i--)
			block.unshift(i)
		return block
	}
	const end = raw.findLastIndex((line) => line.trim()) + 1
	for (const hunk of hunks) {
		if (hunk.directiveBeat !== undefined) {
			// Stage-direction hunk: replace the directive block of one beat (or of
			// the end-of-scene block when `directiveBeat` is null) after verifying
			// the block is unchanged since the rewrite was generated.
			const blockPositions =
				hunk.directiveBeat === null
					? (() => {
							const last = raw.findLastIndex((line) => line.trim())
							const block: number[] = []
							for (let i = last; i >= 0 && isActionLine(raw[i]); i--)
								block.unshift(i)
							return block
						})()
					: directiveBlock(at(hunk.directiveBeat))
			const current = blockPositions.map((position) => raw[position].trim())
			const expected = hunk.before.map((line) => line.trim())
			if (
				current.length !== expected.length ||
				current.some((line, index) => line !== expected[index])
			)
				throw stale('演出指令已改变，请重新生成重写。')
			for (const position of blockPositions) removed.add(position)
			const target =
				blockPositions[0] ??
				(hunk.directiveBeat === null ? end : at(hunk.directiveBeat))
			insertAt(target, hunk.after)
			continue
		}
		// Directives listed in the hunk's `before` are exactly the ones the
		// rewrite removed or changed — removal must cover only those, never the
		// whole block above the dying line: unchanged staging the rewrite kept
		// (and therefore stripped from the hunk streams) survives a partial
		// application instead of vanishing with the replaced line.
		const beforeDirectives = new Set(
			hunk.before
				.filter((line) => line.match(idSuffix) === null)
				.map((line) => line.trim()),
		)
		const positions = hunk.before.flatMap((line) => {
			const id = line.match(idSuffix)?.[1]
			// Directive lines in `before` carry no id: their removal is implicit
			// in the beat removal of their text line, they never position anything.
			if (id === undefined) return []
			const position = at(id)
			removed.add(position)
			for (const directive of directiveBlock(position))
				if (beforeDirectives.has(raw[directive].trim())) removed.add(directive)
			return [position]
		})
		const first = index.values().next().value
		// A scene-start insertion (afterLineId null) belongs before the first
		// beat *including its stage directions*: the directive block directly
		// above the first id-bearing line precedes it in playback order, so a
		// new leading beat must splice ahead of that block, never between the
		// directives and their text line.
		const start =
			first !== undefined ? (directiveBlock(first)[0] ?? first) : end
		const fallback =
			hunk.afterLineId !== null ? at(hunk.afterLineId) + 1 : start
		// Replacements take the removed lines' places so stage cues between them stay put.
		for (const [k, line] of hunk.after.entries()) {
			const target = positions.length
				? positions[Math.min(k, positions.length - 1)]
				: fallback
			insertAt(target, [line])
		}
	}
	const output: string[] = []
	for (let i = 0; i <= raw.length; i++) {
		output.push(...(inserts.get(i) ?? []))
		if (i < raw.length && !removed.has(i)) output.push(raw[i])
	}
	return output.join(newline)
}
