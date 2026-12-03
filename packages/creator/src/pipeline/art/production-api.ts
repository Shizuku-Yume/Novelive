import type {
	AssetRegistry,
	ChapterRef,
	ImageJobResult,
	Style,
} from '@novelive/format/model'
import { projectFiles } from '@novelive/format/model'
import type { Project } from '../../project'
import type { ProductionAttempt } from '../../project/production-checkpoint'
import {
	type CandidateJobFilter,
	type CandidateProgress,
	candidates,
} from './candidates'
import type { CgReferences } from './director'
import { drawRegistered } from './draw'
import { adopt, confirmVisual } from './install'
import {
	attentionCandidates,
	pickCandidate,
	savePlaceholder,
} from './placeholders'
import type { ArtBible, ArtJob, ManifestItem } from './plan'
import { planArt } from './plan'
import {
	type ArtContext,
	type Candidate,
	createArtContext,
	type Options,
	persistRegistry,
	registry,
	scoped,
	stageRegistry,
	type VisualCandidates,
	writeRegistry,
} from './production'

/**
 * Public facade of chapter art production: registration, drawing, candidate
 * batches and manual picks. All operations run against one {@link ArtContext}
 * created at construction; implementations live in the sibling modules
 * (draw, paint, candidates, install, placeholders).
 */
export class ArtProduction {
	private readonly ctx: ArtContext

	constructor(project: Project, options: Options) {
		this.ctx = createArtContext(project, options)
	}

	registry(): Promise<AssetRegistry> {
		return registry(this.ctx)
	}

	async register(
		items: readonly ManifestItem[],
		bible: ArtBible,
		merges?: Readonly<Record<string, string>>,
		chapter?: ChapterRef,
		commit?: (
			plan: ReturnType<typeof planArt>,
			files: Map<string, string | Uint8Array>,
		) => Promise<void>,
	) {
		const ctx = this.ctx
		return writeRegistry(ctx, async () => {
			const previous = await registry(ctx)
			const plan = planArt(items, bible, previous, merges)
			const existing = new Set(previous.entries.map((entry) => entry.id))
			for (const entry of plan.registry.entries)
				if (!existing.has(entry.id)) entry.path = scoped(ctx, entry.path)
			if (commit) {
				const files = new Map<string, string | Uint8Array>()
				await stageRegistry(ctx, plan.registry, files)
				await commit(plan, files)
				return plan.jobs
			}
			await persistRegistry(ctx, plan.registry)
			if (chapter) {
				const file = projectFiles.chapter(chapter)
				const metadata = await ctx.project.read(file)
				await ctx.project.write(file, { ...metadata, cg: plan.cg })
			}
			return plan.jobs
		})
	}

	draw(
		job: ArtJob,
		bible: ArtBible,
		cg?: CgReferences,
		replacePlaceholder = false,
		framingRecovery?: string,
		candidateCount?: number,
	): Promise<ImageJobResult> {
		const ctx = this.ctx
		const pending = ctx.pendingDraws.get(job.assetId)
		if (pending) return pending
		const task = drawRegistered(
			ctx,
			job,
			bible,
			cg,
			undefined,
			replacePlaceholder,
			framingRecovery,
			candidateCount,
		).finally(() => ctx.pendingDraws.delete(job.assetId))
		ctx.pendingDraws.set(job.assetId, task)
		return task
	}

	savePlaceholder(
		id: string,
		issue: string,
		reason?: 'matting_unavailable',
	): Promise<Extract<ImageJobResult, { status: 'placeholder' }>> {
		return savePlaceholder(this.ctx, id, issue, reason)
	}

	redraw(
		job: ArtJob,
		bible: ArtBible,
		cg: CgReferences | undefined,
		target: { path: string; instruction?: string },
	) {
		return drawRegistered(this.ctx, job, bible, cg, target)
	}

	/** Candidates persisted for a review-exhausted base asset, best-first. */
	attentionCandidates(assetId: string) {
		return attentionCandidates(this.ctx, assetId)
	}

	pickCandidate(
		assetId: string,
		candidateId: string,
		attempt?: ProductionAttempt,
	) {
		return pickCandidate(this.ctx, assetId, candidateId, attempt)
	}

	adopt(
		id: string,
		source: string,
		commit?: (files: Map<string, string | Uint8Array>) => Promise<void>,
	) {
		if (commit) return adopt(this.ctx, id, source, commit)
		return adopt(this.ctx, id, source)
	}

	candidates(
		bible: ArtBible,
		firstVolumeChapters: readonly string[],
		creatorMainVisual?: string,
		supplemental: Candidate[] = [],
		illustrations?: ReadonlyMap<string, Candidate>,
		progress?: CandidateProgress,
		filter?: CandidateJobFilter,
	): Promise<VisualCandidates> {
		return candidates(
			this.ctx,
			bible,
			firstVolumeChapters,
			creatorMainVisual,
			supplemental,
			illustrations,
			progress,
			filter,
		)
	}

	confirmVisual(
		style: Style,
		pool: VisualCandidates,
		selection: {
			mainVisualId: string
			supplementalIds: readonly string[]
			characters: readonly {
				characterId: string
				costumeId: string
				candidateId: string
			}[]
		},
	) {
		return confirmVisual(this.ctx, style, pool, selection)
	}
}
