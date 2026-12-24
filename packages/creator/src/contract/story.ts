import {
	arr,
	bool,
	int,
	lit,
	map,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
	union,
	unknown,
} from '@earendil-works/pi-schema'
import { entityId, workId } from '@novelive/format/model'
import { releasedVersion } from '@novelive/format/package'
import { nonEmptyId } from './refs'

const sceneId = str({ pattern: '^[0-9a-f]{8}$' })
const lineId = str({ pattern: '^[0-9a-f]{4}$' })
const text = str({ minLength: 1 })
const count = int({ minimum: 0 })

/** 玩家在故事里是谁：原作人物，或自己写的一个。 */
export const storyRole = obj({
	characterId: opt(entityId),
	name: str({ minLength: 1, maxLength: 40 }),
	about: opt(str({ maxLength: 600 })),
})
export type StoryRole = Static<typeof storyRole>

/** 从原作的哪一句岔开；没有 `lineId` 时整场都没播。 */
const storyAnchor = obj({
	chapterId: entityId,
	sceneId,
	lineId: opt(lineId),
})
export type StoryAnchor = Static<typeof storyAnchor>

const storyScene = obj({
	sceneId,
	title: str(),
	/** 有台词的人物和句数，用来给每个角色挑开局。 */
	cast: map(count),
	background: opt(str()),
	sprites: arr(str()),
	/** 一句“眼下的麻烦”，和 1–5 的张力。 */
	hook: opt(str()),
	heat: opt(int({ minimum: 1, maximum: 5 })),
})

const storyAsset = obj({
	id: text,
	kind: oneOf(['character', 'expression', 'location', 'variant', 'cg']),
	path: text,
	stature: opt(num({ minimum: 0 })),
})

const storyWorld = obj({
	title: str(),
	roles: arr(
		obj({
			characterId: entityId,
			name: str(),
			identity: opt(str()),
			lineCount: count,
		}),
	),
	chapters: arr(
		obj({ chapterId: entityId, title: str(), scenes: arr(storyScene) }),
	),
	places: arr(obj({ name: str(), about: str() })),
	assets: arr(storyAsset),
})
export type StoryWorld = Static<typeof storyWorld>

/** 模型写出的一行，解析后逐条推给界面。 */
export const storyStep = union([
	obj({
		type: lit('say'),
		characterId: opt(str()),
		name: opt(str()),
		text,
	}),
	/** 空的是走到了没有背景图的地方。 */
	obj({ type: lit('bg'), assetId: nullable(text) }),
	obj({ type: lit('cg'), assetId: nullable(text) }),
	obj({ type: lit('show'), characterId: text }),
	obj({ type: lit('hide'), characterId: text }),
	obj({ type: lit('face'), characterId: text, face: text }),
	obj({
		type: lit('act'),
		characterId: text,
		motion: oneOf(['shake', 'jump', 'nod']),
	}),
	obj({ type: lit('present'), characterIds: arr(str()) }),
	obj({ type: lit('where'), text }),
	obj({ type: lit('fact'), text }),
	obj({
		type: lit('attitude'),
		characterId: text,
		change: int({ minimum: -3, maximum: 3 }),
		relation: str(),
		view: text,
	}),
	obj({ type: lit('gain'), name: text, note: str() }),
	obj({ type: lit('lose'), name: text }),
	obj({ type: lit('self'), text }),
	obj({ type: lit('goal'), text }),
	obj({ type: lit('ending'), text }),
	obj({ type: lit('choices'), choices: arr(text, { maxItems: 4 }) }),
])
export type StoryStep = Static<typeof storyStep>

/** 岔开以来的一句：我说的，或别人演的；没有名字的是旁白。 */
const storyBeat = obj({
	me: opt(lit(true)),
	name: opt(text),
	text,
})
export type StoryBeat = Static<typeof storyBeat>

