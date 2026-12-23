import { access, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { existing } from '../../fs-error'
import { writeProjectFileAtomic } from '../project'

export interface StoryExtras {
	/** 背景编号 → 时间与地点。 */
	places: Record<string, string>
	/** 人物编号 → 称呼、身高比例和画过的表情。 */
	people: Record<string, { name: string; stature?: number; faces?: string[] }>
}

/**
 * 一部作品的走法和改写缓存。工程的放在工程里；作品包的放在应用数据里，
 * 更新或卸载作品包都不会丢。
 */
export class StoryShelf {
	private readonly directory: string

	constructor(
		readonly root: string,
		workId: string,
	) {
		this.directory = `stories/${workId}`
	}

	async read<T>(name: string): Promise<T | undefined> {
		const text = await existing(() =>
			readFile(join(this.root, this.directory, name), 'utf8'),
		)
		return text === undefined ? undefined : JSON.parse(text)
	}

	write(name: string, value: unknown, signal?: AbortSignal) {
		return writeProjectFileAtomic(
			this.root,
			`${this.directory}/${name}`,
			JSON.stringify(value),
			{ signal },
		)
	}

	/** 玩家让画的插图：和走法放在一起，跟着作品走。 */
	async savePicture(id: string, bytes: Uint8Array) {
		await writeProjectFileAtomic(this.root, this.pictureFile(id), bytes)
		return this.pictureFile(id)
	}

	pictureFile(id: string) {
		return `${this.directory}/${id}.webp`
	}

	/** 玩家在故事里补画的地方和人；编号就是图片的文件名。 */
	async extras(): Promise<StoryExtras> {
		return (
			(await this.read<StoryExtras>('extras.json')) ?? {
				places: {},
				people: {},
			}
		)
	}

	addExtras(extras: StoryExtras) {
		return this.write('extras.json', extras)
	}

	async pictures() {
		return (await this.names()).flatMap((name) =>
			/^story-[0-9a-f-]{36}\.webp$/.test(name) ? name.slice(0, -5) : [],
		)
	}

	exists(path: string) {
		return access(join(this.root, path)).then(
			() => true,
			() => false,
		)
	}

	readFile(path: string) {
		return readFile(join(this.root, path))
	}

	async names() {
		return (
			(await existing(() => readdir(join(this.root, this.directory)))) ?? []
		)
	}

	remove(name: string) {
		return rm(join(this.root, this.directory, name), { force: true })
	}
}
