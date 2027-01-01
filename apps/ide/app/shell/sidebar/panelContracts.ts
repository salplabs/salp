import type { ThreadMenuItem } from '~/workbench/agent/threads/threadMenu'
import type { Panels } from './panels'

export type PanelMenu = ThreadMenuItem[][]
export type PanelId = keyof Panels