/** 眼下台上的样子和记下来的事。 */
const storyNow = obj({
	/** 时间 · 地点。 */
	where: opt(text),
	/** 我现在的伤、处境或新本事。 */
	self: opt(text),
	cast: arr(obj({ id: text, name: text })),
	background: opt(text),
	facts: arr(text),
	items: arr(text),
	people: arr(obj({ name: text, relation: str(), view: text })),
	/** 名牌上最后用的称呼：台词只带最近的，名字不能跟着忘。 */
	called: arr(text),
})
export type StoryNow = Static<typeof storyNow>

const runHead = {
	runId: str({ pattern: '^[0-9a-f-]{36}$' }),
	role: storyRole,
	title: str(),
	last: str(),
	diverged: bool(),
	updatedAt: count,
}
export const storyRun = obj({
	...runHead,
	/** 界面自己的回放记录，后端只负责存取。 */
	state: unknown(),
})
export type StoryRun = Static<typeof storyRun>
const runHeadSchema = obj(runHead)
export type StoryRunHead = Static<typeof runHeadSchema>

/** 哪一部作品；带 `version` 的是导入的作品包，不带的是自己的工程。 */
const storyWork = { workId, version: opt(releasedVersion) }

export const storyCommands = {
	'story.world': { input: obj(storyWork), output: storyWorld },
	'story.hooks': {
		input: obj(storyWork),
		output: obj({
			hooks: arr(
				obj({
					sceneId,
					hook: str(),
					heat: int({ minimum: 1, maximum: 5 }),
				}),
			),
		}),
	},
	/** 把一场戏的旁白换成玩家的第一人称；逐行经 `story.view` 事件推出。 */
	'story.view': {
		input: obj({
			...storyWork,
			streamId: nonEmptyId,
			role: storyRole,
			chapterId: entityId,
			sceneId,
		}),
		output: obj({ lines: map(str()) }),
	},
	/** 岔开后的一轮：逐行经 `story.step` 事件推出，返回即本轮写完。 */
	'story.turn': {
		input: obj({
			...storyWork,
			streamId: nonEmptyId,
			role: storyRole,
			anchor: storyAnchor,
			chapterId: entityId,
			beats: arr(storyBeat),
			now: storyNow,
			/** 翻到这一章：跳过中间的时间，从它的开场写起。 */
			opening: opt(text),
		}),
		output: obj({ steps: count }),
	},
	/** 把眼下这一幕画成插图，或补画一个地方、一个人，留在这部作品的故事里。 */
	'story.paint': {
		input: obj({
			...storyWork,
			role: storyRole,
			beats: arr(storyBeat),
			now: storyNow,
			/** 不画这一幕，改画眼前这个地方当背景，或给还没有立绘的人画一张。 */
			target: opt(
				union([
					obj({ kind: lit('place') }),
					obj({
						kind: lit('person'),
						name: text,
						characterId: opt(entityId),
					}),
					/** 补画的人换一副表情，照他的立绘只改眉眼口。 */
					obj({ kind: lit('face'), characterId: entityId, face: text }),
				]),
			),
			/** 台上每个人正穿着的立绘。 */
			looks: arr(text),
		}),
		output: storyAsset,
	},
	'story.runs': {
		input: obj(storyWork),
		output: obj({ runs: arr(runHeadSchema) }),
	},
	'story.load': {
		input: obj({ ...storyWork, runId: runHead.runId }),
		output: storyRun,
	},
	'story.save': {
		input: obj({ ...storyWork, run: storyRun }),
		output: obj({}),
	},
	'story.remove': {
		input: obj({ ...storyWork, runId: runHead.runId }),
		output: obj({}),
	},
}

export const storyEventSchemas = {
	'story.step': obj({
		type: lit('story.step'),
		payload: obj({ streamId: nonEmptyId, step: storyStep }),
	}),
	'story.view': obj({
		type: lit('story.view'),
		payload: obj({ streamId: nonEmptyId, lineId: str(), text }),
	}),
} as const satisfies Record<string, Schema>
