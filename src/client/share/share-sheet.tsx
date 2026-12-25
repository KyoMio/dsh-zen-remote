import { useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { IconCheckOutlineRegular, IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { useFocusTrap } from '../a11y/useFocusTrap.ts'
import { RadioGroup, RadioOption, useRovingList } from '../a11y/roving.tsx'
import { NS } from '../locales.ts'
import { SHARE_TURNS_PRESETS } from './fetch-share.ts'

/** Which range the user picked: everything, or the last N turns. */
export type SharePreset = 'all' | number

/** Props: locale seat + the two callbacks the info sheet wires to its layer stack. */
export type ShareRangeSheetProps =
  & PropsLocale<typeof NS>
  & {
    /** True while fetch → render → rasterize runs: options and confirm lock, confirm copy flips to 生成中. */
    busy: boolean
    /** Confirmed a range — the caller starts the pipeline. */
    onConfirm: (preset: SharePreset) => void
    /** Close request (mask tap, ✕, or the back-driven close). */
    onClose: () => void
  }

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

const MASK_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  border: 'none',
  background: 'var(--dsw-alias-bg-mask-3, rgba(0, 0, 0, .45))',
}

const SHEET_STYLE: CSSProperties = {
  position: 'absolute',
  left: '8px',
  right: '8px',
  bottom: 'calc(var(--mnav-sab, 0px) + 8px)',
  maxHeight: 'calc(var(--mnav-vvh, 100dvh) - var(--mnav-sat, 0px) - var(--mnav-sab, 0px) - 16px)',
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  boxSizing: 'border-box',
  padding: '12px',
  borderRadius: '16px',
  background: 'var(--dsw-alias-bg-layer-2, #ffffff)',
  boxShadow: '0 8px 32px rgba(0, 0, 0, .28)',
}

const HEAD_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  marginBottom: 10,
}

const TITLE_STYLE: CSSProperties = {
  fontSize: 15,
  fontWeight: 600,
  color: 'var(--dsw-alias-label-primary, inherit)',
}

const CLOSE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 34,
  height: 34,
  flex: 'none',
  padding: 0,
  border: 'none',
  borderRadius: '50%',
  background: 'transparent',
  color: 'var(--dsw-alias-label-secondary, inherit)',
  cursor: 'pointer',
  touchAction: 'manipulation',
  WebkitTapHighlightColor: 'transparent',
}

const OPTION_BASE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  width: '100%',
  minHeight: 48,
  padding: '0 14px',
  border: 'none',
  borderRadius: 12,
  background: 'transparent',
  color: 'var(--dsw-alias-label-primary, inherit)',
  fontFamily: 'inherit',
  fontSize: 14,
  textAlign: 'start',
  cursor: 'pointer',
  touchAction: 'manipulation',
  WebkitTapHighlightColor: 'transparent',
}

const CONFIRM_STYLE: CSSProperties = {
  width: '100%',
  minHeight: 48,
  marginTop: 10,
  padding: '0 14px',
  border: 'none',
  borderRadius: 12,
  background: 'var(--dsw-alias-brand-primary, #0f1115)',
  color: 'var(--dsw-alias-label-primary-foreground, #ffffff)',
  fontFamily: 'inherit',
  fontSize: 14,
  fontWeight: 600,
  cursor: 'pointer',
  touchAction: 'manipulation',
  WebkitTapHighlightColor: 'transparent',
}

/** The share-range sheet. Rendered only while open (the caller owns the layer stack). */
export function ShareRangeSheet({ busy, onConfirm, onClose, t }: ShareRangeSheetProps): ReactNode {
  const [preset, setPreset] = useState<SharePreset>('all')
  const [reduced] = useState(prefersReducedMotion)
  const sheetRef = useRef<HTMLDivElement>(null)

  // While an export runs every control is disabled, so Escape must not cancel
  // it either: the sheet stays put until the pipeline settles.
  useFocusTrap(sheetRef, { active: true, onEscape: onClose, escapeDisabled: busy })

  const enter = reduced ? undefined : 'dsh-mobile-nav-sheet-up .22s var(--ds-ease-out, ease-in-out)'
  const fade = reduced ? undefined : 'dsh-mobile-nav-fade .18s var(--ds-ease-out, ease-in-out)'

  const options: Array<{ key: string; label: string; value: SharePreset }> = [
    { key: 'all', label: t('sharePickerAll'), value: 'all' },
    ...SHARE_TURNS_PRESETS.map((count) => ({ key: `last-${count}`, label: t('sharePickerLast', { count }), value: count })),
  ]
  const roving = useRovingList({
    items: options.map((option) => ({ value: option.value, disabled: busy })),
    activeValue: preset,
    onSelect: setPreset,
    orientation: 'both',
  })

  return (
    <div data-mobile-nav="share-range-layer" style={{ position: 'absolute', inset: 0, zIndex: 2 }}>
      <div
        data-mobile-nav="share-range-mask"
        role="button"
        tabIndex={-1}
        aria-label={t('infoClose')}
        aria-disabled={busy}
        onClick={busy ? undefined : onClose}
        style={fade === undefined ? MASK_STYLE : { ...MASK_STYLE, animation: fade }}
      />
      <div
        ref={sheetRef}
        data-mobile-nav="share-range-sheet"
        role="dialog"
        aria-modal="true"
        aria-busy={busy}
        aria-label={t('sharePickerTitle')}
        tabIndex={-1}
        style={enter === undefined ? SHEET_STYLE : { ...SHEET_STYLE, animation: enter }}
      >
        <div style={HEAD_STYLE}>
          <span style={TITLE_STYLE}>{t('sharePickerTitle')}</span>
          <button type="button" aria-label={t('infoClose')} disabled={busy} onClick={onClose} style={CLOSE_STYLE}>
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>

        <RadioGroup ariaLabel={t('sharePickerTitle')} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {options.map((option, index) => {
            const selected = preset === option.value
            return (
              <RadioOption
                key={option.key}
                checked={selected}
                disabled={busy}
                dataSelected={selected ? '' : undefined}
                roving={roving.getItemProps(index)}
                onClick={() => { setPreset(option.value) }}
                style={{
                  ...OPTION_BASE,
                  background: selected ? 'var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06))' : 'transparent',
                  fontWeight: selected ? 600 : 400,
                }}
              >
                <span>{option.label}</span>
                {selected && (
                  <span style={{ marginLeft: 'auto', display: 'inline-flex', color: 'var(--dsw-alias-label-primary, inherit)' }}>
                    <IconCheckOutlineRegular size={16} />
                  </span>
                )}
              </RadioOption>
            )
          })}
        </RadioGroup>

        <button
          type="button"
          disabled={busy}
          onClick={() => { onConfirm(preset) }}
          style={{ ...CONFIRM_STYLE, opacity: busy ? 0.6 : 1 }}
        >
          {busy ? t('sharePickerBusy') : t('sharePickerConfirm')}
        </button>
      </div>
    </div>
  )
}
