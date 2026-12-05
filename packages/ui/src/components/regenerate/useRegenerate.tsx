import { commandError } from '@novelive/creator/contract'
import {
	Check,
	Image as ImageIcon,
	Images,
	SlidersHorizontal,
	Square,
} from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { formatErrorText, humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { ElapsedTime } from '../../pages/production/ElapsedTime'
import { Button, Spinner } from '../Button'
import type { DropdownItem } from '../Dropdown'
import { Field, TextInput } from '../Form'
import { Modal } from '../Modal'
import { useToast } from '../Toast'

const t = scoped('components')

/** One image regeneration target: the asset plus how the UI names it. */
export interface RegenerateTarget {
	assetId: string
	label: string
	/** Optional surface tag a caller uses to map the running target back to
	 * its own visuals (the editor stage's bg/portrait generation hint). */
	kind?: string
	/**
	 * Cascade copy for base images (造型基准图 → expressions/derived),
	 * reused from the stale-assets drawer. Shown inside the instruction
	 * modal and under the running progress line.
	 */
	cascade?: string
}

type RunningState = {
	target: RegenerateTarget
	count: number
	instruction: string
	startedAt: string
	turns: number
	tokens: number
}

type PickerState = {
	target: RegenerateTarget
	revision: string
	candidates: { id: string; cachePath: string }[]
}

export interface RegenerateFlow {
	/** Dropdown items implementing 1 replace / N pick / custom instruction. */
	menuItems(target: RegenerateTarget, disabled?: boolean): DropdownItem[]
	/** Programmatic start (the bible lightbox button triggers a direct
	 * replacement without opening the menu). */
	start(target: RegenerateTarget, count: number, instruction: string): void
	/** The regeneration currently in flight, if any. */
	running: RunningState | null
	/** Modal nodes: render once near the triggering surface. */
	modals: ReactNode
	/** True while any regeneration of this flow is running or picking. */
	active: boolean
}

function elapsed(elapsedMs: number) {
	const seconds = Math.max(0, Math.floor(elapsedMs / 1000))
	return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

/**
 * Progress line of one in-flight rewrite/regeneration: real counts only.
 * 走秒的 interval 收在 ElapsedTime 叶子里：每秒只有计时数字重渲染，
 * 挂这条进度行的弹窗 / 编辑面板主体不随秒针整棵重渲染。
 */
export function ActionProgressLine({
	turns,
	tokens,
	startedAt,
}: {
	turns: number
	tokens: number
	startedAt: string
}) {
	return (
		<span className="action-progress-line">
			<ElapsedTime
				since={startedAt}
				format={(elapsedMs) =>
					turns > 0 || tokens > 0
						? t('第 {{turns}} 轮 · 已用 {{tokens}} tokens · 用时 {{elapsed}}', {
								turns,
								tokens,
								elapsed: elapsed(elapsedMs),
							})
						: t('用时 {{elapsed}}', { elapsed: elapsed(elapsedMs) })
				}
			/>
		</span>
	)
}

/**
 * The one shared regenerate flow (ED-9/BI-6): menu of 1 replace / N pick /
 * custom instruction, live progress with 停止 (cancel threads the call
 * handle's AbortSignal into the backend run), and an inline candidates
 * picker. Closing the picker without choosing keeps the candidate set as a
 * pending result (IPC-02) instead of throwing paid output away; cancellation
 * is a deliberate no-op, never an error.
 */
export function useRegenerate({
	workId,
	onApplied,
	onError,
}: {
	workId: string
	/** Refresh hook after a replacement or a picked candidate is installed. */
	onApplied(assetId: string): void | Promise<void>
	/** Extra error sink; failures already toast. */
	onError?(failure: unknown): void
}): RegenerateFlow {
	const toast = useToast()
	const [running, setRunning] = useState<RunningState | null>(null)
	const [picker, setPicker] = useState<PickerState | null>(null)
	const [custom, setCustom] = useState<RegenerateTarget | null>(null)
	const [instruction, setInstruction] = useState('')
	const [picking, setPicking] = useState(false)
	const handle = useRef<{ cancel(): void } | null>(null)
	const generation = useRef(0)
	// Cascade blast radii of the targets the menu was opened for, keyed by
	// asset id: fetched once per target from the published-chapter reference
	// scan (usage.assetRefs) so the 连带提示 is computed from real data.
	const cascades = useRef(new Map<string, string>())

	// Live turns/tokens of the in-flight regeneration. Image generation rarely
	// reports request events, so the line is honest elapsed time in the common
	// case and real counts whenever the backend streams them. The subscription
	// keys on the run's start time — not the progress-updated object identity —
	// so frames cannot fall into teardown gaps.
	const runningStartedAt = running?.startedAt
	useEffect(() => {
		if (!runningStartedAt) return
		return window.novelive.on('event', (envelope) => {
			if (envelope.scope !== 'work' || envelope.scopeId !== workId) return
			if (envelope.event.type !== 'action.progress') return
			const payload = envelope.event.payload as {
				kind: string
				turns: number
				tokens: number
			}
			if (payload.kind !== 'regenerate') return
			setRunning((current) =>
				current && current.startedAt === runningStartedAt
					? { ...current, turns: payload.turns, tokens: payload.tokens }
					: current,
			)
		})
	}, [runningStartedAt, workId])

	// Fills the cascade copy of one target from the real reference scan:
	// scenes and chapters of the published work that use the asset. An asset
	// nobody references carries no warning; a failed scan degrades to none —
	// the honest fallback is no invented blast radius.
	async function targetWithCascade(
		target: RegenerateTarget,
	): Promise<RegenerateTarget> {
		if (target.cascade) return target
		const cached = cascades.current.get(target.assetId)
		if (cached !== undefined)
			return cached ? { ...target, cascade: cached } : target
		let cascade = ''
		try {
			const usage = await window.novelive.call('usage.assetRefs', {
				workId,
				assetId: target.assetId,
			}).promise
			if (usage.sceneCount > 0 && usage.chapterCount > 0)
				cascade =
					usage.chapterCount === 1 && usage.firstChapterIndex !== undefined
						? t('重画后第 {{chapter}} 章的 {{scenes}} 个场景会一起换新图', {
								chapter: usage.firstChapterIndex,
								scenes: usage.sceneCount,
							})
						: t('重画后 {{chapters}} 章的 {{scenes}} 个场景会一起换新图', {
								chapters: usage.chapterCount,
								scenes: usage.sceneCount,
							})
		} catch {
			cascade = ''
		}
		cascades.current.set(target.assetId, cascade)
		return cascade ? { ...target, cascade } : target
	}

	function start(
		target: RegenerateTarget,
		count: number,
		customInstruction: string,
	) {
		if (running) return
		const ticket = ++generation.current
		const startedAt = new Date().toISOString()
		setRunning({
			target,
			count,
			instruction: customInstruction,
			startedAt,
			turns: 0,
			tokens: 0,
		})
		void (async () => {
			try {
				const { revision } = await window.novelive.call(
					'editor.imageRevision',
					{
						workId,
						assetId: target.assetId,
					},
				).promise
				const call = window.novelive.call('editor.regenerateImage', {
					workId,
					assetId: target.assetId,
					expectedRevision: revision,
					count,
					...(customInstruction.trim()
						? { instruction: customInstruction.trim() }
						: {}),
				})
				handle.current = call
				const result = await call.promise
				if (ticket !== generation.current) return
				if (result.status === 'applied') {
					setRunning(null)
					await onApplied(target.assetId)
					toast(t('图片已替换'), ImageIcon)
				} else {
					setRunning(null)
					setPicker({
						target,
						revision,
						candidates: result.candidates,
					})
				}
			} catch (failure) {
				if (ticket !== generation.current) return
				setRunning(null)
				// 停止/取消是创作者的决定，不是失败：静默收尾。
				if (commandError.check(failure) && failure.code === 'cancelled') return
				onError?.(failure)
				toast(formatErrorText(humanizeError(failure)), ImageIcon)
			} finally {
				if (ticket === generation.current) handle.current = null
			}
		})()
	}

	function stop() {
		handle.current?.cancel()
		handle.current = null
	}

	function menuItems(
		target: RegenerateTarget,
		disabled = false,
	): DropdownItem[] {
		const blocked = disabled || running !== null
		// The cascade copy resolves asynchronously; every entry point funnels
		// through it so the warning rides the running modal regardless of
		// which menu item started the redraw.
		const withCascade = (action: (resolved: RegenerateTarget) => void) => {
			void targetWithCascade(target).then(action)
		}
		return [
			{
				label: t('出一张，直接替换'),
				icon: ImageIcon,
				disabled: blocked,
				onSelect: () => withCascade((resolved) => start(resolved, 1, '')),
			},
			{
				label: t('多出几张再挑'),
				icon: Images,
				disabled: blocked,
				onSelect: () => withCascade((resolved) => start(resolved, 2, '')),
			},
			{
				label: t('带要求重绘…'),
				icon: SlidersHorizontal,
				disabled: blocked,
				onSelect: () =>
					withCascade((resolved) => {
						setInstruction('')
						setCustom(resolved)
					}),
			},
		]
	}

	const modals = (
		<>
			<Modal
				open={custom !== null}
				title={t('带要求重绘')}
				onClose={() => setCustom(null)}
				width={460}
				footer={
					<>
						<Button variant="ghost" onClick={() => setCustom(null)}>
							{t('取消')}
						</Button>
						<Button
							variant="secondary"
							icon={Images}
							disabled={running !== null}
							onClick={() => {
								const target = custom
								setCustom(null)
								if (target) start(target, 2, instruction)
							}}
						>
							{t('多出几张再挑')}
						</Button>
						<Button
							variant="primary"
							icon={ImageIcon}
							disabled={running !== null}
							onClick={() => {
								const target = custom
								setCustom(null)
								if (target) start(target, 1, instruction)
							}}
						>
							{t('出一张，直接替换')}
						</Button>
					</>
				}
			>
				{custom?.cascade ? (
					<p className="regenerate-cascade">{custom.cascade}</p>
				) : null}
				<Field label={t('重绘要求')}>
					<TextInput
						aria-label={t('重绘要求')}
						value={instruction}
						onChange={setInstruction}
						placeholder={t('例如：光线更柔和、画面更偏冷色调')}
					/>
				</Field>
			</Modal>

			<Modal
				open={running !== null}
				title={t('重新生成「{{label}}」', {
					label: running?.target.label ?? '',
				})}
				onClose={stop}
				width={420}
			>
				{running ? (
					<div className="regenerate-running">
						<div className="regenerate-running-status">
							<Spinner size={14} />
							<span>{t('正在重绘，可以随时停止。')}</span>
						</div>
						<ActionProgressLine
							turns={running.turns}
							tokens={running.tokens}
							startedAt={running.startedAt}
						/>
						{running.target.cascade ? (
							<p className="regenerate-cascade">{running.target.cascade}</p>
						) : null}
						<div className="regenerate-running-actions">
							<Button variant="secondary" icon={Square} onClick={stop}>
								{t('停止')}
							</Button>
						</div>
					</div>
				) : null}
			</Modal>

			<Modal
				open={picker !== null}
				title={t('挑选「{{label}}」的新图', {
					label: picker?.target.label ?? '',
				})}
				onClose={() => setPicker(null)}
				width={560}
				closeDisabled={picking}
			>
				<p className="regenerate-picker-note">
					{t('不挑选也没关系：候选会保留，之后还能回来处理。')}
				</p>
				<section className="editor-candidates-grid" aria-label={t('候选图片')}>
					{picker?.candidates.map((candidate, index) => (
						<button
							type="button"
							className="editor-candidate-card"
							key={candidate.id}
							aria-label={t('选择版本 {{value}}', { value: index + 1 })}
							disabled={picking}
							onClick={() =>
								void (async () => {
									if (!picker) return
									setPicking(true)
									try {
										await window.novelive.call('editor.selectImage', {
											workId,
											assetId: picker.target.assetId,
											expectedRevision: picker.revision,
											candidateId: candidate.id,
										}).promise
										setPicker(null)
										await onApplied(picker.target.assetId)
										toast(t('已换上选中的版本'), Check)
									} catch (failure) {
										if (
											!(
												commandError.check(failure) &&
												failure.code === 'cancelled'
											)
										) {
											onError?.(failure)
											toast(formatErrorText(humanizeError(failure)), ImageIcon)
										}
									} finally {
										setPicking(false)
									}
								})()
							}
						>
							<img
								src={window.novelive.resourceUrl(candidate.cachePath)}
								alt={t('候选版本 {{value}}', { value: index + 1 })}
							/>
							<span className="editor-candidate-badge label-caps label-caps-zh">
								{t('候选 {{value}}', { value: index + 1 })}
							</span>
						</button>
					))}
				</section>
			</Modal>
		</>
	)

	return {
		menuItems,
		start,
		running,
		modals,
		active: running !== null || picker !== null,
	}
}
