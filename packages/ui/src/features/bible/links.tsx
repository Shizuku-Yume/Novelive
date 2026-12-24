import { BookOpen, Play } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router-dom'
import { scoped } from '../../i18n'
import { Button } from '../../kit'

const t = scoped('bible')

export function BibleLink() {
	const go = useNavigate()
	const { pathname } = useLocation()
	return (
		<Button
			icon={BookOpen}
			variant="navigation"
			aria-current={pathname === '/bible' ? 'page' : undefined}
			onClick={() => go('/bible')}
		>
			{t('设定集')}
		</Button>
	)
}
export function PlayLink({ workId }: { workId: string }) {
	const go = useNavigate()
	return (
		<Button
			icon={Play}
			variant="navigation"
			onClick={() => go('/player', { state: { player: { workId } } })}
		>
			{t('试玩')}
		</Button>
	)
}
