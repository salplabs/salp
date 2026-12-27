import { detectRuntimeKind } from '@salpland/ide-runtime/browser/hub'
import { recoveryStorage as desktop } from '../desktop/recovery'
import { recoveryStorage as web } from '../web/recovery'

export function recoveryStorage(...args: Parameters<typeof desktop>) {
  return detectRuntimeKind() === 'tauri' ? desktop(...args) : web(args[0])
}
