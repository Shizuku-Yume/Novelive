import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from '../../../packages/ui/src/kit/chat/Markdown'
import { MessageList } from '../../../packages/ui/src/kit/chat/MessageList'

describe.each([true, false])('F10 Markdown streaming=%s', (streaming) => {
	const render = (text: string) =>
		renderToStaticMarkup(createElement(Markdown, { text, streaming }))

	it('链接只保留绝对 HTTP(S)，不把输入的 HTML 或图片变成活动节点', () => {
		const html = render(
			[
				'[海港](https://example.org/quay) [地图](http://example.org/map)',
				'[不完整](https:missing) [含身份](https://reader@example.org/path)',
				'[相对](/reference) [本地](file:///local) [协议相对](//example.org/path)',
				'[脚本](javascript:alert%281%29) [数据](data:text/html,hello)',
				'![旧提灯](https://example.org/lantern.jpg)',
				'<img src="https://example.org/icon.jpg"><iframe src="/page"></iframe>',
				'<script>1 + 1</script>',
				'<a href="https://example.org/raw">原始标签</a>',
			].join('\n\n'),
		)
		expect(html.match(/<a /g)).toHaveLength(2)
		expect(html).toContain('href="https://example.org/quay"')
		expect(html).toContain('href="http://example.org/map"')
		expect(html).toContain('rel="noopener noreferrer"')
		expect(html).toContain('旧提灯')
		expect(html).not.toMatch(
			/<(?:script|img|iframe)\b|href="(?:javascript:|data:|file:|\/)/i,
		)
	})

	it('保留语义层次，代码和表格各用独立横向滚动区', () => {
		const html = render(
			'# 标题\n\n**粗体**和 `短码`\n下一行\n\n1. 首项\n2. 次项\n\n> 引用\n\n|甲|乙|\n|---|---|\n|一|二|\n\n```\n<p>保留</p>\n```',
		)
		expect(html).toContain('<h1')
		expect(html).toContain('<strong>粗体</strong>')
		expect(html).toContain('<code>短码</code>\n下一行')
		expect(html).toContain('<ol')
		expect(html).toContain('<blockquote')
		expect(html).toContain('<table>')
		expect(html).toContain('<pre><code>&lt;p&gt;保留&lt;/p&gt;')
		expect(html.match(/data-direction="horizontal"/g)).toHaveLength(2)
	})
})

it('F10 只排版对话正文，不解析系统、工具和决定插槽', () => {
	const html = renderToStaticMarkup(
		createElement(MessageList, {
			messages: [
				{ id: '1', sender: 'assistant', text: '**回答**' },
				{ id: '2', sender: 'user', text: '**提问**' },
				{ id: '3', sender: 'system', text: '**系统**' },
				{ id: '4', sender: 'system', kind: 'tool', text: '**工具**' },
				{
					id: '5',
					sender: 'system',
					slot: createElement('div', null, '**决定**'),
				},
			],
		}),
	)
	expect(html.match(/<strong>/g)).toHaveLength(2)
	for (const label of ['系统', '工具', '决定'])
		expect(html).toContain(`**${label}**`)
})
