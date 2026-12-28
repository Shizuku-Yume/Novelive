import { Check } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	Button,
	type CandidateAspect,
	CandidateCompare,
	ErrorNotice,
	Pane,
	ReadingColumn,
	Skeleton,
	WorkbenchPage,
} from '../../kit'
import { Nameplates } from '../share'
import { call, type Position } from '../source'
import {
	assetUrl,
	type Editor,
	type Pending,
	type Scene,
	type SceneGroup,
} from './document'
import s from './Script.module.css'

type EditorGroup = Extract<Pending, { kind: 'candidates' }>
type ImageGroup = EditorGroup | SceneGroup

function groupKey(item: ImageGroup) {
	return item.kind === 'formal'
		? `formal:${item.groupId}:${item.assetId}`
		: `editor:${item.pendingId}`
}

function groupAspect(editor: Editor, assetId: string): CandidateAspect {
	const entry = editor.registry.entries.find((a) => a.id === assetId)
	if (entry) return entry.type === 'location' ? 'scene' : 'portrait'
	return editor.speakerNames[assetId.split('/')[0]] ? 'portrait' : 'scene'
}

function PendingImages({
	item,
	label,
	aspect,
	selectedId,
	onSelect,
	workId,
	busy,
	onDiscard,
	onBaseChange,
}: {
	item: ImageGroup
	label?: string
	aspect: CandidateAspect
	selectedId?: string
	onSelect: (candidateId: string) => void
	workId: string
	busy: boolean
	onDiscard: () => void
	onBaseChange?: (revision: string) => void
}) {
	const { t } = useTranslation('script')
	const [base, setBase] = useState<string>()
	const [error, setError] = useState<string>()
	const { assetId, candidates, kind } = item
	useEffect(() => {
		if (kind === 'formal') return
		let current = true
		void call('editor.imageRevision', { workId, assetId }).then(
			({ revision }) => {
				if (current) {
					setBase(revision)
					onBaseChange?.(revision)
				}
			},
			(cause) => {
				if (current) setError(humanizeError(cause).message)
			},
		)
		return () => {
			current = false
		}
	}, [assetId, workId, kind, onBaseChange])

	const caption = [
		label,
		item.kind === 'candidates' ? item.instruction : undefined,
	]
		.filter(Boolean)
		.join(' · ')
	const loading = kind === 'candidates' && !base
	const missingCache = candidates.some((c) => !c.cachePath)

	return (
		<section className={s.pendingCard} data-testid="pending-images">
			{error && <ErrorNotice error={{ message: error }} />}
			{loading && !error ? (
				<Skeleton />
			) : (
				<CandidateCompare
					items={[
						{
							id: groupKey(item),
							label: caption || t('待选画面'),
							aspect,
							meta: t('{{count}} 张候选', { count: candidates.length }),
							selectedOptionId: selectedId ?? null,
							status: missingCache ? 'failed' : undefined,
							statusText: missingCache
								? t('无法加载画面，请重新打开待选结果。')
								: undefined,
							options: candidates.flatMap((candidate, i) =>
								candidate.cachePath
									? [
											{
												id:
													'id' in candidate
														? candidate.id
														: candidate.candidateId,
												label: t('画面 {{n}}', { n: i + 1 }),
												src: assetUrl(candidate.cachePath),
												alt: `${caption || t('待选画面')} · ${t('画面 {{n}}', { n: i + 1 })}`,
											},
										]
									: [],
							),
						},
					]}
					onSelect={(_, optionId) => onSelect(optionId)}
				/>
			)}
			<div className={s.pendingActions}>
				<Button size="sm" variant="ghost" disabled={busy} onClick={onDiscard}>
					{t('放弃这组画面')}
				</Button>
			</div>
		</section>
	)
}

