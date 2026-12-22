import { useCallback, useRef } from 'react'
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from 'react'

export interface RovingItem<T> {
  readonly value: T
  readonly disabled?: boolean | undefined
}

export type RovingOrientation = 'horizontal' | 'vertical' | 'both'

export interface UseRovingListOptions<T> {
  readonly items: readonly RovingItem<T>[]
  readonly activeValue: T | null | undefined
  readonly onSelect: (value: T) => void
  readonly orientation?: RovingOrientation | undefined
}

export interface RovingItemProps {
  readonly tabIndex: 0 | -1
  readonly ref: (element: HTMLButtonElement | null) => void
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
}

export interface RovingListResult {
  readonly activeIndex: number
  readonly getTabIndex: (index: number) => 0 | -1
  readonly getItemProps: (index: number) => RovingItemProps
}

/** Resolves the next enabled index for roving keyboard navigation, or -1 when unhandled/none enabled. */
export function nextRovingIndex<T>(
  items: readonly RovingItem<T>[],
  currentIndex: number,
  key: string,
  orientation: RovingOrientation = 'both',
): number {
  const len = items.length
  if (len === 0) return -1

  const allowHorizontal = orientation === 'horizontal' || orientation === 'both'
  const allowVertical = orientation === 'vertical' || orientation === 'both'

  const isNext = (allowHorizontal && key === 'ArrowRight') || (allowVertical && key === 'ArrowDown')
  const isPrev = (allowHorizontal && key === 'ArrowLeft') || (allowVertical && key === 'ArrowUp')

  if (key === 'Home') {
    for (let i = 0; i < len; i++) {
      if (items[i]?.disabled !== true) return i
    }
    return -1
  }

  if (key === 'End') {
    for (let i = len - 1; i >= 0; i--) {
      if (items[i]?.disabled !== true) return i
    }
    return -1
  }

  if (!isNext && !isPrev) return -1

  const step = isNext ? 1 : -1
  const start = currentIndex >= 0 && currentIndex < len ? currentIndex : (isNext ? -1 : len)
  for (let offset = 1; offset <= len; offset++) {
    const candidate = (start + step * offset + len) % len
    if (items[candidate]?.disabled !== true) return candidate
  }
  return -1
}

/** Returns the index that should hold tabIndex=0: the active enabled item, else the first enabled item, else -1. */
export function resolveRovingActiveIndex<T>(
  items: readonly RovingItem<T>[],
  activeValue: T | null | undefined,
): number {
  if (activeValue !== null && activeValue !== undefined) {
    const selectedIdx = items.findIndex((item) => item.value === activeValue && item.disabled !== true)
    if (selectedIdx !== -1) return selectedIdx
  }
  return items.findIndex((item) => item.disabled !== true)
}

/** Shared roving-tabindex hook for composite radio groups and tab lists. */
export function useRovingList<T>({
  items,
  activeValue,
  onSelect,
  orientation = 'both',
}: UseRovingListOptions<T>): RovingListResult {
  const refs = useRef<Array<HTMLButtonElement | null>>([])
  const activeIndex = resolveRovingActiveIndex(items, activeValue)

  const getTabIndex = useCallback(
    (index: number): 0 | -1 => (index === activeIndex ? 0 : -1),
    [activeIndex],
  )

  const handleKeyDown = useCallback(
    (index: number, event: KeyboardEvent<HTMLButtonElement>): void => {
      // Alt/Ctrl/Meta chords belong to the browser and the OS (history back,
      // line start), so they must reach the page untouched.
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const nextIndex = nextRovingIndex(items, index, event.key, orientation)
      if (nextIndex === -1) return
      const nextItem = items[nextIndex]
      if (nextItem === undefined) return
      event.preventDefault()
      refs.current[nextIndex]?.focus()
      if (nextItem.value !== activeValue) {
        onSelect(nextItem.value)
      }
    },
    [items, activeValue, onSelect, orientation],
  )

  const getItemProps = useCallback(
    (index: number): RovingItemProps => ({
      tabIndex: getTabIndex(index),
      ref: (element) => {
        refs.current[index] = element
      },
      onKeyDown: (event) => handleKeyDown(index, event),
    }),
    [getTabIndex, handleKeyDown],
  )

  return { activeIndex, getTabIndex, getItemProps }
}

