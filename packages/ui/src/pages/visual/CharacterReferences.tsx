import type { CommandOutput } from '@novelive/creator/contract'
import {
	ImagePlus,
	Images,
	RefreshCw,
	Trash2,
	TriangleAlert,
	Upload,
} from 'lucide-react'
import { useState } from 'react'
import { useToast } from '../../components/Toast'
import {
	formatErrorText,
	humanizeError,
	localizedMessage,
} from '../../format/errors'
import { scoped } from '../../i18n'
import styles from './CharacterCard.module.css'
import { ReferencePickerModal } from './ReferencePickerModal'
import type { VisualCard } from './types'

const t = scoped('visual')

/** 一张裁图（`production.listCharacterCrops` 的输出项）。 */
export type CharacterCrop =
	CommandOutput<'production.listCharacterCrops'>['crops'][number]

/** 参考槽位：全身 / 脸部。 */
export type ReferenceSlot = 'full' | 'face'

/** 角色参考条目（bible references 的投影形状：path + description，wire 层
 *  派生的结构化槽位 slot——服务端按 description 前缀判定后落到输出上，
 *  不落库；无槽位的杂项参考没有 slot 字段）。 */
export type CharacterReference = {
	path: string
	description: string
	slot?: 'full' | 'face'
}

/**
 * 参考图槽位对：全身（3:4，高 220px，contain）+ 脸部（正方形 120px）。
 * 每个槽位悬停/聚焦露出「换一张 / 删除 / 上传」；空槽整体是上传区
 * （点击经 pickFiles 挑图，拖放经 filePathForFile 解回路径）。
 *
 * 数据来源：`production.listCharacterCrops` 给出全部裁图（含其他角色
 * 的——多人插图拆错的修正入口）；当前生效的两条参考从设定集
 * `references` 读（references[0] 全身、[1] 脸部是 03 的硬契约排序，
 * 上传/非裁切参考按 description 与路径前缀归位）。所有写操作
 * （换/删/传）走 production.*Reference 命令，返回的最新 references
 * 经 onReferences 回写角色的查询缓存。
 */
