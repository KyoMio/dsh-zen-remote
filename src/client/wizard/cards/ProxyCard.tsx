/**
 * ProxyCard (GW-11): the reverse-proxy snippets for the user's OWN proxy,
 * tabbed nginx / Caddy / Lucky, with the snippet copy button and the
 * 「我配好了，检查」 button that hands control back to the wizard's
 * verification step.
 */

import { useCallback, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { caddySnippetText, luckyStepTexts, nginxSnippetText, SNIPPET_KINDS, type SnippetKind } from '../../../client-data/wizard.ts'
import { TabList, TabPanel } from '../../a11y/roving.tsx'
import type { WizardT } from './TokenCard.tsx'
import { WizardCard } from '../WizardCard.tsx'

export interface ProxyCardProps {
  t: WizardT
  domain: string
  upstreamPort: number
  onCheck: () => void
  onClose: () => void
}

export function ProxyCard({ t, domain, upstreamPort, onCheck, onClose }: ProxyCardProps): ReactNode {
  const [tab, setTab] = useState<SnippetKind>('nginx')
  const codeRef = useRef<HTMLPreElement | null>(null)
  const lang: 'zh' | 'en' = t('wizard.card.close') === 'Close' ? 'en' : 'zh'
  const input = { domain, upstreamHost: '127.0.0.1', upstreamPort, lang }
  const text = tab === 'nginx'
    ? nginxSnippetText(input)
    : tab === 'caddy' ? caddySnippetText(input) : (luckyStepTexts(input) ?? []).join('\n')
  const selectCodeBlock = useCallback((): void => {
    const codeEl = codeRef.current
    if (codeEl === null || codeEl.isConnected === false) return
    try {
      const selection = window.getSelection?.()
      if (selection) {
        selection.removeAllRanges()
        const range = document.createRange()
        range.selectNodeContents(codeEl)
        selection.addRange(range)
      }
    } catch {
      // Ignore selection errors in restricted WebViews.
    }
  }, [])
  return (
    <WizardCard
      title={t('wizard.card.proxyTitle')}
      copyText={text}
      copyLabel={t('wizard.card.copy')}
      copiedLabel={t('wizard.card.copied')}
      copyFailedLabel={t('wizard.card.copyFailed')}
      onCopyFailed={selectCodeBlock}
      closeLabel={t('wizard.card.close')}
      primaryAction={(
        <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" onClick={() => { onCheck(); onClose() }}>
          {t('wizard.card.proxyCheck')}
        </button>
      )}
      onClose={onClose}
    >
      <TabList
        idPrefix="zr-wizard-proxy-snippet"
        ariaLabel={t('wizard.card.proxyTitle')}
        className="zr-wizard-cardTabs"
        tabClassName="zr-wizard-cardTab"
        tabs={SNIPPET_KINDS.map((kind) => ({ value: kind, label: kind }))}
        value={tab}
        onChange={setTab}
      />
      <TabPanel idPrefix="zr-wizard-proxy-snippet" value={tab}>
        {text === null
          ? <p className="zr-wizard-cardStep">{t('wizard.badDomain')}</p>
          : <pre ref={codeRef} className="zr-wizard-cardCode">{text}</pre>}
      </TabPanel>
    </WizardCard>
  )
}
