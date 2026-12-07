import type { StyleDto } from '@novelive/creator/contract'
import { type MutableRefObject, useEffect, useRef, useState } from 'react'
import { Field, SectionLabel, Textarea, useToast } from '../../../components'
import { humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import {
	formatGeneratedDescription,
	type GeneratedDescriptionFields,
	parseGeneratedDescription,
} from './description'
import styles from './StyleDetailPage.module.css'

const t = scoped('styles')

function normalizedGenerated(raw: string): string {
	return formatGeneratedDescription(parseGeneratedDescription(raw))
}

/**
 * 画风描述区：
 * - 「你的描述（优先）」与生成描述两栏（「画法」与「不要」）
 *   均支持失焦自动保存（styleLibrary.updateDescription），离开页面时也补存未失焦改动；
 * - 生成描述两栏的编辑态由页面持有，点击「确认入库」时先刷新未落盘
 *   用户描述，再随命令带出最新生成描述，避免改完未失焦的竞态。
 */
export function DescriptionSection({
	style,
	fields,
	onFieldsChange,
	flushRef,
}: {
	style: StyleDto
	/** 两栏编辑状态由页面持有：确认入库时可一起提交。 */
	fields: GeneratedDescriptionFields
	onFieldsChange: (fields: GeneratedDescriptionFields) => void
	flushRef?: MutableRefObject<(() => Promise<void> | undefined) | null>
}) {
	const toast = useToast()
	const [userDescription, setUserDescription] = useState(style.userDescription)
	const userRef = useRef(userDescription)
	userRef.current = userDescription
	const savedUserRef = useRef(style.userDescription)
	const userFocusedRef = useRef(false)
	const savingUserRef = useRef<Promise<void> | null>(null)

	const fieldsRef = useRef(fields)
	fieldsRef.current = fields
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
		const next = formatGeneratedDescription(fieldsRef.current)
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
			const tasks: Promise<void>[] = []
			if (userRef.current !== savedUserRef.current)
				tasks.push(saveUserDescription())
			if (
				formatGeneratedDescription(fieldsRef.current) !==
				savedGeneratedRef.current
			)
				tasks.push(saveGeneratedDescription())
			if (tasks.length === 0) return undefined
			return Promise.all(tasks).then(() => undefined)
		}
		return () => {
			flushRef.current = null
		}
	})

	// 离开详情页前若仍有未失焦的编辑，主动补存一次，防止静默丢稿。
	useEffect(
		() => () => {
			const nextUser = userRef.current
			const nextGen = formatGeneratedDescription(fieldsRef.current)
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
					<div className={styles.descriptionItem}>
						<Field label={t('画法')}>
							<Textarea
								value={fields.painting}
								rows={4}
								maxRows={14}
								onChange={(value) =>
									onFieldsChange({ ...fields, painting: value })
								}
								onBlur={() => {
									void saveGeneratedDescription()
								}}
								aria-label={t('画法')}
							/>
						</Field>
					</div>
					<div className={styles.descriptionItem}>
						<Field label={t('不要')} hint={t('每行一条，建议不超过 4 条')}>
							<Textarea
								value={fields.avoid}
								rows={4}
								maxRows={14}
								onChange={(value) =>
									onFieldsChange({ ...fields, avoid: value })
								}
								onBlur={() => {
									void saveGeneratedDescription()
								}}
								aria-label={t('不要')}
							/>
						</Field>
					</div>
				</div>
			) : null}
		</section>
	)
}
