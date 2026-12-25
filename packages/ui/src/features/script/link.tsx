import { NotebookPen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { Button } from '../../kit'

export function ScriptLink() {
	const { t } = useTranslation('script')
	const go = useNavigate()
	const { pathname } = useLocation()
	return (
		<Button
			variant="navigation"
			icon={NotebookPen}
			aria-current={pathname === '/script' ? 'page' : undefined}
			onClick={() => go('/script')}
		>
			{t('剧本')}
		</Button>
	)
}
