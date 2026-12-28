import type { DecisionRef, MessageFocusDto } from '@novelive/creator/contract'
import { Check, MessageSquare, Pencil, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { Button, CREW_ROLE_META, ScrollArea, useToast } from '../../kit'
import { openItems, useSessions } from '../sessions'

const t = scoped('player')

export interface PlaytestApproval {
	saving: boolean
	approve(): Promise<void>
}

export interface PlaybackProject {
	workId: string
	chapterId: string
	publicationId?: string | null
	approval?: PlaytestApproval
	ask: (
		focus?: MessageFocusDto,
		role?: 'producer' | 'writer' | 'director' | 'painter' | 'art_supervisor',
	) => void
	layers: MessageFocusDto[]
	image: (id: string) => string | undefined
}

function hasLayer(layers: MessageFocusDto[], focus: MessageFocusDto) {
	return layers.some(
		(layer) =>
			layer.assetId === focus.assetId &&
			layer.chapterId === focus.chapterId &&
			layer.sceneId === focus.sceneId &&
			layer.sentenceId === focus.sentenceId,
	)
}

/** 菜单和会话工具条共用发布与资产版本核验。 */
export function LayerPicker({
	project,
	closeSheet,
}: {
	project: PlaybackProject
	closeSheet?: () => void
}) {
	const { workId, chapterId, publicationId, layers, ask, image } = project
	const { active: session } = useSessions()
	const focus = session?.focus
	const layerFocus =
		session?.workId === workId &&
		focus?.kind === 'asset' &&
		hasLayer(layers, focus)
			? focus
			: undefined
	const toast = useToast()
	const [pendingLayer, setPendingLayer] = useState<string>()
	const active = useRef({
		open: true,
		workId,
		chapterId,
		publicationId,
		layers,
	})
	useEffect(() => {
		active.current = { open: true, workId, chapterId, publicationId, layers }
		return () => {
			active.current = { ...active.current, open: false }
		}
	}, [workId, chapterId, publicationId, layers])

	async function askLayer(
		layer: MessageFocusDto,
		role?: 'painter' | 'art_supervisor',
	) {
		const target = active.current
		const { assetId } = layer
		if (!assetId || !target.publicationId) {
			toast(t('本章已经更新，请重新查看。'))
			return
		}
		setPendingLayer(assetId)
		const current = () => {
			const latest = active.current
			return (
				latest.open &&
				latest.workId === target.workId &&
				latest.chapterId === target.chapterId &&
				latest.publicationId === target.publicationId &&
				hasLayer(latest.layers, layer)
			)
		}
		try {
			const [published, { asset }] = await Promise.all([
				window.novelive.call('production.playerChapter', {
					workId: target.workId,
					chapterId: target.chapterId,
				}).promise,
				window.novelive.call('bibleAssets.get', {
					workId: target.workId,
					assetId,
				}).promise,
			])
			if (!current()) return
			const resource = published.registry.entries.find(
				(entry) => entry.id === assetId,
			)
			// The publication cache path is addressed by the actual bytes. A
			// formal asset updated elsewhere is not the layer being played.
			const version = resource?.path.match(
				/^player\/([a-f0-9]{64})\.[^/]+$/i,
			)?.[1]
			if (
				published.publication?.publicationId !== target.publicationId ||
				!asset?.currentContent ||
				!version ||
				version !== asset.currentContent.contentId
			) {
				toast(t('本章已经更新，请重新查看。'))
				return
			}
			const selected: MessageFocusDto = {
				...layer,
				objectRevision: asset.revision,
				contentRef: asset.currentContent,
			}
			closeSheet?.()
			ask(selected, role)
		} catch (error) {
			if (current()) toast(humanizeError(error).message)
		} finally {
			setPendingLayer(undefined)
		}
	}

	if (closeSheet)
		return layers.length ? (
			layers.map((layer) => {
				const src = image(layer.id)
				return (
					<div className="play-layer-item" key={layer.id}>
						{src && <img src={src} alt="" />}
						<b>{layer.label}</b>
						<Button
							size="sm"
							icon={Pencil}
							disabled={!!pendingLayer}
							onClick={() => void askLayer(layer, 'painter')}
						>
							{t('请画师修改')}
						</Button>
						<Button
							size="sm"
							variant="ghost"
							icon={MessageSquare}
							disabled={!!pendingLayer}
							onClick={() => void askLayer(layer, 'art_supervisor')}
						>
							{t('请美术监修检查')}
						</Button>
					</div>
				)
			})
		) : (
			<p>{t('当前画面没有可选图层。')}</p>
		)
	return (
		<ScrollArea className="play-layer-scroll">
			<section className="play-layer-list" aria-label={t('舞台图层')}>
				<Button
					variant="unstyled"
					className="play-action"
					aria-pressed={!layerFocus}
					onClick={() => ask()}
				>
					{t('当前句')}
				</Button>
				{layers.map((layer) => (
					<Button
						key={layer.id}
						disabled={!!pendingLayer}
						variant="unstyled"
						className="play-action"
						aria-pressed={layerFocus?.id === layer.id}
						onClick={() => void askLayer(layer)}
					>
						{layer.label}
					</Button>
				))}
				{(layerFocus
					? (['painter', 'art_supervisor'] as const)
					: (['writer', 'director'] as const)
				).map((role) => (
					<Button
						key={role}
						variant="unstyled"
						className="play-action"
						onClick={() => ask(layerFocus, role)}
					>
						{CREW_ROLE_META[role].label}
					</Button>
				))}
			</section>
		</ScrollArea>
	)
}

export function usePlaytestApproval(
	workId: string,
	chapterId?: string,
	publicationId?: string | null,
) {
	const toast = useToast()
	const [gate, setGate] = useState<{
		workId: string
		chapterId: string
		ref: DecisionRef
	}>()
	const approved = useRef<string | undefined>(undefined)
	const [saving, setSaving] = useState(false)
	useEffect(() => {
		if (!chapterId) return
		let revision = 0
		const refresh = () => {
			const ticket = ++revision
			void openItems(workId).then(
				(items) => {
					if (ticket !== revision) return
					const ref = items.find(
						({ decisionRef: ref, chapterId: id, ownerRoute }) =>
							ref?.decisionKind === 'playtest' &&
							`${ref.itemId}:${ref.resultRevision}` !== approved.current &&
							ref.allowedActions.includes('approve') &&
							(ref.target.chapterId ??
								id ??
								ownerRoute.chapterId ??
								ref.target.id) === chapterId,
					)?.decisionRef
					setGate(ref && { workId, chapterId, ref })
				},
				(cause) => {
					if (ticket === revision) toast(humanizeError(cause).message)
				},
			)
		}
		refresh()
		const off = window.novelive.on('event', ({ event }) => {
			if (
				(event.type === 'crew.itemsChanged' ||
					event.type === 'crew.decisionChanged') &&
				event.payload.workId === workId
			)
				refresh()
		})
		return () => {
			revision++
			off()
		}
	}, [workId, chapterId, toast])
	if (
		!chapterId ||
		!publicationId ||
		gate?.workId !== workId ||
		gate.chapterId !== chapterId
	)
		return
	const approve = async () => {
		const { ref } = gate
		setSaving(true)
		try {
			const current = await window.novelive.call('workflow.publication', {
				workId,
				chapterId,
			}).promise
			if (!current.playable || publicationId !== current.publicationId) {
				toast(t('本章已经更新，请重新查看。'))
				return
			}
			const { proposalId, gateId, itemId, partId, target, resultRevision } = ref
			await window.novelive.call('session.proposal.resolve', {
				workId,
				proposalId,
				gateId,
				itemId,
				partId,
				target,
				expectedRevision: resultRevision,
				decision: 'approve',
				selection: { publicationId },
				decisionId: crypto.randomUUID(),
			}).promise
			approved.current = `${itemId}:${resultRevision}`
			setGate((current) =>
				current?.ref.itemId === itemId &&
				current.ref.resultRevision === resultRevision
					? undefined
					: current,
			)
			toast(t('已确认本章'))
		} catch (error) {
			toast(humanizeError(error).message)
		} finally {
			setSaving(false)
		}
	}

	return { saving, approve }
}

export function PlayActions({
	project,
	open,
	close,
	edit,
	ended,
}: {
	project: PlaybackProject
	open: boolean
	close: () => void
	edit: () => void
	ended: boolean
}) {
	const { ask, approval } = project
	return (
		<div className="play-play-actions" data-panel={open || undefined}>
			{open ? (
				<>
					<LayerPicker project={project} />
					<Button
						variant="unstyled"
						className="play-action"
						icon={X}
						title={t('关闭会话')}
						aria-label={t('关闭会话')}
						onClick={close}
					/>
				</>
			) : (
				<>
					<Button
						variant="unstyled"
						className="play-action"
						icon={MessageSquare}
						title={t('问制作组')}
						aria-label={t('问制作组')}
						onClick={() => ask()}
					/>
					<Button
						variant="unstyled"
						className="play-action"
						icon={Pencil}
						title={t('去剧本')}
						aria-label={t('去剧本')}
						onClick={edit}
					/>
					{approval && !ended && (
						<Button
							variant="unstyled"
							size="sm"
							icon={Check}
							className="play-action play-approve"
							loading={approval.saving}
							onClick={approval.approve}
						>
							{t('确认本章')}
						</Button>
					)}
				</>
			)}
		</div>
	)
}
