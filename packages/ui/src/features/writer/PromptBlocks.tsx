import { BookPlus, ChevronDown, ChevronUp, Plus, Trash2 } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
	Button,
	IconButton,
	ListRow,
	NumberInput,
	Popover,
	SegmentedTabs,
	SortableDragHandle,
	SortableList,
	Textarea,
	TextInput,
	Toggle,
} from '../../kit'
import { type Block, materials, newBlock, type Preset, sources } from './api'
import s from './Writer.module.css'

export function PromptBlocks({
	preset,
	update,
}: {
	preset: Preset
	update: (patch: Partial<Preset>) => void
}) {
	const { t } = useTranslation('writer')
	const [active, expand] = useState<string>()
	const [inserting, open] = useState(false)
	const anchor = useRef<HTMLButtonElement>(null)
	const added = useRef<string | null>(null)
	const { blocks, writerSettings } = preset
	const labels = sources()
	const details = {
		style: t('本预设的文风说明'),
		constraints: t('本预设的输出约束'),
		notes: t('编剧在备料阶段整理的笔记'),
		bible: t('截至本章已揭示的角色、地点、术语等设定'),
		source: t('所选章节的正文段落或输入的试写原文'),
		context: t('上一章剧本末尾的衔接内容'),
	}
	const positions = {
		system_start: t('系统首段'),
		before_body: t('正文前'),
		message_depth: t('指定深度'),
		end: t('末尾'),
	}
	const roles = { system: t('系统'), user: t('用户') }
	function add(source: Block['source']) {
		const block = newBlock(source)
		added.current = block.id
		update({ blocks: [...blocks, block] })
		expand(block.id)
		open(false)
	}
	return (
		<div className={s.group}>
			<div className={s.inline}>
				<Button icon={Plus} onClick={() => add('custom')}>
					{t('添加文本')}
				</Button>
				<Button
					icon={BookPlus}
					ref={anchor}
					aria-expanded={inserting}
					onClick={() => open(!inserting)}
				>
					{t('插入资料')}
				</Button>
				<Popover
					open={inserting}
					anchorRef={anchor}
					ariaLabel={t('插入资料')}
					onClose={() => open(false)}
				>
					{materials.map((source) => (
						<ListRow
							key={source}
							title={labels[source]}
							subtitle={details[source]}
							onClick={() => add(source)}
						/>
					))}
				</Popover>
			</div>
			<SortableList
				items={blocks}
				getId={(b) => b.id}
				onReorder={(blocks) => update({ blocks })}
				testId="prompt-blocks"
				renderItem={(block, ctx) => {
					const { source, role, position, depth } = block
					const label = source === 'custom' ? block.name : labels[source]
					const isOpen = active === block.id
					const change = (patch: Partial<Block>) =>
						update({
							blocks: blocks.map((b) =>
								b === block ? { ...block, ...patch } : b,
							),
						})
					return (
						<div
							className={s.block}
							ref={(node) => {
								if (node && added.current === block.id) {
									node.scrollIntoView({ block: 'nearest' })
									added.current = null
								}
							}}
						>
							<div className={s.blockHead}>
								<SortableDragHandle
									{...ctx.handleProps}
									label={t('排序') + ' ' + label}
								/>
								<Toggle
									aria-label={label}
									on={block.enabled}
									onChange={(enabled) => change({ enabled })}
								/>
								<Button
									variant="unstyled"
									className={s.blockTitle}
									aria-label={label}
									aria-expanded={isOpen}
									onClick={() => expand(isOpen ? undefined : block.id)}
								>
									<span>{label}</span>
									<span className={s.muted}>{roles[role]}</span>
									<span className={s.muted}>
										{positions[position]}{' '}
										{position === 'message_depth' && depth}
									</span>
									{isOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
								</Button>
								{(source === 'custom' ||
									blocks.some(
										(other) => other !== block && other.source === source,
									)) && (
									<IconButton
										label={t('删除提示块')}
										icon={Trash2}
										onClick={() =>
											update({ blocks: blocks.filter((b) => b !== block) })
										}
									/>
								)}
							</div>
							{isOpen && (
								<div className={s.blockOptions}>
									{source === 'custom' && (
										<TextInput
											className={s.blockName}
											aria-label={t('块名称')}
											value={block.name}
											onChange={(name) => change({ name })}
										/>
									)}
									<SegmentedTabs
										value={role}
										items={[
											{ value: 'system', label: roles.system },
											{ value: 'user', label: roles.user },
										]}
										onChange={(role) =>
											change({
												role,
												...(role === 'user' && position === 'system_start'
													? { position: 'before_body' }
													: {}),
											})
										}
									/>
									<SegmentedTabs
										value={position}
										items={(Object.keys(positions) as Block['position'][]).map(
											(value) => ({ value, label: positions[value] }),
										)}
										onChange={(position) =>
											change({
												position,
												depth:
													position === 'message_depth'
														? (depth ?? 1)
														: undefined,
												...(position === 'system_start'
													? { role: 'system' }
													: {}),
											})
										}
									/>
									{position === 'message_depth' && (
										<NumberInput
											className={s.sampleNumber}
											ariaLabel={t('深度')}
											value={depth}
											min={0}
											onChange={(depth) => change({ depth })}
										/>
									)}
								</div>
							)}
							{source === 'custom' ? (
								<Textarea
									aria-label={t('提示内容')}
									value={block.content}
									onChange={(content) => change({ content })}
								/>
							) : source === 'style' || source === 'constraints' ? (
								<Textarea
									aria-label={label}
									value={writerSettings[source]}
									onChange={(value) =>
										update({
											writerSettings: { ...writerSettings, [source]: value },
										})
									}
								/>
							) : (
								<span className={s.muted}>{details[source]}</span>
							)}
						</div>
					)
				}}
			/>
		</div>
	)
}
