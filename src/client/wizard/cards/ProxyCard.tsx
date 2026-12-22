/**
 * ProxyCard (GW-11): the reverse-proxy snippets for the user's OWN proxy,
 * tabbed nginx / Caddy / Lucky, with the snippet copy button and the
 * 「我配好了，检查」 button that hands control back to the wizard's
 * verification step.
 */

import { useState } from 'react'
import { useSafeId } from '../../a11y/useFocusTrap.ts'
import type { ReactNode } from 'react'
import { caddySnippetText, luckyStepTexts, nginxSnippetText, SNIPPET_KINDS, type SnippetKind } from '../../../client-data/wizard.ts'
import { TabList } from '../../a11y/roving.tsx'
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
  const tabsId = useSafeId('zr-proxy-tabs')
  const lang: 'zh' | 'en' = t('wizard.card.close') === 'Close' ? 'en' : 'zh'
  const input = { domain, upstreamHost: '127.0.0.1', upstreamPort, lang }
  const text = tab === 'nginx'
    ? nginxSnippetText(input)
    : tab === 'caddy' ? caddySnippetText(input) : (luckyStepTexts(input) ?? []).join('\n')
  const panelId = `${tabsId}-panel-${tab}`
  const activeTabId = `${tabsId}-tab-${tab}`
  return (
    <WizardCard
      title={t('wizard.card.proxyTitle')}
      copyText={text}
      copyLabel={t('wizard.card.copy')}
      copiedLabel={t('wizard.card.copied')}
      closeLabel={t('wizard.card.close')}
      primaryAction={(
        <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" onClick={() => { onCheck(); onClose() }}>
          {t('wizard.card.proxyCheck')}
        </button>
      )}
      onClose={onClose}
    >
      <TabList
        ariaLabel={t('wizard.proxyTabsAria')}
        value={tab}
        className="zr-wizard-cardTabs"
        tabClassName="zr-wizard-cardTab"
        options={SNIPPET_KINDS.map((kind) => ({
          value: kind,
          label: kind,
          tabId: `${tabsId}-tab-${kind}`,
          panelId: `${tabsId}-panel-${kind}`,
        }))}
        onChange={setTab}
      />
      <div id={panelId} role="tabpanel" aria-labelledby={activeTabId}>
        {text === null
          ? <p className="zr-wizard-cardStep">{t('wizard.badDomain')}</p>
          : <pre className="zr-wizard-cardCode">{text}</pre>}
      </div>
    </WizardCard>
  )
}
