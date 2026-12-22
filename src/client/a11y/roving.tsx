/**
 * Shared roving-tabindex hook and composite ARIA primitives (TabList, RadioGroup)
 * for client plugin widgets. Provides single-Tab-stop keyboard navigation with
 * ArrowLeft / ArrowRight / ArrowUp / ArrowDown / Home / End while skipping
 * disabled items.
 */

import { useCallback, useRef } from 'react'
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react'

export interface RovingItem {
  id: string
  disabled?: boolean | undefined
}

export interface UseRovingListOptions<T extends RovingItem> {
  items: readonly T[]
  activeId: string
  onSelect: (id: string) => void
  orientation?: 'horizontal' | 'vertical' | 'both' | undefined
  loop?: boolean | undefined
}

export function useRovingList<T extends RovingItem>({
  items,
  activeId,
  onSelect,
  orientation = 'both',
  loop = true,
}: UseRovingListOptions<T>) {
  const itemRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map())

  const registerRef = useCallback((id: string) => (el: HTMLButtonElement | null): void => {
    if (el === null) itemRefs.current.delete(id)
    else itemRefs.current.set(id, el)
  }, [])

  const enabledItems = items.filter((item) => !item.disabled)
  const fallbackActiveId = enabledItems.some((item) => item.id === activeId)
    ? activeId
    : (enabledItems[0]?.id ?? '')

  const getTabIndex = useCallback((id: string, disabled?: boolean): 0 | -1 => {
    if (disabled) return -1
    return id === fallbackActiveId ? 0 : -1
  }, [fallbackActiveId])

  const focusAndSelect = useCallback((id: string): void => {
    onSelect(id)
    itemRefs.current.get(id)?.focus()
  }, [onSelect])

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLElement>): void => {
    const enabled = items.filter((item) => !item.disabled)
    if (enabled.length === 0) return

    const prevKeys = orientation === 'horizontal'
      ? ['ArrowLeft']
      : orientation === 'vertical'
        ? ['ArrowUp']
        : ['ArrowLeft', 'ArrowUp']
    const nextKeys = orientation === 'horizontal'
      ? ['ArrowRight']
      : orientation === 'vertical'
        ? ['ArrowDown']
        : ['ArrowRight', 'ArrowDown']

    let targetIndex = -1
    const currentIndex = enabled.findIndex((item) => item.id === fallbackActiveId)

    if (prevKeys.includes(event.key)) {
      if (currentIndex <= 0) targetIndex = loop ? enabled.length - 1 : 0
      else targetIndex = currentIndex - 1
    } else if (nextKeys.includes(event.key)) {
      if (currentIndex < 0 || currentIndex >= enabled.length - 1) targetIndex = loop ? 0 : enabled.length - 1
      else targetIndex = currentIndex + 1
    } else if (event.key === 'Home') {
      targetIndex = 0
    } else if (event.key === 'End') {
      targetIndex = enabled.length - 1
    } else {
      return
    }

    const target = enabled[targetIndex]
    if (target === undefined) return
    event.preventDefault()
    focusAndSelect(target.id)
  }, [items, orientation, fallbackActiveId, loop, focusAndSelect])

  return { registerRef, getTabIndex, onKeyDown }
}

export interface TabOption<V extends string> {
  value: V
  label: ReactNode
  disabled?: boolean | undefined
  tabId: string
  panelId: string
  className?: string | undefined
}

export interface TabListProps<V extends string> {
  ariaLabel: string
  value: V
  options: readonly TabOption<V>[]
  onChange: (value: V) => void
  className?: string | undefined
  style?: CSSProperties | undefined
  tabClassName?: string | undefined
}

export function TabList<V extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  className,
  style,
  tabClassName,
}: TabListProps<V>): ReactNode {
  const { registerRef, getTabIndex, onKeyDown } = useRovingList({
    items: options.map((opt) => ({ id: opt.value, disabled: opt.disabled })),
    activeId: value,
    onSelect: (id) => onChange(id as V),
    orientation: 'horizontal',
  })

  return (
    <div role="tablist" aria-label={ariaLabel} className={className} style={style} onKeyDown={onKeyDown}>
      {options.map((option) => {
        const selected = option.value === value
        return (
          <button
            key={option.value}
            ref={registerRef(option.value)}
            id={option.tabId}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={option.panelId}
            tabIndex={getTabIndex(option.value, option.disabled)}
            disabled={option.disabled}
            data-selected={selected}
            className={option.className ?? tabClassName}
            onClick={() => {
              if (!option.disabled) onChange(option.value)
            }}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

export interface RadioOption<V extends string> {
  value: V
  disabled?: boolean | undefined
  className?: string | undefined
  style?: CSSProperties | undefined
  dataAttr?: Record<string, string | boolean | undefined> | undefined
  onDoubleClick?: (() => void) | undefined
  render: (selected: boolean) => ReactNode
}

export interface RadioGroupProps<V extends string> {
  ariaLabel: string
  value: V
  options: readonly RadioOption<V>[]
  onChange: (value: V) => void
  className?: string | undefined
  style?: CSSProperties | undefined
  orientation?: 'horizontal' | 'vertical' | 'both' | undefined
}

export function RadioGroup<V extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  className,
  style,
  orientation = 'both',
}: RadioGroupProps<V>): ReactNode {
  const { registerRef, getTabIndex, onKeyDown } = useRovingList({
    items: options.map((opt) => ({ id: opt.value, disabled: opt.disabled })),
    activeId: value,
    onSelect: (id) => onChange(id as V),
    orientation,
  })

  return (
    <div role="radiogroup" aria-label={ariaLabel} className={className} style={style} onKeyDown={onKeyDown}>
      {options.map((option) => {
        const selected = option.value === value
        return (
          <button
            key={option.value}
            ref={registerRef(option.value)}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={getTabIndex(option.value, option.disabled)}
            disabled={option.disabled}
            data-selected={selected ? '' : undefined}
            className={option.className}
            style={option.style}
            {...option.dataAttr}
            onClick={() => {
              if (!option.disabled) onChange(option.value)
            }}
            onDoubleClick={option.onDoubleClick}
          >
            {option.render(selected)}
          </button>
        )
      })}
    </div>
  )
}
