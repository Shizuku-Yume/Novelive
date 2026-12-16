import role0 from './avatars/role0.webp'
import role1 from './avatars/role1.webp'
import role2 from './avatars/role2.webp'
import role3 from './avatars/role3.webp'
import role4 from './avatars/role4.webp'
import role5 from './avatars/role5.webp'
import role6 from './avatars/role6.webp'
import { CREW_ROLE_META, type CrewRoleId } from './crewRoles'
import styles from './RoleAvatar.module.css'

export type RoleAvatarSize = 'sm' | 'md' | 'lg'

export type RoleAvatarProps = {
	role: CrewRoleId
	size?: RoleAvatarSize
	/** 覆盖默认的职务名无障碍标签；decorative 时忽略。 */
	alt?: string
	/** 纯装饰：alt="" 且 aria-hidden，由邻近文本承担职务信息。 */
	decorative?: boolean
	className?: string
	testId?: string
}

/** J 组哑光小生物头像，顺序与 CREW_ROLE_IDS 一致（role0=制片 … role6=美术监修）。 */
const ROLE_AVATAR_SRC: Record<CrewRoleId, string> = {
	producer: role0,
	archivist: role1,
	writer: role2,
	reviewer: role3,
	director: role4,
	painter: role5,
	art_supervisor: role6,
}

/** 剧组职务头像：圆形裁切 + 1px hairline 内描边；sm 24px / md 32px / lg 56px。 */
export function RoleAvatar({
	role,
	size = 'md',
	alt,
	decorative,
	className,
	testId,
}: RoleAvatarProps) {
	const hidden = decorative === true
	return (
		<span
			className={[styles.avatar, className].filter(Boolean).join(' ')}
			data-size={size}
			data-role={role}
			data-testid={testId}
		>
			<img
				src={ROLE_AVATAR_SRC[role]}
				alt={hidden ? '' : (alt ?? CREW_ROLE_META[role].label)}
				aria-hidden={hidden || undefined}
				decoding="async"
			/>
		</span>
	)
}
