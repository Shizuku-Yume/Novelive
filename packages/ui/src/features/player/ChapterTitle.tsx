/** 开章时淡入的章名，几秒后自己退场，不挡点击。 */
export function ChapterTitle({
	number,
	name,
}: {
	number?: string
	name: string
}) {
	return (
		<div className="play-chapter-title" data-testid="chapter-title">
			{number && <span>{number}</span>}
			<strong>{name}</strong>
		</div>
	)
}
