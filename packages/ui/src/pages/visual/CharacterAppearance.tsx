import { commandError } from '@novelive/creator/contract'
import { BookOpen, Check, Image as ImageIcon, Info } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Tooltip } from '../../components/Extended'
import { CompactSelect, TextInput } from '../../components/Form'
import { useToast } from '../../components/Toast'
import {
	formatErrorText,
	humanizeError,
	localizedMessage,
} from '../../format/errors'
import { scoped } from '../../i18n'
import type { BibleCharacter } from '../bible/bibleHelpers'
import styles from './CharacterCard.module.css'

const t = scoped('visual')

/** 外形卡一个字段的写入描述：bible.patch 的 changes 键 + 展示标签。 */
interface AppearanceFieldSpec {
	/** bible.patch 的字段路径（patchableFields 白名单内）。 */
	key: string
	label: string
	/** 字段当前值（从设定集角色读出）。 */
	value: string | undefined
	/** 来自插图还是原文（来源标记图标）；插图覆盖原文时 original 带原文。 */
	source: 'illustration' | 'text'
	/** 插图覆盖了原文时原文的内容（ⓘ 悬停提示）；无覆盖时缺省。 */
	original?: string
	/** 外形描述是一整段，占满两列。 */
	wide?: boolean
}

/**
 * 外形卡：两列 Field + TextInput，失焦自动保存（与作品设置抽屉同一
 * 模式——本地草稿镜像，blur / Enter 提交， Esc 放弃）。每个字段带来源
 * 标记：`Image` 来自插图 / `BookOpen` 来自原文（13px lucide，研究 §一）；
 * 插图覆盖原文的字段 ⓘ 悬停显示原文。
 *
 * 写入走 `bible.patch`（BI-5 的审计直编路径，乐观版本锁）：每个字段
 * 失焦即一条 change。`stale_revision` 时 toast 并触发 onStale（调用方
 * 重读 bible——与设定集页的行内「载入最新」同一语义，工作台里字段多，
 * 走整卡刷新而不是逐字段恢复态）。
 *
 * 外形卡各字段的来源标记：写作端（synthesis.entity-card 落地）在
 * `appearance.sources` 里逐字段记录——按卡片有没有裁图输入兜底（裁图
 * 卡的字段以插图为准、纯文字卡全部来自原文）；创作者亲手改过的字段
 * 由 bible.patch 翻成 'text'。没有 sources 记录的旧工程按卡片级事实
 * （有没有人物裁图）判定。ⓘ 原文对照不展示：当前管线不记录被覆盖的
 * 原文内容本身（逐字段原文需要模型额外输出、牵动磁带重录，见任务
 * 08 Notes）。
 */
export function CharacterAppearance({
	workId,
	volumeId,
	revision,
	character,
	readonly,
	hasIllustrationReference,
	onSaved,
	onStale,
}: {
	workId: string
	volumeId: string
	/** bible.get 的 revision（乐观版本锁）。 */
	revision: string
	character: BibleCharacter
	readonly: boolean
	/** 该角色是否有插图裁出的人物参考（决定来源标记）。 */
	hasIllustrationReference: boolean
	/** 保存成功：调用方同步本地 bible 缓存（bible.changed 事件随后也会触发重验）。 */
	onSaved(revision: string): void
	/** 版本冲突：调用方重读 bible。 */
	onStale(): void
}) {
	// 逐字段来源（spec「外形卡字段标明来自插图还是原文」）：写作端在
	// appearance.sources 里逐字段记录（按裁图输入兜底）；没有记录的
	// 旧工程按卡片级事实判定——这个角色有插图裁出的人物参考时全部
	// 字段以插图为准，没有时全部来自原文。
	const cardSource = hasIllustrationReference ? 'illustration' : 'text'
	const declared = character.appearance?.sources

	const appearance = character.appearance
	const fields: AppearanceFieldSpec[] = [
		{
			key: 'appearance.description',
			label: t('外貌'),
			value: appearance?.description,
			source: declared?.description ?? cardSource,
			wide: true,
		},
		{
			key: 'appearance.keyColors.hair',
			label: t('发色'),
			value: appearance?.keyColors?.hair,
			source: declared?.hair ?? cardSource,
		},
		{
			key: 'appearance.keyColors.eyes',
			label: t('瞳色'),
			value: appearance?.keyColors?.eyes,
			source: declared?.eyes ?? cardSource,
		},
		{
			key: 'appearance.keyColors.clothing',
			label: t('服装'),
			value: appearance?.keyColors?.clothing,
			source: declared?.clothing ?? cardSource,
		},
	]

	return (
		<section className={styles.section} aria-label={t('外形卡')}>
			<div className={styles.appearanceGrid}>
				{fields.map((spec) => (
					<AppearanceField
						key={spec.key}
						spec={spec}
						entryId={character.id}
						workId={workId}
						volumeId={volumeId}
						revision={revision}
						readonly={readonly}
						onSaved={onSaved}
						onStale={onStale}
					/>
				))}
			</div>
		</section>
	)
}

