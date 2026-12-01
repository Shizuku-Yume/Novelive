/**
 * Markdown rendering of a CompareReport (compare.md). Human-readable
 * tables: metrics diff per sample/stage/chapter, pairwise judge outcomes,
 * bible recall. Chinese section headers match the rest of the eval docs.
 */

import {
	type ChapterDiff,
	formatMetricDelta,
	formatMetricValue,
	isOrchestrationRateMetric,
	type MetricDiff,
	type OrchestrationDiff,
	type SampleDiff,
	type StageDiffRow,
} from './compare-diff'
import { JUDGE_DIMENSIONS } from './compare-judge'
import type { CompareReport, SampleRecall } from './compare-orchestrate'

const DIMENSION_LABELS: Record<string, string> = {
	faithfulness: '忠实度',
	readability: '可读性',
	staging: '演出',
}

function row(cells: readonly string[]) {
	return `| ${cells.join(' | ')} |`
}

function metricTable(diff: MetricDiff[]): string[] {
	const lines = [
		row(['指标', '基线', '候选', '差值']),
		row(['---', '---', '---', '---']),
	]
	for (const metric of diff) {
		lines.push(
			row([
				metric.metric,
				formatMetricValue(metric.metric, metric.a),
				formatMetricValue(metric.metric, metric.b),
				formatMetricDelta(metric.metric, metric),
			]),
		)
	}
	return lines
}

/** Formats one orchestration metric value: rates as %, latencies in s, cost in $. */
function formatOrchestrationValue(
	metric: OrchestrationDiff['metric'],
	value: number | null,
): string {
	if (value === null) return '—'
	if (isOrchestrationRateMetric(metric)) return `${(value * 100).toFixed(1)}%`
	if (metric === 'runLatencyP50Ms' || metric === 'runLatencyP95Ms')
		return `${(value / 1000).toFixed(1)}s`
	if (metric === 'costPerChapterUsd') return `$${value.toFixed(2)}`
	return String(Math.round(value))
}

/** Formats one orchestration delta: rates in pp, latencies in s, cost in $. */
function formatOrchestrationDelta(
	metric: OrchestrationDiff['metric'],
	delta: number | null,
): string {
	if (delta === null) return '—'
	const sign = delta > 0 ? '+' : ''
	if (isOrchestrationRateMetric(metric))
		return `${sign}${(delta * 100).toFixed(1)}pp`
	if (metric === 'runLatencyP50Ms' || metric === 'runLatencyP95Ms')
		return `${sign}${(delta / 1000).toFixed(1)}s`
	if (metric === 'costPerChapterUsd') return `${sign}$${delta.toFixed(2)}`
	return `${sign}${Math.round(delta)}`
}

function orchestrationTable(diff: OrchestrationDiff[]): string[] {
	const lines = [
		row(['指标', '基线', '候选', '差值']),
		row(['---', '---', '---', '---']),
	]
	for (const metric of diff) {
		lines.push(
			row([
				metric.metric,
				formatOrchestrationValue(metric.metric, metric.a),
				formatOrchestrationValue(metric.metric, metric.b),
				formatOrchestrationDelta(metric.metric, metric.delta),
			]),
		)
	}
	return lines
}

function stageTable(rows: StageDiffRow[]): string[] {
	if (rows.length === 0) return ['（无阶段数据）']
	const lines = [
		row(['阶段', '指标', '基线', '候选', '差值']),
		row(['---', '---', '---', '---', '---']),
	]
	for (const stageRow of rows) {
		if (!stageRow.metrics) {
			const side = stageRow.oneSided === 'a-only' ? '仅基线有' : '仅候选有'
			lines.push(row([stageRow.stage, '—', side, side, '—']))
			continue
		}
		for (const metric of stageRow.metrics) {
			lines.push(
				row([
					stageRow.stage,
					metric.metric,
					formatMetricValue(metric.metric, metric.a),
					formatMetricValue(metric.metric, metric.b),
					formatMetricDelta(metric.metric, metric),
				]),
			)
		}
		if (
			stageRow.reviewIssues?.some(
				(issue) => issue.a !== null || issue.b !== null,
			)
		) {
			for (const issue of stageRow.reviewIssues) {
				lines.push(
					row([
						stageRow.stage,
						`reviewIssues.${issue.severity}`,
						issue.a === null ? '—' : String(issue.a),
						issue.b === null ? '—' : String(issue.b),
						issue.delta === null
							? '—'
							: `${issue.delta > 0 ? '+' : ''}${issue.delta}`,
					]),
				)
			}
		}
	}
	return lines
}

function chapterSection(chapter: ChapterDiff): string[] {
	const lines = [`#### 章节 ${chapter.chapterId}`, '']
	if (chapter.presence !== 'both') {
		lines.push(
			chapter.presence === 'a-only' ? '仅基线覆盖该章。' : '仅候选覆盖该章。',
			'',
		)
		return lines
	}
	if (chapter.total) {
		lines.push('**章节合计**', '', ...metricTable(chapter.total), '')
	}
	if (chapter.byStage.length > 0) {
		lines.push('**按阶段**', '', ...stageTable(chapter.byStage), '')
	}
	return lines
}

