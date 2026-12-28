import type { CommandOutput } from '@novelive/creator/contract'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import { Button, Card, ErrorNotice, useToast } from '../../kit'
import s from './Share.module.css'

function ranges(numbers: number[]) {
	const result: string[] = []
	for (let i = 0; i < numbers.length; i++) {
		const from = numbers[i]
		while (numbers[i + 1] === numbers[i] + 1) i++
		result.push(from === numbers[i] ? String(from) : `${from}–${numbers[i]}`)
	}
	return result.join(', ')
}

export function Nameplates({
	workId,
	busy,
	setBusy,
	hasSelections,
	onDone,
}: {
	workId: string
	busy: boolean
	setBusy: (busy: boolean) => void
	hasSelections?: boolean
	onDone: () => void
}) {
	const { t } = useTranslation('share')
	const toast = useToast()
	const title = useId()
	const [review, show] = useState<CommandOutput<'editor.checkNameplates'>>()
	const [error, fail] = useState<string>()
	const [saving, save] = useState(false)
	const [generation, refresh] = useState(0)
	useEffect(() => {
		let live = true
		void generation
		fail(undefined)
		show(undefined)
		void window.novelive
			.call('editor.checkNameplates', { workId })
			.promise.then(
				(value) => {
					if (live) show(value)
				},
				(cause) => {
					if (live) fail(humanizeError(cause).message)
				},
			)
		return () => {
			live = false
		}
	}, [workId, generation])
	async function unify() {
		if (!review) return
		setBusy(true)
		save(true)
		try {
			await window.novelive.call('editor.unifyNameplates', {
				workId,
				impactRef: review.impactRef,
			}).promise
			toast(t('已统一本作名牌'))
			onDone()
		} catch (cause) {
			fail(
				typeof cause === 'object' &&
					cause &&
					'code' in cause &&
					cause.code === 'conflict'
					? t('剧本或设定已变更，请重新核对名牌。')
					: humanizeError(cause).message,
			)
		} finally {
			save(false)
			setBusy(false)
		}
	}
	if (!error && !review?.changes.length) return null
	const blocked = review?.blockedChapters.length
	return (
		<section
			className={s.package}
			data-testid="nameplate-review"
			aria-labelledby={title}
		>
			<Card className={s.sectionBody} padding="none">
				<div className={s.spread}>
					<h2 id={title}>{t('全书名牌检查')}</h2>
					{error || blocked ? (
						<Button
							size="sm"
							disabled={busy}
							onClick={() => refresh((n) => n + 1)}
						>
							{t('重新检查')}
						</Button>
					) : (
						<Button
							size="sm"
							loading={saving}
							disabled={busy || hasSelections}
							onClick={unify}
						>
							{t('统一名牌')}
						</Button>
					)}
				</div>
				{error ? (
					<ErrorNotice error={{ message: error }} />
				) : (
					review && (
						<>
							{blocked ? (
								<p>
									{t(
										'请先处理第 {{chapters}} 章的暂存修改或待选改写，再重新检查。',
										{ chapters: ranges(review.blockedChapters) },
									)}
								</p>
							) : (
								hasSelections && (
									<p>{t('请先采用或取消已选画面，再统一名牌。')}</p>
								)
							)}
							<ul className={s.nameChanges}>
								{review.changes.map(
									({
										speakerId,
										from,
										to,
										reason,
										chapters,
										saved,
										published,
									}) => (
										<li
											className={s.compact}
											key={JSON.stringify([speakerId, from, to])}
										>
											<strong>
												{from} → {to}
											</strong>
											<p>
												{reason === 'glossary'
													? t('术语表译名')
													: t('设定集角色名')}{' '}
												·{' '}
												{t(
													'第 {{chapters}} 章 · 剧本 {{saved}} 处 · 已发布 {{published}} 处',
													{ chapters: ranges(chapters), saved, published },
												)}
											</p>
										</li>
									),
								)}
							</ul>
							<p>
								{t(
									'仅更新本作剧本和已发布版本中的名牌，不改正文、遮名称呼或声源。',
								)}
							</p>
						</>
					)
				)}
			</Card>
		</section>
	)
}
