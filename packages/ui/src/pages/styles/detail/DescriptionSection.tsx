import type { StyleDto } from '@novelive/creator/contract'
import { type MutableRefObject, useEffect, useRef, useState } from 'react'
import { Field, SectionLabel, Textarea, useToast } from '../../../components'
import { humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import {
	type DescriptionItem,
	formatGeneratedDescription,
	parseGeneratedDescription,
} from './description'
import styles from './StyleDetailPage.module.css'

const t = scoped('styles')

function normalizedGenerated(raw: string): string {
	return formatGeneratedDescription(parseGeneratedDescription(raw))
}

/**
 * 画风描述区：
 * - 「你的描述（优先）」与生成描述八项（线条/上色/阴影/眼睛/头发/衣服/整体/不要什么）
 *   均支持失焦自动保存（styleLibrary.updateDescription），离开页面时也补存未失焦改动；
 * - 生成描述八项的编辑态由页面持有，点击「改描述后重画」/「确认入库」时先刷新未落盘
 *   用户描述，再随命令带出最新生成描述，避免改完未失焦的竞态。
 */
export function DescriptionSection({
	style,
	items,
	onItemsChange,
	flushRef,
}: {
	style: StyleDto
	/** 八项编辑状态由页面持有：试画区的重画/确认入库要读它一起发。 */
	items: DescriptionItem[]
	onItemsChange: (items: DescriptionItem[]) => void
	flushRef?: MutableRefObject<(() => Promise<void> | undefined) | null>
}) {
	const toast = useToast()
	const [userDescription, setUserDescription] = useState(style.userDescription)
	const userRef = useRef(userDescription)
	userRef.current = userDescription
	const savedUserRef = useRef(style.userDescription)
	const userFocusedRef = useRef(false)
	const savingUserRef = useRef<Promise<void> | null>(null)

	const itemsRef = useRef(items)
	itemsRef.current = items
	const savedGeneratedRef = useRef(
		normalizedGenerated(style.generatedDescription),
	)
	const savingGeneratedRef = useRef<Promise<void> | null>(null)
	const styleIdRef = useRef(style.id)
	styleIdRef.current = style.id

	useEffect(() => {
		// 只有当前输入框未聚焦且没有未保存本地修改时才跟随远端快照回同步，
		// 避免刚失焦发请求期间再输入被旧快照覆盖。
		if (
			!userFocusedRef.current &&
			userRef.current === savedUserRef.current &&
			style.userDescription !== savedUserRef.current
		) {
			setUserDescription(style.userDescription)
			userRef.current = style.userDescription
		}
		savedUserRef.current = style.userDescription
	}, [style.userDescription])

	useEffect(() => {
		savedGeneratedRef.current = normalizedGenerated(style.generatedDescription)
	}, [style.generatedDescription])

	const saveUserDescription = () => {
		const next = userRef.current
		if (next === savedUserRef.current) return Promise.resolve()
		if (savingUserRef.current) return savingUserRef.current
		const promise = window.novelive
			.call('styleLibrary.updateDescription', {
				styleId: styleIdRef.current,
				userDescription: next,
			})
			.promise.then(
				() => {
					savedUserRef.current = next
				},
				(failure: unknown) => {
					toast(humanizeError(failure).message)
				},
			)
			.finally(() => {
				if (savingUserRef.current === promise) savingUserRef.current = null
			})
		savingUserRef.current = promise
		return promise
	}

	const saveGeneratedDescription = () => {
		const next = formatGeneratedDescription(itemsRef.current)
		if (next === savedGeneratedRef.current) return Promise.resolve()
		if (savingGeneratedRef.current) return savingGeneratedRef.current
		const promise = window.novelive
			.call('styleLibrary.updateDescription', {
				styleId: styleIdRef.current,
				generatedDescription: next,
			})
			.promise.then(
				() => {
					savedGeneratedRef.current = next
				},
				(failure: unknown) => {
					toast(humanizeError(failure).message)
				},
			)
			.finally(() => {
				if (savingGeneratedRef.current === promise)
					savingGeneratedRef.current = null
			})
		savingGeneratedRef.current = promise
		return promise
	}

	const showGenerated =
		style.steps.describe.state === 'done' ||
		style.generatedDescription.trim() !== ''

	useEffect(() => {
		if (!flushRef) return
		flushRef.current = () => {
			if (userRef.current === savedUserRef.current) return undefined
			return saveUserDescription()
		}
		return () => {
			flushRef.current = null
		}
	})

	// 离开详情页前若仍有未失焦的编辑，主动补存一次，防止静默丢稿。
	useEffect(
		() => () => {
			const nextUser = userRef.current
			const nextGen = formatGeneratedDescription(itemsRef.current)
			const userDirty = nextUser !== savedUserRef.current
			const genDirty = nextGen !== savedGeneratedRef.current
			if (!userDirty && !genDirty) return
			void window.novelive
				.call('styleLibrary.updateDescription', {
					styleId: styleIdRef.current,
					...(userDirty ? { userDescription: nextUser } : {}),
					...(genDirty ? { generatedDescription: nextGen } : {}),
				})
				.promise.catch(() => {})
		},
		[],
	)

	return (
		<section className={styles.section}>
			<SectionLabel>{t('画风描述')}</SectionLabel>
			<Field label={t('你的描述（优先）')}>
				<Textarea
					value={userDescription}
					rows={3}
					onFocus={() => {
						userFocusedRef.current = true
					}}
					onChange={setUserDescription}
					onBlur={() => {
						userFocusedRef.current = false
						void saveUserDescription()
					}}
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
									rows={3}
									onChange={(value) =>
										onItemsChange(
											items.map((entry, at) =>
												at === index ? { ...entry, text: value } : entry,
											),
										)
									}
									onBlur={() => {
										void saveGeneratedDescription()
									}}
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
