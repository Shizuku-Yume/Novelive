import { expect, type Locator, test } from '@playwright/test'
import sharp from 'sharp'
import { referencePng } from '../fixtures/cassettes/style-library/images'
import { withLibrary } from './support/library-window'
import { callCreator, createV8Project } from './support/project'
import { configureCrew } from './support/studio'
import { withStyleProvider } from './support/style-provider'

async function expectFrame(image: Locator, width: number, height: number) {
	await expect(image).toHaveCSS('object-fit', 'contain')
	await expect(image).toHaveCSS('width', `${width}px`)
	await expect(image).toHaveCSS('height', `${height}px`)
}

async function expectRingInside(button: Locator) {
	await button.focus()
	const gap = await button.evaluate((element) => {
		const frame = element.closest('[data-tile-frame]')
		const viewport = element.closest('[data-scroll-viewport]')
		if (!frame || !viewport) throw new Error('找不到图框或滚动区')
		const rect = frame.getBoundingClientRect()
		const area = viewport.getBoundingClientRect()
		const ring = Number.parseFloat(
			getComputedStyle(frame, '::after').borderLeftWidth,
		)
		return {
			ring,
			room: Math.min(rect.left - area.left, area.right - rect.right),
		}
	})
	expect(gap.ring).toBeGreaterThan(0)
	expect(gap.room).toBeGreaterThanOrEqual(gap.ring)
}

test('书库与画风库互切：首帧就有正确的正文和新建入口', async () => {
	await withLibrary(async ({ page }) => {
		const library = '先选一本要改编的书'
		const empty = '建立自己的画风库'
		const named = '清晨水彩'
		await expect(page.getByRole('heading', { name: library })).toBeVisible()
		const switchPage = async (name: string, expected: string) => {
			const link = page.getByRole('link', { name, exact: true })
			const frames = await link.evaluate(async (el) => {
				const states = []
				;(el as HTMLAnchorElement).click()
				for (let i = 0; i < 6; i++) {
					const { promise, resolve } = Promise.withResolvers<number>()
					requestAnimationFrame(resolve)
					await promise
					const root = document.querySelector('main')
					states.push({
						title: root?.querySelector('h1')?.textContent,
						body: root?.querySelector('[data-scroll-viewport] h2')?.textContent,
						createInHeader: root
							?.querySelector('header')
							?.textContent?.includes('新建画风'),
					})
				}
				return states
			})
			expect(frames.at(-1)?.title).toBe(name)
			for (const frame of frames) {
				if (frame.title === '书库') expect(frame.body).toBe(library)
				else {
					expect(frame.title).toBe('画风库')
					expect(frame.body).toBe(expected)
					expect(frame.createInHeader).toBe(expected === named)
				}
			}
		}
		await switchPage('画风库', empty)
		await switchPage('书库', empty)
		await switchPage('画风库', empty)
		const style = await callCreator(page, 'styleLibrary.create', {
			name: named,
		})
		await expect(page.getByRole('heading', { name: named })).toBeVisible()
		await switchPage('书库', named)
		await switchPage('画风库', named)
		await callCreator(page, 'styleLibrary.deleteStyle', { styleId: style.id })
		await expect(page.getByRole('heading', { name: empty })).toBeVisible()
		await switchPage('书库', empty)
		await switchPage('画风库', empty)
	})
})

