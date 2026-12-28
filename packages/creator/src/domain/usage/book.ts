import { AsyncLocalStorage } from 'node:async_hooks'
import type { CommandOutput } from '../../contract'
import type { DomainProject } from '../project'
import { pictureForecast } from './picture-forecast'

// A step can delegate to several roles and the same role can run several steps.
// Scope by the actual execution, never the current board row or the role.
export const usageStep = new AsyncLocalStorage<{
	stepId: string
	customLabel: string | null
}>()

type BookUsage = CommandOutput<'crew.bookUsage'>

export async function bookUsage(
	project: DomainProject,
	workId: string,
): Promise<BookUsage> {
	const pictures = await pictureForecast(project, workId)
	const db = project.database
	// A candidate's current decision is authoritative, even after re-adoption.
	// Never join attempts or candidates into request sums: both can fan out.
	const rejected = Number(
		db
			.prepare(`SELECT count(*) AS n FROM asset_candidate
		WHERE work_id=? AND state='rejected'`)
			.get(workId)?.n,
	)
	const rows = db
		.prepare(`SELECT s.step_id AS stepId, s.custom_label AS customLabel,
		u.origin IS NOT 'production' AND u.origin IS NOT NULL AS other,
		count(*) AS requestCount, sum(u.settled=0) AS unreported,
		sum(u.kind='text' AND u.settled=1 AND u.cache_write_tokens IS NULL) AS missingCacheWrites,
		sum(CASE WHEN u.settled THEN u.input_tokens+u.cache_read_tokens+coalesce(u.cache_write_tokens,0) ELSE 0 END) AS totalInputTokens,
		sum(CASE WHEN u.settled THEN u.output_tokens ELSE 0 END) AS outputTokens,
		sum(CASE WHEN u.settled AND u.kind='image' THEN u.image_count ELSE 0 END) AS imageCount
		FROM usage u LEFT JOIN usage_step s USING(request_key) WHERE u.work_id=?
		GROUP BY s.step_id,s.custom_label,other
		ORDER BY other,min(u.created_at),s.step_id,s.custom_label`)
		.all(workId) as unknown as Array<
		Omit<BookUsage['steps'][number], 'other'> & { other: number }
	>
	return {
		pictures,
		rejected,
		steps: rows.map((row) => ({ ...row, other: !!row.other })),
	}
}
