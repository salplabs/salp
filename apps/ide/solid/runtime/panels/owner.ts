import { createEffect, createSignal, onCleanup, runWithOwner, untrack } from '@solidjs/signals'

import type { ConfirmationTicket } from '@salplabs/ui'
import type { SidebarHost } from '~/shared/sidebarHost'
import type { NotificationSink } from '~/utils/notifications'
import type { PanelMenu, PanelMenuItem } from '../../panels/contracts'

type MenuDefinition = Omit<PanelMenuItem, 'id' | 'children'> & {
  run?: () => unknown
  children?: MenuDefinitions
}
type MenuDefinitions = readonly (readonly MenuDefinition[])[]
type Confirmation = ConfirmationTicket & { run: () => unknown }

export type PanelDependencies = {
  uiExtensions?: import('@salplabs/ide-extension-api').UiExtensionHost | null
  host: SidebarHost
  toast: NotificationSink
  ownerRevision?: () => number
}
export function usePanelOwner(options: PanelDependencies) {
  let version = 0,
    disposed = false
  const [revision, setRevision] = createSignal(version)
  const state = () => ({
    fs: options.host.fs,
    key: options.host.projectKey,
    external: options.ownerRevision?.()
  })
  let binding = untrack(state)
  const synchronize = (next = untrack(state)) => {
    if (next.fs !== binding.fs || next.key !== binding.key || next.external !== binding.external) {
      binding = next
      version++
      runWithOwner(null, () => setRevision(version))
    }
  }
  createEffect(state, next => synchronize(next))
  onCleanup(() => {
    disposed = true
  })
  const capture = () =>
    untrack(() => {
      synchronize()
      const token = version,
        operation = options.host.captureProjectOperation()
      return {
        operation,
        current: () =>
          untrack(() => {
            synchronize()
            return !disposed && version === token && (!operation || operation.isCurrent())
          })
      }
    })
  const report = (error: unknown) =>
    options.toast.add({
      title: 'Sidebar action failed',
      description: error instanceof Error ? error.message : String(error),
      color: 'error'
    })
  const run = (work: () => unknown) => {
    if (disposed) return
    const admission = capture()
    try {
      Promise.resolve(untrack(work)).catch(error => {
        if (admission.current()) report(error)
      })
    } catch (error) {
      if (admission.current()) report(error)
    }
  }
  let serial = 0
  // A question that another project asked is gone with it.
  const [confirmation, setConfirmation] = createSignal<Confirmation | null>(
    () => (revision(), null)
  )
  function confirm(ticket: Omit<Confirmation, 'id'>) {
    const admission = capture()
    setConfirmation({
      ...ticket,
      id: ++serial,
      async run() {
        if (!admission.current()) return
        try {
          await ticket.run()
        } catch (error) {
          if (admission.current()) report(error)
        }
      }
    })
  }
  const dismiss = () => void setConfirmation(null)
  /** Done when the confirmed action is. */
  async function settle(id: string | number, confirmed: boolean) {
    const pending = untrack(confirmation)
    if (pending?.id !== id) return
    dismiss()
    if (confirmed) await pending.run()
  }
  let actions = new Map<string, () => unknown>()
  function menu(groups: MenuDefinitions): PanelMenu {
    const admission = capture()
    const next = new Map<string, () => unknown>()
    const map = (items: typeof groups): PanelMenu =>
      items.map(group =>
        group.map(item => {
          const id = `panel-action-${++serial}`
          if (item.run && !item.disabled)
            next.set(id, () => {
              if (admission.current()) return item.run?.()
            })
          return {
            id,
            label: item.label,
            icon: item.icon,
            danger: item.danger,
            disabled: item.disabled,
            children: item.children ? map(item.children) : undefined
          }
        })
      )
    const result = map(groups)
    actions = next
    return result
  }
  const runMenu = (id: string) => {
    const action = actions.get(id)

    if (action) run(action)
  }
  return {
    revision,
    capture,
    report,
    run,
    menu,
    runMenu,
    confirmation,
    confirm,
    dismiss,
    settle,
    get disposed() {
      return disposed
    }
  }
}
