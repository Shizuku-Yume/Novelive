import type { Project } from '../index'

/**
 * Leaf helpers shared across the production service modules: the typed
 * command failure and the crash-pause probe. They depend on nothing inside
 * production/, so every domain module can import them without creating a
 * module cycle.
 */
export const fail = (
	code: 'not_found' | 'invalid_config' | 'cancelled',
	message: string,
): never => {
	throw { code, message }
}

export function crashPaused(project: Project, workId: string) {
	return !!project.database
		.prepare(
			"SELECT 1 FROM work WHERE work_id = ? AND status = 'paused' AND pause_reason = 'crashed'",
		)
		.get(workId)
}