/** 一个外形字段：本地草稿 + blur/Enter 提交。值从外部（bible 重读）变化
 *  且字段不在编辑中时草稿跟随重置——同一作品的另一处编辑（Agent 提议
 *  应用等）不会把创作者正在敲的字冲掉。 */
function AppearanceField({
	spec,
	entryId,
	workId,
	volumeId,
	revision,
	readonly,
	onSaved,
	onStale,
}: {
	spec: AppearanceFieldSpec
	entryId: string
	workId: string
	volumeId: string
	revision: string
	readonly: boolean
	onSaved(revision: string): void
	onStale(): void
}) {
	const toast = useToast()
	const [draft, setDraft] = useState(spec.value ?? '')
	const editing = useRef(false)
	const saving = useRef(false)

	// 外部值变化且不在编辑/保存中时同步草稿（bible.changed 重验后的新事实）。
	useEffect(() => {
		if (!editing.current && !saving.current) setDraft(spec.value ?? '')
	}, [spec.value])

	async function commit() {
		editing.current = false
		const value = draft.trim()
		if (value === (spec.value ?? '')) return
		saving.current = true
		try {
			const result = await window.novelive.call('bible.patch', {
				workId,
				volumeId,
				category: 'characters',
				entryId,
				expectedRevision: revision,
				changes: { [spec.key]: value },
			}).promise
			toast(t('已保存修改。'), Check)
			onSaved(result.revision)
		} catch (failure) {
			if (commandError.check(failure) && failure.code === 'stale_revision') {
				toast(t('设定集在别处被改过，已载入最新。'))
				onStale()
			} else {
				toast(
					localizedMessage(failure) ?? formatErrorText(humanizeError(failure)),
				)
				setDraft(spec.value ?? '')
			}
		} finally {
			saving.current = false
		}
	}

	const testId = `character-appearance-${
		spec.key === 'appearance.description'
			? 'description'
			: spec.key === 'appearance.keyColors.hair'
				? 'hair'
				: spec.key === 'appearance.keyColors.eyes'
					? 'eyes'
					: 'clothing'
	}`

	if (readonly) {
		return (
			<div
				className={`${styles.fieldShell} ${spec.wide ? styles.fieldWide : ''}`}
				data-testid={testId}
			>
				<span className={`label-caps label-caps-zh ${styles.fieldLabelRow}`}>
					{spec.label}
					{spec.source === 'illustration' ? (
						<Tooltip text={t('来自插图')}>
							<span className={styles.sourceMark}>
								<ImageIcon
									size={13}
									strokeWidth={1.8}
									aria-label={t('来自插图')}
								/>
							</span>
						</Tooltip>
					) : (
						<Tooltip text={t('来自原文')}>
							<span className={styles.sourceMark}>
								<BookOpen
									size={13}
									strokeWidth={1.8}
									aria-label={t('来自原文')}
								/>
							</span>
						</Tooltip>
					)}
					{spec.original !== undefined && (
						<Tooltip text={t('原文：{{text}}', { text: spec.original })}>
							<span className={styles.sourceMark}>
								<Info size={13} strokeWidth={1.8} aria-label={t('原文对照')} />
							</span>
						</Tooltip>
					)}
				</span>
				{/* 定稿态是纯文本不是输入框（研究 §一「定稿状态靠卡片锁住」）：
				    空字段渲染安静的 ——，不再借输入框的壳装占位文字。 */}
				<span
					className={styles.fieldValue}
					data-empty={(spec.value ?? '') === '' || undefined}
				>
					{(spec.value ?? '') === '' ? '—' : spec.value}
				</span>
			</div>
		)
	}

	return (
		<div
			className={`${styles.fieldShell} ${spec.wide ? styles.fieldWide : ''}`}
		>
			<span className={`label-caps label-caps-zh ${styles.fieldLabelRow}`}>
				{spec.label}
				{spec.source === 'illustration' ? (
					<Tooltip text={t('来自插图')}>
						<span className={styles.sourceMark}>
							<ImageIcon
								size={13}
								strokeWidth={1.8}
								aria-label={t('来自插图')}
							/>
						</span>
					</Tooltip>
				) : (
					<Tooltip text={t('来自原文')}>
						<span className={styles.sourceMark}>
							<BookOpen
								size={13}
								strokeWidth={1.8}
								aria-label={t('来自原文')}
							/>
						</span>
					</Tooltip>
				)}
				{spec.original !== undefined && (
					<Tooltip text={t('原文：{{text}}', { text: spec.original })}>
						<span className={styles.sourceMark}>
							<Info size={13} strokeWidth={1.8} aria-label={t('原文对照')} />
						</span>
					</Tooltip>
				)}
			</span>
			<TextInput
				id={testId}
				data-testid={testId}
				value={draft}
				placeholder={t('未填写')}
				aria-label={spec.label}
				onChange={(next) => {
					editing.current = true
					setDraft(next)
				}}
				onBlur={() => void commit()}
				onKeyDown={(event) => {
					if (event.key === 'Enter' && event.target === event.currentTarget)
						void commit()
					if (event.key === 'Escape') {
						editing.current = false
						setDraft(spec.value ?? '')
					}
				}}
			/>
		</div>
	)
}

