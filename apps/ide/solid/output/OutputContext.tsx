import { createContext, createMemo, untrack, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { NativeOutputCommands, NativeOutputSnapshot } from './contracts'

type OutputAccess = {
  state: () => NativeOutputSnapshot
  current: () => NativeOutputCommands | null
  active: (id: string) => boolean
  toolbar: () => HTMLElement | undefined
}
const OutputContext = createContext<OutputAccess>()
export function OutputProvider(props: {
  state: NativeOutputSnapshot
  commands: NativeOutputCommands | null
  activeTab: string | null
  visible: boolean
  actionsTarget?: HTMLElement
  children: JSX.Element
}) {
  // Vendor apply callbacks must never be the first readers of lazy service props.
  const services = createMemo(() => props.commands)
  const access: OutputAccess = {
    state: () => props.state,
    current: () => untrack(services),
    active: id => props.visible && props.activeTab === id,
    toolbar: () => props.actionsTarget
  }
  return <OutputContext value={access}>{props.children}</OutputContext>
}
export const useOutput = () => useContext(OutputContext)
