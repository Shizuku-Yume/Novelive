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
import { useCueLabels } from './cueLabels'
import { useDirectionLabels } from './DirectionLabels'
import {
	type Editor,
	formatCue,
	formLabel,
	plain,
	readLine,
	type Scene,
	sourceLabel,
	speakerLabel,
} from './document'
import s from './Script.module.css'

export type Impact = CommandOutput<'editor.previewImpact'>
export type Decision = 'restart_new' | 'finish_old'
export type Review = { impact: Impact; draftId: string }

export function RenderText({
	text,
	editor,
	cue,
}: {
	text: string
	editor: Editor
	cue?: (raw: string) => string
}) {
	const { t } = useTranslation('script')
	const cueLabels = useCueLabels(editor)
	if (!text.trim()) return <span className={s.muted}>{t('无')}</span>
	const seen = new Map<string, number>()
	return text
		.split(/\r\n?|\n/)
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
						{sourceLabel(nums[0], nums[nums.length - 1], t)}
					</div>
				)
			}
			if (value.startsWith('@') && !value.startsWith('@caption'))
				return (
					<div key={key} className={s.cueLine}>
						{cue ? cue(value) : formatCue(value, editor, cueLabels)}
					</div>
				)
			const speaker =
				(line.form && formLabel(line.form, t)) ||
				speakerLabel(line, editor.speakerNames[line.speaker]) ||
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
		.split(/\r\n?|\n/)
		.map((l) => l.trim())
		.filter(Boolean)
	const afterLines = afterText
		.split(/\r\n?|\n/)
		.map((l) => l.trim())
		.filter(Boolean)
	// Reserve exact matches first, including repeated cues. Match edits by stable
	// sentence ID, or by command kind and occurrence for unnumbered stage cues.
	const match = new Map<number, number>()
	const used = new Set<number>()
	function pair(key: (row: string) => string) {
		const available = new Map<string, number[]>()
		for (let i = beforeLines.length - 1; i >= 0; i--) {
			if (used.has(i)) continue
			const name = key(beforeLines[i])
			const group = available.get(name)
			if (group) group.push(i)
			else available.set(name, [i])
		}
		for (const [j, row] of afterLines.entries()) {
			if (match.has(j)) continue
			const i = available.get(key(row))?.pop()
			if (i === undefined) continue
			match.set(j, i)
			used.add(i)
		}
	}
	pair((row) => row)
	pair(
		(row) =>
			LINE_ID_RE.exec(row)?.[1] ??
			/^(?:@\S+|scene\b|source\b)/.exec(row)?.[0] ??
			'dialogue',
	)

	const entries: DiffEntry[] = []
	let cursor = 0
	function removals(to: number) {
		while (cursor < to) {
			const i = cursor++
			if (!used.has(i))
				entries.push({
					key: `removed:${i}`,
					kind: 'removed',
					before: beforeLines[i],
				})
		}
	}
	for (const [j, after] of afterLines.entries()) {
		const i = match.get(j)
		if (i === undefined) {
			entries.push({ key: `added:${j}`, kind: 'added', after })
			continue
		}
		removals(i)
		const before = beforeLines[i]
		if (before !== after)
			entries.push({ key: `changed:${j}`, kind: 'changed', before, after })
	}
	removals(beforeLines.length)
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
	const { cue } = useDirectionLabels(editor.chapter.workId, editor)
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
															<RenderText
																text={entry.before}
																editor={editor}
																cue={cue}
															/>
														</div>
													</div>
												)}
												{entry.after !== undefined && (
													<div className={s.diff} data-kind="after">
														<span>
															{entry.kind === 'added' ? t('新增') : t('修改')}
														</span>
														<div className={s.diffLines}>
															<RenderText
																text={entry.after}
																editor={editor}
																cue={cue}
															/>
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
												<RenderText text={before} editor={editor} cue={cue} />
											</div>
										</div>
										<div className={s.diff} data-kind="after">
											<span>{t('修改')}</span>
											<div className={s.diffLines}>
												<RenderText text={after} editor={editor} cue={cue} />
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
