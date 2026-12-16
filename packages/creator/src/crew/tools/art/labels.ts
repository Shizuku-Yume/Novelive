import type { ProjectScope } from '@novelive/format/model'
import type { AssetKind, AssetStatus } from '../../../domain/project'

export const ASSET_KIND_LABELS: Record<AssetKind, string> = {
	character: '角色立绘基准',
	expression: '角色表情差分',
	location: '场景背景基准',
	variant: '场景时段/状态差分',
	cg: '事件 CG',
	style: '画风参考',
	illustration: '原作插图',
}

export const ASSET_STATUS_LABELS: Record<AssetStatus, string> = {
	drawn: '已采用可用',
	pending: '待绘制',
	placeholder: '占位图',
	stale: '已过期需重绘',
	needs_attention: '需要处理',
}

export const SCOPE_LEVEL_LABELS: Record<ProjectScope['level'], string> = {
	series: '系列',
	volume: '本卷',
	work: '本作品',
}

export const CHECK_LABELS = {
	identity: '角色辨识度',
	anchors: '外观锚点一致',
	description: '画面描述契合',
	style: '画风细项一致',
	artifacts: '无崩坏瑕疵',
} as const