function sampleSection(sample: SampleDiff): string[] {
	const lines = [`## 样本 ${sample.sampleId}`, '']
	if (sample.presence !== 'both') {
		lines.push(
			sample.presence === 'a-only'
				? '该样本只存在于基线运行。'
				: '该样本只存在于候选运行。',
			'',
		)
		return lines
	}
	lines.push(`状态：基线 ${sample.statusA} / 候选 ${sample.statusB}`, '')
	if (sample.errorA) lines.push(`基线驱动崩溃：${sample.errorA}`, '')
	if (sample.errorB) lines.push(`候选驱动崩溃：${sample.errorB}`, '')
	if (sample.runWallClockMs) {
		const wall = sample.runWallClockMs
		lines.push(
			`运行墙钟：${wall.a === null ? '—' : (wall.a / 1000).toFixed(1)}s → ` +
				`${wall.b === null ? '—' : (wall.b / 1000).toFixed(1)}s` +
				(wall.delta === null
					? ''
					: `（${wall.delta > 0 ? '+' : ''}${(wall.delta / 1000).toFixed(1)}s）`),
			'',
		)
	}
	if (sample.total) {
		lines.push('### 样本合计', '', ...metricTable(sample.total), '')
	}
	if (sample.assets) {
		lines.push(
			'### 素材',
			'',
			row(['指标', '基线', '候选', '差值']),
			row(['---', '---', '---', '---']),
		)
		for (const asset of sample.assets) {
			const fmt = (value: number | null) =>
				value === null
					? '—'
					: asset.metric === 'placeholderRate'
						? `${(value * 100).toFixed(1)}%`
						: String(Math.round(value))
			lines.push(
				row([
					asset.metric,
					fmt(asset.a),
					fmt(asset.b),
					asset.delta === null
						? '—'
						: `${asset.delta > 0 ? '+' : ''}${
								asset.metric === 'placeholderRate'
									? `${(asset.delta * 100).toFixed(1)}pp`
									: Math.round(asset.delta)
							}`,
				]),
			)
		}
		lines.push('')
	}
	if (sample.orchestration) {
		lines.push(
			'### 编排健康',
			'',
			...orchestrationTable(sample.orchestration),
			'',
		)
	}
	if (sample.byStage.length > 0) {
		lines.push('### 按阶段', '', ...stageTable(sample.byStage), '')
	}
	for (const chapter of sample.byChapter) lines.push(...chapterSection(chapter))
	return lines
}

/** Renders the skipped-chapter list of the pairwise report, if any. */
function pushSkipped(
	lines: string[],
	skipped: CompareReport['pairwise']['skippedChapters'],
) {
	if (skipped.length === 0) return
	lines.push(
		'### 跳过的章节',
		'',
		'以下章节两侧均存在但未参与评审（胜率不包含这些章节）：',
		'',
		row(['章节', '原因']),
		row(['---', '---']),
	)
	for (const entry of skipped)
		lines.push(row([`${entry.sampleId}/${entry.chapterId}`, entry.reason]))
	lines.push('')
}

