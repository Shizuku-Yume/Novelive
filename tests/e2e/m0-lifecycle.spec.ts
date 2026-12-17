import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

test('M0 creator lifecycle and protocol recovers an interrupted generation and confines cache images', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-lifecycle-'))
	try {
		const cache = join(profile, 'cache')
		await mkdir(cache)
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="9"/>'
		await writeFile(join(cache, '样图.svg'), svg)
		await writeFile(join(profile, 'outside.svg'), svg)
		await symlink(join(profile, 'outside.svg'), join(cache, 'outside.svg'))
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: {
				...process.env,
				NL_E2E: '1',
				NL_REPLAY: 'strict',
				// 这条用例验证的是 SIGKILL 崩溃路径，不是看门狗：把静默容忍
				// 拉到一分钟，保证它独立于全局或未来的看门狗压缩设置
				NL_WATCHDOG_MS: '60000',
			},
		})
		try {
			const page = await app.firstWindow()
			const state = () => page.evaluate(() => window.novelive.host.appState())
			await expect.poll(async () => (await state()).creator).toBe('ready')
			const initial = await state()
			const receive = (url: string) =>
				page.evaluate(async (source) => {
					const image = new Image()
					image.src = source.startsWith('novelive:')
						? source
						: window.novelive.resourceUrl(source)
					await image.decode().catch(() => {})
					return image.naturalWidth
				}, url)
			expect(await receive('样图.svg')).toBe(8)
			expect(await receive('outside.svg')).toBe(0)
			expect(await receive('novelive://cache/%2e%2e%2foutside.svg')).toBe(0)
			expect(
				await page.evaluate(
					() => window.novelive.call('debug.sqliteSmoke', {}).promise,
				),
			).toEqual({ ok: true, journalMode: 'wal', value: 1 })
			expect(
				await page.evaluate(
					() => window.novelive.call('debug.sharpSmoke', {}).promise,
				),
			).toEqual({ ok: true })

			const pid = await app.evaluate(
				({ app }) =>
					app
						.getAppMetrics()
						.find(
							(item) =>
								item.name === 'Novelive Creator' ||
								item.serviceName === 'Novelive Creator',
						)?.pid,
			)
			expect(pid).toBeDefined()
			if (!pid) throw new Error('No creator process')
			process.kill(pid, 'SIGSTOP')
			const outcome = page.evaluate(() =>
				window.novelive
					.call('events.list', {
						scope: 'app',
						scopeId: 'app',
						afterSeq: 0,
					})
					.promise.catch((error) => error.code),
			)
			await page.evaluate(() => new Promise(requestAnimationFrame))
			process.kill(pid, 'SIGKILL')
			expect(await outcome).toBe('creator_down')
			await expect
				.poll(state)
				.toMatchObject({ creator: 'ready', generation: initial.generation + 1 })
			expect(
				await page.evaluate(
					() =>
						window.novelive.call('events.list', {
							scope: 'app',
							scopeId: 'app',
							afterSeq: 0,
						}).promise,
				),
			).toMatchObject({
				gap: false,
				snapshot: { ready: true, generation: initial.generation + 1 },
			})

			await page.evaluate(() => window.novelive.host.restartCreator())
			await expect
				.poll(state)
				.toMatchObject({ creator: 'ready', generation: initial.generation + 2 })
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

test('M0 creator lifecycle and protocol stops after three failed handshakes until manually restarted', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-breaker-'))
	try {
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: { ...process.env, NL_E2E: '0' },
		})
		try {
			const page = await app.firstWindow()
			const state = () => page.evaluate(() => window.novelive.host.appState())
			await expect.poll(async () => (await state()).creator).toBe('ready')
			const initial = (await state()).generation
			const original = await app.evaluate(({ utilityProcess }) => {
				const fork = utilityProcess.fork
				Object.defineProperty(utilityProcess, 'testOriginalFork', {
					value: fork,
					configurable: true,
				})
				utilityProcess.fork = (_entry, args, options) =>
					fork('/nonexistent/novelive-test-entry.js', args, options)
				return typeof fork
			})
			expect(original).toBe('function')
			for (let attempt = 1; attempt <= 3; attempt++) {
				await page.reload()
				await expect.poll(state).toMatchObject({
					creator: 'failed',
					generation: initial + attempt,
					breakerOpen: attempt === 3,
				})
			}
			await page.reload()
			expect(await state()).toMatchObject({
				creator: 'failed',
				generation: initial + 3,
				breakerOpen: true,
			})
			await app.evaluate(({ utilityProcess }) => {
				utilityProcess.fork = Reflect.get(utilityProcess, 'testOriginalFork')
				Reflect.deleteProperty(utilityProcess, 'testOriginalFork')
			})
			await expect(page.getByText('创作端未能启动。')).toBeVisible()
			await page.getByRole('button', { name: '重新启动创作端' }).click()
			await expect.poll(state).toMatchObject({
				creator: 'ready',
				generation: initial + 4,
				breakerOpen: false,
			})
			await expect(page.getByText('创作端未能启动。')).toHaveCount(0)
			expect(
				await page.evaluate(() =>
					window.novelive
						.call('debug.sqliteSmoke', {})
						.promise.catch((error) => error.code),
				),
			).toBe('unsupported')
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

test('M0 hang detection surfaces the slow notice when the creator is stopped and recovers after restart', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-hang-'))
	try {
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: {
				...process.env,
				NL_E2E: '1',
				NL_REPLAY: 'strict',
				// 压缩看门狗（默认 30s）与软超时（15s）：软超时先报横幅，
				// 看门狗随后杀进程重启；两者间隔要足够断言横幅可见
				NL_WATCHDOG_MS: '3000',
				NL_SOFT_TIMEOUT_MS: '800',
			},
		})
		try {
			const page = await app.firstWindow()
			const state = () => page.evaluate(() => window.novelive.host.appState())
			await expect.poll(async () => (await state()).creator).toBe('ready')
			const initial = await state()
			const pid = await app.evaluate(
				({ app }) =>
					app
						.getAppMetrics()
						.find(
							(item) =>
								item.name === 'Novelive Creator' ||
								item.serviceName === 'Novelive Creator',
						)?.pid,
			)
			expect(pid).toBeDefined()
			if (!pid) throw new Error('No creator process')

			// SIGSTOP：进程活着但事件循环完全冻结——心跳中断、命令无响应。
			// 这条路径不是崩溃（没有 exit），是纯粹的「卡住」。
			process.kill(pid, 'SIGSTOP')
			const outcome = page.evaluate(() =>
				window.novelive
					.call('library.list', {})
					.promise.catch((error) => error.code),
			)
			// 软超时先把这次读取按 creator_slow 失败，随后看门狗补刀杀进程。
			expect(await outcome).toBe('creator_slow')
			await expect(
				page.getByText('创作端响应异常缓慢', { exact: false }).first(),
			).toBeVisible()
			await expect
				.poll(state, { timeout: 15_000 })
				.toMatchObject({ creator: 'ready', generation: initial.generation + 1 })
			// 看门狗杀进程重启后横幅（及其重启按钮）自动消失，界面恢复正常读取；
			// 失败的那次读取留下的行内错误文案保留到重试，不属于横幅。
			await expect(
				page.getByRole('button', { name: '重新启动创作端' }),
			).toHaveCount(0)
			expect(
				await page.evaluate(
					() => window.novelive.call('library.list', {}).promise,
				),
			).toMatchObject({ works: [] })
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

test('M0 hang detection restart action in the slow notice restarts a wedged creator', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-hang-restart-'))
	try {
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: {
				...process.env,
				NL_E2E: '1',
				NL_REPLAY: 'strict',
				// 看门狗保持默认长度（远大于测试时长），只有软超时压缩：
				// 这样进程在测试期间一直 SIGSTOP 卡住，「重新启动创作端」按钮
				// 是唯一恢复路径——正是 IPC-19 要求验证的用户动作。
				NL_WATCHDOG_MS: '60000',
				NL_SOFT_TIMEOUT_MS: '800',
			},
		})
		try {
			const page = await app.firstWindow()
			const state = () => page.evaluate(() => window.novelive.host.appState())
			await expect.poll(async () => (await state()).creator).toBe('ready')
			const initial = await state()
			const pid = await app.evaluate(
				({ app }) =>
					app
						.getAppMetrics()
						.find(
							(item) =>
								item.name === 'Novelive Creator' ||
								item.serviceName === 'Novelive Creator',
						)?.pid,
			)
			expect(pid).toBeDefined()
			if (!pid) throw new Error('No creator process')

			process.kill(pid, 'SIGSTOP')
			try {
				const outcome = page.evaluate(() =>
					window.novelive
						.call('config.get', {})
						.promise.catch((error) => error.code),
				)
				expect(await outcome).toBe('creator_slow')
				const restart = page.getByRole('button', { name: '重新启动创作端' })
				await expect(restart).toBeVisible()
				await restart.click()
				// 手动重启换掉卡死的进程：新一代就绪，界面恢复。
				await expect.poll(state, { timeout: 15_000 }).toMatchObject({
					creator: 'ready',
					generation: initial.generation + 1,
				})
				await expect(
					page.getByRole('button', { name: '重新启动创作端' }),
				).toHaveCount(0)
				expect(
					await page.evaluate(
						() => window.novelive.call('library.list', {}).promise,
					),
				).toMatchObject({ works: [] })
			} finally {
				// 无论断言成败都恢复进程，避免僵尸的 SIGSTOP 进程拖累清理
				process.kill(pid, 'SIGCONT')
				process.kill(pid, 'SIGKILL')
			}
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})
