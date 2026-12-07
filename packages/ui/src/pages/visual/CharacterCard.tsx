import { History, Images } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '../../components/Button'
import { EmptyState } from '../../components/Page'
import { useCachedQuery } from '../../hooks/useCachedQuery'
import { scoped } from '../../i18n'
import type { Bible } from '../bible/bibleHelpers'
import { useWorkProduction } from '../work/WorkProduction'
import { CardHeader } from './CardHeader'
import { CharacterAppearance, CharacterFigure } from './CharacterAppearance'
import styles from './CharacterCard.module.css'
import { CharacterReferences } from './CharacterReferences'
import { CostumeSection } from './CostumeSection'
import { visualCardName } from './FinalizeAllButton'
import type { CardProps } from './types'
import { useSelectedCard } from './useVisualWorkbench'
import { VersionHistoryDrawer } from './VersionHistoryDrawer'

const t = scoped('visual')

/**
 * 角色卡（视觉设定工作台中区，CardProps 契约）：
 * 参考图（全身/脸部槽位 + 换一张/删除/上传）、外形卡（失焦自动保存、
 * 来源标记）、人物标签（性别/年龄段）、各套造型的候选（在这张基础上
 * 改 + 版本历史）、画风未定稿时的造型区空态。
 *
 * 数据两张来源：工作台快照（候选版本、定稿状态、放行门——props 的
 * visual）与设定集（角色条目：references/appearance/figure——bible.get
 * 经 useCachedQuery，bible.changed 事件重验）。bible.patch 的写入
 * （外形/人物标签）与 production.*Reference 命令的写入（参考图）都会
 * 触发 bible.changed / production.snapshot，缓存按事件失效——乐观锁
 * 版本从 bible.get 的 revision 取。
 *
 * 定稿后整卡只读：输入 readOnly、换一张/重画/上传隐藏（结构变化，
 * 研究 §一「定稿是结构上的变化」）。
 */
export function CharacterCard({ workId, visual, card }: CardProps) {
	const { project } = useWorkProduction()
	const volumeId = project?.volumeId
	const [historyOpen, setHistoryOpen] = useState(false)
	const [historyGroup, setHistoryGroup] = useState<string | null>(null)

	// 设定集条目：外观/人物标签/参考的持久真相。bible.changed 事件触发
	// 重验（useCachedQuery 的 mutate 经事件订阅——工作台与设定集页同一
	// 订阅语义：bible.patch 与 reference 命令的写都会发这个事件）。
	const queryKey = volumeId ? `bible:${workId}:${volumeId}` : null
	const { data: bible, mutate } = useCachedQuery<Bible>(queryKey, () => {
		if (!volumeId) throw new Error('missing volumeId')
		return window.novelive.call('bible.get', { workId, volumeId }).promise
	})
	useEffect(() => {
		if (!workId) return
		return window.novelive.on('event', (envelope) => {
			if (envelope.scope !== 'work' || envelope.scopeId !== workId) return
			if (envelope.event.type === 'bible.changed') void mutate()
		})
	}, [workId, mutate])

	const character = bible?.characters.find((entry) => entry.id === card.cardId)
	const groups = visual.groups.filter((group) => group.cardId === card.cardId)
	const group =
		(historyGroup !== null &&
			groups.find((entry) => entry.costumeId === historyGroup)) ||
		groups[0]

	// reference 命令（换/删/传）写设定集后触发 bible.changed——上面的
	// 事件订阅已经重验；这里在命令返回时立即重验一次，界面不等事件
	// 往返（事件随后到达时重验幂等，同一份数据不会再闪）。
	function applyReferences() {
		void mutate()
	}

	const final = card.status === 'final'
	const styleFinal = visual.gates.styleFinal
	const name = character?.name ?? visualCardName(visual, card)

	// 人物标签/外形卡的插图来源判定：这个角色有插图裁出的人物参考时，
	// 视觉字段以插图为准（03 实体卡写作契约：看得见的细节以插图为准）。
	// 判定经裁图索引的结构化数据——references 的 path 已投影成内容寻址
	// 缓存副本路径，工程内前缀匹配永久失效；裁图的 cachePath 与 references
	// 同一投影语义（同一工程内文件投影出同一哈希路径），字符串相等即同源。
	// 与换一张 Modal 共用同一缓存键，两处挂载只查一次。
	const { data: cropsData } = useCachedQuery(
		`visual-crops:${workId}`,
		() =>
			window.novelive.call('production.listCharacterCrops', { workId }).promise,
	)
	const cropPaths = new Set(
		(cropsData?.crops ?? [])
			.filter((crop) => crop.characterId === card.cardId)
			.map((crop) => crop.cachePath),
	)
	const hasIllustrationReference = (character?.references ?? []).some(
		(reference) => cropPaths.has(reference.path),
	)

	const { select } = useSelectedCard(visual.cards)

	return (
		<div className={styles.card} data-testid="character-card">
			<CardHeader
				workId={workId}
				visual={visual}
				card={card}
				title={name}
				extraItems={
					groups.length > 0
						? [
								{
									label: t('版本历史'),
									icon: History,
									testId: 'character-version-history',
									onSelect: () => {
										setHistoryGroup(groups[0]?.costumeId ?? null)
										setHistoryOpen(true)
									},
								},
							]
						: undefined
				}
			/>

			{character ? (
				<>
					<CharacterReferences
						workId={workId}
						card={card}
						characterName={name}
						references={character.references ?? []}
						readonly={final}
						onReferences={applyReferences}
					/>
					{bible && volumeId ? (
						<>
							<CharacterAppearance
								workId={workId}
								volumeId={volumeId}
								revision={bible.revision}
								character={character}
								readonly={final}
								hasIllustrationReference={hasIllustrationReference}
								onSaved={() => void mutate()}
								onStale={() => void mutate()}
							/>
							<CharacterFigure
								workId={workId}
								volumeId={volumeId}
								revision={bible.revision}
								character={character}
								readonly={final}
								onSaved={() => void mutate()}
								onStale={() => void mutate()}
							/>
						</>
					) : null}
				</>
			) : null}

			{styleFinal ? (
				groups.length > 0 ? (
					<section className={styles.section} aria-label={t('造型')}>
						{groups.map((entry) => (
							<CostumeSection
								key={entry.costumeId}
								workId={workId}
								group={entry}
								readonly={final}
							/>
						))}
					</section>
				) : null
			) : (
				<section
					className={styles.section}
					aria-label={t('造型')}
					data-testid="character-style-not-final"
				>
					<EmptyState
						icon={Images}
						text={t('画风定稿后开始画造型候选')}
						actions={
							<Button
								variant="secondary"
								data-testid="character-go-finalize-style"
								onClick={() => select('style')}
							>
								{t('去定稿画风')}
							</Button>
						}
					/>
				</section>
			)}

			<VersionHistoryDrawer
				workId={workId}
				group={historyOpen ? (group ?? null) : null}
				open={historyOpen}
				onClose={() => setHistoryOpen(false)}
			/>
		</div>
	)
}
