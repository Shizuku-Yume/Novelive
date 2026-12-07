import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises'
import { join, normalize, sep } from 'node:path'
import { deriveStyleStatus } from './status'
import {
	type ParsedStyleRecord,
	parseStyleRecord,
	type StyleRecord,
	type StyleReferenceMode,
	type StyleReferenceRecord,
	type StyleTrial,
	styleStepNames,
} from './types'

/**
 * 画风库存储：`<userData>/styles/<styleId>/` 持久目录（不进 cache，
 * 缓存清理不碰）。`style.json` 是唯一事实来源，原子写（tmp + rename，
 * 同 config/store.ts 的做法）；originals/samples/trials 三个子目录
 * 存图片文件。契约见 `.workflow/evidence/visual-direction/task04/contract.md`。
 */

export interface StyleLibraryStore {
	list(): Promise<StyleRecord[]>
	get(styleId: string): Promise<StyleRecord>
	create(input: {
		name: string
		userDescription?: string
	}): Promise<StyleRecord>
	/**
	 * 唯一写路径：调用方改字段，store 原子落盘。per-style 串行化，
	 * 同一画风的并发命令不会写出撕裂的 style.json。
	 */
	update(
		styleId: string,
		mutate: (style: StyleRecord) => void,
	): Promise<StyleRecord>
	addReference(
		styleId: string,
		input: { fileName: string; bytes: Uint8Array },
	): Promise<StyleRecord>
	removeReference(styleId: string, referenceId: string): Promise<StyleRecord>
	addTrial(
		styleId: string,
		input: {
			trial: StyleTrial
			imageBytes: Uint8Array
			characterRefBytes?: Uint8Array
		},
	): Promise<StyleRecord>
	/** 解析画风目录内相对路径为绝对路径；越界抛 not_found。 */
	referenceFilePath(styleId: string, file: string): string
	styleDir(styleId: string): string
	/** 返回目录绝对路径；删除动作（回收站）由调用方做。 */
	remove(styleId: string): Promise<string>
}

export type StyleExportReference = {
	referenceId: string
	/** 作品侧复制源（绝对路径）。 */
	absolutePath: string
	assetType: StyleReferenceRecord['assetType']
	tags?: StyleReferenceRecord['tags']
	color: StyleReferenceRecord['color']
	origin: StyleReferenceRecord['origin']
}

/**
 * 导出给作品的读取接口（任务 05 用）：生效描述 + 当前参考模式下
 * 可用的参考列表。黑白图（color: mono）一律排除——不作画风参考。
 */
export type StyleExport = {
	description: string
	referenceMode: StyleReferenceMode
	version: number
	references: StyleExportReference[]
}

function newId() {
	return randomUUID().replaceAll('-', '').slice(0, 12)
}

function emptyStep(): StyleRecord['steps'][keyof StyleRecord['steps']] {
	return { state: 'pending' }
}

function notFound(message: string): never {
	throw { code: 'not_found', message }
}

