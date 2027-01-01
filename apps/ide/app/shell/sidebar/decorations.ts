import { decorationColor } from '@salplabs/ui'
import type { GitDecoration } from '~/workbench/explorer/fileTree'

const gitTones = {
  modified: 'warning',
  added: 'success',
  deleted: 'danger',
  conflict: 'conflict',
  renamed: 'info'
} as const
export const gitDecorationColor = (tone: GitDecoration['tone']) => decorationColor(gitTones[tone])
