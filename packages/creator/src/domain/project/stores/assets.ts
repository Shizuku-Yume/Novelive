import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { ContentRef } from '../../../contract/refs'
import { DomainProjectError } from '../errors'
import type {
	AssetDepicts,
	AssetKind,
	AssetRecord,
	AssetScopeLevel,
	AssetStatus,
} from '../types'
import {
	CapabilityStore,
	createTransactionState,
	escapeLike,
	parseJsonObject,
	parseJsonValue,
	requireRecord,
	type TransactionState,
} from './common'

interface AssetRow {
	work_id: string
	asset_id: string
	kind: AssetKind
	scope_level: AssetScopeLevel
	scope_id: string
	base_asset_id: string | null
	file_path: string
	status: AssetStatus
	current_content_json: string | null
	revision: number
	depicts_json: string | null
	metadata_json: string
	created_at: number
	updated_at: number
}

function mapAsset(row: AssetRow): AssetRecord {
	return {
		workId: row.work_id,
		assetId: row.asset_id,
		kind: row.kind,
		scopeLevel: row.scope_level,
		scopeId: row.scope_id,
		baseAssetId: row.base_asset_id,
		filePath: row.file_path,
		status: row.status,
		currentContent: parseJsonValue<ContentRef>(row.current_content_json),
		revision: row.revision,
		depicts: parseJsonValue<AssetDepicts>(row.depicts_json),
		metadata: parseJsonObject(row.metadata_json),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

// 未采用的样片候选只在样片里展示，不计入正式素材的待选数量。
export const privateSample = `(state = 'pending' AND candidate_id GLOB 'sample-*')`

export interface UpsertAssetInput {
	workId: string
	assetId: string
	kind: AssetKind
	scopeLevel: AssetScopeLevel
	scopeId: string
	baseAssetId?: string | null
	filePath: string
	status?: AssetStatus
	currentContent?: ContentRef | null
	revision?: number
	depicts?: AssetDepicts | null
	metadata?: Record<string, unknown>
	now?: number
}

export class AssetStore extends CapabilityStore {
	constructor(
		db: DatabaseSync,
		txState: TransactionState = createTransactionState(),
	) {
		super(db, txState)
	}

	// --- Asset ---

	upsertAsset(input: UpsertAssetInput): AssetRecord {
		const now = input.now ?? Date.now()
		return this.transaction(() => {
			const existing = this.getAsset(input.workId, input.assetId)
			if (!existing) {
				this.db
					.prepare(
						`INSERT INTO asset (
							work_id, asset_id, kind, scope_level, scope_id, base_asset_id,
							file_path, status, current_content_json, revision, depicts_json,
							metadata_json, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						input.workId,
						input.assetId,
						input.kind,
						input.scopeLevel,
						input.scopeId,
						input.baseAssetId ?? null,
						input.filePath,
						input.status ?? 'pending',
						input.currentContent ? JSON.stringify(input.currentContent) : null,
						input.revision ?? 1,
						input.depicts ? JSON.stringify(input.depicts) : null,
						JSON.stringify(input.metadata ?? {}),
						now,
						now,
					)
			} else {
				const baseAssetId =
					input.baseAssetId !== undefined
						? input.baseAssetId
						: existing.baseAssetId
				const currentContent =
					input.currentContent !== undefined
						? input.currentContent
						: existing.currentContent
				const depicts =
					input.depicts !== undefined ? input.depicts : existing.depicts
				this.db
					.prepare(
						`UPDATE asset
						SET kind = ?, scope_level = ?, scope_id = ?, base_asset_id = ?,
							file_path = ?, status = ?, current_content_json = ?, revision = ?,
							depicts_json = ?, metadata_json = ?, updated_at = ?
						WHERE work_id = ? AND asset_id = ?`,
					)
					.run(
						input.kind,
						input.scopeLevel,
						input.scopeId,
						baseAssetId,
						input.filePath,
						input.status ?? existing.status,
						currentContent ? JSON.stringify(currentContent) : null,
						input.revision ?? existing.revision,
						depicts ? JSON.stringify(depicts) : null,
						JSON.stringify(input.metadata ?? existing.metadata),
						now,
						input.workId,
						input.assetId,
					)
			}
			return requireRecord(
				this.getAsset(input.workId, input.assetId),
				'Asset',
				`${input.workId}/${input.assetId}`,
			)
		})
	}

	getAsset(workId: string, assetId: string): AssetRecord | undefined {
		const row = this.db
			.prepare('SELECT * FROM asset WHERE work_id = ? AND asset_id = ?')
			.get(workId, assetId) as AssetRow | undefined
		return row ? mapAsset(row) : undefined
	}

	listAssets(
		workId: string,
		filter?: {
			kind?: AssetKind
			status?: AssetStatus
			scopeLevel?: AssetScopeLevel
			scopeId?: string
			assetIds?: readonly string[]
			baseAssetId?: string
		},
	): AssetRecord[] {
		const clauses = ['work_id = ?']
		const params: SQLInputValue[] = [workId]
		if (filter?.kind) {
			clauses.push('kind = ?')
			params.push(filter.kind)
		}
		if (filter?.status) {
			clauses.push('status = ?')
			params.push(filter.status)
		}
		if (filter?.scopeLevel) {
			clauses.push('scope_level = ?')
			params.push(filter.scopeLevel)
		}
		if (filter?.scopeId) {
			clauses.push('scope_id = ?')
			params.push(filter.scopeId)
		}
		if (filter?.assetIds) {
			clauses.push('asset_id IN (SELECT value FROM json_each(?))')
			params.push(JSON.stringify(filter.assetIds))
		}
		if (filter?.baseAssetId !== undefined) {
			clauses.push('base_asset_id = ?')
			params.push(filter.baseAssetId)
		}
		const order =
			filter?.assetIds || filter?.baseAssetId !== undefined
				? 'asset_id ASC'
				: 'created_at ASC, asset_id ASC'
		const rows = this.db
			.prepare(
				`SELECT * FROM asset WHERE ${clauses.join(' AND ')} ORDER BY ${order}`,
			)
			.all(...params) as unknown as AssetRow[]
		return rows.map(mapAsset)
	}

	listDependentAssets(workId: string, baseAssetId: string): AssetRecord[] {
		const prefixPattern = `${escapeLike(baseAssetId)}/%`
		const rows = this.db
			.prepare(
				`SELECT * FROM asset
				WHERE work_id = ?
				AND (
					base_asset_id = ?
					OR (asset_id LIKE ? ESCAPE '\\' AND asset_id != ?)
				)
				ORDER BY created_at ASC, asset_id ASC`,
			)
			.all(
				workId,
				baseAssetId,
				prefixPattern,
				baseAssetId,
			) as unknown as AssetRow[]
		return rows.map(mapAsset)
	}

	bumpAssetRevision(workId: string, assetId: string, now = Date.now()): number {
		const row = this.db
			.prepare(
				`UPDATE asset SET revision = revision + 1, updated_at = ?
				WHERE work_id = ? AND asset_id = ? RETURNING revision`,
			)
			.get(now, workId, assetId) as { revision: number } | undefined
		if (!row) {
			throw new DomainProjectError(
				'not_found',
				`Asset not found: ${workId}/${assetId}`,
				assetId,
			)
		}
		return row.revision
	}

	updateAssetStatus(
		workId: string,
		assetId: string,
		status: AssetStatus,
		options?: { bumpRevision?: boolean; filePath?: string; now?: number },
	): AssetRecord {
		const now = options?.now ?? Date.now()
		return this.transaction(() => {
			const existing = this.getAsset(workId, assetId)
			if (!existing) {
				throw new DomainProjectError(
					'not_found',
					`Asset not found: ${workId}/${assetId}`,
					assetId,
				)
			}
			const revision = options?.bumpRevision
				? existing.revision + 1
				: existing.revision
			const filePath = options?.filePath ?? existing.filePath
			this.db
				.prepare(
					`UPDATE asset
					SET status = ?, file_path = ?, revision = ?, updated_at = ?
					WHERE work_id = ? AND asset_id = ?`,
				)
				.run(status, filePath, revision, now, workId, assetId)
			return requireRecord(
				this.getAsset(workId, assetId),
				'Asset',
				`${workId}/${assetId}`,
			)
		})
	}
}
