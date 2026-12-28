import { createHash, randomUUID } from 'node:crypto'
import { type ProjectScope, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import type { ContentRef } from '../../contract'
import { type PortraitReview, withPortraitReview } from '../bible'
import {
	type AssetDepicts,
	type AssetKind,
	type AssetRecord,
	commitDomainWrite,
	type DomainProject,
	DomainProjectError,
	isProjectRelativePath,
	type MessageFocus,
	withWorkAssetRegistryLock,
} from '../project'
import { resolveAssetAnchor } from '../sessions'
import {
	type AssetCandidate,
	createAssetCandidateGroup,
	decideAssetCandidateTarget,
	getActiveAssetCandidateGroup,
	getAssetCandidate,
	insertAssetCandidate,
} from './candidates'
import { workAssetLabel } from './display-names'
import { compositeLocalEdit, type LocalPatch } from './local-edit'
import {
	type AssetRegistryEntry,
	resolveInheritedAssetRegistry,
	upsertWorkAssetRegistryEntry,
} from './registry'
import { primaryStyle } from './style'
import { activeAssetPath } from './targets'
import { convertToStandardWebp, DomainAssetError } from './webp'

const REGISTRY_ASSET_ID_RE =
	/^(?:cg-[a-z0-9][a-z0-9_-]*|[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*){1,2})$/

type RegistryEntryType = AssetRegistryEntry['type']

interface AssetTarget {
	beforeRecord?: (() => void) | (() => { itemId: string; attemptId: string })
	workId: string
	volumeId: string
	assetId: string
	kind: AssetKind
	baseAssetId?: string
	depicts?: AssetDepicts | null
	aliases?: string[]
	actor?: string
	sessionId?: string
	anchorId?: string
	focus?: MessageFocus
	signal?: AbortSignal
	metadata?: Record<string, unknown>
	extraFiles?: ReadonlyMap<string, string | Uint8Array | null>
}

export type RegisterPainterCandidateInput = AssetTarget & {
	groupId?: string
	targetRevision?: number
	candidateId?: string
	styleRef?: ContentRef | null
	baseRef?: ContentRef | null
	promptSummary?: string
	inspectionSummary?: string
	additionalImages?: readonly Uint8Array[]
	localPatch?: LocalPatch
	onRecord?: (
		candidate: AssetCandidate,
		siblings: readonly AssetCandidate[],
	) => void
} & (
		| { imageData: Uint8Array; filePath?: never }
		| { filePath: string; imageData?: never }
	)

export interface RegisterPainterCandidateResult {
	asset: AssetRecord
	candidate: AssetCandidate
}

export interface ReplaceAssetWithLocalUploadInput extends AssetTarget {
	imageData: Uint8Array
	targetRevision: number
	filePath?: string
	expectedContentId?: string | null
	onRecord?: () => void
	note?: string
}

export interface FormalAssetWriteResult {
	asset: AssetRecord
	currentContent: ContentRef
	revision: number
	staleDependentAssetIds: string[]
	syncEntryIds: string[]
	claimedFailure?: { itemId: string; attemptId: string }
}

export function isBaseCostumeSprite(assetId: string, kind: AssetKind): boolean {
	if (kind !== 'character') return false
	const segments = assetId.split('/').filter(Boolean)
	return segments.length === 2
}

function toRegistryEntryType(kind: AssetKind): RegistryEntryType | undefined {
	if (
		kind === 'character' ||
		kind === 'location' ||
		kind === 'cg' ||
		kind === 'expression' ||
		kind === 'variant'
	) {
		return kind
	}
	return undefined
}

async function updateWorkRegistryForDrawnAsset(
	project: DomainProject,
	input: {
		volumeId: string
		workId: string
		assetId: string
		kind: AssetKind
		activePath: string
		depicts?: AssetDepicts | null
		ownerDepicts?: AssetDepicts
		aliases?: string[]
		signal?: AbortSignal
		fileWriter?: Pick<DomainProject, 'write'>
		registryStatus: 'drawn' | 'placeholder' | 'needs_attention'
	},
): Promise<AssetDepicts | undefined> {
	const registryType = toRegistryEntryType(input.kind)
	if (!registryType || !REGISTRY_ASSET_ID_RE.test(input.assetId))
		return input.depicts ?? input.ownerDepicts

	const workScope: Extract<ProjectScope, { level: 'work' }> = {
		level: 'work',
		volumeId: input.volumeId,
		workId: input.workId,
	}
	const resolved = await resolveInheritedAssetRegistry(project, workScope)
	input.signal?.throwIfAborted()
	const previous = resolved.registry.entries.find(
		(entry) => entry.id === input.assetId,
	)
	const rawDepicts = input.depicts ?? previous?.depicts ?? input.ownerDepicts
	const depicts = rawDepicts
		? {
				characters: rawDepicts.characters ?? [],
				...(rawDepicts.location !== undefined
					? { location: rawDepicts.location }
					: {}),
			}
		: undefined

	await upsertWorkAssetRegistryEntry(
		project,
		workScope,
		{
			id: input.assetId,
			type: registryType,
			path: input.activePath,
			status: input.registryStatus,
			depicts,
			aliases: input.aliases ?? previous?.aliases ?? [],
		},
		input.signal,
		input.fileWriter,
	)
	input.signal?.throwIfAborted()
	return depicts
}

function markDependentAssetsStale(
	project: DomainProject,
	workId: string,
	assetId: string,
	previousStyleContentId?: string,
): string[] {
	const dependents = project.store.listDependentAssets(workId, assetId)
	if (previousStyleContentId) {
		const seen = new Set(dependents.map((d) => d.assetId))
		for (const asset of project.store.listAssets(workId)) {
			if (asset.assetId === assetId || seen.has(asset.assetId)) continue
			const styleRef = asset.metadata.styleRef as ContentRef | undefined
			if (styleRef?.contentId === previousStyleContentId) {
				dependents.push(asset)
				seen.add(asset.assetId)
			}
		}
	}
	const staleDependentAssetIds: string[] = []
	const current = project.store.getAsset(workId, assetId)?.currentContent
	for (const dependent of dependents) {
		if (dependent.assetId === assetId) continue
		if (dependent.status === 'pending') continue
		if (dependent.status === 'placeholder') {
			// 基准图没好才先占位的：基准换上了，就能接着画。
			if (dependent.baseAssetId !== assetId) continue
			project.store.updateAssetStatus(workId, dependent.assetId, 'stale', {
				bumpRevision: true,
			})
			staleDependentAssetIds.push(dependent.assetId)
			continue
		}
		// 换回了它原本照着画的那张：重新对得上，不用重画。
		const drawnFrom = dependent.metadata.baseRef as ContentRef | undefined
		if (
			dependent.baseAssetId === assetId &&
			drawnFrom &&
			drawnFrom.contentId === current?.contentId
		) {
			if (dependent.status === 'stale')
				project.store.updateAssetStatus(workId, dependent.assetId, 'drawn', {
					bumpRevision: true,
				})
			continue
		}
		project.store.updateAssetStatus(workId, dependent.assetId, 'stale', {
			bumpRevision: true,
		})
		staleDependentAssetIds.push(dependent.assetId)
	}
	return staleDependentAssetIds
}

export function contentRefForBytes(
	path: string,
	bytes: Uint8Array,
): ContentRef {
	return {
		contentId: createHash('sha256').update(bytes).digest('hex'),
		path,
	}
}

async function captureBaseContent(
	project: DomainProject,
	workId: string,
	baseAssetId: string | undefined,
): Promise<ContentRef | null> {
	if (baseAssetId === undefined) return null
	const base = project.store.getAsset(workId, baseAssetId)
	if (!base || !(await project.exists(base.filePath))) return null
	return contentRefForBytes(
		base.filePath,
		await project.readFile(base.filePath),
	)
}

export async function registerPainterCandidate(
	project: DomainProject,
	input: RegisterPainterCandidateInput,
): Promise<RegisterPainterCandidateResult> {
	return project.locks.withLock(
		`asset:${input.workId}:${input.assetId}`,
		async () => {
			const candidateId = input.candidateId ?? randomUUID()
			const activePath = activeAssetPath(
				input.volumeId,
				input.workId,
				input.assetId,
			)
			const files = new Map<string, Uint8Array>()
			const encode = async (bytes: Uint8Array) =>
				input.localPatch
					? compositeLocalEdit(input.localPatch, bytes)
					: (await convertToStandardWebp(bytes)).buffer
			let filePath: string
			if (input.imageData !== undefined) {
				filePath = `volumes/${input.volumeId}/works/${input.workId}/candidates/${candidateId}.webp`
				files.set(filePath, await encode(input.imageData))
			} else {
				filePath = input.filePath
				if (
					!isProjectRelativePath(filePath) ||
					!(await project.exists(filePath))
				) {
					throw new DomainAssetError(
						'file_missing',
						'候选图文件不存在',
						filePath,
					)
				}
				// Do not leave candidates pointing at a mutable official path.
				const candidatePath = `volumes/${input.volumeId}/works/${input.workId}/candidates/${candidateId}.webp`
				files.set(candidatePath, await project.readFile(filePath))
				filePath = candidatePath
			}
			// All file intents and candidates share one transaction with the request receipt.
			const alternatives: { candidateId: string; filePath: string }[] = []
			for (const bytes of input.additionalImages ?? []) {
				input.signal?.throwIfAborted()
				const id = randomUUID()
				const path = `volumes/${input.volumeId}/works/${input.workId}/candidates/${id}.webp`
				files.set(path, await encode(bytes))
				alternatives.push({ candidateId: id, filePath: path })
			}
			const baseRef =
				input.baseRef === undefined
					? await captureBaseContent(project, input.workId, input.baseAssetId)
					: input.baseRef
			return commitDomainWrite(project, {
				files,
				record() {
					input.signal?.throwIfAborted()
					const groupId =
						input.groupId ??
						getActiveAssetCandidateGroup(project, input.workId) ??
						createAssetCandidateGroup(project, input.workId, [input.assetId])
					const existing = project.store.getAsset(input.workId, input.assetId)
					let asset: AssetRecord
					if (!existing) {
						asset = project.store.upsertAsset({
							workId: input.workId,
							assetId: input.assetId,
							kind: input.kind,
							scopeLevel: 'work',
							scopeId: input.workId,
							baseAssetId: input.baseAssetId,
							filePath: activePath,
							status: 'pending',
							depicts: input.depicts,
							metadata: input.metadata,
						})
					} else if (
						input.metadata &&
						(
							['characterId', 'outfitId', 'locationId', 'chapterId'] as const
						).some(
							(key) =>
								input.metadata?.[key] !== undefined &&
								existing.metadata[key] === undefined,
						)
					) {
						asset = project.store.upsertAsset({
							workId: existing.workId,
							assetId: existing.assetId,
							kind: existing.kind,
							scopeLevel: existing.scopeLevel,
							scopeId: existing.scopeId,
							baseAssetId: existing.baseAssetId,
							filePath: existing.filePath,
							status: existing.status,
							currentContent: existing.currentContent,
							revision: existing.revision,
							depicts: existing.depicts,
							metadata: { ...input.metadata, ...existing.metadata },
						})
					} else {
						asset = existing
					}
					const candidate: AssetCandidate = {
						candidateId,
						groupId,
						workId: input.workId,
						assetId: input.assetId,
						filePath,
						baseAssetId: input.baseAssetId ?? asset.baseAssetId,
						styleRef: input.styleRef ?? null,
						baseRef,
						targetRevision:
							input.targetRevision === 0 &&
							asset.status === 'pending' &&
							asset.revision === 1
								? 1
								: (input.targetRevision ?? asset.revision),
						sessionId: input.sessionId ?? null,
						promptSummary: input.promptSummary ?? null,
						inspectionSummary: input.inspectionSummary ?? null,
						state: 'pending',
						createdAt: Date.now(),
					}
					insertAssetCandidate(project, candidate)
					const siblings = alternatives.map((file) => {
						const sibling = { ...candidate, ...file, inspectionSummary: null }
						insertAssetCandidate(project, sibling)
						project.database
							.prepare(
								'INSERT INTO asset_candidate_sibling(candidate_id,primary_id) VALUES (?,?)',
							)
							.run(sibling.candidateId, candidateId)
						return sibling
					})
					input.onRecord?.(candidate, siblings)
					return { asset, candidate }
				},
			})
		},
	)
}

async function assetThumbnail(bytes: Uint8Array): Promise<string> {
	const buffer = await sharp(bytes)
		.resize({
			width: 240,
			height: 160,
			fit: 'inside',
			withoutEnlargement: true,
		})
		.webp()
		.toBuffer()
	return `data:image/webp;base64,${buffer.toString('base64')}`
}

type FormalAssetInput = AssetTarget & {
	/** 创作者点名用旧画风的图。 */
	anyStyle?: boolean
	bytes: Uint8Array
	targetRevision?: number
	filePath?: string
	expectedContentId?: string | null
	origin: 'candidate' | 'replacement' | 'placeholder'
	onRecord?: () => void
	needsAttention?: boolean
	note?: string
	candidate?: AssetCandidate
	sampleLook?: string
	portraitReview?: PortraitReview
}

async function prepareFormalAssetLocked(
	project: DomainProject,
	input: FormalAssetInput,
	newEntry?: AssetRegistryEntry,
) {
	const existing = project.store.getAsset(input.workId, input.assetId)
	if (
		input.targetRevision !== undefined &&
		input.targetRevision !== (existing?.revision ?? 0)
	) {
		throw new DomainAssetError(
			'candidate_stale',
			'素材在文件读取期间已更新，请刷新后再提交',
			input.assetId,
		)
	}
	const activePath =
		input.filePath ??
		activeAssetPath(input.volumeId, input.workId, input.assetId)
	const currentContent = contentRefForBytes(activePath, input.bytes)
	const files = new Map<string, string | Uint8Array | null>([
		[activePath, input.bytes],
	])
	if (input.extraFiles) {
		for (const [path, content] of input.extraFiles) files.set(path, content)
	}
	const afterThumbnail = await assetThumbnail(input.bytes)
	const previousPath = existing?.filePath ?? activePath
	const previousBytes = (await project.exists(previousPath))
		? await project.readFile(previousPath)
		: null
	if (
		input.expectedContentId !== undefined &&
		input.expectedContentId !==
			(previousBytes
				? contentRefForBytes(previousPath, previousBytes).contentId
				: null)
	) {
		throw new DomainAssetError(
			'candidate_stale',
			'当前图像已更新，请重新核对',
			input.assetId,
		)
	}
	// 旧图坏了正是要换它的理由，缺一张「之前」的小图不拦。
	const beforeThumbnail = previousBytes
		? await assetThumbnail(previousBytes).catch(() => null)
		: null
	const assetStatus =
		input.origin === 'placeholder'
			? input.needsAttention
				? 'needs_attention'
				: 'placeholder'
			: 'drawn'
	const sessionId = input.sessionId ?? input.candidate?.sessionId
	const owner = sessionId ? project.store.getSession(sessionId) : undefined
	const base = existing?.baseAssetId
		? project.store.getAsset(input.workId, existing.baseAssetId)
		: undefined
	const metadata = { ...existing?.metadata, ...input.metadata }
	// 流水线可能把旧素材的整份 metadata 交回来。只有此次样片采用才绑定造型身份。
	if (input.sampleLook) metadata.sampleLook = input.sampleLook
	else delete metadata.sampleLook
	const owningDomain =
		input.kind === 'character' || input.kind === 'expression'
			? 'character'
			: input.kind === 'location' || input.kind === 'variant'
				? 'location'
				: 'chapter'
	if (owner && owner.workId !== input.workId)
		throw new DomainProjectError(
			'conflict',
			'绘制会话不属于当前作品。',
			input.assetId,
		)
	const anchor = resolveAssetAnchor(input.workId, {
		assetId: input.assetId,
		kind: input.kind,
		anchorId: input.anchorId,
		fallbackOwnerId:
			owner &&
			(owner.role === 'painter' || owner.role === 'art_supervisor') &&
			owner.anchorKind === owningDomain
				? owner.anchorId
				: undefined,
		depicts: input.depicts ?? existing?.depicts,
		metadata: { ...base?.metadata, ...metadata },
	})
	if (anchor.anchorKind === 'chapter') metadata.chapterId = anchor.anchorId
	if (anchor.anchorKind === 'character') metadata.characterId = anchor.anchorId
	if (anchor.anchorKind === 'location') metadata.locationId = anchor.anchorId
	// 正式图的文件登记和工程投影使用同一显式归属，供下一次编辑直接读取。
	const ownerDepicts =
		anchor.anchorKind === 'character'
			? { characters: [anchor.anchorId] }
			: anchor.anchorKind === 'location'
				? { characters: [], location: anchor.anchorId }
				: undefined
	// A batch appends its new entries to one registry document, never one write per image.
	const depicts = newEntry
		? newEntry.depicts
		: await updateWorkRegistryForDrawnAsset(project, {
				volumeId: input.volumeId,
				workId: input.workId,
				assetId: input.assetId,
				kind: input.kind,
				activePath,
				depicts: input.depicts ?? existing?.depicts,
				ownerDepicts,
				aliases: input.aliases,
				signal: input.signal,
				registryStatus: assetStatus,
				fileWriter: {
					async write(file, value) {
						files.set(file.path, `${JSON.stringify(value, null, '\t')}\n`)
					},
				},
			})
	const write = {
		files,
		currentContent,
		record() {
			input.signal?.throwIfAborted()
			if (input.candidate) {
				const candidate = input.candidate
				const style = primaryStyle(project, input.workId)
				// 单独指定的设定文档是绘图输入快照，不是主视觉。正式采用只比较派发时的主视觉身份。
				const document = projectFiles.style({
					level: 'work',
					workId: input.workId,
					volumeId: input.volumeId,
				})
				// 创作者点名要这张时，画风旧也照用，并算作现在的画风。
				const styleRef = input.anyStyle
					? (style?.currentContent ?? null)
					: candidate.styleRef?.path === document.path
						? null
						: candidate.styleRef
				if (
					input.kind !== 'style' &&
					style?.currentContent?.contentId !== styleRef?.contentId
				)
					throw new DomainAssetError(
						'candidate_stale',
						'正式画风已变，请按当前画风重绘。',
						candidate.candidateId,
					)
				metadata.styleRef = styleRef
				if (candidate.styleRef && styleRef === null)
					metadata.styleSnapshotRef = candidate.styleRef
				const baseAsset = candidate.baseAssetId
					? project.store.getAsset(input.workId, candidate.baseAssetId)
					: undefined
				if (
					candidate.baseAssetId &&
					(!newEntry || baseAsset) &&
					baseAsset?.currentContent?.contentId !== candidate.baseRef?.contentId
				)
					throw new DomainAssetError(
						'candidate_stale',
						'基准图已变：这张是照以前那张画的，和现在的对不上。先换回以前那张，或照现在的重画。',
						candidate.candidateId,
					)
			}
			const claimedFailure = input.beforeRecord?.()
			const asset = project.store.upsertAsset({
				workId: input.workId,
				assetId: input.assetId,
				kind: input.kind,
				scopeLevel: 'work',
				scopeId: input.workId,
				baseAssetId: input.baseAssetId ?? existing?.baseAssetId,
				filePath: activePath,
				status: assetStatus,
				currentContent,
				revision: (existing?.revision ?? 0) + 1,
				depicts,
				metadata,
			})
			project.database
				.prepare(
					'UPDATE asset SET placeholder_ref=? WHERE work_id=? AND asset_id=?',
				)
				.run(
					input.origin === 'placeholder'
						? JSON.stringify(currentContent)
						: null,
					input.workId,
					input.assetId,
				)
			if (input.origin !== 'placeholder') {
				project.database
					.prepare(
						`UPDATE crew_item SET status='resolved',blocking_scope='none',blocked_ids='[]' WHERE work_id=? AND source_kind IN ('placeholder','missing','asset_failure') AND json_extract(target_ref,'$.id')=? AND status='open'`,
					)
					.run(input.workId, input.assetId)
				if (claimedFailure) {
					project.database
						.prepare(
							"UPDATE asset_attempt SET status='adopted',output_ref=?,updated_at=? WHERE attempt_id=?",
						)
						.run(
							JSON.stringify(currentContent),
							Date.now(),
							claimedFailure.attemptId,
						)
					project.database
						.prepare(
							"UPDATE crew_item SET status='resolved',blocking_scope='none',blocked_ids='[]' WHERE work_id=? AND item_id=?",
						)
						.run(input.workId, claimedFailure.itemId)
				}
			}
			if (input.candidate) {
				decideAssetCandidateTarget(
					project,
					input.workId,
					input.candidate.groupId,
					input.assetId,
					'adopted',
					input.candidate.candidateId,
					input.sampleLook || newEntry ? 'sample' : 'formal',
				)
			}
			const staleDependentAssetIds =
				existing?.currentContent?.contentId === currentContent.contentId
					? []
					: markDependentAssetsStale(
							project,
							input.workId,
							input.assetId,
							input.kind === 'style'
								? existing?.currentContent?.contentId
								: undefined,
						)
			input.onRecord?.()
			const syncEntries = project.store.emitSyncEntry({
				workId: input.workId,
				sessionId: input.sessionId,
				sourceSessionId: owner?.sessionId,
				targetRole: 'painter',
				anchorKind: anchor.anchorKind,
				anchorId: anchor.anchorId,
				actor: input.actor ?? 'user',
				focus: input.focus,
				summary: {
					kind:
						input.origin === 'candidate'
							? 'asset_adopted'
							: input.origin === 'replacement'
								? 'asset_replaced'
								: 'asset_placeholder_fallback',
					assetId: input.assetId,
					currentContent,
					revision: asset.revision,
					staleDependentAssetIds,
					...(input.note ? { note: input.note } : {}),
				},
			})
			const card = {
				cardId: randomUUID(),
				kind: 'asset_preview',
				status: 'success',
				title:
					input.origin === 'placeholder' ? '已写入占位图' : '已写入正式素材',
				summary: workAssetLabel(project, input.workId, input.assetId),
				assetIds: [input.assetId],
				change: {
					kind: 'image',
					before: beforeThumbnail,
					after: afterThumbnail,
				},
			}
			if (syncEntries.length === 0) {
				project.store.sessions.recordChange({
					workId: input.workId,
					role: 'painter',
					anchorKind: anchor.anchorKind,
					anchorId: anchor.anchorId,
					title: card.title,
					summary: card.summary,
					change: {
						kind: 'image',
						before: beforeThumbnail,
						after: afterThumbnail,
					},
				})
			}
			for (const {
				sessionId,
				origin,
				executorRole,
				taskId,
				executionId,
			} of syncEntries) {
				project.store.appendSessionEntry({
					sessionId,
					origin,
					executorRole,
					taskId,
					executionId,
					kind: 'card',
					actor: input.actor ?? 'user',
					focus: input.focus ?? null,
					content: { format: 'ui-card-v1', card },
				})
			}
			return {
				asset,
				currentContent,
				revision: asset.revision,
				staleDependentAssetIds,
				syncEntryIds: syncEntries.map((entry) => entry.entryId),
				...(claimedFailure ? { claimedFailure } : {}),
			}
		},
	}
	return write
}

async function writeFormalAssetLocked(
	project: DomainProject,
	input: FormalAssetInput,
): Promise<FormalAssetWriteResult> {
	const write = await prepareFormalAssetLocked(project, input)
	// Another costume can be the identity reference for a new base portrait.
	if (input.kind === 'character' && input.candidate) {
		return withPortraitReview(
			project,
			{
				workId: input.workId,
				volumeId: input.volumeId,
				assetId: input.assetId,
				candidateId: input.candidate.candidateId,
				contentId: write.currentContent.contentId,
				portraitReview: input.portraitReview,
			},
			write.files,
			() => commitDomainWrite(project, write),
		)
	}
	return commitDomainWrite(project, write)
}

export async function replaceAssetWithLocalUpload(
	project: DomainProject,
	input: ReplaceAssetWithLocalUploadInput,
): Promise<FormalAssetWriteResult> {
	const converted = await convertToStandardWebp(input.imageData)
	return project.locks.withLock(`asset:${input.workId}:${input.assetId}`, () =>
		withWorkAssetRegistryLock(project, input.workId, () =>
			writeFormalAssetLocked(project, {
				...input,
				bytes: converted.buffer,
				origin: 'replacement',
			}),
		),
	)
}

export async function writeAssetPlaceholder(
	project: DomainProject,
	input: AssetTarget & {
		bytes: Uint8Array
		targetRevision?: number
		note?: string
		onRecord?: () => void
		needsAttention?: boolean
	},
): Promise<FormalAssetWriteResult> {
	return project.locks.withLock(`asset:${input.workId}:${input.assetId}`, () =>
		withWorkAssetRegistryLock(project, input.workId, () =>
			writeFormalAssetLocked(project, { ...input, origin: 'placeholder' }),
		),
	)
}

type SamplePromotion = { kind: 'location' | 'character'; look: string }

type AdoptCandidateInput = Omit<AssetTarget, 'kind'> & {
	onRecord?: () => void
	candidateId: string
	targetRevision?: number
	pendingOnly?: boolean
	inspectionSummary?: string
	portraitReview?: PortraitReview
	anyStyle?: boolean
}

export async function adoptFormalAssetCandidate(
	project: DomainProject,
	input: AdoptCandidateInput,
	sample?: SamplePromotion,
): Promise<FormalAssetWriteResult> {
	return project.locks.withLock(`asset:${input.workId}:${input.assetId}`, () =>
		withWorkAssetRegistryLock(project, input.workId, () =>
			readCandidate(project, input, sample).then((material) =>
				writeFormalAssetLocked(project, material),
			),
		),
	)
}

async function readCandidate(
	project: DomainProject,
	input: AdoptCandidateInput,
	sample?:
		| SamplePromotion
		| { kind: AssetKind; look?: never; reference?: AssetRegistryEntry },
): Promise<FormalAssetInput> {
	const candidate = getAssetCandidate(
		project,
		input.candidateId,
		sample ? 'sample' : 'formal',
	)
	const asset = project.store.getAsset(input.workId, input.assetId)
	// 未采用的样片不登记正式素材，也不能被制作中的自动验收提前选中。
	const kind = asset?.kind ?? sample?.kind
	if (
		!kind ||
		!candidate ||
		candidate.workId !== input.workId ||
		candidate.assetId !== input.assetId
	) {
		throw new DomainAssetError(
			'candidate_not_found',
			'找不到该资产的候选图',
			input.candidateId,
		)
	}
	if (input.pendingOnly && candidate.state !== 'pending')
		throw new DomainAssetError(
			'candidate_closed',
			'候选状态已变更，未采用这张图。',
			input.candidateId,
		)
	const reference =
		sample && 'reference' in sample ? sample.reference : undefined
	const currentBase = reference
		? contentRefForBytes(reference.path, await project.readFile(reference.path))
		: await captureBaseContent(
				project,
				input.workId,
				candidate.baseAssetId ?? undefined,
			)
	if (currentBase?.contentId !== candidate.baseRef?.contentId) {
		throw new DomainAssetError(
			'candidate_stale',
			'基准图已变：这张是照以前那张画的，和现在的对不上。先换回以前那张，或照现在的重画。',
			input.candidateId,
		)
	}
	if (!(await project.exists(candidate.filePath))) {
		throw new DomainAssetError(
			'file_missing',
			'候选图文件不存在',
			candidate.filePath,
		)
	}
	const bytes = await project.readFile(candidate.filePath)
	return {
		...input,
		candidate,
		bytes,
		origin: 'candidate',
		kind,
		sampleLook: sample?.look,
		targetRevision: input.targetRevision,
		baseAssetId: candidate.baseAssetId ?? undefined,
		metadata: {
			...input.metadata,
			promptSummary: candidate.promptSummary,
			baseRef: candidate.baseRef,
			inspectionSummary: input.inspectionSummary ?? candidate.inspectionSummary,
		},
	}
}

/** Caller holds the work registry and asset locks and commits every prepared record together. */
export async function prepareNewAssetCandidateLocked(
	project: DomainProject,
	input: AdoptCandidateInput,
	entry: AssetRegistryEntry,
	reference?: AssetRegistryEntry,
) {
	const material = await readCandidate(
		project,
		{ ...input, pendingOnly: true, targetRevision: 0 },
		{ kind: entry.type, reference },
	)
	if (
		material.candidate?.targetRevision !== 0 ||
		material.baseAssetId !== reference?.id ||
		entry.type === 'character' ||
		project.store.getAsset(input.workId, input.assetId)
	)
		throw new DomainAssetError(
			'candidate_stale',
			'素材或候选图已改变，请重新核对。',
			input.assetId,
		)
	return prepareFormalAssetLocked(
		project,
		{ ...material, expectedContentId: null },
		entry,
	)
}
