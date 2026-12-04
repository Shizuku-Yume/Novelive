import { scoped } from '../../i18n'
import { StructuredResult } from './ResultView'
import styles from './Runs.module.css'
import { auditCheckLabel } from './traceText'
import type { ItemDetail, RunDetail, TraceImage } from './useWorkflows'

const t = scoped('runs')

/**
 * 检查器的内容渲染：按操作类型把 result 渲染成创作者可读的形态。
 * 每个分支只依赖该操作真实写进 journal 的字段（见 trace-redesign 的
 * 数据事实）；形状不确定的字段在取用前做 typeof 检查，绝不渲染原始 JSON。
 */

function asObject(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined
}

function textField(value: unknown, key: string): string {
	const object = asObject(value)
	const field = object?.[key]
	return typeof field === 'string' ? field : ''
}

/** 画家的提示词槽位：subject / pose / camera / lighting / mood / expressionCue 标注段落。 */
export function PainterPrompt({ result }: { result: unknown }) {
	const object = asObject(result)
	if (!object) return null
	const slots: { key: string; label: string }[] = [
		{ key: 'subject', label: t('主题') },
		{ key: 'pose', label: t('姿态') },
		{ key: 'camera', label: t('镜头') },
		{ key: 'lighting', label: t('光线') },
		{ key: 'mood', label: t('氛围') },
		{ key: 'expressionCue', label: t('表情') },
	]
	const rows = slots.flatMap((slot) => {
		const value = object[slot.key]
		return typeof value === 'string' && value.trim()
			? [{ label: slot.label, value }]
			: []
	})
	if (rows.length === 0) return <StructuredResult value={result} />
	return (
		<dl className={styles.promptFacts}>
			{rows.map((row) => (
				<div key={row.label} className={styles.promptFact}>
					<dt>{row.label}</dt>
					<dd>{row.value}</dd>
				</div>
			))}
		</dl>
	)
}

/** 审核结论徽标 + 失败检查 + 分数条 + 反馈文字。 */
export function AuditView({
	audit,
}: {
	audit: NonNullable<TraceImage['audit']>
}) {
	return (
		<div className={styles.auditCard}>
			<div className={styles.auditHead}>
				<span
					className={styles.verdictBadge}
					data-tone={audit.passed ? 'pass' : 'reject'}
				>
					{audit.passed ? t('通过') : t('退回')}
				</span>
				{audit.failedChecks.length > 0 ? (
					<ul className={styles.checkChips}>
						{audit.failedChecks.map((check) => (
							<li key={check} className={styles.checkChip}>
								{auditCheckLabel(check)}
							</li>
						))}
					</ul>
				) : null}
			</div>
			{audit.scores.length > 0 ? (
				<div>
					{audit.scores.map((score) => (
						<div key={score.check} className={styles.scoreRow}>
							<span className={styles.scoreLabel}>
								{auditCheckLabel(score.check)}
							</span>
							<span className={styles.scoreTrack}>
								<span
									className={styles.scoreFill}
									data-low={score.score < 0.5}
									style={{ width: `${Math.round(score.score * 100)}%` }}
								/>
							</span>
							<span className={styles.scoreValue}>
								{Math.round(score.score * 100)}
							</span>
						</div>
					))}
				</div>
			) : null}
			{audit.feedback ? (
				<p className={styles.auditFeedback}>{audit.feedback}</p>
			) : null}
		</div>
	)
}

/**
 * 条目运行结果按操作渲染：
 * - preview / digest → 摘要文本
 * - synthesis 实体卡 → 卡片字段（结构化）
 * - screening → 判定 + 理由
 * - write → 剧本文本（保留换行）
 * - review → 问题列表
 * - agent → 最终文本
 * 未识别操作退回通用结构化视图。
 */