function pairwiseSection(report: CompareReport): string[] {
	const lines = ['## 剧本成对评审', '']
	const pairwise = report.pairwise
	if (!pairwise.judged) {
		lines.push(`未评审：${pairwise.skipped ?? 'unknown'}。`, '')
		if (pairwise.chapters.length > 0)
			lines.push(
				`（${pairwise.chapters.length} 个章节按构造记为平局，未调用评审模型。）`,
				'',
			)
		pushSkipped(lines, pairwise.skippedChapters)
		return lines
	}
	lines.push(
		`评审模型：primary=${pairwise.models?.primary ?? '—'}，secondary=${pairwise.models?.secondary ?? '—'}；随机种子：${pairwise.seed}；每个评审对每对评两次、交换 A/B 顺序。`,
		'',
	)
	if (pairwise.chapters.length === 0) {
		lines.push('两侧没有共同的可评章节。', '')
		pushSkipped(lines, pairwise.skippedChapters)
		return lines
	}
	lines.push(
		'### 按维度汇总',
		'',
		row([
			'维度',
			'评审',
			'候选胜',
			'平局',
			'基线胜',
			'候选胜率',
			'参评章节',
			'平均分差(候选-基线)',
			'位置偏倚章节',
		]),
		row(['---', '---', '---', '---', '---', '---', '---', '---', '---']),
	)
	for (const dimension of pairwise.byDimension) {
		for (const role of ['primary', 'secondary'] as const) {
			const aggregate = dimension.byJudge[role]
			lines.push(
				row([
					`${DIMENSION_LABELS[dimension.dimension]} (${dimension.dimension})`,
					role,
					String(aggregate.candidateWins),
					String(aggregate.ties),
					String(aggregate.baselineWins),
					aggregate.candidateWinRate === null
						? '—'
						: `${(aggregate.candidateWinRate * 100).toFixed(1)}%` +
							(aggregate.insufficientEvidence ? '（样本不足）' : ''),
					String(aggregate.judgedChapters),
					aggregate.scoreDeltaMean === null
						? '—'
						: `${aggregate.scoreDeltaMean > 0 ? '+' : ''}${aggregate.scoreDeltaMean.toFixed(2)}`,
					aggregate.positionBiasChapters.length > 0
						? aggregate.positionBiasChapters.join('、')
						: '无',
				]),
			)
		}
		lines.push(
			row([
				`${DIMENSION_LABELS[dimension.dimension]} 评审一致率`,
				'—',
				'—',
				'—',
				'—',
				dimension.agreementRate === null
					? '—'
					: `${(dimension.agreementRate * 100).toFixed(1)}%`,
				'—',
				'—',
				dimension.uncomparable > 0 ? `${dimension.uncomparable} 章不可比` : '—',
			]),
		)
	}
	lines.push('', '### 按章节', '')
	lines.push(
		row([
			'章节',
			'维度',
			'候选胜/平/基线胜',
			'基线均分',
			'候选均分',
			'位置偏倚',
		]),
		row(['---', '---', '---', '---', '---', '---']),
	)
	for (const chapter of pairwise.chapters) {
		for (const role of ['primary', 'secondary'] as const) {
			for (const dimension of JUDGE_DIMENSIONS) {
				const result = chapter.byJudge[role].byDimension[dimension]
				lines.push(
					row([
						`${chapter.sampleId}/${chapter.chapterId}`,
						`${DIMENSION_LABELS[dimension]} [${role}]`,
						`${result.candidateWins}/${result.ties}/${result.baselineWins}`,
						result.baselineMean === null ? '—' : result.baselineMean.toFixed(1),
						result.candidateMean === null
							? '—'
							: result.candidateMean.toFixed(1),
						result.positionBias ? '⚠️ 是' : '否',
					]),
				)
			}
			const errors = chapter.byJudge[role].trials.filter(
				(trial) => trial.error !== null,
			)
			for (const trial of errors)
				lines.push(
					`- ${chapter.sampleId}/${chapter.chapterId} [${role}] 第 ${trial.order + 1} 次评审失败：${trial.error}`,
				)
		}
	}
	pushSkipped(lines, pairwise.skippedChapters)
	lines.push('')
	return lines
}

function recallSection(report: CompareReport): string[] {
	const lines = ['## 设定召回', '']
	const entries = Object.entries(report.bibleRecall.samples)
	if (entries.length === 0) {
		lines.push('（无样本）', '')
		return lines
	}
	lines.push(
		row(['样本', '对比', '参照条目', '命中', '召回率', 'F1']),
		row(['---', '---', '---', '---', '---']),
	)
	const render = (
		sampleId: string,
		label: string,
		score: SampleRecall['bVersusA'],
	) => {
		if (!score) return
		lines.push(
			row([
				sampleId,
				label,
				String(score.reference),
				`${score.shared}/${score.candidate}`,
				score.recall === null ? '—' : `${(score.recall * 100).toFixed(1)}%`,
				score.f1.toFixed(3),
			]),
		)
	}
	for (const [sampleId, recall] of entries) {
		if (recall.unavailable) {
			lines.push(row([sampleId, '—', '两侧均无设定集产物', '—', '—', '—']))
			continue
		}
		if (recall.versusReference) {
			render(sampleId, '基线 vs 固定参照', recall.versusReference.a)
			render(sampleId, '候选 vs 固定参照', recall.versusReference.b)
		}
		render(sampleId, '候选 vs 基线（基线为参照）', recall.bVersusA)
		render(sampleId, '基线 vs 候选（候选为参照）', recall.aVersusB)
	}
	lines.push('')
	return lines
}

/** Renders the full compare.md document. */
export function renderCompareMarkdown(report: CompareReport): string {
	const lines = [
		`# 对比：${report.a.label} → ${report.b.label}`,
		'',
		`- 基线（A）：\`${report.a.dir}\``,
		`- 候选（B）：\`${report.b.dir}\``,
		`- 生成时间：${report.finishedAt}`,
	]
	if (report.selfCompare)
		lines.push('- ⚠️ 自比冒烟：两侧为同一运行，差值应全为 0，评审按构造记平局。')
	lines.push('')
	if (report.total) {
		lines.push('## 总计', '', ...metricTable(report.total), '')
	}
	if (report.orchestration) {
		lines.push(
			'## 编排健康（跨样本汇总）',
			'',
			...orchestrationTable(report.orchestration),
			'',
		)
	}
	for (const sample of report.metrics) lines.push(...sampleSection(sample))
	lines.push(...pairwiseSection(report))
	lines.push(...recallSection(report))
	return `${lines.join('\n')}\n`
}
