import { persistUiCard, type UiCard } from '../../../agent-runtime'
import type { DomainProject } from '../../../domain/project'

export function writePainterCard(
	project: DomainProject,
	painterSessionId: string,
	card: UiCard,
	assetId: string,
	assetLabel: string,
): void {
	persistUiCard(project, painterSessionId, card, {
		actor: 'painter',
		focus: { kind: 'asset', id: assetId, label: assetLabel },
	})
}

export function writeSupervisorCard(
	project: DomainProject,
	supervisorSessionId: string,
	card: UiCard,
	assetId: string,
	assetLabel: string,
): void {
	persistUiCard(project, supervisorSessionId, card, {
		actor: 'art_supervisor',
		focus: { kind: 'asset', id: assetId, label: assetLabel },
	})
}
