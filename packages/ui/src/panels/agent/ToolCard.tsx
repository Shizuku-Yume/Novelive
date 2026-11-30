import { CircleAlert, CircleCheck } from 'lucide-react'
import { useState } from 'react'
import { Spinner } from '../../components/Button'
import { Collapse } from '../../components/Collapse'
import { Details, ErrorNotice } from '../../components/Feedback'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { ChevronIcon } from './ChevronIcon'
import styles from './MessageView.module.css'
import { isPlainObject, summarize, tryParseJson } from './part-values'
import {
	type Activity,
	type ProposalActions,
	toolContext,
} from './proposal-types'
import type { Part } from './session'
import { describeTool } from './tool-display'

const t = scoped('agent')

/* ---- 工具卡：标题行常显，展开看精选参数/结果、检查与缩略图；原始数据只进折叠的「详细信息」 ---- */
type ToolCheck = { label: string; pass: boolean; note: string }

function readChecks(result: Record<string, unknown> | undefined): ToolCheck[] {
	if (!result || !Array.isArray(result.checks)) return []
	return result.checks.filter(isPlainObject).map((item) => ({
		label: summarize(item.label),
		pass: Boolean(item.pass),
		note: summarize(item.note),
	}))
}

/** input/result 原始文本的详细视图：是 JSON 则排版缩进，非 JSON（流式截断或历史脏数据）原样可见，不静默 */
function RawDetail({ value }: { value: string | undefined }) {
	const text = value ?? ''
	const parsed = tryParseJson(text)
	return (
		<pre className={styles.code}>
			{parsed.ok && parsed.value !== undefined
				? JSON.stringify(parsed.value, null, 2)
				: text}
		</pre>
	)
}

function imageSource(ref: string): string {
	if (ref.startsWith('data:') || ref.startsWith('blob:')) return ref
	if (/^https?:\/\//.test(ref)) return ref
	// preload 的 resourceUrl 是纯字符串拼接，不会抛错
	return window.novelive.resourceUrl(ref)
}

function readImageRef(result: Record<string, unknown> | undefined): string {
	if (!result) return ''
	for (const key of ['cachePath', 'imagePath', 'imageUrl']) {
		const value = result[key]
		if (typeof value === 'string' && value) return value
	}
	const thumb = result.imageThumb
	if (typeof thumb === 'string' && thumb)
		return thumb.startsWith('data:') || thumb.startsWith('blob:') ? thumb : ''
	return ''
}

export function ToolCard({
	part,
	activity,
	actions,
	hasSubtask,
}: {
	part: Extract<Part, { type: 'tool' }>
	activity: Activity
	actions: ProposalActions
	/** 同一工具调用 id 的子任务卡是否存在（spawn_agent 是否已被代表） */
	hasSubtask?: boolean
}) {
	const [open, setOpen] = useState(false)
	const done = part.result !== undefined
	const parsedInput = tryParseJson(part.input)
	const input = parsedInput.ok ? parsedInput.value : parsedInput.raw
	const parsedResult = tryParseJson(part.result)
	const result = parsedResult.ok ? parsedResult.value : parsedResult.raw
	const resultObject = isPlainObject(result) ? result : undefined
	const display = describeTool(part.name, input, result, toolContext(actions))
	const errorValue = resultObject?.error
	const failed = errorValue !== undefined
	const running = !done && activity === 'streaming'
	const status = done
		? failed
			? t('失败')
			: t('完成')
		: running
			? t('运行中')
			: activity === 'stopped'
				? t('已停止')
				: t('未完成')

	const checks = readChecks(resultObject)
	const humanized = failed ? humanizeError(errorValue) : undefined
	const imageRef = readImageRef(resultObject)
	const imageUrl = imageRef ? imageSource(imageRef) : ''
	// 标量结果：JSON 字符串值取其文本，避免带引号渲染
	const scalarResult =
		done && resultObject === undefined && !failed
			? typeof result === 'string'
				? result
				: (part.result ?? '')
			: ''
	const resultText =
		scalarResult && !display.suppressResultText ? scalarResult : ''
	const hasDetail = Boolean(part.input || part.result)

	// spawn_agent：子任务卡已经代表这次委派时隐藏；
	// 但子任务创建前就失败的委派没有子任务卡，仍要显示失败原因
	if (display.hidden && (hasSubtask || !failed)) return null

	return (
		<div className={`glass-panel ${styles.glassCard}`}>
			<button
				type="button"
				className={styles.cardHead}
				aria-expanded={open}
				data-static={!hasDetail}
				onClick={() => hasDetail && setOpen((value) => !value)}
			>
				<span
					className={styles.statusIcon}
					data-tone={
						failed || (!done && !running)
							? 'error'
							: done
								? 'success'
								: undefined
					}
				>
					{running ? (
						<Spinner size={14} />
					) : done && !failed ? (
						<CircleCheck aria-hidden="true" size={15} strokeWidth={1.8} />
					) : (
						<CircleAlert aria-hidden="true" size={15} strokeWidth={1.8} />
					)}
				</span>
				<span className={styles.cardTitle}>{display.title}</span>
				<span
					className={`label-caps label-caps-zh ${styles.statusLabel}${running ? ' ink-shimmer' : ''}`}
					data-tone={failed ? 'error' : undefined}
				>
					{status}
				</span>
				{hasDetail ? <ChevronIcon open={open} size={14} /> : null}
			</button>
			<Collapse open={open && hasDetail}>
				<div className={styles.toolBody}>
					{display.args.length > 0 && (
						<div>
							{display.args.map((row) => (
								<div key={row.label} className={styles.kvRow}>
									<span className={styles.kvLabel}>{row.label}</span>
									<span className={styles.kvValue}>{row.value}</span>
								</div>
							))}
						</div>
					)}
					{failed && humanized && (
						<ErrorNotice className={styles.toolErrorNotice} error={humanized} />
					)}
					{imageUrl && (
						<div className={styles.imagePreview}>
							<img src={imageUrl} alt={t('生成的图片')} />
						</div>
					)}
					{checks.length > 0 && (
						<div>
							{checks.map((check) => (
								<div key={check.label} className={styles.checkRow}>
									{check.pass ? (
										<CircleCheck
											aria-hidden="true"
											size={13}
											strokeWidth={1.8}
											className={styles.checkIcon}
										/>
									) : (
										<CircleAlert
											aria-hidden="true"
											size={13}
											strokeWidth={1.8}
											className={styles.checkIcon}
											data-pass="false"
										/>
									)}
									<span className={styles.kvValue}>{check.label}</span>
									{check.note && (
										<span className={styles.checkNote} data-pass={check.pass}>
											{check.note}
										</span>
									)}
								</div>
							))}
						</div>
					)}
					{display.results.length > 0 && (
						<div>
							{display.results.map((row) => (
								<div key={row.label} className={styles.kvRow}>
									<span className={styles.kvLabel}>{row.label}</span>
									<span className={styles.kvValue}>{row.value}</span>
								</div>
							))}
						</div>
					)}
					{resultText && <p className={styles.resultText}>{resultText}</p>}
					<Details>
						{done ? (
							<>
								<pre className={styles.code}>{t('参数')}</pre>
								<RawDetail value={part.input} />
								<pre className={styles.code}>{t('结果')}</pre>
								<RawDetail value={part.result} />
							</>
						) : (
							<RawDetail value={part.input} />
						)}
					</Details>
				</div>
			</Collapse>
		</div>
	)
}
