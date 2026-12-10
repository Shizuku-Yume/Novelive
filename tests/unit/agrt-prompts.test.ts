import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
	loadPrompt,
	MissingPromptVariableError,
	UnknownPromptError,
} from '../../packages/creator/src/agent/index.js'
import { pool } from '../../packages/creator/src/agent/pool.js'
import { promptAssets } from '../../packages/creator/src/prompts/index.js'

describe('prompt assets', () => {
	it('generated registry stays in sync with the .md files on disk', () => {
		const dir = join(__dirname, '../../packages/creator/src/prompts')
		const onDisk = readdirSync(dir)
			.filter((name) => name.endsWith('.md'))
			.sort()
		expect(Object.keys(promptAssets).sort()).toEqual(
			onDisk.map((name) => name.replace(/\.md$/, '')).sort(),
		)
		for (const name of onDisk) {
			expect(promptAssets[name.replace(/\.md$/, '')]).toBe(
				readFileSync(join(dir, name), 'utf8').replace(/\r\n?/g, '\n'),
			)
		}
	})

	it('loads frontmatter and renders variables', () => {
		const prompt = loadPrompt('preview.chapter')
		expect(prompt.ref).toEqual({ id: 'preview.chapter', version: 1 })
		expect(prompt.role).toBe('fast')
		expect(prompt.inputs).toContain('language')
		expect(prompt.body).toContain('submit_preview')
		const rendered = prompt.render({ language: 'zh-CN' })
		expect(rendered).toContain('zh-CN')
		expect(rendered).not.toContain('{{language}}')
	})

	it('throws on missing variables and unknown prompts', () => {
		expect(() => loadPrompt('preview.chapter').render({})).toThrow(
			MissingPromptVariableError,
		)
		expect(() => loadPrompt('no.such.prompt')).toThrow(UnknownPromptError)
	})

	it.each([
		['chat.investigator', ['read_source', 'read_script', 'read_bible_entry']],
		['chat.continuity-checker', ['read_source', 'read_script']],
		['chat.bible-auditor', ['read_source', 'read_bible_entry']],
	] as const)('renders the evidence contract for %s', (id, readTools) => {
		const text = loadPrompt(id).render({ language: 'ja-JP' })
		expect(text).toContain('ja-JP')
		expect(text).not.toContain('{{language}}')
		expect(text).toContain('`ev:`')
		expect(text).toContain('Search hits only locate evidence.')
		for (const tool of readTools) expect(text).toContain(`\`${tool}\``)
	})
})

describe('pool', () => {
	it('bounds concurrency and preserves results', async () => {
		const limited = pool(2)
		let active = 0
		let peak = 0
		const gates: (() => void)[] = []
		const tasks = Array.from({ length: 6 }, (_, index) =>
			limited.run(async () => {
				active++
				peak = Math.max(peak, active)
				// Each task parks on a gate the test controls, so scheduling is exact.
				const { promise, resolve } = Promise.withResolvers<void>()
				gates.push(resolve)
				await promise
				active--
				return index
			}),
		)
		// Exactly `limit` tasks start; the rest wait in the queue.
		await vi.waitFor(() => expect(gates.length).toBe(2))
		expect(peak).toBe(2)
		expect(limited.pending).toBe(4)
		while (gates.length > 0) {
			const open = gates.splice(0, gates.length)
			for (const resolve of open) resolve()
			// Let continuations run so follow-up tasks enter and register their gates.
			await new Promise((resolve) => setImmediate(resolve))
			await new Promise((resolve) => setImmediate(resolve))
		}
		const results = await Promise.all(tasks)
		expect(results).toEqual([0, 1, 2, 3, 4, 5])
		expect(peak).toBeLessThanOrEqual(2)
		expect(peak).toBe(2)
		await limited.idle()
		expect(limited.active).toBe(0)
		expect(limited.pending).toBe(0)
	})

	it('propagates rejections without blocking the queue', async () => {
		const limited = pool(1)
		const failure = limited.run(async () => {
			throw new Error('boom')
		})
		const success = limited.run(async () => 'ok')
		await expect(failure).rejects.toThrow('boom')
		await expect(success).resolves.toBe('ok')
	})

	it('rejects invalid limits', () => {
		expect(() => pool(0)).toThrow()
	})
})
