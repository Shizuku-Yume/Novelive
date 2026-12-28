import { Assets, ExtensionType, extensions, Texture } from 'pixi.js'
import type { PlaybackBeat } from '../contract/playback'
import { assetLookahead, type PlayerResources } from '../contract/stage'

extensions.add({
	id: 'noveliveImage',
	extension: { type: ExtensionType.LoadParser, name: 'noveliveImage' },
	async load(url: string) {
		const image = new Image()
		image.crossOrigin = 'anonymous'
		image.src = url
		await image.decode()
		return Texture.from(image, true)
	},
	unload(texture: Texture) {
		texture.destroy(true)
	},
})

const shared = new Map<
	string,
	{ texture: Promise<Texture>; references: number }
>()

// Pixi 的缓存以 URL 为键。卸载完成前重新 load 会拿到即将销毁的旧纹理。
const unloading = new Map<string, Promise<void>>()

async function acquire(url: string) {
	const retiring = unloading.get(url)
	if (retiring) await retiring
	let entry = shared.get(url)
	if (!entry) {
		entry = {
			texture: Assets.load<Texture>({ src: url, parser: 'noveliveImage' }),
			references: 0,
		}
		shared.set(url, entry)
	}
	entry.references++
	try {
		return await entry.texture
	} catch (error) {
		if (--entry.references === 0) shared.delete(url)
		throw error
	}
}

async function release(url: string) {
	const entry = shared.get(url)
	if (!entry || --entry.references > 0) return
	shared.delete(url)
	const retiring = entry.texture.then(async (texture) => {
		await Assets.unload(url)
		if (!texture.destroyed) texture.destroy(true)
	})
	unloading.set(url, retiring)
	try {
		await retiring
	} finally {
		unloading.delete(url)
	}
}

export class AssetWindow {
	private entries = new Map<
		string,
		{
			url: string
			texture: Texture
			references: number
			failed?: boolean
			revalidate?: boolean
		}
	>()
	private disposed = false
	private pending = new Map<string, Promise<void>>()
	private wanted = new Map<string, number>()
	private reported = new Set<string>()
	constructor(
		private resources: PlayerResources,
		/** 素材缺失或解码失败的上报口（伴随占位降级）；由宿主接到播放边界的可见渠道。 */
		private onAssetFailure: (error: unknown, id: string) => void,
	) {}

	async sync(
		stage: readonly string[],
		upcoming: readonly string[],
		only?: readonly string[],
	) {
		if (this.disposed) return
		const counts = new Map<string, number>()
		for (const id of [...stage, ...upcoming])
			counts.set(id, (counts.get(id) ?? 0) + 1)
		this.wanted = counts
		const load = (id: string): Promise<void> => {
			const pending = this.pending.get(id)
			if (pending) return pending
			const request = (async () => {
				const entry = this.entries.get(id)
				if (entry && !entry.failed && !entry.revalidate) {
					entry.references = counts.get(id) ?? 0
					return
				}
				try {
					let url: string | undefined
					let texture: Texture | undefined
					try {
						url = await this.resources.resolveAsset(id)
						if (entry && !entry.failed && entry.url === url) {
							// 再校验：资源地址未变，沿用既有纹理。
							entry.revalidate = undefined
							entry.references = counts.get(id) ?? 0
							return
						}
						texture = await acquire(url)
					} catch (error) {
						// 缺失或无法解码的素材按占位降级是产品功能（「需要处理章节」：
						// 占位图也能游玩），播放不因单个素材中断；原因经上报口走播放边界的
						// 可见渠道（PlayerPage 的 toast / 编辑器预览的错误态），不是静默吞掉。
						// 同一素材只上报一次：占位条目每次 sync 都会重试（自愈），
						// 重复上报会把 toast 刷成噪音。
						if (!this.reported.has(id)) {
							this.reported.add(id)
							this.onAssetFailure(error, id)
						}
					}
					if (this.disposed || !this.wanted.has(id)) {
						if (url !== undefined && texture !== undefined) await release(url)
						return
					}
					if (entry?.url && entry.url !== url) await release(entry.url)
					// 占位条目带 failed 标记：下一次 sync 重新加载，制作中途落盘的
					// 素材能自愈；纹理加载成功则正常入缓存。
					this.entries.set(id, {
						url: texture !== undefined ? (url as string) : '',
						texture: texture ?? Texture.EMPTY,
						references: this.wanted.get(id) ?? 0,
						...(texture === undefined ? { failed: true } : {}),
					})
				} finally {
					this.pending.delete(id)
				}
			})()
			if (
				!this.entries.has(id) ||
				this.entries.get(id)?.failed ||
				this.entries.get(id)?.revalidate
			)
				this.pending.set(id, request)
			return request
		}
		const current = stage.filter((id) => !only || only.includes(id)).map(load)
		for (const id of upcoming) if (!only || only.includes(id)) void load(id)
		// 本轮淘汰同步完成；不能在遍历途中挂起，用旧窗口删掉下一轮重播的素材。
		for (const [id, entry] of this.entries)
			if (!counts.has(id)) {
				this.entries.delete(id)
				if (entry.url) current.push(release(entry.url))
			}
		await Promise.all(current)
	}

	/**
	 * 新一轮播放开始前调用：已缓存的素材在下一次 sync 重新解析资源地址，
	 * 地址未变则沿用纹理，变了（内容哈希变化）则释放旧纹理重新加载。
	 * 上报去重一并重置，行为与全新挂载一致。
	 */
	invalidate(ids?: readonly string[]) {
		if (ids) {
			for (const id of ids) {
				const entry = this.entries.get(id)
				if (entry) entry.revalidate = true
				this.reported.delete(id)
			}
			return
		}
		for (const entry of this.entries.values()) entry.revalidate = true
		this.reported.clear()
	}

	stature(id: string) {
		return this.resources.stature?.(id)
	}

	get(id: string) {
		const entry = this.entries.get(id)
		if (!entry) throw new Error(`素材未预载：${id}`)
		return entry.texture
	}

	async destroy() {
		this.disposed = true
		// 在途加载的失败已在 load 内部消化成占位 + 上报，不存在未传播的拒绝；
		// 这里只等它们落停，保证纹理释放发生在全部加载完成之后。
		await Promise.allSettled(this.pending.values())
		const entries = [...this.entries.values()]
		this.entries.clear()
		await Promise.all(
			entries.map((entry) => (entry.url ? release(entry.url) : undefined)),
		)
	}
}

export function lookahead(
	beats: readonly PlaybackBeat[],
	index: number,
	size: number = assetLookahead.default,
): string[] {
	const result: string[] = []
	let sentences = 0
	for (const beat of beats.slice(index)) {
		if (
			beat.cue.kind === 'text' &&
			++sentences >
				Math.max(assetLookahead.minimum, Math.min(assetLookahead.default, size))
		)
			break
		result.push(
			...beat.actions.flatMap((action) =>
				action.assets.map((asset) => asset.id),
			),
		)
	}
	return result
}
