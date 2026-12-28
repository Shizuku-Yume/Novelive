import {
	arr,
	bool,
	map,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { ambientSounds } from '@novelive/format/script'
import { continuitySchema } from './continuity'
import { localEditSchema } from './local-edit'
import { performanceSchema } from './performances'
import { decisionsSchema, offscreenSchema } from './visible'
import { voiceSourcesSchema } from './wide-speech'

const directiveItemSchema = obj({
	atLineId: str({
		description: '本场从哪句开始生效，填句末四位编号（不带 #）；开场填 ""。',
	}),
	op: oneOf([
		'bg',
		'show',
		'hide',
		'face',
		'costume',
		'cg',
		'shadow',
		'filter',
	] as const),
	value: opt(
		num({
			minimum: 0,
			description: '仅 filter 填亮度。1 恢复原色，0 黑场；不填素材。',
		}),
	),
	mode: opt(
		oneOf(['on', 'off'] as const, {
			description:
				'仅 shadow 必填：target 填已登场的角色编号，on 暂时遮住面容，off 恢复原色。不填素材。',
		}),
	),
	asset: opt(
		str({
			description:
				'bg、show、face、cg 填素材编号，退出 CG 填 none；costume 填角色/造型。',
		}),
	),
	slot: opt(oneOf(['left', 'center', 'right'] as const)),
	target: opt(str({ description: 'hide、shadow 填角色编号。' })),
})

const plannedAssetItemSchema = obj({
	continuity: opt(continuitySchema),
	outfits: opt(
		map(str({ minLength: 1 }), {
			description:
				'事件插画里与舞台不同的衣着，按角色编号填造型编号。仅用于事件的造型写在这里，不登记立绘。',
		}),
	),
	characterId: opt(str({ minLength: 1 })),
	locationId: opt(str({ minLength: 1 })),
	characters: opt(
		arr(str({ minLength: 1 }), {
			description:
				'CG 建议列全画中角色编号（只露手也算）；无人填 []，缺省不能证明人物在场。',
		}),
	),
	id: str({
		minLength: 1,
		description:
			'背景基准和变体都用两段式小写编号「地点/变体」（如 hall/day），不能只写地点。立绘用角色/造型/表情，插画用 cg-名称。沿用设定编号，使用小写英文、数字、下划线和连字符。',
	}),
	kind: oneOf(
		['character', 'expression', 'location', 'variant', 'cg'] as const,
		{
			description:
				'character 造型基准（以 neutral 结尾）；expression 同造型差分；location 地点；variant 地点变体；cg 事件插画。',
		},
	),
	name: str({
		minLength: 1,
		description: '给创作者看的中文短名。',
	}),
	description: str({ minLength: 1 }),
	reason: opt(str()),
	base: opt(str({ minLength: 1 })),
	pose: opt(
		bool({
			description:
				'仅主要角色的关键动作差分填 true，kind 用 expression。全作每人至多两张额外姿势，不是配额。base 选同造型原站姿或表情，description 写清手、道具和视线；用 face 切入，动作结束再切回。',
		}),
	),
	localEdit: opt(localEditSchema),
})

const sceneSchema = obj({
	sceneId: str({ minLength: 1 }),
	directives: arr(directiveItemSchema),
	decisions: opt(decisionsSchema),
	aftermath: opt(
		arr(
			obj({
				lineId: str({
					minLength: 1,
					description: '本场首次切入该事件的正文句编号。',
				}),
				asset: opt(
					str({
						minLength: 1,
						description: '同句多个关键姿势时才需指定素材编号。',
					}),
				),
				mode: oneOf(['return', 'event', 'transition', 'end'] as const, {
					description: '撤下后切回舞台、直接接下一事件、转场，或保持到章末。',
				}),
				unchanged: opt(
					bool({ description: '切回时没有失效画面或退场人物才填 true。' }),
				),
				retired: opt(
					arr(str({ minLength: 1 }), {
						description:
							'结果已改变，不能再露出的旧图编号，包括被插画盖住的立绘。',
					}),
				),
				absent: opt(
					arr(str({ minLength: 1 }), { description: '已经退场的角色编号。' }),
				),
				resumeLineId: opt(
					str({
						minLength: 1,
						description: '仅切回的下一句明确回场或闪回时，填该句编号。',
					}),
				),
			}),
			{
				description:
					'每次切入事件 CG 或关键姿势交一项。除章末外，列出失效图或退场者；都没有填 unchanged。切回点由实际指令确定。',
			},
		),
	),
	offscreen: opt(offscreenSchema),
	voiceSources: opt(voiceSourcesSchema),
	sound: opt(
		oneOf([...ambientSounds, 'none'] as const, {
			description:
				'本场开头的环境声：雨、风、人群、炉火、夜虫，或 none 停止。省略则不改。',
		}),
	),
	music: opt(
		str({
			minLength: 1,
			description:
				'只填本作配乐清单里的曲目编号，或 none 停止。没有清单不选曲，省略则不改。',
		}),
	),
	performances: opt(
		arr(performanceSchema, {
			maxItems: 16,
			description: '仅在要求编排动作时填写。静止就省略，不为动作登记新图。',
		}),
	),
	replaceScene: opt(
		bool({
			description:
				'整场重排填 true，重写含遮脸、亮度在内的画面调度，空指令即清空；默认追加。只改声音用空指令，不替换。',
		}),
	),
	newAssets: opt(
		arr(plannedAssetItemSchema, {
			description:
				'这一场第一次用到、要新画的素材；后面各场直接用。重排时若要修改本场待绘图的现场状态，按原编号重交该条，省略 continuity 表示清除。',
		}),
	),
	merges: opt(map(str({ minLength: 1 }))),
})

export const artDirectSchema = obj({
	chapterId: str({ minLength: 1 }),
	summary: str({
		minLength: 1,
		description: '给创作者的一两句话，说明本次演出的重点和安排理由。',
	}),
	scenes: arr(sceneSchema, {
		minItems: 1,
		description: '按剧情顺序列出本次要交的场次，sceneId 用剧本场景编号。',
	}),
})

export type DirectSceneInput = Static<typeof sceneSchema>