export function PendingView({
	at,
	editor,
	scenes,
	groups,
	items,
	busy,
	error,
	onBack,
	onRewrite,
	onResolveMark,
	onDone,
}: {
	at: Position
	editor: Editor
	scenes: Scene[]
	groups: SceneGroup[]
	items: Pending[]
	busy: boolean
	error?: string
	onBack: () => void
	onRewrite: (scene: Scene, pendingId: string) => void
	onResolveMark: (suggestionId: string, decision: 'accept' | 'reject') => void
	onDone: () => void
}) {
	const { t } = useTranslation('script')
	const { markSuggestions } = editor.chapter
	const { workId } = at
	const [selected, setSelected] = useState<Record<string, string>>({})
	const [revisions, setRevisions] = useState<Record<string, string>>({})
	const [localBusy, setLocalBusy] = useState(false)
	const [unifying, setUnifying] = useState(false)
	const [localError, setLocalError] = useState<string>()

	const imageGroups: { item: ImageGroup; label: string }[] = [
		...groups.map((group) => ({
			item: group as ImageGroup,
			label: [
				scenes.find((sc) => sc.sceneId === group.sceneId)?.title,
				editor.speakerNames[group.assetId.split('/')[0]] ?? t('背景'),
			]
				.filter(Boolean)
				.join(' · '),
		})),
		...items
			.filter((item): item is EditorGroup => item.kind === 'candidates')
			.map((item) => ({
				item: item as ImageGroup,
				label: editor.speakerNames[item.assetId.split('/')[0]] ?? t('背景'),
			})),
	]
	const rewrites = items.filter(
		(item): item is Extract<Pending, { kind: 'rewrite' }> =>
			item.kind === 'rewrite',
	)
	const selectedEntries = imageGroups.flatMap(({ item }) => {
		const id = selected[groupKey(item)]
		return id ? [{ item, candidateId: id }] : []
	})
	const allBusy = busy || localBusy || unifying

	function toggle(key: string, candidateId: string) {
		setSelected((prev) => {
			if (prev[key] === candidateId) {
				const next = { ...prev }
				delete next[key]
				return next
			}
			return { ...prev, [key]: candidateId }
		})
	}

	async function adoptSelected() {
		if (!selectedEntries.length) return
		setLocalBusy(true)
		setLocalError(undefined)
		try {
			for (const { item, candidateId } of selectedEntries) {
				if (item.kind === 'formal') {
					const found = item.candidates.find(
						(c) => c.candidateId === candidateId,
					)
					if (!found) continue
					await call('bibleAssets.adoptCandidate', {
						workId,
						assetId: item.assetId,
						candidateId: found.candidateId,
						targetRevision: found.targetRevision,
					})
				} else {
					const base = revisions[groupKey(item)]
					if (!base) throw new Error('Missing image revision')
					await call('editor.selectImage', {
						workId,
						assetId: item.assetId,
						expectedRevision: base,
						candidateId,
					})
				}
			}
			onDone()
		} catch (cause) {
			setLocalError(humanizeError(cause).message)
			setLocalBusy(false)
		}
	}

	async function discardGroup(item: ImageGroup) {
		setLocalBusy(true)
		setLocalError(undefined)
		try {
			if (item.kind === 'formal') {
				await call('bibleAssets.abandonCandidate', {
					workId,
					assetId: item.assetId,
					groupId: item.groupId,
				})
			} else {
				const result = await call('editor.discardPending', {
					workId,
					pendingId: item.pendingId,
				})
				if (!result.discarded) throw new Error('Missing image candidates')
			}
			onDone()
		} catch (cause) {
			setLocalError(humanizeError(cause).message)
			setLocalBusy(false)
		}
	}

	const empty =
		!imageGroups.length && !rewrites.length && !markSuggestions.length

	return (
		<WorkbenchPage
			title={t('待选结果')}
			context={editor.chapter.title}
			onBack={allBusy ? undefined : onBack}
			testId="script-pending"
			actions={
				imageGroups.length > 0 ? (
					<Button
						size="sm"
						icon={Check}
						variant="primary"
						disabled={!selectedEntries.length || allBusy}
						loading={localBusy}
						onClick={() => void adoptSelected()}
					>
						{t('采用所选')}
					</Button>
				) : undefined
			}
		>
			<Pane tone="sunken">
				<ReadingColumn width="board">
					<div className={s.pendingPage}>
						{(error || localError) && (
							<ErrorNotice error={{ message: error ?? localError ?? '' }} />
						)}
						<Nameplates
							key={workId}
							workId={workId}
							busy={allBusy}
							setBusy={setUnifying}
							hasSelections={selectedEntries.length > 0}
							onDone={onDone}
						/>
						{empty && (
							<p className={s.muted}>
								{t('暂无待选结果。从场次标题旁开始改写。')}
							</p>
						)}
						{imageGroups.length > 0 && (
							<div className={s.pendingGrid}>
								{imageGroups.map(({ item, label }) => {
									const key = groupKey(item)
									return (
										<PendingImages
											key={key}
											item={item}
											label={label}
											aspect={groupAspect(editor, item.assetId)}
											selectedId={selected[key]}
											onSelect={(id) => toggle(key, id)}
											workId={workId}
											busy={allBusy}
											onDiscard={() => void discardGroup(item)}
											onBaseChange={(rev) =>
												setRevisions((prev) => ({ ...prev, [key]: rev }))
											}
										/>
									)
								})}
							</div>
						)}
						{rewrites.length > 0 && (
							<section className={s.raisedCard}>
								<h3>{t('待选改写')}</h3>
								<div className={s.tools}>
									{rewrites.map((item) => (
										<Button
											key={item.pendingId}
											size="sm"
											onClick={() => {
												const scene = scenes.find(
													(sc) => sc.sceneId === item.sceneId,
												)
												if (scene) onRewrite(scene, item.pendingId)
											}}
										>
											{item.instruction}
										</Button>
									))}
								</div>
							</section>
						)}
						{markSuggestions.length > 0 && (
							<section className={s.raisedCard}>
								<h3>{t('标记提案')}</h3>
								<div className={s.stack}>
									{markSuggestions.map((mark) => (
										<div
											key={mark.id}
											className={s.tools}
											data-testid="mark-suggestion"
										>
											<strong>
												{t('标记提案')} · {mark.name}
											</strong>
											<span className={s.muted}>
												{mark.perChar ? t('逐字生效') : t('整段生效')}
											</span>
											{(['accept', 'reject'] as const).map((decision) => (
												<Button
													key={decision}
													size="sm"
													variant={
														decision === 'accept' ? 'secondary' : 'ghost'
													}
													disabled={allBusy}
													onClick={() => onResolveMark(mark.id, decision)}
												>
													{decision === 'accept' ? t('采用') : t('拒绝')}
												</Button>
											))}
										</div>
									))}
								</div>
							</section>
						)}
					</div>
				</ReadingColumn>
			</Pane>
		</WorkbenchPage>
	)
}
