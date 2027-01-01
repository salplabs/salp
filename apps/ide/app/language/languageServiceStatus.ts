import type { LanguageServiceStatus } from './useLanguageService'

export function lspStatusLabel(status: LanguageServiceStatus | undefined) {
  switch (status) {
    case 'connecting':
      return 'LSP connecting'
    case 'recovering':
      return 'LSP reconnecting'
    case 'ready':
      return 'LSP ready'
    case 'error':
      return 'LSP unavailable'
    default:
      return 'LSP idle'
  }
}
