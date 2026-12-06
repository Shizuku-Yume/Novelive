import {
	appendFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConfigStore } from '../../../../packages/creator/src/config'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import { createTestCipher } from '../../test-cipher'
import { artDirectory, configuration } from '../m1b-gate/fixture'
import { driveWorkbenchJourneys } from './drive'
import { directory } from './fixture'

/**
 * 严格回放自检：把本磁带与 m1b-art 合并进临时目录（与 e2e 运行时
 * 复刻的完全同一份），用 strict 模式的 replay fetch 重跑驱动序列——
 * 每一个请求都必须中键，任何一个脱漏都会以
 * `Missing strict replay cassette` 炸出准确的请求 key。
 * normalizeIds/rebindIds 与录制侧同参：workId 是 randomUUID，
 * 键经归一、响应里的 uuid 按位置重绑。
 *
 * 用法：pnpm exec tsx tests/fixtures/cassettes/visual-workbench/verify.ts
 * 调试开关（正常跑都不产出任何东西）：
 * - NL_VERIFY_DUMP=/path：每个 strict 脱漏请求的原始 body 追加进该文件；
 * - NL_VERIFY_TRACE=/path：按序追加每个请求的 method/path/model/工具名/
 *   体长——回放流与录制流的对照轨迹，定位循环/分叉点。
 */
process.env.NL_REPLAY = ''

const root = await mkdtemp(join(tmpdir(), 'visual-workbench-verify-'))
try {
	const combined = join(root, 'cassette')
	await mkdir(combined, { recursive: true })
	const indexes = await Promise.all(
		[directory, artDirectory].map((dir) =>
			readFile(join(dir, 'cassette.jsonl'), 'utf8'),
		),
	)
	await writeFile(join(combined, 'cassette.jsonl'), indexes.join('\n'))
	const inner = createReplayFetch({
		mode: 'strict',
		directory: combined,
		normalizeIds: true,
		rebindIds: true,
		// 脱漏请求体落盘由下面的包装层负责（reportMissing 的日志只有 key，
		// 没有内容——调试时需要 canonical body 才能对照 responder）。
		reportMissing: false,
	})
	const dumpPath = process.env.NL_VERIFY_DUMP
	const tracePath = process.env.NL_VERIFY_TRACE
	let traceCount = 0
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		if (tracePath) {
			const bodySnippet = await request
				.clone()
				.text()
				.catch(() => '')
			const toolNames = [
				...bodySnippet.matchAll(/"name":\s*"(submit_\w+|check_nvs|read_\w+)"/g),
			]
				.map((m) => m[1])
				.slice(0, 2)
				.join(',')
			const model = /"model":\s*"([^"]+)"/.exec(bodySnippet)?.[1] ?? ''
			await appendFile(
				tracePath,
				`${traceCount++} ${request.method} ${new URL(request.url).pathname} ${model} ${toolNames} len=${bodySnippet.length}\n`,
			)
		}
		try {
			return await inner(request)
		} catch (error) {
			if (
				dumpPath &&
				error instanceof Error &&
				error.message.startsWith('Missing strict replay cassette:')
			) {
				const snippet = await request
					.clone()
					.text()
					.catch(() => '(unreadable)')
				await appendFile(
					dumpPath,
					`\n=== MISSING ${new URL(request.url).pathname} ${error.message.slice(0, 80)} ===\n${snippet.slice(0, 200_000)}\n`,
				)
			}
			throw error
		}
	}
	const config = createConfigStore(root, createTestCipher(), true)
	await config.update(configuration)
	await driveWorkbenchJourneys({
		root,
		config,
		fetch,
		log: (message) => console.log(message),
	})
	console.log(
		'Strict replay self-check passed: every request hit the combined cassette.',
	)
} finally {
	await rm(root, { recursive: true, force: true })
}
