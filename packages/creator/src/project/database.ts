import type { DatabaseSync } from 'node:sqlite'
import {
	DOMAIN_DB_VERSION,
	DomainProjectError,
	openDomainDatabase,
	type WorkStatus,
} from '../domain/project'
import { ProjectError } from './error'

export const projectDatabaseVersion = DOMAIN_DB_VERSION

export function openProjectDatabase(path: string, create: boolean) {
	try {
		return openDomainDatabase(path, create)
	} catch (error) {
		if (error instanceof DomainProjectError) {
			throw new ProjectError(
				error.code === 'unsupported_database'
					? 'unsupported_database'
					: 'invalid_document',
				path,
				error.message,
				{ cause: error },
			)
		}
		throw error
	}
}

export function registerProjectWork(
	db: DatabaseSync,
	work: {
		workId: string
		title: string
		volumeId?: string
		status?: WorkStatus
	},
	createdAt = Date.now(),
) {
	db.prepare(
		`INSERT INTO work (
			work_id, volume_id, title, status, revision, metadata_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, '{}', ?, ?)
		ON CONFLICT(work_id) DO UPDATE SET
			volume_id = excluded.volume_id,
			title = excluded.title,
			updated_at = excluded.updated_at`,
	).run(
		work.workId,
		work.volumeId ?? 'v0001',
		work.title,
		work.status ?? 'idle',
		createdAt,
		createdAt,
	)
}

export function hasWorkStartedProduction(
	db: DatabaseSync,
	workId: string,
): boolean {
	if (
		db
			.prepare(
				"SELECT 1 FROM work WHERE work_id = ? AND status <> 'idle' LIMIT 1",
			)
			.get(workId)
	) {
		return true
	}
	if (
		db
			.prepare(
				"SELECT 1 FROM chapter WHERE work_id = ? AND (status <> 'pending' OR published = 1) LIMIT 1",
			)
			.get(workId)
	) {
		return true
	}
	return (
		db
			.prepare(
				"SELECT 1 FROM session WHERE work_id = ? AND status <> 'idle' LIMIT 1",
			)
			.get(workId) !== undefined
	)
}
