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

async function acquire(url: string) {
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
	const texture = await entry.texture
	await Assets.unload(url)
	if (!texture.destroyed) texture.destroy(true)
}

export class AssetWindow {
	private entries = new Map<
		string,
		{ url: string; texture: Texture; references: number }
	>()
	private disposed = false
	private pending = new Map<string, Promise<void>>()
	private wanted = new Map<string, number>()
	constructor(
		private resources: PlayerResources,
		/** 舞台外预载（lookahead）失败的上报口，由宿主接到播放边界的 onError。 */
		private onPreviewFailure: (error: unknown) => void,
	) {}

	async sync(stage: readonly string[], upcoming: readonly string[]) {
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
				if (entry) {
					entry.references = counts.get(id) ?? 0
					return
				}
				try {
					const url = await this.resources.resolveAsset(id)
					const texture = await acquire(url)
					if (this.disposed || !this.wanted.has(id)) {
						await release(url)
						return
					}
					this.entries.set(id, {
						url,
						texture,
						references: this.wanted.get(id) ?? 0,
					})
				} finally {
					this.pending.delete(id)
				}
			})()
			if (!this.entries.has(id)) this.pending.set(id, request)
			return request
		}
		const current = stage.map(load)
		for (const id of upcoming)
			void load(id).catch((error) => {
				// lookahead 素材不在当前舞台上，失败不能阻断播放；
				// 经上报口走播放边界的 onError 呈现（stage/index.ts 接线），不吞掉。
				this.onPreviewFailure(error)
			})
		for (const [id, entry] of this.entries)
			if (!counts.has(id)) {
				this.entries.delete(id)
				await release(entry.url)
			}
		await Promise.all(current)
	}

	get(id: string) {
		const entry = this.entries.get(id)
		if (!entry) throw new Error(`素材未预载：${id}`)
		return entry.texture
	}

	async destroy() {
		this.disposed = true
		// 拆解丢弃在途加载的完成值，但不许丢弃失败：当前舞台素材的加载失败
		// 已沿 sync() 的 await Promise.all(current) 传播给播放方，这里只补报
		// lookahead 等在途加载中未被任何路径消费过的拒绝。
		for (const settled of await Promise.allSettled(this.pending.values()))
			if (settled.status === 'rejected') this.onPreviewFailure(settled.reason)
		const entries = [...this.entries.values()]
		this.entries.clear()
		await Promise.all(entries.map((entry) => release(entry.url)))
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
