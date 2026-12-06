import { useEffect, useState } from 'react'
import { Button } from '../../components/Button'
import { Modal } from '../../components/Modal'
import { useToast } from '../../components/Toast'
import {
	formatErrorText,
	humanizeError,
	localizedMessage,
} from '../../format/errors'
import { useCachedQuery } from '../../hooks/useCachedQuery'
import { scoped } from '../../i18n'
import styles from './CharacterCard.module.css'
import type {
	CharacterCrop,
	CharacterReference,
	ReferenceSlot,
} from './CharacterReferences'
import type { VisualCard } from './types'

const t = scoped('visual')

/** 一张插图分组：同一来源插图下的全部裁图。 */
interface CropGroup {
	illustrationLabel: string
	multiPerson: boolean
	items: CharacterCrop[]
}

/** 按来源插图分组，保持索引内顺序（分组键是展示标签——同一插图
 *  的 id 与标签一一对应，标签足够做分组键）。 */
function groupByIllustration(list: readonly CharacterCrop[]): CropGroup[] {
	const groups: CropGroup[] = []
	for (const crop of list) {
		let group = groups.find(
			(entry) => entry.illustrationLabel === crop.illustrationLabel,
		)
		if (!group) {
			group = {
				illustrationLabel: crop.illustrationLabel,
				multiPerson: crop.multiPerson,
				items: [],
			}
			groups.push(group)
		}
		group.items.push(crop)
	}
	return groups
}

/**
 * 「换一张」的裁图挑选 Modal：这个角色在插图裁切索引里的全部裁图
 * （按来源插图分组，多人图标明「多人」），以及「其他角色的裁图」
 * ——多人插图分错角色时只能靠这里纠正（不做手动拖框，研究 §一）。
 *
 * 每个裁图按当前挑选的槽位过滤：换全身只列全身裁图，换脸只列脸部
 * 裁图（裁切索引里每条 sighting 都有 body/face 两条，slot 字段已经
 * 把它们分开）。选中即调 production.setCharacterReference——裁图
 * 复制进该角色参考区由后端完成；返回的最新 references 直接回写，
 * 界面免重读。
 */
export function ReferencePickerModal({
	workId,
	card,
	slot,
	currentReferences,
	onClose,
	onPicked,
}: {
	workId: string
	card: VisualCard
	/** 正在挑选的槽位；null 时弹窗关闭。 */
	slot: ReferenceSlot | null
	currentReferences: readonly CharacterReference[]
	onClose(): void
	/** 换图成功：最新 references 回写给调用方（bible 查询缓存）。 */
	onPicked(references: CharacterReference[]): void
}) {
	const toast = useToast()
	const [pendingCrop, setPendingCrop] = useState<string | null>(null)

	const queryKey = slot === null ? null : `visual-crops:${workId}`
	const { data, error } = useCachedQuery(
		queryKey,
		() =>
			window.novelive.call('production.listCharacterCrops', { workId }).promise,
	)
	useEffect(() => {
		if (error)
			toast(localizedMessage(error) ?? formatErrorText(humanizeError(error)))
	}, [error, toast])

	const open = slot !== null
	const crops = (data?.crops ?? []).filter((crop) => crop.slot === slot)
	const ownGroups = groupByIllustration(
		crops.filter((crop) => crop.characterId === card.cardId),
	)
	const otherGroups = groupByIllustration(
		crops.filter((crop) => crop.characterId !== card.cardId),
	)
	const empty = ownGroups.length === 0 && otherGroups.length === 0

	async function pick(cropId: string) {
		if (slot === null) return
		setPendingCrop(cropId)
		try {
			const result = await window.novelive.call(
				'production.setCharacterReference',
				{ workId, characterId: card.cardId, slot, cropId },
			).promise
			onPicked(result.references)
		} catch (failure) {
			toast(
				localizedMessage(failure) ?? formatErrorText(humanizeError(failure)),
			)
			setPendingCrop(null)
		}
	}

	function renderGrid(groups: readonly CropGroup[], showOwner: boolean) {
		return groups.map((group) => (
			<div
				key={`${showOwner ? 'other' : 'own'}-${group.illustrationLabel}`}
				className={styles.pickerGroup}
			>
				<p className={styles.pickerGroupTitle}>
					{group.multiPerson
						? t('{{label}} · 多人', { label: group.illustrationLabel })
						: group.illustrationLabel}
				</p>
				<div className={styles.pickerGrid}>
					{group.items.map((crop) => {
						const current = currentReferences.some(
							(reference) => reference.path === crop.cachePath,
						)
						return (
							<button
								key={crop.cropId}
								type="button"
								className={styles.pickerItem}
								data-current={current || undefined}
								disabled={pendingCrop !== null}
								aria-label={t('换成这张裁图（{{name}}）', {
									name: crop.characterName,
								})}
								onClick={() => void pick(crop.cropId)}
							>
								<img
									src={window.novelive.resourceUrl(crop.cachePath)}
									alt=""
									decoding="async"
								/>
								{(showOwner || crop.characterId !== card.cardId) && (
									<span className={styles.pickerItemLabel}>
										{crop.characterName}
									</span>
								)}
							</button>
						)
					})}
				</div>
			</div>
		))
	}

	return (
		<Modal
			open={open}
			title={slot === 'face' ? t('换一张脸部参考') : t('换一张全身参考')}
			onClose={onClose}
			width={640}
			footer={
				<Button variant="ghost" onClick={onClose}>
					{t('关闭')}
				</Button>
			}
		>
			<div className={styles.pickerGroups}>
				{empty ? (
					<p className={styles.versionNoteText}>
						{t('这本书的插图里没有裁出可换的图，可以上传一张。')}
					</p>
				) : (
					<>
						{renderGrid(ownGroups, false)}
						{otherGroups.length > 0 && (
							<div className={styles.pickerGroup}>
								<p className={styles.pickerGroupTitle}>{t('其他角色的裁图')}</p>
								{renderGrid(otherGroups, true)}
							</div>
						)}
					</>
				)}
			</div>
		</Modal>
	)
}
