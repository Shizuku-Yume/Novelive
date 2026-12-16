import { ArrowUp, MessagesSquare } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	Banner,
	Button,
	CREW_ROLE_IDS,
	IconButton,
	RoleAvatar,
} from '../../kit'
import { Draft } from './Draft'
import { locate, useSessions } from './host'
import s from './Sessions.module.css'

export function ProducerDock({
	workId,
	onOpen,
}: {
	workId: string
	onOpen: () => void
}) {
	const { t } = useTranslation('sessions')
	const { active } = useSessions()
	const [id, setId] = useState<string>()
	const [error, setError] = useState<string>()
	useEffect(() => {
		let live = true
		locate({ workId, role: 'producer' }).then(
			(value) => {
				if (live) setId(value)
			},
			(reason) => {
				if (live) setError(humanizeError(reason).message)
			},
		)
		return () => {
			live = false
		}
	}, [workId])
	const avatar = <RoleAvatar role={CREW_ROLE_IDS[0]} className={s.dockAvatar} />
	const openButton = (
		<IconButton
			icon={MessagesSquare}
			label={t('打开制片会话')}
			aria-keyshortcuts="Control+j Meta+j"
			onClick={onOpen}
		/>
	)
	return (
		<div className={s.dock} data-testid="producer-composer">
			{error ? (
				<div role="alert" className={s.compose}>
					<Banner kind="error">{error}</Banner>
				</div>
			) : id && active?.role !== 'producer' ? (
				<div className={s.compose}>
					<Draft
						dock
						leading={avatar}
						extraActions={openButton}
						target={{
							workId,
							role: 'producer',
							page: { workId, view: 'studio' },
						}}
						session={{
							workId,
							role: 'producer',
							sessionId: id,
							status: 'idle',
						}}
						attempts={new Map()}
						refresh={onOpen}
					/>
				</div>
			) : (
				<div className={s.dockPlaceholder}>
					{avatar}
					<Button
						size="sm"
						variant="unstyled"
						className={s.dockTrigger}
						onClick={onOpen}
					>
						{t('和{{role}}说…', { role: t('制片') })}
					</Button>
					{openButton}
					<IconButton
						icon={ArrowUp}
						variant="primary"
						label={t('打开制片会话')}
						onClick={onOpen}
					/>
				</div>
			)}
		</div>
	)
}
