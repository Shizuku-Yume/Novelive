import { defineConfig } from '@playwright/test'

/**
 * v8 重建截图与行为断言专用配置：单 worker 串行（Electron 单实例、截图按
 * 1280/1440/1920 × 亮暗矩阵稳定产出），不重试以保证失败立即 surfaced。
 * 逐轮唯一的 outputDir：Playwright 开跑前会清空 outputDir，固定路径下
 * 并发跑两轮会互相删掉对方进行中的产物目录。
 */
export default defineConfig({
	globalSetup: './tests/headless-display.ts',
	testDir: './tests/e2e-v8',
	outputDir: `/tmp/v8-playwright/results-${process.pid}-${Date.now()}`,
	workers: 1,
	retries: 0,
	reporter: 'list',
	timeout: 180_000,
	expect: { timeout: 20_000 },
	use: { screenshot: 'only-on-failure', trace: 'off', video: 'off' },
})
