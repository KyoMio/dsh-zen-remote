import type { ReactNode } from 'react'
import type { WizardT } from './TokenCard.tsx'
import { WizardCard } from '../WizardCard.tsx'

export interface MigrateCardProps {
  t: WizardT
  onRecheck: () => void
  onClose: () => void
}

const STEPS = ['migrateStep1', 'migrateStep2', 'migrateStep3', 'migrateStep4', 'migrateStep5', 'migrateStep6'] as const

export function MigrateCard({ t, onRecheck, onClose }: MigrateCardProps): ReactNode {
  return (
    <WizardCard
      title={t('wizard.card.migrateTitle')}
      copyText={null}
      copyLabel={t('wizard.card.copy')}
      copiedLabel={t('wizard.card.copied')}
      closeLabel={t('wizard.card.close')}
      primaryAction={(
        <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" onClick={onRecheck}>
          {t('wizard.card.migrateRecheck')}
        </button>
      )}
      onClose={onClose}
    >
      <div className="zr-wizard-cardSteps">
        {STEPS.map((key, index) => (
          <p key={key} className="zr-wizard-cardStep">{`${index + 1}. ${t(`wizard.card.${key}`)}`}</p>
        ))}
      </div>
    </WizardCard>
  )
}