export function createStyleLibraryStore(stylesDir: string): StyleLibraryStore {
	// per-style promise 链：update/增删参考在同一张 style.json 上串行。
	const chains = new Map<string, Promise<unknown>>()

	function serialize<T>(
		styleId: string,
		operation: () => Promise<T>,
	): Promise<T> {
		const previous = chains.get(styleId) ?? Promise.resolve()
		const next = previous.then(operation, operation)
		chains.set(
			styleId,
			next.catch(() => {}),
		)
		return next
	}

	function dir(styleId: string) {
		return join(stylesDir, styleId)
	}

	function jsonPath(styleId: string) {
		return join(dir(styleId), 'style.json')
	}

	function inside(styleId: string, file: string): string {
		const root = dir(styleId)
		const resolved = normalize(join(root, file))
		if (resolved !== root && !resolved.startsWith(root + sep))
			notFound('画风库中找不到这个文件')
		if (normalize(file).split(sep).includes('..'))
			notFound('画风库中找不到这个文件')
		return resolved
	}

	async function readRaw(styleId: string): Promise<ParsedStyleRecord> {
		let text: string
		try {
			text = await readFile(jsonPath(styleId), 'utf8')
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT')
				notFound('画风库中找不到这个画风')
			throw error
		}
		let parsed: unknown
		try {
			parsed = JSON.parse(text)
		} catch {
			notFound('画风库中找不到这个画风')
		}
		const record = parseStyleRecord(parsed)
		if (!record) notFound('画风库中找不到这个画风')
		return record
	}

	async function cleanupLegacyTrials(
		styleId: string,
		legacyTrialFiles: readonly string[],
	): Promise<void> {
		for (const file of legacyTrialFiles) {
			try {
				await rm(inside(styleId, file), { force: true })
			} catch {
				// 越界旧路径直接忽略，不让迁移失败。
			}
		}
		const trialsDir = join(dir(styleId), 'trials')
		let entries: string[]
		try {
			entries = await readdir(trialsDir)
		} catch {
			return
		}
		for (const name of entries) {
			if (/^v\d+-(male|female)\.webp$/.test(name)) {
				await rm(join(trialsDir, name), { force: true })
			}
		}
	}

	async function writeAtomicFile(
		target: string,
		bytes: Uint8Array,
	): Promise<void> {
		const temporary = `${target}.tmp-${randomUUID()}`
		try {
			await writeFile(temporary, bytes, { flag: 'wx', flush: true })
			await rename(temporary, target)
		} catch (error) {
			await rm(temporary, { force: true })
			throw error
		}
	}

	async function cleanupOrphanTrials(
		styleId: string,
		trials: readonly StyleTrial[],
	): Promise<void> {
		const trialsDir = join(dir(styleId), 'trials')
		let entries: string[]
		try {
			entries = await readdir(trialsDir)
		} catch {
			return
		}
		const expected = new Set<string>()
		for (const trial of trials) {
			expected.add(trial.file)
			if (trial.characterReference) expected.add(trial.characterReference)
		}
		for (const name of entries) {
			const relative = `trials/${name}`
			if (!expected.has(relative)) {
				await rm(join(trialsDir, name), { force: true })
			}
		}
	}

	async function hasOrphanTrialFiles(
		styleId: string,
		trials: readonly StyleTrial[],
	): Promise<boolean> {
		const trialsDir = join(dir(styleId), 'trials')
		let entries: string[]
		try {
			entries = await readdir(trialsDir)
		} catch {
			return false
		}
		const expected = new Set<string>()
		for (const trial of trials) {
			expected.add(trial.file)
			if (trial.characterReference) expected.add(trial.characterReference)
		}
		return entries.some((name) => !expected.has(`trials/${name}`))
	}

	async function readAndMigrate(styleId: string): Promise<StyleRecord> {
		const initial = await readRaw(styleId)
		const hasOrphans = await hasOrphanTrialFiles(styleId, initial.record.trials)
		if (!initial.migrated && !hasOrphans) return initial.record
		return serialize(styleId, async () => {
			const fresh = await readRaw(styleId)
			if (fresh.migrated) {
				await write(styleId, fresh.record)
				await cleanupLegacyTrials(styleId, fresh.legacyTrialFiles)
			}
			await cleanupOrphanTrials(styleId, fresh.record.trials)
			return fresh.record
		})
	}
	async function write(styleId: string, style: StyleRecord) {
		// 不 mkdir：目录只在 create 时建。deleteStyle 挪走目录后，在跑分析的
		// 中断反应若姗姗来迟，写盘必须 ENOENT 失败（runner 顶层记日志），
		// 而不是重新造出一个只剩 style.json 的孤儿目录。
		const temporary = join(dir(styleId), `style.json.tmp-${randomUUID()}`)
		try {
			await writeFile(temporary, `${JSON.stringify(style, null, 2)}\n`, {
				flag: 'wx',
				flush: true,
			})
			await rename(temporary, jsonPath(styleId))
		} finally {
			await rm(temporary, { force: true })
		}
	}

	// 崩溃恢复：list/get 的内存视图把 running 回落 pending——running 是内存
	// 运行期概念，界面经 progress 事件看实时状态。文件原文不写回：
	// 落盘的 running 是进程崩溃时启动扫描补跑的唯一信号（commands.ts
	// 启动扫描读原文判断），写路径若把它抹掉，崩溃恢复就永远失明。
	function settleRunning(style: StyleRecord) {
		for (const name of styleStepNames) {
			if (style.steps[name].state === 'running')
				style.steps[name] = { state: 'pending' }
		}
		if (style.status !== 'ready') style.status = deriveStyleStatus(style)
		return style
	}

	return {
		async list() {
			let entries: Dirent[]
			try {
				entries = await readdir(stylesDir, { withFileTypes: true })
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
				throw error
			}
			const styles: StyleRecord[] = []
			for (const entry of entries) {
				if (!entry.isDirectory()) continue
				try {
					styles.push(settleRunning(await readAndMigrate(entry.name)))
				} catch {
					// 读不了的目录（半截写入、非画风目录）不进列表：
					// 列表是书库式枚举，坏目录不应打翻整页。
				}
			}
			return styles
		},
		async get(styleId) {
			return settleRunning(await readAndMigrate(styleId))
		},
		async create(input) {
			const name = input.name.trim()
			if (!name) throw { code: 'invalid_state', message: '画风名称不能为空' }
			const styleId = newId()
			const style: StyleRecord = {
				id: styleId,
				name,
				userDescription: input.userDescription ?? '',
				generatedDescription: '',
				status: 'analyzing',
				referenceMode: 'samples',
				version: 0,
				steps: {
					classify: emptyStep(),
					describe: emptyStep(),
					samples: emptyStep(),
				},
				references: [],
				trials: [],
			}
			await mkdir(join(dir(styleId), 'originals'), { recursive: true })
			await mkdir(join(dir(styleId), 'samples'), { recursive: true })
			await mkdir(join(dir(styleId), 'trials'), { recursive: true })
			await write(styleId, style)
			return style
		},
		update(styleId, mutate) {
			return serialize(styleId, async () => {
				const parsed = await readRaw(styleId)
				mutate(parsed.record)
				await write(styleId, parsed.record)
				if (parsed.migrated)
					await cleanupLegacyTrials(styleId, parsed.legacyTrialFiles)
				return parsed.record
			})
		},
		async addReference(styleId, input) {
			// <ext> 保留上传原扩展名（png/jpg/jpeg/webp，统一小写）；其它扩展名
			// 不是契约内的图片格式，按 png 落盘（内容本来就是调用方给的图片字节）。
			const uploaded = input.fileName.includes('.')
				? input.fileName.slice(input.fileName.lastIndexOf('.')).toLowerCase()
				: ''
			const extension = ['.png', '.jpg', '.jpeg', '.webp'].includes(uploaded)
				? uploaded
				: '.png'
			const referenceId = newId()
			const file = `originals/${referenceId}${extension}`
			const target = inside(styleId, file)
			return serialize(styleId, async () => {
				const { record: style } = await readRaw(styleId)
				await mkdir(join(dir(styleId), 'originals'), { recursive: true })
				await writeFile(target, input.bytes, { flag: 'wx' })
				try {
					style.references.push({
						id: referenceId,
						file,
						assetType: 'sprite',
						color: 'color',
						origin: 'original',
						classificationEdited: false,
					})
					await write(styleId, style)
					return style
				} catch (error) {
					await rm(target, { force: true })
					throw error
				}
			})
		},
		async removeReference(styleId, referenceId) {
			return serialize(styleId, async () => {
				const { record: style } = await readRaw(styleId)
				const index = style.references.findIndex(
					(reference) => reference.id === referenceId,
				)
				if (index < 0) notFound('画风库中找不到这张参考图')
				const [removed] = style.references.splice(index, 1)
				await write(styleId, style)
				await rm(inside(styleId, removed.file), { force: true })
				return style
			})
		},
		async addTrial(styleId, input) {
			return serialize(styleId, async () => {
				const { record: style } = await readRaw(styleId)
				await cleanupOrphanTrials(styleId, style.trials)
				const trialsDir = join(dir(styleId), 'trials')
				await mkdir(trialsDir).catch((error: unknown) => {
					if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
				})
				const imageTarget = inside(styleId, input.trial.file)
				const refTarget =
					input.trial.characterReference && input.characterRefBytes
						? inside(styleId, input.trial.characterReference)
						: undefined
				await writeAtomicFile(imageTarget, input.imageBytes)
				if (refTarget && input.characterRefBytes) {
					try {
						await writeAtomicFile(refTarget, input.characterRefBytes)
					} catch (error) {
						await rm(imageTarget, { force: true })
						throw error
					}
				}
				try {
					style.trials.push(input.trial)
					await write(styleId, style)
					return style
				} catch (error) {
					await rm(imageTarget, { force: true })
					if (refTarget) await rm(refTarget, { force: true })
					throw error
				}
			})
		},
		referenceFilePath(styleId, file) {
			return inside(styleId, file)
		},
		styleDir(styleId) {
			return dir(styleId)
		},
		async remove(styleId) {
			return serialize(styleId, async () => {
				await readRaw(styleId)
				return dir(styleId)
			})
		},
	}
}

