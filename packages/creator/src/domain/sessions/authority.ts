import type { DomainProject } from '../project'

export type TurnAuthority =
	| { authority: 'read_only' | 'no_images' }
	| {
			authority: 'selected_lines'
			entryId: string
			chapterId: string
			sceneId: string
			revision: number
			lineIds: string[]
	  }

export interface ManualTurn {
	current?: TurnAuthority
}

/** 任务号跨重试不变。只从创作者发起的消息及其插话恢复，模型输出不授予权限。 */
export function manualTurn(
	project: DomainProject,
	sessionId: string,
	taskId: string,
): ManualTurn | undefined {
	const row = project.database
		.prepare(`SELECT (
		SELECT json_extract(content_json,'$.turnAuthority') FROM session_entry
		WHERE session_id=m.session_id AND task_id=m.entry_id AND kind='message' AND actor='user'
		AND json_extract(content_json,'$.turnAuthority') IS NOT NULL ORDER BY seq DESC LIMIT 1
	) AS scope FROM session_entry m WHERE m.session_id=? AND m.entry_id=? AND m.kind='message' AND m.actor='user'`)
		.get(sessionId, taskId)
	if (!row) return
	return {
		current: row.scope
			? (JSON.parse(String(row.scope)) as TurnAuthority)
			: undefined,
	}
}

/** 与剧本保存同一事务，只接纳本轮自己的修订，原引用仍保留发送时的版本。 */
export function advanceSelection(
	project: DomainProject,
	scope: Extract<TurnAuthority, { authority: 'selected_lines' }>,
	revision: number,
) {
	project.database
		.prepare(
			`UPDATE session_entry SET content_json=json_set(content_json,'$.turnAuthority.revision',?) WHERE entry_id=?`,
		)
		.run(revision, scope.entryId)
}
