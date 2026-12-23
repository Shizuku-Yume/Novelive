import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { expect, it } from 'vitest'
import {
	forSessionModel,
	replyCitations,
} from '../../../packages/creator/src/agent-runtime/session'

const ask = () =>
	forSessionModel(
		{ role: 'user', content: '第五章讲了什么？', timestamp: 0 },
		{ text: '' },
	)
const read = (texts: readonly string[]) =>
	({
		role: 'toolResult',
		toolName: 'source_read',
		details: {
			title: '第五章',
			paragraphs: texts.map((text, i) => ({ text, citation: { from: i } })),
		},
	}) as unknown as AgentMessage
const answer = (text: string) =>
	({ role: 'assistant', content: [{ type: 'text', text }] }) as AgentMessage
const cited = (...messages: AgentMessage[]) =>
	replyCitations(messages)?.map((c) => c.excerpt)

it('通读一章只附回答引到的句子，只查几段时全附', () => {
	const chapter = [
		'第五章',
		...Array.from({ length: 900 }, (_, i) => `这是第${i}段普通的叙述文字。`),
		'「我们，还不能相见。」',
		'昴闭上眼睛，纵身跃下漆黑的悬崖。',
	]
	expect(
		cited(
			ask(),
			read(chapter),
			answer('第五章里他听见“我们还不能相见”，然后跳了下去。'),
		),
	).toEqual(['「我们，还不能相见。」'])
	expect(cited(ask(), read(chapter), answer('他跳了下去。'))).toEqual([])
	// 先搜到再细读同一段，只挂一次。
	const one = read(chapter.slice(-1))
	expect(cited(ask(), one, one, answer('他跳了。'))).toEqual(chapter.slice(-1))
	expect(cited(ask(), read(chapter.slice(-2)), answer('他跳了。'))).toEqual(
		chapter.slice(-2),
	)
})
