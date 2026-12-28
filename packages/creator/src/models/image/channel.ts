import { createHash } from 'node:crypto'
import OpenAI from 'openai'
import { retryAfterMs } from '../../infra/retry-after'
import type { ImageConfig } from './error'
import {
	type ImagePause,
	ImagePaused,
	imageDiagnostics,
	isImageQueueTimeout,
	quotaMessage,
} from './refusal'

type Connection = Pick<ImageConfig, 'baseUrl' | 'apiKey' | 'model'>
const channels = new Map<string, ImageChannel>()
const initialLimit = 4

// 同一供应商可以有不同账户。只保留指纹，不把密钥、地址或模型配置挂在队列上。
function channelKey(config: Connection) {
	const base = config.baseUrl.trim().replace(/\/+$/, '')
	return createHash('sha256')
		.update(JSON.stringify([base, config.apiKey, config.model.trim()]))
		.digest('hex')
}

export function imageChannel(config: Connection) {
	const key = channelKey(config)
	let channel = channels.get(key)
	if (!channel) {
		channel = new ImageChannel()
		channels.set(key, channel)
	}
	return channel
}

export function imageQuotaPause(config: Connection) {
	return channels.get(channelKey(config))?.pause
}

export function resumeImageQuota(config: Connection) {
	channels.get(channelKey(config))?.resume()
}

class ImageChannel {
	private active = 0
	private limit = initialLimit
	private reducedUntil = 0
	private readonly waiting = new Set<() => void>()
	private throttles = 0
	private paused?: ImagePause
	private interrupted = new AbortController()

	get pause() {
		if (this.paused?.retryAt && this.paused.retryAt <= Date.now()) this.resume()
		return this.paused
	}

	resume() {
		if (!this.paused) return
		this.paused = undefined
		this.throttles = 0
		this.interrupted = new AbortController()
	}

	check() {
		if (this.pause) throw new ImagePaused(this.pause)
	}

	async wait(ms: number, signal?: AbortSignal) {
		this.check()
		const stop = this.interrupted.signal
		const cancel = signal ? AbortSignal.any([signal, stop]) : stop
		cancel.throwIfAborted()
		const { promise, resolve, reject } = Promise.withResolvers<void>()
		const abort = () => reject(cancel.reason)
		const timer = setTimeout(resolve, ms)
		cancel.addEventListener('abort', abort, { once: true })
		try {
			await promise
		} finally {
			clearTimeout(timer)
			cancel.removeEventListener('abort', abort)
		}
	}

	private drain() {
		for (const admit of this.waiting) {
			if (this.active >= this.limit) break
			admit()
		}
	}

	private acquire(signal?: AbortSignal) {
		signal?.throwIfAborted()
		this.check()
		if (Date.now() >= this.reducedUntil) this.limit = initialLimit
		if (this.active < this.limit && !this.waiting.size) {
			this.active++
			return
		}
		const stop = this.interrupted.signal
		const cancel = signal ? AbortSignal.any([signal, stop]) : stop
		const { promise, resolve, reject } = Promise.withResolvers<void>()
		const abort = () => {
			this.waiting.delete(admit)
			reject(cancel.reason)
		}
		const admit = () => {
			this.waiting.delete(admit)
			cancel.removeEventListener('abort', abort)
			this.active++
			resolve()
		}
		cancel.addEventListener('abort', abort, { once: true })
		this.waiting.add(admit)
		this.drain()
		return promise
	}

	// 只包一次生成；退避、下载、处理图片都不占位置。先处理拒绝，再唤醒下一位。
	async run<T>(
		config: Connection,
		signal: AbortSignal | undefined,
		send: () => Promise<T>,
	) {
		await this.acquire(signal)
		const limit = this.limit
		try {
			signal?.throwIfAborted()
			this.check()
			const result = await send()
			this.throttles = 0
			return result
		} catch (error) {
			if (!(error instanceof OpenAI.APIError)) throw error
			if (error.cause instanceof ImagePaused) throw error.cause
			if (isImageQueueTimeout(error)) {
				this.throttles = 0
				// 同一波拒绝只减半一次；一分钟没有再拥堵就恢复探测。
				this.limit = Math.min(this.limit, Math.max(1, Math.floor(limit / 2)))
				this.reducedUntil = Date.now() + 60_000
				throw error
			}
			const quota = quotaMessage(error)
			if (!quota) {
				if (error.status !== 429 || retryAfterMs(error.headers)) {
					this.throttles = 0
					throw error
				}
				if (++this.throttles < 3) throw error
			}
			const reason = quota ? 'quota' : 'rate_limit'
			const pause: ImagePause = {
				reason,
				statusCode: error.status,
				message:
					quota?.message ??
					'图片服务连续限流，未提供恢复时间。请稍后继续，或换一个图片模型。',
				retryAt: quota?.retryAt,
				details: {
					...imageDiagnostics(error, config),
					imagePause: reason,
					...(quota?.retryAt && { retryAt: quota.retryAt }),
				},
			}
			if (
				!this.paused ||
				(quota &&
					(this.paused.reason !== 'quota' ||
						(pause.retryAt ?? 0) > (this.paused.retryAt ?? 0)))
			) {
				this.paused = pause
				this.interrupted.abort(new ImagePaused(pause))
			}
			throw new ImagePaused(pause)
		} finally {
			this.active--
			this.drain()
		}
	}
}
