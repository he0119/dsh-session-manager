import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ReactNode } from 'react'
import type { Translate } from '../i18n/locales.ts'
import { WorkDialog } from './WorkDialog.tsx'

export function FeedbackDialog({ t, title, onClose, children }: {
  t: Translate
  title: string
  onClose: () => void
  children: ReactNode
}) {
  return (
    <WorkDialog
      t={t}
      title={title}
      size="narrow"
      onClose={onClose}
      footer={(
        <Button variant="primary" data-modal-autofocus="" onClick={onClose}>
          {t('error.dismiss')}
        </Button>
      )}
    >
      {children}
    </WorkDialog>
  )
}
