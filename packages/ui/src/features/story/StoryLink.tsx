import { DoorOpen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { Button } from '../../kit'

/** 书库和作品页上的入口。 */
export function StoryLink({
	workId,
	version,
	onOpen,
	variant = 'ghost',
}: {
	workId: string
	/** 导入的作品包才有。 */
	version?: number
	onOpen?: () => void
	/** 侧栏里用 navigation，和「试玩」一行。 */
	variant?: 'ghost' | 'navigation'
}) {
	const { t } = useTranslation('story')
	const navigate = useNavigate()
	return (
		<Button
			variant={variant}
			size={variant === 'ghost' ? 'sm' : undefined}
			icon={DoorOpen}
			onClick={() => {
				onOpen?.()
				navigate('/story', { state: { story: { workId, version } } })
			}}
		>
			{t('进入故事')}
		</Button>
	)
}
