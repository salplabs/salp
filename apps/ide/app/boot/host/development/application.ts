import { detectRuntimeKind } from '@salplabs/ide-runtime/browser/hub'
import { useHostApplication as desktop } from '../desktop/application'
import { useHostApplication as web } from '../web/application'

export function useHostApplication(page: Parameters<typeof desktop>[0]) {
  if (detectRuntimeKind() === 'tauri') desktop(page)
  else web()
}
