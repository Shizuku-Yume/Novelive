import type { CommandInput } from '../../contract'
import { adoptSelectedArt, previewSelectedArt } from '../../domain/direction'
import type { DomainProject } from '../../domain/project'
import { invalid } from '../../domain/rework'
import { withDirectionArt } from './direction-art'
import type { CrewHandlerContext } from './types'

export function previewDirectionArt(
	ctx: CrewHandlerContext,
	project: DomainProject,
	input: CommandInput<'direction.preview'>,
) {
	if (!input.art) invalid('请先选择要预览的补图提案。')
	return withDirectionArt(ctx, project, { ...input, ...input.art }, (saved) =>
		previewSelectedArt(project, input, saved),
	)
}

export function adoptDirectionArt(
	ctx: CrewHandlerContext,
	project: DomainProject,
	input: CommandInput<'direction.adoptArt'>,
	signal: AbortSignal,
) {
	return withDirectionArt(ctx, project, input, (saved, finish) =>
		adoptSelectedArt(project, input, saved, finish, signal),
	)
}
