import { randomUUID } from 'node:crypto'
import type { ContentRef } from '../../contract/refs'
import {
	adoptFormalAssetCandidate,
	convertToStandardWebp,
	createAssetCandidateGroup,
	insertAssetCandidate,
} from '../assets'
import {
	readModelRequest,
	startModelRequest,
	unverifiedImageRequests,
} from '../execution'
import {
	type ChapterRecord,
	commitDomainWrite,
	type DomainProject,
	DomainProjectError,
} from '../project'
import type { ArtPlan } from './art'

export interface SampleDrawingReceipt {
	taskId: string
	requestKey: string
	onAccepted(providerRef: string): void
	onRefusal(): void
	onDispatch(): void
}

export interface SampleDrawing {
	inPool(assetId: string, run: () => Promise<void>): Promise<void>
	draw(
		plan: ArtPlan,
		subject: ArtPlan['targets'][number]['subject'],
		receipt: SampleDrawingReceipt,
	): Promise<Buffer>
}

export async function drawTarget(
	project: DomainProject,
	chapter: ChapterRecord,
	plan: ArtPlan,
	item: ArtPlan['targets'][number],
	drawing: SampleDrawing,
	signal: AbortSignal,
) {
	const { taskId, subject, revision } = item
	return deliverIllustration(
		project,
		chapter,
		{
			taskId,
			assetId: subject.assetId,
			description: subject.description,
			revision,
			styleRef: plan.styleRef,
			upstreamResultRefs: plan.referenceRef ? [plan.referenceRef] : [],
		},
		(receipt) => drawing.draw(plan, subject, receipt),
		signal,
	)
}

export async function deliverIllustration(
	project: DomainProject,
	chapter: ChapterRecord,
	input: {
		taskId: string
		assetId: string
		description: string
		revision: number
		baseAssetId?: string
		baseRef?: ContentRef
		styleRef?: ContentRef
		upstreamResultRefs: ContentRef[]
		resumeImageRequestKey?: string
	},
	draw: (receipt: SampleDrawingReceipt) => Promise<Buffer>,
	signal: AbortSignal,
) {
	const { workId, volumeId, chapterId } = chapter
	const {
		taskId,
		assetId,
		revision,
		baseAssetId,
		baseRef,
		styleRef,
		upstreamResultRefs,
	} = input
	signal.throwIfAborted()
	const blocked = unverifiedImageRequests(project, workId)
	if (blocked.has(assetId) || (baseAssetId && blocked.has(baseAssetId)))
		throw new DomainProjectError(
			'conflict',
			'上次请求的交付结果尚未核实，不会重复发送。',
		)
	const request = startModelRequest(project, {
		workId,
		taskId,
		targetId: assetId,
		resumeImageRequestKey: input.resumeImageRequestKey,
		inputRef: {
			chapterId,
			inputChapterRevision: chapter.revision,
			assetId,
			assetRevision: revision,
			baseAssetId,
			baseRef,
			styleRef,
			upstreamResultRefs,
		},
	})
	let sent = false
	try {
		const image = await draw({
			taskId,
			requestKey: request.requestKey,
			onAccepted: request.accept,
			onRefusal: request.reject,
			onDispatch: () => {
				sent = true
			},
		})
		// 收到图后，即便用户在此刻取消，也要先把已付费的结果保存下来。
		const { buffer } = await convertToStandardWebp(image)
		const candidateId = `sample-${randomUUID()}`
		const filePath = `volumes/${volumeId}/works/${workId}/candidates/${candidateId}.webp`
		await commitDomainWrite(project, {
			files: [[filePath, buffer]],
			record() {
				insertAssetCandidate(project, {
					candidateId,
					workId,
					assetId,
					filePath,
					targetRevision: revision,
					groupId: createAssetCandidateGroup(project, workId, [assetId]),
					baseAssetId: baseAssetId ?? null,
					baseRef: baseRef ?? null,
					styleRef: styleRef ?? null,
					sessionId: null,
					promptSummary: input.description,
					inspectionSummary: null,
					state: 'pending',
					createdAt: Date.now(),
				})
				request.deliver(candidateId)
			},
		})
	} catch (error) {
		// 写入回调完成不等于事务已提交。以凭据为准，避免把已交付的文件当作失败重画。
		if (readModelRequest(project, request.requestKey)?.state === 'delivered')
			throw error
		if (!sent) request.reject()
		request.interrupt('配图未交付')
		if (!sent && error instanceof DomainProjectError) throw error
	}
	signal.throwIfAborted()
}

export async function adoptArt(
	project: DomainProject,
	chapter: ChapterRecord,
	plan: ArtPlan,
	signal: AbortSignal,
) {
	const { workId, volumeId, chapterId } = chapter
	const adopted: string[] = []
	for (const { candidate, subject, look } of plan.targets) {
		if (!candidate) continue
		const { assetId, name, description } = subject
		const [anchorId, outfitId] = assetId.split('/')
		const portrait = subject.kind === 'character'
		await adoptFormalAssetCandidate(
			project,
			{
				workId,
				volumeId,
				assetId,
				anchorId,
				signal,
				candidateId: candidate.candidateId,
				targetRevision: candidate.targetRevision,
				metadata: {
					name,
					description,
					chapterId,
					// 已由创作者明确选为定稿，首章沿用已有造型，不再派发首绘。
					...(portrait
						? { characterId: anchorId, outfitId, initialVisual: false }
						: { locationId: anchorId }),
				},
			},
			{ kind: portrait ? 'character' : 'location', look },
		)
		adopted.push(assetId)
	}
	return adopted
}