export function CharacterReferences({
	workId,
	card,
	characterName,
	references,
	readonly,
	onReferences,
}: {
	workId: string
	card: VisualCard
	characterName: string
	/** 设定集角色当前的 references（bible.get 读出的完整列表）。 */
	references: readonly CharacterReference[]
	readonly: boolean
	/** 写命令返回的最新 references——调用方合并回 bible 查询缓存。 */
	onReferences(references: CharacterReference[]): void
}) {
	const toast = useToast()
	const [picker, setPicker] = useState<ReferenceSlot | null>(null)
	const [busySlot, setBusySlot] = useState<ReferenceSlot | null>(null)
	const [dropSlot, setDropSlot] = useState<ReferenceSlot | null>(null)

	// 槽位归位读结构化 slot（wire 投影层派生——服务端按 description
	// 前缀判定后落到输出上）：位置契约不可靠（删全身后脸部前移），
	// 中文前缀匹配撞 m5-locales 提取器。无 slot 的杂项参考（历史继承、
	// 非槽位上传）不进这两块画板，它们仍是设定集的一部分。
	const fullRef = references.find((reference) => reference.slot === 'full')
	const faceRef = references.find((reference) => reference.slot === 'face')

	async function mutate(
		slot: ReferenceSlot,
		run: () => { promise: Promise<{ references: CharacterReference[] }> },
	) {
		setBusySlot(slot)
		try {
			const result = await run().promise
			onReferences(result.references)
		} catch (failure) {
			toast(
				localizedMessage(failure) ?? formatErrorText(humanizeError(failure)),
			)
		} finally {
			setBusySlot(null)
		}
	}

	async function upload(slot: ReferenceSlot, path: string) {
		await mutate(slot, () =>
			window.novelive.call('production.uploadCharacterReference', {
				workId,
				characterId: card.cardId,
				slot,
				path,
			}),
		)
	}

	async function pickUpload(slot: ReferenceSlot) {
		const paths = await window.novelive.pickFiles('image')
		const path = paths[0]
		if (!path) return
		await upload(slot, path)
	}

	async function remove(slot: ReferenceSlot) {
		await mutate(slot, () =>
			window.novelive.call('production.removeCharacterReference', {
				workId,
				characterId: card.cardId,
				slot,
			}),
		)
	}

	function drop(slot: ReferenceSlot, event: React.DragEvent) {
		event.preventDefault()
		setDropSlot(null)
		if (readonly) return
		const file = event.dataTransfer.files[0]
		if (!file) return
		// 非图片文件以前被静默吞掉——创作者不知道是没拖上还是不认，
		// 现在明确提示只收图片。
		if (file.type && !file.type.startsWith('image/')) {
			toast(t('只能拖入图片文件'), TriangleAlert)
			return
		}
		const path = window.novelive.filePathForFile?.(file)
		if (path) void upload(slot, path)
	}

	function slotCaption(ref: CharacterReference | undefined): string {
		if (!ref) return t('还没有参考图')
		return ref.description
	}

	function renderSlot(
		slot: ReferenceSlot,
		ref: CharacterReference | undefined,
	) {
		const filled = ref !== undefined && ref.path !== ''
		const frameClass = slot === 'full' ? styles.refFull : styles.refFace
		const testId = slot === 'full' ? 'character-ref-full' : 'character-ref-face'
		return (
			<div key={slot} className={styles.refSlot} data-testid={testId}>
				{filled ? (
					<>
						<span className={`${styles.refFrame} ${frameClass}`}>
							<img
								src={window.novelive.resourceUrl(ref.path)}
								alt={
									slot === 'full'
										? t('{{name}} 全身参考', { name: characterName })
										: t('{{name}} 脸部参考', { name: characterName })
								}
								decoding="async"
							/>
						</span>
						{!readonly && (
							<span className={styles.refActions}>
								<button
									type="button"
									className={styles.refAction}
									data-testid="character-ref-swap"
									disabled={busySlot !== null}
									onClick={() => setPicker(slot)}
								>
									<RefreshCw size={11} strokeWidth={1.8} aria-hidden="true" />
									{t('换一张')}
								</button>
								<button
									type="button"
									className={styles.refAction}
									data-testid="character-ref-delete"
									disabled={busySlot !== null}
									onClick={() => void remove(slot)}
								>
									<Trash2 size={11} strokeWidth={1.8} aria-hidden="true" />
									{t('删除')}
								</button>
								<button
									type="button"
									className={styles.refAction}
									data-testid="character-ref-upload"
									disabled={busySlot !== null}
									onClick={() => void pickUpload(slot)}
								>
									<Upload size={11} strokeWidth={1.8} aria-hidden="true" />
									{t('上传')}
								</button>
							</span>
						)}
					</>
				) : readonly ? (
					<span className={`${styles.refFrame} ${frameClass}`}>
						<span
							className={styles.refEmpty}
							style={{ width: '100%', height: '100%', cursor: 'default' }}
						>
							<Images size={16} strokeWidth={1.8} aria-hidden="true" />
							<span className={styles.refEmptyText}>{t('没有参考图')}</span>
						</span>
					</span>
				) : (
					<button
						type="button"
						className={`${styles.refEmpty} ${frameClass}`}
						data-testid="character-ref-upload"
						data-drop={dropSlot === slot || undefined}
						disabled={busySlot !== null}
						aria-label={slot === 'full' ? t('上传全身参考') : t('上传脸部参考')}
						onClick={() => void pickUpload(slot)}
						onDragOver={(event) => {
							event.preventDefault()
							setDropSlot(slot)
						}}
						onDragLeave={() => setDropSlot(null)}
						onDrop={(event) => drop(slot, event)}
					>
						<ImagePlus size={18} strokeWidth={1.8} aria-hidden="true" />
						<span className={styles.refEmptyText}>
							{slot === 'full' ? t('上传全身参考') : t('上传脸部参考')}
						</span>
					</button>
				)}
				{/* caption 宽度约束进槽位宽（全身/脸部各自的缩略图宽），
				    超长出省略号、悬停 title 读全文——不顶框硬切半个字。 */}
				<p
					className={`${styles.refCaption} ${
						slot === 'full' ? styles.refCaptionFull : styles.refCaptionFace
					}`}
					title={slotCaption(ref)}
				>
					{slotCaption(ref)}
				</p>
			</div>
		)
	}

	return (
		<section className={styles.section} aria-label={t('参考图')}>
			<div className={styles.references}>
				{renderSlot('full', fullRef)}
				{renderSlot('face', faceRef)}
			</div>
			<ReferencePickerModal
				workId={workId}
				card={card}
				slot={picker}
				currentReferences={references}
				onClose={() => setPicker(null)}
				onPicked={(next) => {
					onReferences(next)
					setPicker(null)
				}}
			/>
		</section>
	)
}
