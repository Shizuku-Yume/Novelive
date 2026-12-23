import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import { Button, useToast } from '../../kit'
import { call } from './api'
import s from './Waiting.module.css'

const QUIET_SECONDS = 8
const RESEND_SECONDS = 60

/** 模型迟迟没有回音时说清楚在等什么、等了多久，久了可以不等、直接重发。 */
export function Waiting({
	workId,
	sessionId,
	since,
}: {
	workId: string
	sessionId: string
	since: number
}) {
	const { t } = useTranslation('sessions')
	const toast = useToast()
	const [now, tick] = useState(Date.now)
	useEffect(() => {
		const timer = setInterval(() => tick(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [])
	const seconds = Math.max(0, Math.floor((now - since) / 1000))
	if (seconds < QUIET_SECONDS)
		return (
			<div className={s.waiting}>
				<span className="typing-caret" aria-hidden="true" />
			</div>
		)
	const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
	return (
		<div className={s.waiting}>
			<span className="ink-shimmer">{t('等待模型回复')}</span>
			<span className={s.time}>{time}</span>
			{seconds >= RESEND_SECONDS && (
				<Button
					size="sm"
					variant="ghost"
					onClick={() =>
						call('session.resend', { workId, sessionId }).catch((cause) =>
							toast(humanizeError(cause).message),
						)
					}
				>
					{t('重新发送')}
				</Button>
			)}
		</div>
	)
}
