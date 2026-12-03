import { Check, PenLine, X } from 'lucide-react'
import { useState } from 'react'
import { IconButton, Textarea } from '../../components'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'

const t = scoped('bible')

/**
 * 内联编辑字段（BI-5）：点击铅笔进入编辑，保存经 bible.patch 审计写入；
 * 校验失败/版本过期由 hook 上屏，本地只负责输入与提交。
 */
export function EditableText({
	text,
	entryId,
	field,
	multiline = true,
	onSave,
}: {
	text: string | undefined
	entryId: string
	field: string
	multiline?: boolean
	onSave?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<boolean>
}) {
	const [editing, setEditing] = useState(false)
	const [draft, setDraft] = useState('')
	const [saving, setSaving] = useState(false)
	if (!onSave) return <>{text ?? ''}</>
	if (!editing)
		return (
			<span className={styles.editableText}>
				{text ?? ''}
				<IconButton
					icon={PenLine}
					label={t('编辑')}
					onClick={() => {
						setDraft(text ?? '')
						setEditing(true)
					}}
				/>
			</span>
		)
	return (
		<span className={styles.editableText} data-editing="true">
			<Textarea
				aria-label={t('编辑字段')}
				value={draft}
				onChange={setDraft}
				rows={multiline ? 3 : 1}
				disabled={saving}
			/>
			<IconButton
				icon={Check}
				label={t('保存')}
				disabled={saving}
				onClick={() => {
					setSaving(true)
					void onSave(entryId, { [field]: draft }).then((ok) => {
						setSaving(false)
						if (ok) setEditing(false)
					})
				}}
			/>
			<IconButton
				icon={X}
				label={t('取消')}
				disabled={saving}
				onClick={() => setEditing(false)}
			/>
		</span>
	)
}
