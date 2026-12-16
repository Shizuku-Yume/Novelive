import type { CommandOutput } from '@novelive/creator/contract'
import { Check } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { display } from '../../format/display'
import {
	Button,
	CREW_ROLE_META,
	type CrewRoleId,
	ErrorNotice,
	ImpactList,
	Pane,
	ReadingColumn,
	RoleAvatar,
	StatusTag,
	StatusWord,
	WorkbenchPage,
} from '../../kit'
import {
	type CueLabels,
	type Editor,
	formatCue,
	plain,
	readLine,
	type Scene,
} from './document'
import s from './Script.module.css'

export type Impact = CommandOutput<'editor.previewImpact'>
export type Decision = 'restart_new' | 'finish_old'
export type Review = { impact: Impact; draftId: string }

function useCueLabels(): CueLabels {
	const { t } = useTranslation('script')
	return {
		bg: t('背景'),
		action: t('演出指令'),
		hide: t('退场'),
		wait: (sec) => t('停顿 {{sec}} 秒', { sec }),
		picture: (n) => t('画面 {{n}}', { n }),
		expression: (n) => t('表情 {{n}}', { n }),
		slots: {
			left: t('左侧'),
			center: t('中央'),
			right: t('右侧'),
		},
	}
}

export function RenderText({ text, editor }: { text: string; editor: Editor }) {
	const { t } = useTranslation('script')
	const cueLabels = useCueLabels()
	if (!text.trim()) return <span className={s.muted}>{t('无')}</span>
	const seen = new Map<string, number>()
	return text
		.split(/\r?\n/)
		.filter((row) => row.trim().length > 0)
		.map((raw) => {
			const seenCount = (seen.get(raw) ?? 0) + 1
			seen.set(raw, seenCount)
			const key = raw + seenCount
			const line = readLine(raw, [], '')
			const value = raw.trim()
			if (value.startsWith('scene '))
				return (
					<div key={key} className={s.diffLine}>
						<strong>{display(value.slice(6), t('场次'))}</strong>
					</div>
				)
			if (value.startsWith('source ')) {
				const ids = value.slice(7).split('-')
				const nums = ids.map(
					(id) => editor.chapter.paragraphs.findIndex((p) => p.id === id) + 1,
				)
				return (
					<div key={key} className={s.cueLine}>
						{t('改编自第 {{from}} 至 {{to}} 段', {
							from: nums[0],
							to: nums.at(-1),
						})}
					</div>
				)
			}
			if (value.startsWith('@') && !value.startsWith('@caption'))
				return (
					<div key={key} className={s.cueLine}>
						{formatCue(value, editor, cueLabels)}
					</div>
				)
			const speaker =
				line.alias ||
				editor.speakerNames[line.speaker] ||
				(value.includes(':') ? t('旁白') : '')
			return (
				<div key={key} className={s.diffLine}>
					{speaker && <strong>{speaker}</strong>}{' '}
					{display(plain(line.body), t('演出指令'))}
				</div>
			)
		})
}

type DiffEntry = {
	key: string
	kind: 'changed' | 'added' | 'removed'
	before?: string
	after?: string
}

const LINE_ID_RE = /\s+#([\da-f]{4})\s*$/

