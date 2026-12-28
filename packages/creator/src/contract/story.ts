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
			aliases: opt(arr(text)),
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

/** 只认本人在一句话中明确报出的姓名，不从称呼、猜测、转述或身份资料推断。 */
export function introducedName(
	text: string,
	name: string,
	aliases: readonly string[] = [],
) {
	const own = text.replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu, '…')
	for (const match of own.matchAll(
		/(?:^|[。！!?？；;，,]\s*)(?:我(?:就)?是|我名?叫|我的名字是|叫我|my name is |call me |i am |i['’]m )[\s…—·:：]*/giu,
	)) {
		const rest = own.slice(match.index + match[0].length)
		for (const candidate of [name, ...aliases]) {
			if (!candidate || !rest.startsWith(candidate)) continue
			if (/^\s*(?:$|[。！!；;，,、.…—])/.test(rest.slice(candidate.length)))
				return candidate
		}
	}
}

/** 一条线内的事件编号永不复用。me 指玩家；传闻的来源和被推翻的消息不是一回事。 */
export const storyEventKinds = [
	'witness',
	'rumor',
	'denial',
	'inference',
	'plan',
	'promise',
	'kept',
	'missed',
	'refused',
	'resolved',
	'time',
	'transfer',
] as const
const eventChange = {
	id: text,
	kind: oneOf(storyEventKinds),
	actor: text,
	witnesses: arr(text),
	text,
	source: opt(text),
	replaces: opt(text),
}
const occurrence = obj({
	...eventChange,
	private: opt(lit(true)),
	kind: oneOf([
		...storyEventKinds,
		'gain',
		'lose',
		'goal',
		'self',
		'attitude',
		'where',
		'chapter',
		'ending',
	]),
	beat: count,
	chapterId: entityId,
})
export type StoryOccurrence = Static<typeof occurrence>

/** 改约只撤下同一人指明的旧约，新约本身仍待履行。 */
export function replacesCommitment(
	prior: StoryOccurrence,
	next: Pick<StoryOccurrence, 'actor' | 'kind' | 'replaces'>,
) {
	return (
		next.replaces === prior.id &&
		next.actor === prior.actor &&
		(prior.kind === 'promise' || prior.kind === 'plan') &&
		((prior.kind === 'promise' && next.kind === 'promise') ||
			['kept', 'missed', 'refused'].includes(next.kind))
	)
}

/** 传入这条线、这组听众能见到的事件，不把场外结果带进共同记忆。 */
export function openCommitments(events: readonly StoryOccurrence[]) {
	const open = new Map<string, StoryOccurrence>()
	for (const event of events) {
		const prior = event.replaces && open.get(event.replaces)
		if (prior && replacesCommitment(prior, event)) open.delete(prior.id)
		if (event.kind === 'promise' || event.kind === 'plan')
			open.set(event.id, event)
	}
	return open
}

/** 模型写出的一行，解析后逐条推给界面。 */
export const storyStep = union([
	obj({ type: lit('event'), ...eventChange }),
	obj({
		type: lit('say'),
		characterId: opt(str()),
		name: opt(str()),
		audience: opt(arr(text)),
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
	private: opt(lit(true)),
	characterId: opt(text),
	audience: opt(arr(text)),
	me: opt(lit(true)),
	name: opt(text),
	text,
})
export type StoryBeat = Static<typeof storyBeat>

/** 眼下台上的样子和记下来的事。 */
const storyNow = obj({
	goal: opt(text),
	events: opt(arr(occurrence)),
	/** 时间 · 地点。 */
	where: opt(text),
	/** 我现在的伤、处境或新本事。 */
	self: opt(text),
	cast: arr(obj({ id: text, name: text })),
	background: opt(text),
	facts: arr(text),
	items: arr(text),
	people: arr(obj({ id: opt(text), name: text, relation: str(), view: text })),
	/** 称呼附带当时的听众，不因省略早期台词而遗忘或向新来者公开。 */
	called: arr(
		obj({ id: text, name: text, audience: arr(text), private: opt(lit(true)) }),
	),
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
const runHeadSchema = obj({
	...runHead,
	/** 从父线保留的句数，和离开原作的位置无关。 */
	from: opt(obj({ runId: runHead.runId, beats: count })),
	finished: opt(lit(true)),
})
export type StoryRunHead = Static<typeof runHeadSchema>

/** 走法预览只取公开的句子；岔开后优先显示玩家的发言。 */
export function storyRunPreview(
	beats: readonly (StoryBeat & { inner?: true })[],
	diverged: boolean,
) {
	let last = ''
	for (let i = beats.length - 1; i >= 0; i--) {
		const beat = beats[i]
		if (beat.private || beat.inner) continue
		if (!diverged || beat.me) return beat.text.slice(0, 80)
		last ||= beat.text
	}
	return last.slice(0, 80)
}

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
			action: opt(obj({ input: str(), recipient: opt(text) })),
			prefix: opt(arr(storyBeat)),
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
