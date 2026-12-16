import { randomUUID } from 'node:crypto'
import { commitDomainWrite, type DomainProject } from '../project'
import { convertToStandardWebp, DomainAssetError } from './webp'

export interface AssetReference {
	referenceId: string
	workId: string
	assetId: string
	filePath: string
	filename: string
	referenceKind?: 'face' | 'full_body' | 'other'
	note?: string
	createdAt: number
}

export function listAssetReferences(
	project: DomainProject,
	workId: string,
	assetId: string,
): AssetReference[] {
	return project.database
		.prepare(
			`SELECT reference_id AS referenceId, work_id AS workId, asset_id AS assetId,
		 file_path AS filePath,filename,reference_kind AS referenceKind,note,created_at AS createdAt
		 FROM asset_reference WHERE work_id = ? AND asset_id = ? ORDER BY created_at, rowid`,
		)
		.all(workId, assetId) as unknown as AssetReference[]
}

export async function uploadAssetReference(
	project: DomainProject,
	input: {
		workId: string
		volumeId: string
		assetId: string
		filename: string
		referenceKind?: 'face' | 'full_body' | 'other'
		note?: string
		imageData: Uint8Array
		targetRevision: number
	},
): Promise<AssetReference> {
	const referenceId = randomUUID()
	const filePath = `volumes/${input.volumeId}/works/${input.workId}/references/${referenceId}.webp`
	const reference = {
		referenceId,
		workId: input.workId,
		assetId: input.assetId,
		filename: input.filename,
		referenceKind: input.referenceKind,
		note: input.note,
		filePath,
		createdAt: Date.now(),
	}
	const { buffer } = await convertToStandardWebp(input.imageData)
	return commitDomainWrite(project, {
		files: [[filePath, buffer]],
		record() {
			if (
				(project.store.getAsset(input.workId, input.assetId)?.revision ?? 0) !==
				input.targetRevision
			) {
				throw new DomainAssetError(
					'candidate_stale',
					'资料目标已更新，请刷新后再上传',
					input.assetId,
				)
			}
			project.database
				.prepare(
					`INSERT INTO asset_reference (reference_id,work_id,asset_id,filename,file_path,created_at,reference_kind,note)
 VALUES (?,?,?,?,?,?,?,?)`,
				)
				.run(
					reference.referenceId,
					reference.workId,
					reference.assetId,
					reference.filename,
					reference.filePath,
					reference.createdAt,
					reference.referenceKind ?? null,
					reference.note ?? null,
				)
			return reference
		},
	})
}
