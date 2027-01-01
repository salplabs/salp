import { detectRuntimeKind } from '@salplabs/ide-runtime/browser/hub'
import { recoveryStorage as desktop } from '../desktop/recovery'
import { recoveryStorage as web } from '../web/recovery'

export function recoveryStorage() {
  return detectRuntimeKind() === 'tauri' ? desktop() : web()
}
