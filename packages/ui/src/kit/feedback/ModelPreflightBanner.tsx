import type { ReactNode } from 'react'
import { Banner } from './Banner'
import { Details } from './Feedback'

/** 职务或流程预检摘要；前往设置的目标和操作由各入口决定。 */
export function ModelPreflightBanner({
	summary,
	details,
	detailsLabel,
	action,
	testId,
}: {
	summary: string
	details: string
	detailsLabel: string
	action: ReactNode
	testId?: string
}) {
	return (
		<Banner kind="warning" action={action} testId={testId}>
			{summary}
			{details && (
				<Details summary={detailsLabel} size="compact">
					{details}
				</Details>
			)}
		</Banner>
	)
}
