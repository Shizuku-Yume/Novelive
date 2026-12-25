import { DoorOpen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { Button } from '../../kit'

/** 书库和作品页上的入口。 */
export function StoryLink({
	workId,
	version,
	onOpen,
	size = 'sm',
	variant = 'ghost',
}: {
	workId: string
	/** 导入的作品包才有。 */
	version?: number
	onOpen?: () => void
	size?: 'sm' | 'md'
	variant?: 'ghost' | 'secondary'
}) {
	const { t } = useTranslation('story')
	const navigate = useNavigate()
	return (
		<Button
			variant={variant}
			size={size}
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
