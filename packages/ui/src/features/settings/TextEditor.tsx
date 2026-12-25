import { Pencil, RotateCcw } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button, Modal, Textarea } from '../../kit'
import s from './Preferences.module.css'

/** 长文字不在表单里挤着写：行里只看状态，点开在大窗口里改。 */
export function TextEditor({
	label,
	title,
	status,
	value,
	fallback,
	optional = false,
	compact = false,
	placeholder,
	onChange,
}: {
	label: string
	title: string
	status: string
	value: string
	/** 「恢复默认」填回的内容。 */
	fallback: string
	optional?: boolean
	compact?: boolean
	placeholder?: string
	onChange: (value: string) => void
}) {
	const { t } = useTranslation('settings')
	const [editing, edit] = useState<string>()
	const close = () => edit(undefined)
	return (
		<span className={s.end}>
			<span className={s.textStatus}>{status}</span>
			<Button
				icon={Pencil}
				size={compact ? 'sm' : 'md'}
				onClick={() => edit(value)}
			>
				{title}
			</Button>
			<Modal
				open={editing !== undefined}
				title={title}
				size="wide"
				onClose={close}
				footer={
					<>
						<div className={s.grow}>
							<Button
								variant="ghost"
								icon={RotateCcw}
								disabled={editing === fallback}
								onClick={() => edit(fallback)}
							>
								{fallback ? t('恢复默认') : t('清空')}
							</Button>
						</div>
						<Button onClick={close}>{t('取消')}</Button>
						<Button
							variant="primary"
							disabled={!optional && !editing?.trim()}
							onClick={() => {
								if (editing !== undefined && editing !== value)
									onChange(editing)
								close()
							}}
						>
							{t('应用')}
						</Button>
					</>
				}
			>
				<Textarea
					aria-label={label}
					value={editing ?? ''}
					placeholder={placeholder}
					onChange={edit}
					rows={14}
					maxRows={20}
				/>
			</Modal>
		</span>
	)
}
