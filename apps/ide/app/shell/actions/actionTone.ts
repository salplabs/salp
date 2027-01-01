import type { Tone } from '@salplabs/ui'

/** Domain action colors retain semantic meaning at the native rendering boundary. */
export function actionTone(value: string | undefined): Tone {
  if (value === 'error') return 'danger'
  return value === 'primary' ||
    value === 'success' ||
    value === 'warning' ||
    value === 'info' ||
    value === 'danger'
    ? value
    : 'default'
}
