import type { StyleDto } from '@novelive/creator/contract'
import { useEffect, useRef, useState } from 'react'
import { Field, SectionLabel, Textarea, useToast } from '../../../components'
import { humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import type { DescriptionItem } from './description'
import styles from './StyleDetailPage.module.css'

const t = scoped('styles')

/**
 * 画风描述区：
 * - 「你的描述（优先）」失焦即存（updateDescription）；用户描述优先于生成描述。
 * - 生成描述按固定八项（线条/上色/阴影/眼睛/头发/衣服/整体/不要什么）逐项
 *   Textarea 编辑。生成描述没有独立保存命令——编辑保存在本地 state，
 *   随「改描述后重画」（redrawTrial）或「确认入库」（confirmTrial）的
 *   generatedDescription 参数一起落库。
 */
export function DescriptionSection({
	style,
	items,
	onItemsChange,
}: {
	style: StyleDto
	/** 八项编辑状态由页面持有：试画区的重画/确认入库要读它一起发。 */
	items: DescriptionItem[]
	onItemsChange: (items: DescriptionItem[]) => void
}) {
	const toast = useToast()
	const [userDescription, setUserDescription] = useState(style.userDescription)
	// 失焦保存竞态：只在值真正变化时发命令；styleLibrary.changed 重读回一致的值。
	const savedRef = useRef(style.userDescription)

	useEffect(() => {
		setUserDescription(style.userDescription)
		savedRef.current = style.userDescription
	}, [style.userDescription])

	const saveUserDescription = () => {
		const next = userDescription
		if (next === savedRef.current) return
		savedRef.current = next
		void window.novelive
			.call('styleLibrary.updateDescription', {
				styleId: style.id,
				userDescription: next,
			})
			.promise.catch((failure: unknown) => {
				toast(humanizeError(failure).message)
			})
	}

	const showGenerated =
		style.steps.describe.state === 'done' ||
		style.generatedDescription.trim() !== ''

	return (
		<section className={styles.section}>
			<SectionLabel>{t('画风描述')}</SectionLabel>
			<Field label={t('你的描述（优先）')}>
				<Textarea
					value={userDescription}
					rows={3}
					onChange={setUserDescription}
					onBlur={saveUserDescription}
					aria-label={t('你的描述（优先）')}
				/>
			</Field>
			{showGenerated ? (
				<div
					className={styles.descriptionGrid}
					data-testid="style-generated-description"
				>
					{items.map((item, index) => (
						<div key={item.key} className={styles.descriptionItem}>
							<Field label={item.title}>
								<Textarea
									value={item.text}
									rows={2}
									onChange={(value) =>
										onItemsChange(
											items.map((entry, at) =>
												at === index ? { ...entry, text: value } : entry,
											),
										)
									}
									aria-label={item.title}
								/>
							</Field>
						</div>
					))}
				</div>
			) : null}
		</section>
	)
}
