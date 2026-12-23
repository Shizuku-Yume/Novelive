import type { CommandOutput } from '@novelive/creator/contract'
import { Download, FolderOpen, Users } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useJob } from '../../hooks/useJob'
import {
	Button,
	Card,
	EmptyState,
	KvRow,
	ScrollArea,
	Skeleton,
	Tile,
	TileGrid,
} from '../../kit'
import s from './Share.module.css'

type World = CommandOutput<'tavern.characters'>
type Result = CommandOutput<'tavern.export'> & { directory: string }

/** 把角色导出成酒馆能直接导入的角色卡，设定集导出成世界书。 */
export function Tavern({ workId }: { workId: string }) {
	const { t, i18n } = useTranslation('share')
	const { run, busy } = useJob()
	const [world, show] = useState<World>()
	const [picked, pick] = useState<ReadonlySet<string>>(new Set())
	const [result, finish] = useState<Result>()
	useEffect(() => {
		let live = true
		void run(async () => {
			const value = await window.novelive.call('tavern.characters', { workId })
				.promise
			if (!live) return
			show(value)
			pick(
				new Set(
					value.characters
						.filter((c) => c.major && c.cachePath)
						.map((c) => c.characterId),
				),
			)
		})
		return () => {
			live = false
		}
	}, [workId, run])
	const toggle = (id: string) => {
		const next = new Set(picked)
		if (!next.delete(id)) next.add(id)
		pick(next)
	}
	const write = () =>
		void run(async () => {
			const directory = await window.novelive.pickFolder()
			if (!directory) return
			finish({
				directory,
				...(await window.novelive.call('tavern.export', {
					workId,
					directory,
					characterIds: [...picked],
				}).promise),
			})
		})
	const reveal = window.novelive.host.revealPath
	return (
		<div className={s.split} data-testid="tavern">
			<ScrollArea>
				{!world ? (
					<Skeleton />
				) : !world.characters.length ? (
					<EmptyState
						placement="page"
						icon={Users}
						text={t('设定集里还没有角色。')}
					/>
				) : (
					<div className={s.package}>
						<TileGrid className={s.people} cell="portrait" gap="lg">
							{world.characters.map((c) => (
								<Tile
									key={c.characterId}
									variant="portrait"
									src={c.cachePath && window.novelive.resourceUrl(c.cachePath)}
									alt={c.name}
									selected={picked.has(c.characterId)}
									onClick={() => toggle(c.characterId)}
									caption={
										<>
											<strong>{c.name}</strong>
											<br />
											{c.lineCount
												? t('{{n}} 句台词', {
														n: c.lineCount.toLocaleString(i18n.language),
													})
												: t('还没有台词')}
										</>
									}
								/>
							))}
						</TileGrid>
					</div>
				)}
			</ScrollArea>
			<ScrollArea>
				<Card className={s.stack}>
					{result ? (
						<>
							<h2>{t('已导出角色卡与世界书')}</h2>
							{result.files.map((file) => (
								<p key={file}>{file}</p>
							))}
							{reveal && (
								<Button
									icon={FolderOpen}
									onClick={() =>
										void run(() =>
											reveal({
												root: result.directory,
												path: result.files[0],
											}),
										)
									}
								>
									{t('打开文件夹')}
								</Button>
							)}
							<Button variant="ghost" onClick={() => finish(undefined)}>
								{t('再次导出')}
							</Button>
						</>
					) : (
						<>
							<h2>{t('角色卡与世界书')}</h2>
							<p>
								{t(
									'每个角色一张带设定的 PNG，加一份世界书，可以直接导入 SillyTavern 和角色对话。示例对话和开场白取自已发布的剧本。',
								)}
							</p>
							<KvRow label={t('角色卡')}>
								{t('{{n}} 张', { n: picked.size })}
							</KvRow>
							<KvRow label={t('世界书')}>
								{t('{{n}} 条', { n: world?.entryCount ?? 0 })}
							</KvRow>
							<Button
								variant="primary"
								icon={Download}
								disabled={busy || !world}
								onClick={write}
							>
								{t('选择位置并导出')}
							</Button>
						</>
					)}
				</Card>
			</ScrollArea>
		</div>
	)
}