function pairDiffLines(beforeText: string, afterText: string): DiffEntry[] {
	const beforeLines = beforeText
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean)
	const afterLines = afterText
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean)
	const entries: DiffEntry[] = []
	const afterById = new Map<string, number>()
	for (let i = 0; i < afterLines.length; i += 1) {
		const id = LINE_ID_RE.exec(afterLines[i])?.[1]
		if (id) afterById.set(id, i)
	}
	const usedAfter = new Set<number>()
	const unmatchedBefore: number[] = []

	for (let i = 0; i < beforeLines.length; i += 1) {
		const b = beforeLines[i]
		const id = LINE_ID_RE.exec(b)?.[1]
		const j = id ? afterById.get(id) : undefined
		if (j !== undefined) {
			usedAfter.add(j)
			if (b !== afterLines[j]) {
				entries.push({
					key: `id:${id}:${i}`,
					kind: 'changed',
					before: b,
					after: afterLines[j],
				})
			}
		} else {
			unmatchedBefore.push(i)
		}
	}

	const unmatchedAfter: number[] = []
	for (let j = 0; j < afterLines.length; j += 1) {
		if (!usedAfter.has(j)) unmatchedAfter.push(j)
	}

	const remAfter = [...unmatchedAfter]
	const remBefore: number[] = []
	for (const bi of unmatchedBefore) {
		const exactIdx = remAfter.findIndex(
			(aj) => afterLines[aj] === beforeLines[bi],
		)
		if (exactIdx >= 0) {
			remAfter.splice(exactIdx, 1)
		} else {
			remBefore.push(bi)
		}
	}
	// Pair modified lines that kept the same dialogue text (e.g. speaker/alias/mark edits)
	const bodyOf = (raw: string) => plain(readLine(raw, [], '').body).trim()
	const stillBefore: number[] = []
	for (const bi of remBefore) {
		const bBody = bodyOf(beforeLines[bi])
		const matchIdx = bBody
			? remAfter.findIndex((aj) => bodyOf(afterLines[aj]) === bBody)
			: -1
		if (matchIdx >= 0) {
			const aj = remAfter.splice(matchIdx, 1)[0]
			entries.push({
				key: `body:${bi}:${aj}`,
				kind: 'changed',
				before: beforeLines[bi],
				after: afterLines[aj],
			})
		} else {
			stillBefore.push(bi)
		}
	}

	const pairs = Math.min(stillBefore.length, remAfter.length)
	for (let k = 0; k < pairs; k += 1) {
		entries.push({
			key: `pair:${k}`,
			kind: 'changed',
			before: beforeLines[stillBefore[k]],
			after: afterLines[remAfter[k]],
		})
	}
	for (let k = pairs; k < stillBefore.length; k += 1) {
		entries.push({
			key: `rem:${stillBefore[k]}`,
			kind: 'removed',
			before: beforeLines[stillBefore[k]],
		})
	}
	for (let k = pairs; k < remAfter.length; k += 1) {
		entries.push({
			key: `add:${remAfter[k]}`,
			kind: 'added',
			after: afterLines[remAfter[k]],
		})
	}
	return entries
}

function inferTaskInfo(
	impact: Impact,
	stepLabels: { paint: string; direct: string; review: string; write: string },
): { role: CrewRoleId; stepLabel: string } {
	const steps = impact.targets.flatMap((target) => target.steps)
	if (
		steps.some((step) => step.includes('paint') || step.includes('art')) ||
		impact.assetIds.length > 0 ||
		impact.affectedTasks.some((task) => task.batchId)
	)
		return { role: 'painter', stepLabel: stepLabels.paint }
	if (steps.some((step) => step.includes('direct')))
		return { role: 'director', stepLabel: stepLabels.direct }
	if (steps.some((step) => step.includes('review')))
		return { role: 'reviewer', stepLabel: stepLabels.review }
	return { role: 'writer', stepLabel: stepLabels.write }
}

