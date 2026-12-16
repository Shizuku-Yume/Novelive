import { execFile } from 'node:child_process'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, type Page, type TestInfo } from '@playwright/test'
import sharp from 'sharp'
import { V8_THEMES, V8_VIEWPORTS } from './shoot'

const execute = promisify(execFile)
const prototypes = '.workflow/evidence/agent-crew/direction-2026-12-12/shots-v8'

export async function verifyW3Shots(dir: string) {
	// 只取基线登记的文件名，不必读入原型位图；不能从实装目录推导清单，整组漏拍也要报。
	const { stdout } = await execute('git', [
		'ls-tree',
		'-r',
		'--name-only',
		'HEAD',
		'--',
		prototypes,
	])
	const names = stdout
		.split('\n')
		.filter((n) => n.endsWith('.png'))
		.map((n) => basename(n))
	const screens = new Set(
		names.map((n) => n.replace(/-(1280|1440|1920)-(light|dark)\.png$/, '')),
	)
	expect(screens.size).toBe(88)
	expect(screens.has('bible-appearances')).toBe(true)
	const files = [...screens].flatMap((screen) =>
		V8_VIEWPORTS.flatMap(({ label, width, height }) =>
			V8_THEMES.map((theme) => ({
				name: `${screen}-${label}-${theme}.png`,
				width,
				height,
			})),
		),
	)
	expect(files).toHaveLength(528)
	expect(files.map((f) => f.name).sort()).toEqual(names.sort())
	// 47 还有边界尺寸和非原型图，保留它们，但不能拿来抵数。
	const entries = new Set(
		(await readdir(dir, { withFileTypes: true }))
			.filter((e) => e.isFile())
			.map((e) => e.name),
	)
	const missing: string[] = []
	for (const { name, width, height } of files) {
		if (!entries.has(name)) {
			missing.push(name)
			continue
		}
		await verifyW3Png(join(dir, name), width, height)
	}
	expect(
		missing,
		`W3 缺 ${missing.length}/528 张：请先在 NL_SHOTS_DIR 放入 47 全套实拍`,
	).toEqual([])
}

export async function verifyW3Png(
	input: string | Buffer,
	width: number,
	height: number,
) {
	const png = sharp(input, { failOn: 'warning' })
	expect(
		await png.metadata(),
		typeof input === 'string' ? basename(input) : 'PNG',
	).toMatchObject({ format: 'png', width, height })
	// 只读头无法发现损坏的像素流，逐张完整解码，不同时保留 528 张图。
	await png.raw().toBuffer()
}

// 只录被测窗口，不抓整个 X11 桌面。Electron 与云端 Chromium 共用同一条渲染帧通路。
// 取实际换帧时间（毫秒），静止期间保留原帧时长，不把截图序列匀速拼成动效。
export async function recordW3(
	page: Page,
	info: TestInfo,
	mode: 'normal' | 'reduced',
	run: () => Promise<void>,
) {
	const frames: { data: Buffer; timestamp: number }[] = []
	const size = await page.evaluate(() => ({
		width: innerWidth,
		height: innerHeight,
	}))
	await page.screencast.start({
		size,
		quality: 90,
		onFrame: ({ data, timestamp }) => {
			frames.push({ data, timestamp })
		},
	})
	try {
		await run()
	} finally {
		await page.screencast.stop()
	}
	// JPEG 可能异步编码后乱序到达，以合成器的实际换帧时间为准。
	frames.sort((a, b) => a.timestamp - b.timestamp)
	expect(frames.length, '录屏没有足够的实际渲染帧').toBeGreaterThan(2)
	expect(frames.at(-1)?.timestamp).toBeGreaterThan(frames[0].timestamp)
	expect(
		frames[0].data.equals(frames[frames.length - 1].data),
		'首尾画面未变化',
	).toBe(false)
	const cwd = info.outputPath('frames')
	await mkdir(cwd, { recursive: true })
	// concat 清单只含本测试生成的顺序数字文件名。以毫秒为单位，避免默认 25fps 丢掉相邻的真实动画帧。
	const list = ['ffconcat version 1.0']
	for (const [i, frame] of frames.entries()) {
		const filename = `${i}.jpg`
		await writeFile(join(cwd, filename), frame.data)
		list.push(`file ${filename}`, 'option framerate 1000')
		const next = frames[i + 1]
		if (next) list.push(`duration ${(next.timestamp - frame.timestamp) / 1000}`)
	}
	await writeFile(join(cwd, 'timeline.ffconcat'), `${list.join('\n')}\n`)
	const dir = resolve(process.env.NL_SHOTS_DIR || info.outputDir)
	await mkdir(dir, { recursive: true })
	const path = join(dir, `motion-${mode}.mp4`)
	const { stderr: encodeErrors } = await execute(
		'ffmpeg',
		[
			'-nostdin',
			'-v',
			'error',
			'-xerror',
			'-y',
			'-f',
			'concat',
			'-safe',
			'0',
			'-protocol_whitelist',
			'file',
			'-i',
			'timeline.ffconcat',
			'-fps_mode',
			'vfr',
			'-c:v',
			'libx264',
			// 不重排 B 帧，避免不等间隔的尾帧 PTS 晚于 MP4 容器标称时长。
			'-bf',
			'0',
			'-threads',
			'2',
			'-preset',
			'veryfast',
			'-pix_fmt',
			'yuv420p',
			'-movflags',
			'+faststart',
			path,
		],
		{ cwd },
	)
	expect(encodeErrors.trim(), 'ffmpeg 编码有错误输出').toBe('')
	// null 输出也保留毫秒时间基，不能用固定帧率舍入相邻的 VFR 时间戳。
	const { stderr: decodeErrors } = await execute('ffmpeg', [
		'-nostdin',
		'-v',
		'error',
		'-xerror',
		'-i',
		path,
		'-map',
		'0:v:0',
		'-fps_mode',
		'passthrough',
		'-enc_time_base',
		'1:1000',
		'-f',
		'null',
		'-',
	])
	expect(decodeErrors.trim(), 'ffmpeg 解码有错误输出').toBe('')
	console.info(
		`W3 ${mode}：${frames.length} 帧，${size.width}×${size.height}，${Math.round(frames[frames.length - 1].timestamp - frames[0].timestamp)}ms`,
	)
	await info.attach(`motion-${mode}`, { path, contentType: 'video/mp4' })
}
