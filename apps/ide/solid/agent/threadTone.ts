import type { AgentStatusTone } from '@salpland/ui'
import type { ThreadStatus } from '../../app/workbench/agent/threadStatus'

/** One color per status, in the thread list, its tab and the thread itself. */
export const THREAD_TONES: Record<ThreadStatus['kind'], AgentStatusTone> = {
  approval: 'warning',
  question: 'accent',
  working: 'info',
  limited: 'warning',
  failed: 'danger',
  woke: 'accent',
  done: 'success'
}

export const THREAD_ICONS: Record<ThreadStatus['kind'], string> = {
  approval: 'hand',
  question: 'message-circle-question-mark',
  working: 'loader-circle',
  limited: 'gauge',
  failed: 'circle-x',
  woke: 'alarm-clock',
  done: 'circle-check'
}

/** The color of a tone's icon and text. */
export const TONE_COLORS: Record<AgentStatusTone, string> = {
  neutral: 'var(--salp-text-dimmed)',
  accent: 'var(--salp-accent)',
  info: 'var(--salp-info)',
  success: 'var(--salp-success)',
  warning: 'var(--salp-warning)',
  danger: 'var(--salp-danger)'
}