/**
 * 生效描述：生成描述为主体，用户描述非空时前置（用户优先、冲突以用户为准
 * 的合并发生在 describe 步写 generatedDescription 时；导出侧只做一件事——
 * 用户描述非空就以用户描述开头，其后附生成描述中不重复的部分。describe 步
 * 已把用户描述融进生成文本，因此这里直接拼接非空的两段即可）。
 */
export function effectiveDescription(style: StyleRecord): string {
	const user = style.userDescription.trim()
	const generated = style.generatedDescription.trim()
	if (!user) return generated
	if (!generated) return user
	if (generated.includes(user)) return generated
	return `${user}\n${generated}`
}

export function exportStyleForWork(
	style: StyleRecord,
	stylesDir: string,
): StyleExport {
	const usable = style.references.filter((reference) => {
		if (reference.color === 'mono') return false
		if (style.referenceMode === 'samples')
			return (
				reference.origin === 'sample' && reference.sampleStatus === 'confirmed'
			)
		return reference.origin === 'original'
	})
	return {
		description: effectiveDescription(style),
		referenceMode: style.referenceMode,
		version: style.version,
		references: usable.map((reference) => ({
			referenceId: reference.id,
			absolutePath: join(stylesDir, style.id, reference.file),
			assetType: reference.assetType,
			...(reference.tags ? { tags: reference.tags } : {}),
			color: reference.color,
			origin: reference.origin,
		})),
	}
}