/** 人物标签（性别、年龄段）：CompactSelect 枚举，改动即存。
 *  空串清除标签（spec：没写明的标签不该被猜）。 */
export function CharacterFigure({
	workId,
	volumeId,
	revision,
	character,
	readonly,
	onSaved,
	onStale,
}: {
	workId: string
	volumeId: string
	revision: string
	character: BibleCharacter
	readonly: boolean
	onSaved(revision: string): void
	onStale(): void
}) {
	const toast = useToast()

	async function save(key: 'figure.gender' | 'figure.age', value: string) {
		const current =
			key === 'figure.gender'
				? (character.figure?.gender ?? '')
				: (character.figure?.age ?? '')
		if (value === current) return
		try {
			const result = await window.novelive.call('bible.patch', {
				workId,
				volumeId,
				category: 'characters',
				entryId: character.id,
				expectedRevision: revision,
				changes: { [key]: value },
			}).promise
			toast(t('已保存修改。'), Check)
			onSaved(result.revision)
		} catch (failure) {
			if (commandError.check(failure) && failure.code === 'stale_revision') {
				toast(t('设定集在别处被改过，已载入最新。'))
				onStale()
			} else {
				toast(
					localizedMessage(failure) ?? formatErrorText(humanizeError(failure)),
				)
			}
		}
	}

	const genderOptions: { value: string; label: string }[] = [
		{ value: '', label: t('未标注') },
		{ value: 'female', label: t('女') },
		{ value: 'male', label: t('男') },
	]
	const ageOptions: { value: string; label: string }[] = [
		{ value: '', label: t('未标注') },
		{ value: 'child', label: t('儿童') },
		{ value: 'teen', label: t('少年') },
		{ value: 'adult', label: t('成年') },
		{ value: 'elder', label: t('老年') },
	]

	if (readonly) {
		// 定稿态标签读作纯文本（不带 chevron 与控件壳——与外形字段同一
		// 锁住语言）；未标注同样落成安静的 ——，不渲染成可选内容。
		const gender = genderOptions.find(
			(option) => option.value === (character.figure?.gender ?? ''),
		)
		const age = ageOptions.find(
			(option) => option.value === (character.figure?.age ?? ''),
		)
		return (
			<section className={styles.section} aria-label={t('人物标签')}>
				<div className={styles.figureRow}>
					<div
						className={styles.figureField}
						data-testid="character-figure-gender"
					>
						<span className={styles.figureLabel}>{t('性别')}</span>
						<span
							className={styles.fieldValue}
							data-empty={!character.figure?.gender || undefined}
						>
							{character.figure?.gender ? gender?.label : '—'}
						</span>
					</div>
					<div
						className={styles.figureField}
						data-testid="character-figure-age"
					>
						<span className={styles.figureLabel}>{t('年龄段')}</span>
						<span
							className={styles.fieldValue}
							data-empty={!character.figure?.age || undefined}
						>
							{character.figure?.age ? age?.label : '—'}
						</span>
					</div>
				</div>
			</section>
		)
	}

	return (
		<section className={styles.section} aria-label={t('人物标签')}>
			<div className={styles.figureRow}>
				<div className={styles.figureField}>
					<span className={styles.figureLabel}>{t('性别')}</span>
					<CompactSelect
						value={character.figure?.gender ?? ''}
						data-testid="character-figure-gender"
						aria-label={t('性别')}
						options={genderOptions}
						onChange={(value) => void save('figure.gender', value)}
					/>
				</div>
				<div className={styles.figureField}>
					<span className={styles.figureLabel}>{t('年龄段')}</span>
					<CompactSelect
						value={character.figure?.age ?? ''}
						data-testid="character-figure-age"
						aria-label={t('年龄段')}
						options={ageOptions}
						onChange={(value) => void save('figure.age', value)}
					/>
				</div>
			</div>
		</section>
	)
}
