import { expect, it } from 'vitest'
import { chatLinkHref } from '../../../apps/desktop/src/chat-link'
import { display, displayReply } from '../../../packages/ui/src/format/display'

it('F10：只对会话正文允许 Markdown 链接、代码和英文缩写，不放宽工具摘要', () => {
	for (const body of [
		'[港口](https://example.org/maps/old_quay)',
		'[1](https://example.org)',
		'查看 `shore.name`',
	]) {
		expect(displayReply(body)).toBe(body)
		expect(display(body, '查看了资料')).toBe('查看了资料')
	}
	const reason = '图片服务未接受这张图，请检查图像内容和格式（HTTP 400）。'
	expect(display(reason, '需要处理')).toBe(reason)
	for (const data of [
		'{"key":"value"}',
		'[{"key":"value"}]',
		'[true,false]',
		'同步失败：network_error',
		'INVALID_CONFIG',
		'ch0001',
		'alice/casual/neutral',
		'00000000-0000-0000-0000-000000000000',
	]) {
		expect(displayReply(data)).toBe('')
		expect(display(data)).toBe('')
	}
})

it('F10：桌面接线只接收无身份信息、可解析的绝对 HTTP(S) 字符串', () => {
	expect(chatLinkHref('https://Example.org')).toBe('https://example.org/')
	expect(chatLinkHref('http://example.org/map?q=1#top')).toBe(
		'http://example.org/map?q=1#top',
	)
	for (const value of [
		undefined,
		{},
		'//example.org',
		'/local',
		'http:missing',
		'https://',
		'file:///local',
		'data:text/plain,hello',
		'javascript:void(0)',
		'https://name@example.org/',
	])
		expect(chatLinkHref(value)).toBeUndefined()
})