export interface RadioGroupProps {
  readonly ariaLabel: string
  readonly className?: string | undefined
  readonly style?: CSSProperties | undefined
  readonly children: ReactNode
}

export function RadioGroup({ ariaLabel, className, style, children }: RadioGroupProps): ReactNode {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className={className} style={style}>
      {children}
    </div>
  )
}

export interface RadioOptionProps {
  readonly checked: boolean
  readonly disabled?: boolean | undefined
  readonly className?: string | undefined
  readonly style?: CSSProperties | undefined
  readonly dataSelected?: boolean | '' | 'true' | undefined
  readonly dataGoal?: string | undefined
  readonly roving: RovingItemProps
  readonly onClick: (event: MouseEvent<HTMLButtonElement>) => void
  readonly onDoubleClick?: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined
  readonly children: ReactNode
}

export function RadioOption({
  checked,
  disabled,
  className,
  style,
  dataSelected,
  dataGoal,
  roving,
  onClick,
  onDoubleClick,
  children,
}: RadioOptionProps): ReactNode {
  return (
    <button
      ref={roving.ref}
      type="button"
      role="radio"
      aria-checked={checked}
      tabIndex={roving.tabIndex}
      className={className}
      style={style}
      data-goal={dataGoal}
      data-selected={dataSelected}
      disabled={disabled}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onKeyDown={roving.onKeyDown}
    >
      {children}
    </button>
  )
}

function sanitizeDomIdSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_')
}

export function tabButtonId(idPrefix: string, value: string): string {
  return `${idPrefix}-tab-${sanitizeDomIdSegment(value)}`
}

export function tabPanelId(idPrefix: string, value: string): string {
  return `${idPrefix}-panel-${sanitizeDomIdSegment(value)}`
}

export interface TabListItem<T extends string> {
  readonly value: T
  readonly label: ReactNode
  readonly disabled?: boolean | undefined
}

export interface TabListProps<T extends string> {
  readonly idPrefix: string
  readonly ariaLabel: string
  readonly tabs: readonly TabListItem<T>[]
  readonly value: T
  readonly onChange: (value: T) => void
  readonly className?: string | undefined
  readonly tabClassName?: string | undefined
  readonly disabled?: boolean | undefined
  readonly orientation?: RovingOrientation | undefined
}

export function TabList<T extends string>({
  idPrefix,
  ariaLabel,
  tabs,
  value,
  onChange,
  className,
  tabClassName,
  disabled,
  orientation = 'horizontal',
}: TabListProps<T>): ReactNode {
  const rovingItems = tabs.map((tab) => ({
    value: tab.value,
    disabled: disabled === true || tab.disabled === true,
  }))
  const roving = useRovingList({
    items: rovingItems,
    activeValue: value,
    onSelect: onChange,
    orientation,
  })

  return (
    <div className={className} role="tablist" aria-label={ariaLabel}>
      {tabs.map((tab, index) => {
        const selected = tab.value === value
        const itemDisabled = disabled === true || tab.disabled === true
        const itemProps = roving.getItemProps(index)
        return (
          <button
            key={tab.value}
            ref={itemProps.ref}
            id={tabButtonId(idPrefix, tab.value)}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={selected ? tabPanelId(idPrefix, tab.value) : undefined}
            tabIndex={itemProps.tabIndex}
            className={tabClassName}
            data-selected={selected}
            disabled={itemDisabled}
            onClick={() => {
              if (!selected) onChange(tab.value)
            }}
            onKeyDown={itemProps.onKeyDown}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}

export interface TabPanelProps {
  readonly idPrefix: string
  readonly value: string
  readonly className?: string | undefined
  readonly tabIndex?: number | undefined
  readonly children: ReactNode
}

export function TabPanel({ idPrefix, value, className, tabIndex = 0, children }: TabPanelProps): ReactNode {
  return (
    <div
      role="tabpanel"
      id={tabPanelId(idPrefix, value)}
      aria-labelledby={tabButtonId(idPrefix, value)}
      className={className}
      tabIndex={tabIndex}
    >
      {children}
    </div>
  )
}
