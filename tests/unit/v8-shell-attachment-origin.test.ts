import { expect, test, vi } from 'vitest'
import { attachToOrigin } from '../../packages/ui/src/shell/attachment-origin'

test('B08：选择文件后切换作品，读取结果只交给原作品及对象', async () => {
	const origin = { workId: 'work-a', objectId: 'scene-a' }
	const file = new File(['image'], 'image.png')
	const pick = Promise.withResolvers<File[]>()
	const commit = vi.fn(async () => {})
	const pending = attachToOrigin(origin, () => pick.promise, commit)
	origin.workId = 'work-b'
	origin.objectId = 'scene-b'
	pick.resolve([file])
	await pending
	expect(commit).toHaveBeenCalledExactlyOnceWith(
		{ workId: 'work-a', objectId: 'scene-a' },
		[file],
	)
})
