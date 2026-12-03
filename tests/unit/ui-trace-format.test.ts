import { describe, expect, it } from 'vitest'
import {
	formatDuration,
	formatRelativeTime,
} from '../../packages/ui/src/panels/trace/TracePanel'

/*
 * TR-6：运行耗时与相对时间的格式化——创作者看到的是
 * 「3 分钟」「不到 1 秒」这类近似值，不是毫秒数或 ISO 时间戳。
 */

describe('trace duration formatting', () => {
	it('formats sub-second runs as an instant', () => {
		expect(formatDuration(1000, 1500)).toBe('不到 1 秒')
	})

	it('formats second-scale durations rounded', () => {
		expect(formatDuration(0, 42000)).toBe('42 秒')
	})

	it('formats minute-scale durations without seconds precision', () => {
		expect(formatDuration(0, 3 * 60000 + 20000)).toBe('3 分钟')
	})

	it('formats hour-scale durations with hours and minutes', () => {
		expect(formatDuration(0, 2 * 3600000 + 15 * 60000)).toBe('2 小时 15 分钟')
	})

	it('carries minute rounding overflow into hours', () => {
		// 1h59.6m：分钟四舍五入到 60 必须进位，绝不渲染「1 小时 60 分钟」。
		expect(formatDuration(0, 3600000 + 59.6 * 60000)).toBe('2 小时 0 分钟')
		expect(formatDuration(0, 3600000 + 59.4 * 60000)).toBe('1 小时 59 分钟')
	})

	it('renders nothing for unfinished or inverted runs', () => {
		expect(formatDuration(1000, null)).toBe('')
		expect(formatDuration(2000, 1000)).toBe('')
	})
})

describe('trace relative time', () => {
	it('describes very recent runs as just now', () => {
		expect(formatRelativeTime(Date.now() - 5000)).toBe('刚刚')
	})

	it('describes minute-scale recency in minutes', () => {
		expect(formatRelativeTime(Date.now() - 12 * 60000)).toBe('12 分钟前')
	})

	it('describes hour-scale recency in hours', () => {
		expect(formatRelativeTime(Date.now() - 5 * 3600000)).toBe('5 小时前')
	})

	it('falls back to an absolute date beyond two days', () => {
		const ancient = Date.now() - 5 * 86400000
		const text = formatRelativeTime(ancient)
		expect(text).not.toContain('前')
		expect(text.length).toBeGreaterThan(4)
	})
})
