import type { StyleDto } from '@novelive/creator/contract'
import { Plus, X } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useJob } from '../../hooks/useJob'
import { msg } from '../../i18n'
import {
	Button,
	Chip,
	Field,
	IconButton,
	ScrollArea,
	Textarea,
	TextInput,
} from '../../kit'

import { call } from './api'
import s from './Styles.module.css'

function Exclusions({
	tags,
	change,
}: {
	tags: string[]
	change: (tags: string[]) => void
}) {
	const { t } = useTranslation('styles')
	const [value, set] = useState('')
	const next = value.trim()
	function add() {
		if (next && !tags.includes(next)) {
			change([...tags, next])
			set('')
		}
	}
	return (
		<div className={s.tight}>
			{tags.length > 0 && (
				<div className={s.wrap}>
					{tags.map((tag) => (
						<Chip
							key={tag}
							onClick={() => change(tags.filter((x) => x !== tag))}
						>
							{tag}
							<X size={12} />
						</Chip>
					))}
				</div>
			)}
			<div className={s.inlineGroup}>
				<TextInput
					aria-label={t('排除要求')}
					placeholder={t('再加一样不想要的')}
					value={value}
					onChange={set}
					onKeyDown={(e) => {
						if (e.key === 'Enter' && !e.nativeEvent.isComposing) add()
					}}
				/>
				<IconButton
					icon={Plus}
					label={t('添加要求')}
					disabled={!next || tags.includes(next)}
					onClick={add}
				/>
			</div>
		</div>
	)
}
export function Description({
	style,
	locked,
	children,
}: {
	style: StyleDto
	locked: boolean
	children: ReactNode
}) {
	const { t } = useTranslation('styles')
	const { run, busy } = useJob()
	const [userDescription, user] = useState(style.userDescription)
	// Creator uses these source labels in project data regardless of UI locale.
	const prefix = msg('画法：')
	const separator = '\n' + msg('不要：')
	const [painting, avoid] = style.generatedDescription.split(separator)
	const [draft, edit] = useState<{
		base: string
		technique: string
		omissions: string
	}>()
	const base = style.generatedDescription
	if (draft && draft.base !== base) edit(undefined)
	const technique =
		draft?.technique ??
		(painting.startsWith(prefix) ? painting.slice(prefix.length) : painting)
	const omissions = draft?.omissions ?? avoid ?? ''
	const generatedDescription = !draft
		? base
		: omissions
			? prefix + technique + separator + omissions
			: technique

	const [negativePrompts, change] = useState(style.negativePrompts)
	return (
		<>
			<ScrollArea className={s.scroll}>
				<div className={s.tight}>
					<h3>{t('画风描述')}</h3>
					<Field label={t('画法')}>
						<Textarea
							rows={4}
							maxRows={10}
							value={technique}
							onChange={(value) => edit({ base, technique: value, omissions })}
							aria-label={t('画法')}
							placeholder={t('分析后在这里调整线条、色调和光影。')}
						/>
					</Field>
					<Field label={t('不要')}>
						<Textarea
							rows={2}
							value={omissions}
							onChange={(value) => edit({ base, technique, omissions: value })}
							aria-label={t('不要')}
						/>
					</Field>
					<Exclusions tags={negativePrompts} change={change} />
					<Field label={t('补充说明')}>
						<Textarea
							rows={2}
							value={userDescription}
							onChange={user}
							aria-label={t('补充说明')}
						/>
					</Field>
				</div>
			</ScrollArea>
			<div className={s.detailActions}>
				<Button
					disabled={busy || locked}
					onClick={() =>
						void run(() =>
							call('styleLibrary.updateDescription', {
								styleId: style.id,
								userDescription,
								generatedDescription,
								negativePrompts,
							}),
						)
					}
				>
					{t('保存描述')}
				</Button>
				{children}
			</div>
		</>
	)
}