test('C11-13 / B14 / R614–616 · 原图分类、暂停、失败重试、确认、排除条件和手动试画', async () => {
	test.setTimeout(300000)
	await withStyleProvider(async (url, controls) => {
		await withLibrary(async ({ page, shot, root }) => {
			await configureCrew(page, url)
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const tab = (name: string) =>
				page.getByRole('tab', { name, exact: true }).click()
			const read = async () =>
				(await callCreator(page, 'styleLibrary.list', {})).styles[0]
			const originals = async () =>
				(await read()).references.filter((r) => r.origin === 'original')
			const samples = async () =>
				(await read()).references.filter((r) => r.origin === 'sample')
			const file = async (name: string) => ({
				name: name + '.png',
				mimeType: 'image/png',
				buffer: await referencePng(name),
			})
			await page.getByRole('link', { name: '画风库' }).click()
			await expect(page.getByTestId('styles')).toContainText('自由创作')
			await button('新建画风').click()
			const inset = await page.getByRole('dialog').evaluate((dialog) => {
				const viewport = dialog.querySelector('[data-scroll-viewport]')
				const form = viewport?.firstElementChild
				if (!viewport || !form) throw new Error('新建画风缺少滚动内容区')
				const box = viewport.getBoundingClientRect()
				const fields = Array.from(form.children, (el) =>
					el.getBoundingClientRect(),
				)
				return Math.min(
					...fields.flatMap((rect) => [
						rect.left - box.left,
						box.right - rect.right,
						rect.top - box.top,
						box.bottom - rect.bottom,
					]),
				)
			})
			expect(inset).toBeGreaterThanOrEqual(8)
			await page.getByLabel('画风名称').fill('雾港水彩')
			await page.getByLabel('画法', { exact: true }).fill('雨中的浅色水彩')
			await button('创建并添加参考图').click()
			await expect(page.getByTestId('style-detail')).toContainText('雾港水彩')
			await page
				.getByTestId('reference-files')
				.locator('input')
				.setInputFiles([await file('heroine'), await file('hero')])
			await expect.poll(async () => (await originals()).length).toBe(2)
			await expect(button('确认入库')).toBeDisabled()
			await button('参考图 1').click()
			await expectRingInside(button('参考图 1'))
			await button('参考图 2').click()
			await expectRingInside(button('参考图 2'))
			await tab('男性')
			await expect
				.poll(async () => (await originals())[1].tags?.gender)
				.toBe('male')
			await tab('成年')
			await expect
				.poll(async () => (await originals())[1].tags?.age)
				.toBe('adult')
			await tab('黑白')
			await expect.poll(async () => (await originals())[1].color).toBe('mono')
			await tab('彩色')
			await expect.poll(async () => (await originals())[1].color).toBe('color')
			expect((await originals())[0].classificationEdited).toBe(false)
			expect((await originals())[1].classificationEdited).toBe(true)
			await tab('原始参考图')
			await expect
				.poll(async () => (await read()).referenceMode)
				.toBe('originals')
			await expect(button('确认入库')).toBeDisabled()
			await expectFrame(page.getByAltText('参考图 2'), 90, 120)
			await expectFrame(page.getByAltText('参考图预览'), 180, 240)
			await shot('style-detail')
			const technique = page.getByLabel('画法', { exact: true })
			await technique.fill('待分析')
			await technique.clear()
			const supplement = page.getByLabel('补充说明', { exact: true })
			await supplement.fill('保留纸张纹理')
			controls.hold = true
			await button('开始分析').click()
			await expect(button('暂停分析')).toBeEnabled()
			await shot('style-analysis-running')
			await button('暂停分析').click()
			await expect(button('继续分析')).toBeEnabled()
			expect((await read()).steps.classify.state).toBe('pending')
			controls.hold = false
			controls.refuse = true
			await button('继续分析').click()
			await expect(button('重试这一步')).toBeEnabled({ timeout: 40000 })
			expect((await read()).steps.classify.state).toBe('failed')
			await expect(button('确认入库')).toBeDisabled()
			await shot('style-analysis')
			controls.refuse = false
			await button('重试这一步').click()
			await expect
				.poll(
					async () => Object.values((await read()).steps).map((s) => s.state),
					{ timeout: 70000 },
				)
				.toEqual(['done', 'done', 'done'])
			await tab('样本')
			const before = await samples()
			expect(before.length).toBeGreaterThan(1)
			expect(
				before.some(
					(r) => r.sampleSource === 'original' && r.sourceReferenceId,
				),
			).toBe(true)
			await expect(page.getByTestId('style-samples')).toContainText('原图直用')
			await expect(button('样本 1')).toBeInViewport({ ratio: 1 })
			await expect(button('确认入库')).toBeEnabled()
			await shot('style-samples')
			await button('弃用').last().click()
			await expect
				.poll(async () => (await samples()).length)
				.toBe(before.length - 1)
			await expect(technique).not.toHaveValue('')
			await expect(supplement).toHaveValue('保留纸张纹理')
			await expect(page.getByLabel('不要', { exact: true })).toHaveValue(
				/不要厚涂笔触/,
			)
			await page.getByLabel('不要', { exact: true }).fill('不要厚涂笔触')
			await technique.fill('淡蓝线条，柔和的灰绿阴影。')
			await page.getByLabel('排除要求').fill('粗黑轮廓')
			await button('添加要求').click()
			await button('保存描述').click()
			await expect
				.poll(async () => (await read()).negativePrompts)
				.toEqual(['粗黑轮廓'])
			await button('确认入库').click()
			await expect.poll(async () => (await read()).status).toBe('ready')
			expect((await read()).trials).toHaveLength(0)
			const { workId } = await createV8Project(page, root)
			const ready = await read()
			expect(ready.generatedDescription).toContain('不要：不要厚涂笔触')
			await callCreator(page, 'styleLibrary.selectForWork', {
				workId,
				styleId: ready.id,
			})
			const reference = await callCreator(page, 'styleLibrary.workReference', {
				workId,
			})
			expect(reference.negativePrompts).toEqual(['粗黑轮廓'])
			expect(reference.samples.map((s) => s.referenceId)).toEqual(
				(await samples())
					.filter((r) => r.sampleStatus === 'confirmed')
					.map((r) => r.id),
			)

			await page.reload()
			await expect(page.getByTestId('style-detail')).toContainText('已入库')
			await tab('手动试画')
			await tab('场景')
			await button('AI 想一张').click()
			const prompt = page.getByLabel('提示词', { exact: true })
			await expect(prompt).not.toHaveValue('')
			await tab('立绘')
			await page.getByLabel('人物描述', { exact: true }).fill('雨衣少女')
			const upload = page.getByTestId('trial-reference').locator('input')
			const fromImage = button('根据图片写提示词')
			await upload.setInputFiles(await file('rival'))
			await expect(button('AI 想一张')).toHaveCount(0)
			await prompt.fill('未完成的构思')
			controls.hold = true
			await fromImage.click()
			await expect(fromImage).toBeDisabled()
			await button('清除人物参考').click()
			await expect(button('AI 想一张')).toBeVisible()
			await expect(fromImage).toHaveCount(0)
			await upload.setInputFiles(await file('heroine'))
			controls.hold = false
			await expect(fromImage).toBeEnabled()
			await expect(prompt).toHaveValue('未完成的构思')
			await fromImage.click()
			await expect(prompt).not.toHaveValue('未完成的构思')
			await expect(prompt).not.toHaveValue('')
			await expect(prompt).toBeEditable()
			expect((await read()).trials).toHaveLength(0)
			await prompt.fill('少女提灯走来')
			await tab('场景')
			const trial = page.getByTestId('style-trial')
			for (const name of ['参考图', '样本']) {
				await tab(name)
				await expect(trial).not.toBeVisible()
				await tab('手动试画')
				await expect(trial.getByRole('tab', { name: '场景' })).toHaveAttribute(
					'aria-selected',
					'true',
				)
				await expect(prompt).toHaveValue('少女提灯走来')
				await expect(trial.getByLabel('人物描述')).toHaveValue('雨衣少女')
				await expect(trial).toContainText('heroine.png')
			}
			await shot('style-trial-draft')
			await trial.getByRole('tab', { name: '场景' }).press('ArrowLeft')
			await expect(trial.getByRole('tab', { name: '立绘' })).toBeFocused()
			const requests = controls.imageRequests
			await page.getByLabel('排除要求').fill('光晕')
			await button('添加要求').click()
			await expect(trial.getByRole('status')).toContainText('请先保存描述')
			await expect(button('生成试画')).toBeDisabled()
			await expect(fromImage).toBeDisabled()
			await button('保存描述').click()
			await expect(button('生成试画')).toBeEnabled()
			expect((await read()).negativePrompts).toEqual(['粗黑轮廓', '光晕'])
			await technique.fill('淡蓝线条，保留纸张留白。')
			await expect(trial.getByRole('status')).toContainText('请先保存描述')
			await expect(button('生成试画')).toBeDisabled()
			await expect(button('AI 润色')).toBeDisabled()
			await expect(fromImage).toBeDisabled()
			await shot('style-trial-unsaved')
			await button('保存描述').click()
			await expect(button('生成试画')).toBeEnabled()
			expect((await read()).generatedDescription).toContain('保留纸张留白')
			expect(controls.imageRequests).toBe(requests)
			await button('AI 润色').click()
			await expect(prompt).not.toHaveValue('少女提灯走来')
			expect((await read()).trials).toHaveLength(0)
			const accepted = await samples()
			const imagesBefore = controls.imageRequests
			controls.loseImage = true
			const confirm = page.getByRole('dialog')
			// 同一轮事件内改参考图，保证改动先于本地服务的中断回执。
			await button('生成试画').evaluate((trigger: HTMLButtonElement) => {
				trigger.click()
				const clear = document.querySelector<HTMLButtonElement>(
					'[aria-label="清除人物参考"]',
				)
				if (!clear) throw new Error('找不到清除人物参考按钮')
				clear.click()
			})
			await expect(button('AI 想一张')).toBeEnabled()
			await expect(confirm).toHaveCount(0)
			expect(controls.imageRequests).toBe(imagesBefore + 1)
			await upload.setInputFiles(await file('heroine'))
			await button('生成试画').evaluate((trigger: HTMLButtonElement) => {
				trigger.click()
				const field = document.querySelector<HTMLTextAreaElement>(
					'textarea[aria-label="画法"]',
				)
				if (!field) throw new Error('找不到画法输入框')
				field.setRangeText('蓝色', 0, 0)
				field.dispatchEvent(new InputEvent('input', { bubbles: true }))
			})
			await expect(button('保存描述')).toBeEnabled()
			await expect(confirm).toHaveCount(0)
			await expect(button('生成试画')).toBeDisabled()
			await technique.fill('淡蓝线条，保留纸张留白。')
			await button('生成试画').click()
			await expect(confirm).toBeVisible()
			await callCreator(page, 'styleLibrary.setReferenceMode', {
				styleId: ready.id,
				mode: 'samples',
			})
			await expect(confirm).toHaveCount(0)
			await tab('原始参考图')
			await expect(
				page.getByRole('tab', { name: '原始参考图' }),
			).toHaveAttribute('aria-selected', 'true')
			await button('生成试画').click()
			await expect(confirm).toBeVisible()
			expect(controls.imageRequests).toBe(imagesBefore + 1)
			await shot('trial-interrupted')
			await confirm.getByRole('button', { name: '取消' }).click()
			await expect(confirm).toHaveCount(0)
			await expect(button('生成试画')).toBeFocused()
			expect((await read()).trials).toHaveLength(0)
			controls.loseImage = false
			await button('生成试画').click()
			await expect(confirm).toBeVisible()
			expect(controls.imageRequests).toBe(imagesBefore + 1)
			await confirm.getByRole('button', { name: '确认重发' }).click()
			await expect
				.poll(async () => (await read()).trials.length, { timeout: 45000 })
				.toBe(1)
			expect(controls.imageRequests).toBe(imagesBefore + 2)
			expect((await read()).trials[0]).toMatchObject({
				assetType: 'sprite',
				characterDescription: '雨衣少女',
				characterReference: expect.any(String),
			})
			expect(await samples()).toEqual(accepted)
			await expect(button('删除试画')).toBeVisible()
			await expectFrame(page.getByAltText('试画结果'), 180, 240)
			await shot('style-trial')
			await button('试画结果').press('Enter')
			await expect(confirm.getByRole('img', { name: '试画结果' })).toBeVisible()
			await page.keyboard.press('Escape')
			await expect(confirm).toHaveCount(0)
			await expect(button('试画结果')).toBeFocused()
			await button('删除试画').click()
			await expect.poll(async () => (await read()).trials.length).toBe(0)
			const firstDetail = page.url()
			await tab('剧情插画')
			await page.getByRole('link', { name: '画风库' }).click()
			await expect(page.getByTestId('styles')).toContainText('雾港水彩')
			await button('新建画风').click()
			await page.getByLabel('画风名称').fill('青岚原野')
			await button('创建并添加参考图').click()
			await expect(page.getByTestId('style-detail')).toContainText('青岚原野')
			await tab('手动试画')
			await expect(trial.getByRole('tab', { name: '立绘' })).toHaveAttribute(
				'aria-selected',
				'true',
			)
			await expect(prompt).toHaveValue('')
			await expect(trial.getByLabel('人物描述')).toHaveValue('')
			await expect(trial.getByTestId('trial-reference')).toBeVisible()
			await expect(trial).not.toContainText('heroine.png')
			await tab('参考图')
			const scene = await file('meadow')
			await page
				.getByTestId('reference-files')
				.locator('input')
				.setInputFiles({
					...scene,
					buffer: await sharp(scene.buffer).rotate(90).png().toBuffer(),
				})
			await tab('场景')
			await expectFrame(page.getByAltText('参考图预览'), 240, 135)
			await shot('style-scene')
			// 同一路由只换画风 ID，不经画廊卸载详情页。
			await tab('手动试画')
			await prompt.fill('林间薄雾')
			await page.goto(firstDetail)
			await expect(page.getByTestId('style-detail')).toContainText('雾港水彩')
			await tab('手动试画')
			await expect(prompt).toHaveValue('')
			await expect(trial.getByTestId('trial-reference')).toBeVisible()
			await page.getByRole('link', { name: '画风库' }).click()
			const catalog = page.getByTestId('styles')
			for (const name of ['雾港水彩', '青岚原野']) {
				const image = catalog.getByAltText(name)
				await expectFrame(image, 240, 135)
				await expect(image).toHaveCSS('object-position', '50% 50%')
				const bottom = await image.evaluate(
					(el) => el.getBoundingClientRect().bottom,
				)
				const top = await catalog
					.getByRole('heading', { name })
					.evaluate((el) => el.getBoundingClientRect().top)
				expect(top).toBeGreaterThan(bottom)
			}
			await shot('styles')
			const longName = 'WatercolorStudy'.repeat(4)
			await callCreator(page, 'styleLibrary.rename', {
				styleId: ready.id,
				name: longName,
			})
			await catalog.getByRole('heading', { name: longName }).click()
			const heading = page.getByRole('heading', { name: longName })
			await expect(heading).toBeInViewport({ ratio: 1 })
			await expect(button('重命名')).toBeInViewport({ ratio: 1 })
			expect(
				await heading.evaluate((el) => el.scrollWidth <= el.clientWidth),
			).toBe(true)
		})
	})
})