export function OperationResult({
	operation,
	result,
}: {
	operation: string
	result: unknown
}) {
	if (result === undefined || result === null) return null
	const object = asObject(result)

	if (operation.startsWith('preview.') || operation === 'preview.digest') {
		const summary = textField(result, 'summary')
		if (summary) return <p className={styles.scriptText}>{summary}</p>
		return <StructuredResult value={result} />
	}

	if (
		operation === 'synthesis.entity-card' ||
		operation === 'synthesis.disambiguate'
	) {
		// 实体卡：entry/card 字段是卡的内容；直接平铺也是卡字段。
		const card = asObject(object?.entry) ?? asObject(object?.card) ?? object
		return card ? <StructuredResult value={card} /> : null
	}

	if (operation === 'import.screening') {
		const label = textField(result, 'label')
		const reason = textField(result, 'reason')
		const labelText =
			label === 'character'
				? t('角色')
				: label === 'scene'
					? t('场景')
					: label === 'irrelevant'
						? t('无关')
						: label === 'unclassified'
							? t('未分类')
							: ''
		return (
			<dl className={styles.promptFacts}>
				{labelText ? (
					<div className={styles.promptFact}>
						<dt>{t('判定')}</dt>
						<dd>{labelText}</dd>
					</div>
				) : null}
				{reason ? (
					<div className={styles.promptFact}>
						<dt>{t('理由')}</dt>
						<dd>{reason}</dd>
					</div>
				) : null}
				{!labelText && !reason ? <StructuredResult value={result} /> : null}
			</dl>
		)
	}

	if (
		operation === 'writing.scene-write' ||
		operation === 'writing.revise-scene'
	) {
		const nvs = textField(result, 'nvs')
		if (nvs) return <p className={styles.scriptText}>{nvs}</p>
		return <StructuredResult value={result} />
	}

	if (
		operation.startsWith('writing.review') ||
		operation === 'writing.verify-fixes'
	) {
		const issues = Array.isArray(object?.issues) ? object.issues : []
		if (issues.length === 0)
			return <p className={styles.muted}>{t('没有发现问题。')}</p>
		return (
			<ul className={styles.findingList}>
				{issues.map((issue, index) => {
					const entry = asObject(issue)
					const summary =
						(typeof entry?.issue === 'string' && entry.issue) ||
						(typeof entry?.summary === 'string' && entry.summary) ||
						(typeof entry?.detail === 'string' && entry.detail) ||
						(typeof entry?.quote === 'string' && entry.quote) ||
						''
					if (!summary) return null
					return (
						// biome-ignore lint/suspicious/noArrayIndexKey: 审稿问题是单次结果的固定列表，不重排
						<li key={index} className={styles.finding}>
							{summary}
						</li>
					)
				})}
			</ul>
		)
	}

	if (operation === 'art.painter') return <PainterPrompt result={result} />

	if (
		operation === 'art.review-visual' ||
		operation === 'art.review-style-advisory'
	) {
		// 审核 run 的 result 本身就是一份 audit 形状（分数字段在顶层）：
		// identity/anchors/description/style/artifacts 是 0–1 分数。
		const scores = [
			'identity',
			'anchors',
			'description',
			'style',
			'artifacts',
		].flatMap((check) => {
			const value = object?.[check]
			return typeof value === 'number' ? [{ check, score: value }] : []
		})
		const failedChecks = Array.isArray(object?.failedChecks)
			? object.failedChecks.filter(
					(check): check is string => typeof check === 'string',
				)
			: []
		const feedback = textField(result, 'feedback')
		if (scores.length || failedChecks.length || feedback)
			return (
				<AuditView
					audit={{
						passed: failedChecks.length === 0,
						scores,
						failedChecks,
						feedback,
					}}
				/>
			)
		return <StructuredResult value={result} />
	}

	if (operation.startsWith('chat.')) {
		// Agent / 子任务的最终文本：text/content/answer 字段其一。
		const text =
			textField(result, 'text') ||
			textField(result, 'content') ||
			textField(result, 'answer') ||
			textField(result, 'summary')
		if (text) return <p className={styles.scriptText}>{text}</p>
		return <StructuredResult value={result} />
	}

	if (typeof result === 'string' && result.trim())
		return <p className={styles.scriptText}>{result}</p>
	return <StructuredResult value={result} />
}

/** 一次尝试（run）的标题行信息：操作名 + 尝试序号 + 状态。 */
export function runOperation(run: RunDetail): string {
	return run.summary.promptId
}

export type { ItemDetail }
