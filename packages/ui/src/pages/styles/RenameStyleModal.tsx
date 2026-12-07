import type { StyleDto } from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import { Banner, Button, Field, Modal, TextInput } from '../../components'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'

const t = scoped('styles')

export function RenameStyleModal({
	style,
	onClose,
	onRenamed,
}: {
	style: StyleDto | undefined
	onClose: () => void
	onRenamed?: (updated: StyleDto) => void
}) {
	const [name, setName] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string>()

	useEffect(() => {
		if (!style) return
		setName(style.name)
		setError(undefined)
	}, [style])

	const close = () => {
		if (busy) return
		onClose()
	}

	const submit = async () => {
		if (!style || busy) return
		const trimmed = name.trim()
		if (!trimmed) {
			setError(t('先给画风起个名字。'))
			return
		}
		if (trimmed === style.name) {
			onClose()
			return
		}
		setBusy(true)
		setError(undefined)
		try {
			const updated = await window.novelive.call('styleLibrary.rename', {
				styleId: style.id,
				name: trimmed,
			}).promise
			onRenamed?.(updated)
			onClose()
		} catch (failure) {
			setError(humanizeError(failure).message)
		} finally {
			setBusy(false)
		}
	}

	return (
		<Modal
			open={style !== undefined}
			title={t('重命名画风')}
			onClose={close}
			width={420}
			closeDisabled={busy}
			footer={
				<>
					<Button variant="ghost" disabled={busy} onClick={close}>
						{t('取消')}
					</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={!name.trim()}
						onClick={() => void submit()}
						data-testid="style-rename-submit"
					>
						{t('保存')}
					</Button>
				</>
			}
		>
			<div style={{ display: 'grid', gap: 'var(--space-3)' }}>
				<Field label={t('名称')} htmlFor="style-rename-input">
					<TextInput
						id="style-rename-input"
						data-testid="style-rename-input"
						value={name}
						onChange={(value) => {
							setName(value)
							if (error) setError(undefined)
						}}
						disabled={busy}
						autoFocus
						onKeyDown={(event) => {
							if (event.key === 'Enter' && event.target === event.currentTarget)
								void submit()
						}}
					/>
				</Field>
				{error ? <Banner kind="error">{error}</Banner> : null}
			</div>
		</Modal>
	)
}
