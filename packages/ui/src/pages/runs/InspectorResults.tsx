import { ChevronDown, ChevronUp } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Chip, SourceParagraphPopover } from '../../components'
import { bibleEnumLabel, isSourceRef } from '../../format/bible-fields'
import { paragraphOrdinal } from '../../format/chapter'
import { scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import {
	coverGradientVar,
	coverInkVar,
	occurrenceText,
	resolveChapterOrdinal,
} from '../bible/bibleHelpers'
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

function resourceUrl(cachePath: string): string {
	return window.novelive.resourceUrl(cachePath)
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
 * 钳制段落 + 「展开」开关：真实溢出才给开关——用 scrollHeight > clientHeight
 * 实测（不走 length > 120 的字数猜测），容器宽度变化时经 ResizeObserver 重测。
 */
function ClampedProse({
	text,
	className,
}: {
	text: string
	className: string
}) {
	const [expanded, setExpanded] = useState(false)
	const [overflow, setOverflow] = useState(false)
	const ref = useRef<HTMLParagraphElement>(null)
	useEffect(() => {
		const el = ref.current
		if (!el) return
		const measure = () => {
			if (!expanded) setOverflow(el.scrollHeight > el.clientHeight + 1)
		}
		measure()
		const observer = new ResizeObserver(measure)
		observer.observe(el)
		return () => observer.disconnect()
		// text 变化时同一份元素重测：data-clamped 翻转即改变 clientHeight。
	}, [expanded])
	return (
		<>
			<p ref={ref} className={className} data-clamped={!expanded}>
				{text}
			</p>
			{overflow || expanded ? (
				<button
					type="button"
					className={styles.expandToggle}
					onClick={() => setExpanded((open) => !open)}
				>
					{expanded ? (
						<>
							{t('收起')}
							<ChevronUp aria-hidden="true" size={12} strokeWidth={1.8} />
						</>
					) : (
						<>
							{t('展开')}
							<ChevronDown aria-hidden="true" size={12} strokeWidth={1.8} />
						</>
					)}
				</button>
			) : null}
		</>
	)
}

/**
 * 整理设定卡（synthesis.entity-card / disambiguate）：角色档案的中文结果卡。
 * 顶部：40px 圆角首字头像 + 实体名 + 人物标签（性别 · 年龄）；
 * 别名超出 6 枚折叠为 +N；性格与描述各自独立展开；
 * 依据/出处不铺 40 条 `{chapterId, paragraphId}` 原始对象，而是
 * 聚合成「依据 N 段原文：」+ 可点击的章/段芯片（开原文浮层）。
 */
function EntityCardResult({
	result,
	fallbackName,
}: {
	result: unknown
	fallbackName?: string
}) {
	const [showAllAliases, setShowAllAliases] = useState(false)
	const chapterOrder = useContextChapterOrder()
	const object = asObject(result)
	if (!object) return null
	// entity-card 的 result 是 { entry/card | ... } 或平铺的卡字段。
	const card = asObject(object.entry) ?? asObject(object.card) ?? object

	const name = textField(card, 'name') || fallbackName || ''
	const aliases = Array.isArray(card.aliases)
		? card.aliases.filter(
				(alias): alias is string =>
					typeof alias === 'string' && alias.trim().length > 0,
			)
		: []
	const description = textField(card, 'description')
	const personality = textField(card, 'personality')
	const figure = asObject(card.figure)
	const gender = typeof figure?.gender === 'string' ? figure.gender : ''
	const age = typeof figure?.age === 'string' ? figure.age : ''
	const figureParts = [
		gender ? (bibleEnumLabel('gender', gender) ?? gender) : '',
		age ? (bibleEnumLabel('age', age) ?? age) : '',
	].filter(Boolean)

	// 依据 / 出处：evidence 数组里每一项都是 { chapterId, paragraphId, quote? }。
	const evidence = Array.isArray(card.evidence)
		? card.evidence.filter(isSourceRef)
		: []
	const occurrences = Array.isArray(card.occurrences)
		? card.occurrences.filter(isSourceRef)
		: []
	// 出处芯片按（章节序、段序）排列；别名长的在前——真名先于单字代词。
	const refs = [...evidence, ...occurrences].sort(
		(a, b) =>
			(resolveChapterOrdinal(a.chapterId, chapterOrder) ??
				Number.MAX_SAFE_INTEGER) -
				(resolveChapterOrdinal(b.chapterId, chapterOrder) ??
					Number.MAX_SAFE_INTEGER) ||
			(paragraphOrdinal(a.paragraphId) ?? Number.MAX_SAFE_INTEGER) -
				(paragraphOrdinal(b.paragraphId) ?? Number.MAX_SAFE_INTEGER),
	)
	const sortedAliases = [...aliases].sort((a, b) => b.length - a.length)
	const visibleAliases = showAllAliases
		? sortedAliases
		: sortedAliases.slice(0, 6)

	return (
		<div className={styles.entityCard}>
			{/* 头像 + 实体名 + 人物标签 */}
			<div className={styles.entityHead}>
				<span
					className={styles.entityAvatar}
					style={{
						background: coverGradientVar(name || '?'),
						color: coverInkVar(name || '?'),
					}}
					aria-hidden="true"
				>
					{name ? name.slice(0, 1) : '?'}
				</span>
				<div className={styles.entityHeading}>
					<span className={styles.entityName}>{name || t('未命名条目')}</span>
					{figureParts.length > 0 ? (
						<span className={styles.entityFigure}>
							{figureParts.join(' · ')}
						</span>
					) : null}
				</div>
			</div>

			{/* 别名 */}
			{aliases.length > 0 ? (
				<div className={styles.entitySection}>
					<span className={styles.entitySectionLabel}>{t('别名')}</span>
					<div className={styles.entityAliasList}>
						{visibleAliases.map((alias) => (
							<Chip key={alias}>{alias}</Chip>
						))}
						{aliases.length > 6 && !showAllAliases ? (
							<Chip onClick={() => setShowAllAliases(true)}>
								{t('+{{count}}', { count: aliases.length - 6 })}
							</Chip>
						) : null}
					</div>
				</div>
			) : null}

			{/* 描述 */}
			{description ? (
				<div className={styles.entitySection}>
					<span className={styles.entitySectionLabel}>{t('描述')}</span>
					<ClampedProse text={description} className={styles.entityProse} />
				</div>
			) : null}

			{/* 性格 */}
			{personality ? (
				<div className={styles.entitySection}>
					<span className={styles.entitySectionLabel}>{t('性格')}</span>
					<ClampedProse text={personality} className={styles.entityProse} />
				</div>
			) : null}

			{/* 依据 / 出处：聚合为紧凑的章/段引用芯片，不铺原始对象 */}
			{refs.length > 0 ? (
				<div className={styles.entitySection}>
					<span className={styles.entitySectionLabel}>
						{t('依据 {{count}} 段原文：', { count: refs.length })}
					</span>
					<ul className={styles.refChips}>
						{refs.slice(0, 12).map((ref) => (
							<li key={`${ref.chapterId}/${ref.paragraphId}`}>
								<SourceRefChip refValue={ref} />
							</li>
						))}
					</ul>
					{refs.length > 12 ? (
						<span className={styles.refMore}>
							{t('等 {{count}} 处', { count: refs.length })}
						</span>
					) : null}
				</div>
			) : null}
		</div>
	)
}

/** 出处引用芯片：点击开原文浮层（SourceParagraphPopover）。 */
function SourceRefChip({
	refValue,
}: {
	refValue: { chapterId: string; paragraphId: string; quote?: string }
}) {
	const [open, setOpen] = useState(false)
	const [anchor, setAnchor] = useState<HTMLElement | null>(null)
	const chapterOrder = useContextChapterOrder()
	// 芯片标签与设定集同一格式：`第 N 章 · 第 M 段`；id 解析不出时
	// 由 occurrenceText 退化为干净的章节标签，绝不渲染 `ch0004`/`p0122`。
	const label = occurrenceText(
		refValue.chapterId,
		refValue.paragraphId,
		chapterOrder,
	)
	return (
		<>
			<button
				type="button"
				className={styles.refChip}
				onClick={(event) => {
					setAnchor(event.currentTarget)
					setOpen(true)
				}}
			>
				{label}
			</button>
			{open ? (
				<SourceRefPopover
					refValue={refValue}
					anchorEl={anchor}
					onClose={() => setOpen(false)}
				/>
			) : null}
		</>
	)
}

/**
 * 出处原文浮层：透传 workId 到 SourceParagraphPopover。
 * workId 是组件树里 RunsPage 已知的值，由调用方经 ItemInspector 传入；
 * 浮层只做一次性打开，关闭即卸载。
 */
function SourceRefPopover({
	refValue,
	onClose,
	anchorEl,
}: {
	refValue: { chapterId: string; paragraphId: string; quote?: string }
	onClose(): void
	anchorEl: HTMLElement | null
}) {
	// workId 由 OperationResult → IllustrationCropsResult / EntityCardResult 的调用方注入。
	// 这里用 ItemInspector 顶层传下来的 workId（避免再开 context）。
	const workId = useContextWorkId()
	if (!workId) return null
	return (
		<SourceParagraphPopover
			workId={workId}
			chapterId={refValue.chapterId}
			paragraphId={refValue.paragraphId}
			fallbackQuote={refValue.quote}
			open
			onClose={onClose}
			anchorEl={anchorEl}
		/>
	)
}

/**
 * workId 透传：ItemInspector 在渲染 OperationResult 时已经持有 workId。
 * 这里用一个 module-scope 变量注入，避免为了出处芯片单开一层 context
 * （ItemInspector → OperationResult → 各卡片 → SourceRefChip 链路很深）。
 */
let pendingWorkId = ''
let pendingChapterOrder: ReadonlyMap<string, number> | undefined

export function setInspectorWorkId(workId: string) {
	pendingWorkId = workId
}

export function setInspectorChapterOrder(
	order: ReadonlyMap<string, number> | undefined,
) {
	pendingChapterOrder = order
}

function useContextWorkId(): string {
	return pendingWorkId
}

function useContextChapterOrder(): ReadonlyMap<string, number> | undefined {
	return pendingChapterOrder
}

/**
 * 插图人物裁切（import.illustration-crops）：源插图 + 框选叠加层
 * （全身实线、脸部虚线，坐标是 0–1000 归一化网格换算成 %）+
 * 角色中文名与置信度（高/中/低）、色彩模式（彩色/黑白）。
 * wire 结果里的 characterId 若还在 subject.names 中解析过，用内容名；
 * 否则退「角色 N」，绝不渲染 `new-character-...` 机内 id。
 */
function IllustrationCropsResult({
	result,
	item,
	sourceImage,
}: {
	result: unknown
	item: ItemDetail['item']
	sourceImage: string | null
}) {
	const object = asObject(result)
	if (!object) return <StructuredResult value={result} />

	const colorMode = textField(result, 'colorMode')
	const characters = Array.isArray(object.characters)
		? object.characters
				.map(asObject)
				.filter(
					(entry): entry is Record<string, unknown> => entry !== undefined,
				)
		: []

	const names = item.subject.names.filter(Boolean)
	const resolvedNames = new Map<string, string>()
	for (const [index, entry] of characters.entries()) {
		const characterId =
			typeof entry.characterId === 'string' ? entry.characterId : ''
		if (!characterId) continue
		const resolved = names[index]
		if (resolved) resolvedNames.set(characterId, resolved)
	}

	const confidenceRank = (
		confidence: number | null,
	): 'high' | 'mid' | 'low' | '' =>
		confidence === null
			? ''
			: confidence >= 0.85
				? 'high'
				: confidence >= 0.6
					? 'mid'
					: 'low'

	return (
		<div className={styles.cropsCard}>
			{sourceImage ? (
				<div className={styles.cropStage}>
					<img
						className={styles.cropImage}
						src={resourceUrl(sourceImage)}
						alt={t('源图')}
					/>
					{characters.map((entry, index) => {
						const body = asObject(entry.body)
						const face = asObject(entry.face)
						const characterId =
							typeof entry.characterId === 'string' ? entry.characterId : ''
						const label =
							resolvedNames.get(characterId) ??
							t('角色 {{index}}', { index: index + 1 })
						return (
							<span key={characterId || index}>
								{body ? (
									<span
										className={styles.cropBox}
										style={{
											left: `${(Number(body.xmin) / 1000) * 100}%`,
											top: `${(Number(body.ymin) / 1000) * 100}%`,
											width: `${((Number(body.xmax) - Number(body.xmin)) / 1000) * 100}%`,
											height: `${((Number(body.ymax) - Number(body.ymin)) / 1000) * 100}%`,
										}}
									>
										<span className={styles.cropTag}>{label}</span>
									</span>
								) : null}
								{face ? (
									<span
										className={`${styles.cropBox} ${styles.cropBoxFace}`}
										style={{
											left: `${(Number(face.xmin) / 1000) * 100}%`,
											top: `${(Number(face.ymin) / 1000) * 100}%`,
											width: `${((Number(face.xmax) - Number(face.xmin)) / 1000) * 100}%`,
											height: `${((Number(face.ymax) - Number(face.ymin)) / 1000) * 100}%`,
										}}
									/>
								) : null}
							</span>
						)
					})}
				</div>
			) : null}
			<div className={styles.cropMeta}>
				{colorMode ? (
					<span className={styles.cropBadge}>
						{bibleEnumLabel('colorMode', colorMode) ?? colorMode}
					</span>
				) : null}
				{characters.length > 0 ? (
					<ul className={styles.cropList}>
						{characters.map((entry, index) => {
							const characterId =
								typeof entry.characterId === 'string' ? entry.characterId : ''
							const label =
								resolvedNames.get(characterId) ??
								t('角色 {{index}}', { index: index + 1 })
							const confidence =
								typeof entry.confidence === 'number' ? entry.confidence : null
							const rank = confidenceRank(confidence)
							const confidenceLabel =
								rank === 'high'
									? t('高')
									: rank === 'mid'
										? t('中')
										: rank === 'low'
											? t('低')
											: ''
							return (
								<li key={characterId || index} className={styles.cropRow}>
									<span className={styles.cropName}>{label}</span>
									<span className={styles.cropKinds}>{t('全身 / 脸部')}</span>
									{confidenceLabel ? (
										<span className={styles.cropConfidence} data-level={rank}>
											{confidenceLabel}
										</span>
									) : null}
								</li>
							)
						})}
					</ul>
				) : null}
			</div>
		</div>
	)
}

/**
 * 写剧本 / 重写场景（writing.scene-write / revise-scene）：场景摘要 +
 * 前几行台词/旁白预览（说话人 + 文本，剥掉 `#id` 与 `source p0001` 这类
 * NVS 结构行）+「在编辑器中打开」。未识别的 NVS 结构行一律省略。
 */
function SceneWriteResult({
	result,
	workId,
	chapterId,
	sceneId,
}: {
	result: unknown
	workId: string
	chapterId: string | null
	sceneId: string | null
}) {
	const [showAll, setShowAll] = useState(false)

	const nvs = textField(result, 'nvs') || textField(result, 'text')
	if (!nvs) return <StructuredResult value={result} />

	const body = parseSceneLines(nvs)
	const preview = showAll ? body : body.slice(0, 6)
	const speakers = [
		...new Set(body.map((line) => line.speaker).filter(Boolean)),
	]
	const editorLink =
		chapterId && sceneId
			? `${workRoute('editor', workId)}?chapterId=${encodeURIComponent(chapterId)}&sceneId=${encodeURIComponent(sceneId)}`
			: chapterId
				? `${workRoute('editor', workId)}?chapterId=${encodeURIComponent(chapterId)}`
				: ''

	return (
		<div className={styles.sceneCard}>
			<div className={styles.sceneMeta}>
				<span>{t('场景 · {{count}} 句', { count: body.length })}</span>
				{speakers.length > 0 ? (
					<span>{t('出场：{{names}}', { names: speakers.join(t('、')) })}</span>
				) : null}
			</div>
			{preview.length > 0 ? (
				<ul className={styles.sceneLines}>
					{preview.map((line, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: 台词汇编是只读预览，不重排不交互
						<li key={index} className={styles.sceneLine}>
							{line.speaker ? (
								<span className={styles.sceneSpeaker}>{line.speaker}</span>
							) : null}
							<span className={styles.sceneText}>{line.text}</span>
						</li>
					))}
				</ul>
			) : null}
			<div className={styles.sceneActions}>
				{body.length > 6 ? (
					<button
						type="button"
						className={styles.expandToggle}
						onClick={() => setShowAll((open) => !open)}
					>
						{showAll ? t('收起') : t('展开全部')}
						{showAll ? (
							<ChevronUp aria-hidden="true" size={12} strokeWidth={1.8} />
						) : (
							<ChevronDown aria-hidden="true" size={12} strokeWidth={1.8} />
						)}
					</button>
				) : null}
				{editorLink ? (
					<Link className={styles.inlineLink} to={editorLink}>
						{t('在编辑器中打开')}
					</Link>
				) : null}
			</div>
		</div>
	)
}

/** NVS 正文行解析：剥掉 scene/source/@ 结构行与 #id 尾巴，只留 说话人 + 文本。 */
function parseSceneLines(nvs: string): { speaker: string; text: string }[] {
	const body: { speaker: string; text: string }[] = []
	for (const raw of nvs.split(/\r?\n/)) {
		const line = raw.trim()
		if (!line) continue
		if (/^scene\b/i.test(line)) continue
		if (/^source\b/i.test(line)) continue
		if (line.startsWith('@')) continue
		const match = /^([^:：#]{1,24})[:：]\s*(.+?)(?:\s+#\S+)?$/.exec(line)
		if (match && !/^\d+$/.test(match[1])) {
			body.push({ speaker: match[1].trim(), text: match[2].trim() })
			continue
		}
		const narration = /^[:：]\s*(.+?)(?:\s+#\S+)?$/.exec(line)
		if (narration) {
			body.push({ speaker: '', text: narration[1].trim() })
			continue
		}
		const bare = line.replace(/\s+#\S+$/, '')
		if (bare) body.push({ speaker: '', text: bare })
	}
	return body
}

/**
 * 视觉审核（art.review-visual / art.review-style-advisory）：判定徽标 +
 * 5 条中文化评分条（角色一致/特征锚点/描述符合/画风/瑕疵）+ 反馈文字。
 * 审核 run 的 result 本身就是 audit 形状（分数字段在顶层）。
 */
function ReviewVisualResult({ result }: { result: unknown }) {
	const object = asObject(result)
	if (!object) return <StructuredResult value={result} />
	const scores = [
		'identity',
		'anchors',
		'description',
		'style',
		'artifacts',
	].flatMap((check) => {
		const value = object[check]
		return typeof value === 'number' ? [{ check, score: value }] : []
	})
	const failedChecks = Array.isArray(object.failedChecks)
		? object.failedChecks.filter(
				(check): check is string => typeof check === 'string',
			)
		: []
	const feedback = textField(result, 'feedback')
	if (!scores.length && !failedChecks.length && !feedback)
		return <StructuredResult value={result} />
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
}

/**
 * 绘制（art.painter）：本地化槽位 + 当前候选缩略图网格（88px 圆角 inset，
 * 点击进灯箱）。图像来自 detail.images，result 只有提示词槽位。
 */
export function PainterResult({
	result,
	images,
	onPreview,
}: {
	result: unknown
	images: readonly TraceImage[]
	onPreview?(image: TraceImage): void
}) {
	const latest = images.slice(-9)
	return (
		<div className={styles.painterCard}>
			<PainterPrompt result={result} />
			{latest.length > 0 ? (
				<ul className={styles.candidateGrid}>
					{latest.map((image) => (
						<li key={`${image.round}-${image.index}`}>
							{image.cachePath ? (
								<button
									type="button"
									className={styles.candidateThumb}
									onClick={() => onPreview?.(image)}
									aria-label={t('第 {{index}} 张候选', {
										index: image.index + 1,
									})}
								>
									<img
										src={resourceUrl(image.cachePath)}
										alt=""
										loading="lazy"
									/>
								</button>
							) : null}
						</li>
					))}
				</ul>
			) : null}
		</div>
	)
}

/**
 * 条目运行结果按操作渲染：
 * - preview / digest → 摘要文本
 * - synthesis 实体卡 → 中文角色档案卡（头像 + 别名 + 描述 + 引用芯片）
 * - 插图人物裁切 → 源图框选叠加 + 中文角色名 + 置信度 + 色彩模式
 * - screening → 判定 + 理由
 * - write → 场景摘要 + 台词预览行（剥掉 NVS 结构行）
 * - review → 问题列表
 * - 视觉审核 → 中文评分条
 * - 绘制 → 本地化槽位 + 候选缩略图
 * - agent → 最终文本
 * 未识别操作退回通用结构化视图。
 */
export function OperationResult({
	operation,
	result,
	item,
	sourceImage,
	workId,
	images,
	onPreviewImage,
}: {
	operation: string
	result: unknown
	/** illustration-crops 与 scene-write 需要 item.subject 的上下文 */
	item?: ItemDetail['item']
	/** illustration-crops：源插图 cache 相对路径 */
	sourceImage?: string | null
	/** scene-write / painter：编辑器深链与候选灯箱 */
	workId?: string
	/** art.painter：候选缩略图（点击进灯箱） */
	images?: readonly TraceImage[]
	onPreviewImage?(image: TraceImage): void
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
		return (
			<EntityCardResult result={result} fallbackName={item?.subject.names[0]} />
		)
	}

	if (operation === 'import.illustration-crops' && item) {
		return (
			<IllustrationCropsResult
				result={result}
				item={item}
				sourceImage={sourceImage ?? null}
			/>
		)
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
		return (
			<SceneWriteResult
				result={result}
				workId={workId ?? ''}
				chapterId={item?.subject.chapterId ?? null}
				sceneId={item?.subject.sceneId ?? null}
			/>
		)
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
				{issues.map((issue) => {
					const entry = asObject(issue)
					const summary =
						(typeof entry?.issue === 'string' && entry.issue) ||
						(typeof entry?.summary === 'string' && entry.summary) ||
						(typeof entry?.detail === 'string' && entry.detail) ||
						(typeof entry?.quote === 'string' && entry.quote) ||
						''
					if (!summary) return null
					return (
						<li key={summary} className={styles.finding}>
							{summary}
						</li>
					)
				})}
			</ul>
		)
	}

	if (operation === 'art.painter')
		return (
			<PainterResult
				result={result}
				images={images ?? []}
				onPreview={onPreviewImage}
			/>
		)

	if (
		operation === 'art.review-visual' ||
		operation === 'art.review-style-advisory'
	) {
		return <ReviewVisualResult result={result} />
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
