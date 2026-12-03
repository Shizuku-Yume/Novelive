import {
	arr,
	bool,
	compile,
	int,
	lit,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { entityId, workId } from '@novelive/format/model'
import { packageWorkIdentity, releasedVersion } from '@novelive/format/package'

export type {
	LegacySaveGroup,
	ProgressMigrationInput,
	ProgressMigrationResult,
} from '../../../player/src/contract'

const path = str({ minLength: 1, pattern: '^[^\\u0000]+$' })
const title = str({ minLength: 1 })
const scope = union([
	obj({ level: lit('series') }),
	obj({ level: lit('volume'), volumeId: entityId }),
	obj({ level: lit('work'), volumeId: entityId, workId }),
])
const exportSelection = { projectRoot: path, scope, includeSource: bool() }
const workUpdate = obj({
	workId,
	installedVersion: releasedVersion,
	incomingVersion: releasedVersion,
})
const importWorks = arr(
	union([
		obj({ relation: lit('new'), work: packageWorkIdentity, title }),
		obj({
			relation: oneOf(['update', 'current', 'older']),
			work: packageWorkIdentity,
			title,
			installedVersion: releasedVersion,
		}),
	]),
	{ minItems: 1 },
)
const chapterWarning = obj({ workId, chapterId: entityId, title })
const error = obj({
	code: oneOf([
		'corrupt_package',
		'unsupported_format',
		'unsupported_reader',
		'write_failed',
		'stale_import',
		'invalid_selection',
		'internal',
		'cancelled',
	]),
	message: title,
})

// 长时间作品包操作（导出 / 导入 / 导入为工程）的进度与取消（SHR-1/2）：
// 调用方生成 operationId 随请求传入，宿主按操作进度推送 share.progress
// 事件；计数来自真实 zip 条目（写入 / 解压），绝不虚构。entriesTotal 在
// 枚举完成前为 null（总数未知），进度条此时用不定态。
export const shareProgressSchema = obj({
	operationId: str({ minLength: 1 }),
	operation: oneOf(['export', 'import', 'importAsProject']),
	// 阶段：copying = 正在复制作品包本体（字节进度）；extracting/writing =
	// 解压 / 写入 zip（条目进度）。字节与条目计数都是真实值。
	stage: oneOf(['copying', 'extracting', 'writing']),
	entriesDone: int({ minimum: 0 }),
	entriesTotal: nullable(int({ minimum: 0 })),
	bytesDone: nullable(int({ minimum: 0 })),
	bytesTotal: nullable(int({ minimum: 0 })),
})
export type ShareProgress = Static<typeof shareProgressSchema>
const operationId = opt(str({ minLength: 1 }))

const previewExport = obj({
	operation: lit('previewExport'),
	...exportSelection,
})
const exportPackage = obj({
	operation: lit('export'),
	...exportSelection,
	destination: path,
	operationId,
})
const inspectImport = obj({
	operation: lit('inspectImport'),
	packagePath: path,
})
const importPackage = obj({
	operation: lit('import'),
	packagePath: path,
	approvedUpdates: arr(workUpdate, { uniqueItems: true }),
	operationId,
})
const importAsProject = obj({
	operation: lit('importAsProject'),
	packagePath: path,
	destination: path,
	operationId,
})
// 取消在途的长时间操作：宿主按 operationId 中止写流并清理半成品，
// 原请求最终以 { ok: false, error: { code: 'cancelled' } } 返回。
const cancelOperation = obj({
	operation: lit('cancel'),
	operationId: str({ minLength: 1 }),
})
const requests = union([
	previewExport,
	exportPackage,
	inspectImport,
	importPackage,
	importAsProject,
	cancelOperation,
])
export const shareRequest = compile(requests)
export type ShareRequest = Static<typeof requests>

const previewed = obj({
	operation: lit('previewExport'),
	warnings: arr(chapterWarning),
})
const exported = obj({
	operation: lit('export'),
	works: arr(packageWorkIdentity, { minItems: 1 }),
})
const inspected = obj({ operation: lit('inspectImport'), works: importWorks })
const imported = obj({
	operation: lit('import'),
	works: arr(packageWorkIdentity),
})
const projectImported = obj({
	operation: lit('importAsProject'),
	projectRoot: path,
	workIds: arr(workId, { minItems: 1, uniqueItems: true }),
})
const cancelledResult = obj({
	operation: lit('cancel'),
	found: bool(),
})
const results = union([
	previewed,
	exported,
	inspected,
	imported,
	projectImported,
	cancelledResult,
])
const responses = union([
	obj({ ok: lit(true), result: results }),
	obj({ ok: lit(false), error }),
])
export type ShareResponse = Static<typeof responses>
const shareResponse = compile(responses)

type ShareResponseFor<Operation extends ShareRequest['operation']> =
	| {
			ok: true
			result: Extract<Static<typeof results>, { operation: Operation }>
	  }
	| Extract<ShareResponse, { ok: false }>

export function checkShareResponse<Operation extends ShareRequest['operation']>(
	expectedOperation: Operation,
	input: unknown,
): input is ShareResponseFor<Operation> {
	return (
		shareResponse.check(input) &&
		(!input.ok || input.result.operation === expectedOperation)
	)
}

export interface DesktopShareApi {
	call<Request extends ShareRequest>(
		request: Request,
	): Promise<ShareResponseFor<Request['operation']>>
	/** 长时间操作的进度事件；返回退订函数。 */
	onProgress?(handler: (progress: ShareProgress) => void): () => void
}
