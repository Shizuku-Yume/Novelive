import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import { useJob } from '../../hooks/useJob'
import { Button, ErrorNotice, Field, Modal, Textarea } from '../../kit'
import type { Candidate } from './candidates'

export function DiscardCandidate({
	workId,
	assetId,
	candidate,
	afterWrite,
	disabled,
}: {
	workId: string
	assetId: string
	candidate: Candidate
	afterWrite: () => void | Promise<void>
	disabled?: boolean
}) {
	const { t } = useTranslation('candidates')
	const id = useId()
	const input = useRef<HTMLTextAreaElement>(null)
	const { run, busy } = useJob()
	const [selected, select] = useState<Candidate>()
	const [reason, edit] = useState('')
	const [error, fail] = useState<string>()
	useEffect(() => {
		if (selected) input.current?.focus()
	}, [selected])
	function begin() {
		select(candidate)
		edit('')
		fail(undefined)
	}
	function submit() {
		if (!selected || busy) return
		fail(undefined)
		void run(
			async () => {
				await window.novelive.call('bibleAssets.rejectCandidate', {
					workId,
					assetId,
					candidateId: selected.candidateId,
					reason: reason.trim() || undefined,
				}).promise
				select(undefined)
				await afterWrite()
			},
			(reason) => fail(humanizeError(reason).message),
		)
	}

	return (
		<>
			<Button variant="secondary" disabled={disabled || busy} onClick={begin}>
				{t('放弃')}
			</Button>
			<Modal
				open={Boolean(selected)}
				title={t('放弃这张候选图')}
				size="input"
				closeDisabled={busy}
				onClose={() => select(undefined)}
				footer={
					<>
						<Button disabled={busy} onClick={() => select(undefined)}>
							{t('取消', { ns: 'kit' })}
						</Button>
						<Button
							variant="primary"
							disabled={busy}
							onClick={() => void submit()}
						>
							{t('确认放弃')}
						</Button>
					</>
				}
			>
				<Field label={t('放弃原因（选填）')} htmlFor={id}>
					<Textarea
						ref={input}
						id={id}
						rows={3}
						value={reason}
						onChange={edit}
						disabled={busy}
					/>
				</Field>
				{error && <ErrorNotice error={{ message: error }} />}
			</Modal>
		</>
	)
}
