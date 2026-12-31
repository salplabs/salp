import { sniffRuntimeKind } from '@salplabs/ide-runtime/browser/hub'
import * as desktop from '../desktop/startup'
import * as web from '../web/startup'

export const { kind, startHost } = sniffRuntimeKind() === 'tauri' ? desktop : web
