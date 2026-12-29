import type { Panels } from '../runtime/panels'

export type PanelMenuItem = {
  id: string
  label: string
  icon?: string
  disabled?: boolean
  danger?: boolean
  children?: PanelMenuItem[][]
}
export type PanelMenu = PanelMenuItem[][]
export type NativePanelId = keyof Panels
