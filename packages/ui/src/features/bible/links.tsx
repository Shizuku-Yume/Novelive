import { BookOpen } from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { scoped } from '../../i18n'
import { Button, SegmentedTabs } from '../../kit'
import type { LibrarySelection } from '../library'
import { Source } from '../source'
import s from './Bible.module.css'

const t = scoped('bible')

export function useBibleSections(work: LibrarySelection, reset: () => void) {
	const [tab, show] = useState('people')
	const [reading, setReading] = useState(false)
	const focusSection = useRef(false)
	const sections = [
		{ value: 'people', label: t('角色') },
		{ value: 'places', label: t('地点') },
		{ value: 'gallery', label: t('插图') },
		{ value: 'style', label: t('画风') },
		{ value: 'world', label: t('世界与术语') },
		{ value: 'source', label: t('原文') },
		{ value: 'pending', label: t('待确认') },
	]
	function switchSection(next: string) {
		const source = next === 'source'
		if (source !== reading) {
			// 原文有自己的页头，挂载时即移焦，不抢走下一次操作的焦点。
			focusSection.current = true
			setReading(source)
		}
		if (source || next === tab) return
		show(next)
		reset()
	}
	const tabs = (
		<div
			ref={(bar) => {
				if (!bar || !focusSection.current) return
				focusSection.current = false
				bar
					.querySelector<HTMLElement>('[aria-selected="true"]')
					?.focus({ preventScroll: true })
			}}
		>
			<SegmentedTabs
				items={sections}
				value={reading ? 'source' : tab}
				onChange={switchSection}
			/>
		</div>
	)
	return {
		tab,
		tabName: sections.find((item) => item.value === tab)?.label,
		reading,
		tabs: !reading && tabs,
		// 保留各列的滚动位置、展开的档案和搜索条件，不从默认角色重建。
		withSource: (book: ReactNode) => (
			<>
				<div className={s.book} hidden={reading}>
					{book}
				</div>
				{reading && (
					<Source
						selectedWork={work}
						back={() => switchSection(tab)}
						header={{ title: t('设定集'), tabs, discuss: t('让制作组改') }}
					/>
				)}
			</>
		),
	}
}

export function BibleLink() {
	const go = useNavigate()
	const { pathname } = useLocation()
	return (
		<Button
			icon={BookOpen}
			variant="navigation"
			aria-current={pathname === '/bible' ? 'page' : undefined}
			onClick={() => go('/bible')}
		>
			{t('设定集')}
		</Button>
	)
}