/**
 * 已确认的彩色样本（origin 'sample'、sampleStatus 'confirmed'、非黑白）：
 * 与 exportStyleForWork samples 分支同一套挑选规则。originals 模式绑定
 * 作品时同样复制这批样本——原图不随作品包分发，导入工程靠样本与描述
 * 继续出图（spec「作品包导入后没有原图就用样本和描述」）。
 */
export function confirmedStyleSamples(
	style: StyleRecord,
	stylesDir: string,
): StyleExportReference[] {
	return style.references
		.filter(
			(reference) =>
				reference.origin === 'sample' &&
				reference.sampleStatus === 'confirmed' &&
				reference.color !== 'mono',
		)
		.map((reference) => ({
			referenceId: reference.id,
			absolutePath: join(stylesDir, style.id, reference.file),
			assetType: reference.assetType,
			...(reference.tags ? { tags: reference.tags } : {}),
			color: reference.color,
			origin: reference.origin,
		}))
}

/**
 * 删除画风的文件搬运助手：把目录挪进回收站由 runtime 的 trashItems 做；
 * 无回收站时调用方决定拒绝。这里只负责把目录路径交出去。
 */
export async function trashStyleDirectory(
	trashItems: ((paths: string[]) => Promise<void>) | undefined,
	directory: string,
): Promise<{ trashed: boolean; trashError?: string }> {
	if (!trashItems) {
		return { trashed: false, trashError: '这台机器没有可用的回收站' }
	}
	try {
		await trashItems([directory])
		return { trashed: true }
	} catch (error) {
		return {
			trashed: false,
			trashError: error instanceof Error ? error.message : String(error),
		}
	}
}
