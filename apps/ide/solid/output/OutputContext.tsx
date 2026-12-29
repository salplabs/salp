import { createContext, useContext } from 'solid-js'
import type { Output } from '../runtime/output'

export type OutputPanel = Output & {
  /** Whether the user sees this tab. */
  active(id: string): boolean
  /** Where the visible tab puts its actions. */
  toolbar(): HTMLElement | undefined
}
export const OutputContext = createContext<OutputPanel>()
export const useOutput = () => useContext(OutputContext)