export function Apply({
	editor,
	scenes,
	review,
	applying,
	error,
	confirm,
	back,
}: {
	editor: Editor
	scenes: Scene[]
	review: Review
	applying: boolean
	error?: string
	confirm: (choice?: Decision) => void
	back: () => void
}) {
	const { t } = useTranslation('script')
	const { impact } = review
	const [choice, choose] = useState<Decision>()
	const active = impact.affectedTasks.length
	const count = impact.sceneIds.length
	const taskInfo = inferTaskInfo(impact, {
		paint: t('绘制画面'),
		direct: t('编排演出'),
		review: t('审稿'),
		write: t('编写剧本'),
	})
	const needsDirectGlobal = impact.targets.some((target) =>
		target.steps.includes('chapter_direct'),
	)
	const items = [
		{
			id: 'chapter',
			title: t('正式剧本'),
			detail: editor.chapter.title,
			affectedCount: count,
			affectedLabel: t('场修改'),
		},
		{
			id: 'stage',
			title: t('演出与画面'),
			detail: needsDirectGlobal
				? t('{{count}} 场需核对演出，涉及 {{assets}} 张图。', {
						count,
						assets: impact.assetIds.length,
					})
				: t('仅修改文字，沿用当前演出。'),
		},
		...(impact.sharedUses.length
			? [
					{
						id: 'shared',
						title: t('共用素材'),
						affectedCount: impact.sharedUses.length,
						affectedLabel: t('张'),
					},
				]
			: []),
	]
	const choices: { value: Decision; label: string; detail: string }[] = [
		{
			value: 'restart_new',
			label: t('按新稿重来'),
			detail: t('中止旧工作，仅重启清单内的旧任务并按新稿重来。'),
		},
		{
			value: 'finish_old',
			label: t('旧批次跑完'),
			detail: t('旧任务沿用原稿，不覆盖本次修改。'),
		},
	]
	return (
		<WorkbenchPage
			testId="script-apply"
			title={t('应用修改')}
			context={editor.chapter.title}
			onBack={applying ? undefined : back}
			actions={
				<Button
					icon={Check}
					variant="primary"
					disabled={(!!active && !choice) || !impact.diff.length}
					loading={applying}
					onClick={() => confirm(choice)}
				>
					{t('确认应用')}
				</Button>
			}
		>
			<Pane>
				<ReadingColumn width={820}>
					<h2 className={s.title}>{t('逐行对照')}</h2>
					{impact.diff.map(({ field, before, after }, idx) => {
						const sceneIndex = scenes.findIndex(
							(item) => item.sceneId === field,
						)
						const scene =
							(sceneIndex >= 0 ? scenes[sceneIndex] : undefined) ??
							editor.chapter.scenes.find((item) => item.sceneId === field)
						const sceneNeedsDirect = impact.targets.some(
							(target) =>
								(target.sceneId === field || !target.sceneId) &&
								target.steps.includes('chapter_direct'),
						)
						const heading =
							field === 'sceneIds'
								? t('场次顺序')
								: scene && 'title' in scene
									? `${t('第 {{n}} 场', { n: (sceneIndex >= 0 ? sceneIndex : idx) + 1 })} · ${scene.title}`
									: t('场次')
						const pairs =
							field === 'sceneIds' ? [] : pairDiffLines(before, after)
						return (
							<section key={field} className={s.block}>
								<div className={s.diffSceneHead}>
									<h3>{heading}</h3>
									{field !== 'sceneIds' && (
										<StatusWord tone={sceneNeedsDirect ? 'warning' : 'neutral'}>
											{sceneNeedsDirect ? t('重写演出') : t('沿用演出')}
										</StatusWord>
									)}
								</div>
								{field === 'sceneIds' ? (
									<p>{scenes.map((item) => item.title).join(' · ')}</p>
								) : pairs.length > 0 ? (
									<div className={s.diffList}>
										{pairs.map((entry) => (
											<div key={entry.key} className={s.diffPair}>
												{entry.before !== undefined && (
													<div className={s.diff} data-kind="before">
														<span>
															{entry.kind === 'removed' ? t('删除') : t('原稿')}
														</span>
														<div className={s.diffLines}>
															<RenderText text={entry.before} editor={editor} />
														</div>
													</div>
												)}
												{entry.after !== undefined && (
													<div className={s.diff} data-kind="after">
														<span>
															{entry.kind === 'added' ? t('新增') : t('修改')}
														</span>
														<div className={s.diffLines}>
															<RenderText text={entry.after} editor={editor} />
														</div>
													</div>
												)}
											</div>
										))}
									</div>
								) : (
									<div className={s.diffPair}>
										<div className={s.diff} data-kind="before">
											<span>{t('原稿')}</span>
											<div className={s.diffLines}>
												<RenderText text={before} editor={editor} />
											</div>
										</div>
										<div className={s.diff} data-kind="after">
											<span>{t('修改')}</span>
											<div className={s.diffLines}>
												<RenderText text={after} editor={editor} />
											</div>
										</div>
									</div>
								)}
							</section>
						)
					})}
					{!impact.diff.length && <p>{t('没有变化')}</p>}
				</ReadingColumn>
			</Pane>
			<Pane width={active ? 420 : 340}>
				<div className={s.impactColumn} data-testid="script-impact">
					{error && <ErrorNotice error={{ message: error }} />}
					<ImpactList heading={t('影响范围')} items={items} tone="raised" />
					{!!active && (
						<section className={s.inflightCard}>
							<header className={s.inflightHead}>
								<h3>{t('进行中的下游任务')}</h3>
								<StatusTag size="sm" tone="warning">
									{active} {t('项')}
								</StatusTag>
							</header>
							<div className={s.inflightTasks}>
								{impact.affectedTasks.map((task) => (
									<div key={task.executionId} className={s.inflightTaskRow}>
										<RoleAvatar role={taskInfo.role} size="sm" />
										<div className={s.inflightTaskMeta}>
											<strong>
												{CREW_ROLE_META[taskInfo.role].label} ·{' '}
												{taskInfo.stepLabel}
											</strong>
											<span className={s.muted}>{editor.chapter.title}</span>
										</div>
									</div>
								))}
							</div>
							<div
								role="tablist"
								aria-label={t('进行中的下游任务')}
								className={s.choiceGroup}
							>
								{choices.map((option) => {
									const selected = choice === option.value
									return (
										<Button
											key={option.value}
											variant="unstyled"
											role="tab"
											aria-selected={selected}
											aria-label={option.label}
											data-selected={selected || undefined}
											className={s.choiceCard}
											onClick={() => choose(option.value)}
										>
											<span
												className={s.radioBox}
												data-active={selected || undefined}
												aria-hidden="true"
											/>
											<span className={s.choiceBody}>
												<strong>{option.label}</strong>
												<span className={s.muted}>{option.detail}</span>
											</span>
										</Button>
									)
								})}
							</div>
							{!choice && <p className={s.muted}>{t('请先选择如何处理。')}</p>}
						</section>
					)}
				</div>
			</Pane>
		</WorkbenchPage>
	)
}
