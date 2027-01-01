import { createEffect, onCleanup, runWithOwner, untrack } from '@solidjs/signals'

import type { ConfirmationTicket, MenuItem } from '@salplabs/ui'
import type { PanelProject } from './sidebarHost'
import { Cell } from '~/shared/cell'
import type { NotificationSink } from '../notifications/notifications'

type MenuDefinition = Pick<MenuItem, 'label' | 'danger' | 'disabled'> & {
  icon?: string
  run?: () => unknown
  children?: MenuDefinitions
}
type MenuDefinitions = readonly (readonly MenuDefinition[])[]
type Confirmation = ConfirmationTicket & { run: () => unknown }

export type PanelDependencies<Host extends PanelProject = PanelProject> = {
  host: Host
  toast: NotificationSink
  ownerRevision?: () => number
}
export function usePanelOwner(options: PanelDependencies<PanelProject>) {
  let disposed = false
  const revision = new Cell(0)
  const state = () => ({
    fs: options.host.fs,
    key: options.host.projectKey,
    external: options.ownerRevision?.()
  })
  const confirmation = new Cell<Confirmation | null>(null)
  let binding = untrack(state)
  const synchronize = (next = untrack(state)) => {
    if (next.fs !== binding.fs || next.key !== binding.key || next.external !== binding.external) {
      binding = next
      runWithOwner(null, () => {
        confirmation.set(null)
        revision.set(revision.now + 1)
      })
    }
  }
  createEffect(state, next => synchronize(next))
  onCleanup(() => {
    disposed = true
  })
  const capture = () =>
    untrack(() => {
      synchronize()
      const token = revision.now,
        operation = options.host.captureProjectOperation()
      return {
        operation,
        current: () =>
          untrack(() => {
            synchronize()
            return !disposed && revision.now === token && (!operation || operation.isCurrent())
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
  function confirm(ticket: Omit<Confirmation, 'id'>) {
    const admission = capture()
    confirmation.set({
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
  const dismiss = () => void confirmation.set(null)
  /** Done when the confirmed action is. */
  async function settle(id: string | number, confirmed: boolean) {
    const pending = confirmation.now
    if (pending?.id !== id) return
    dismiss()
    if (confirmed) await pending.run()
  }
  let latestMenu = 0
  function menu(groups: MenuDefinitions): MenuItem[][] {
    const token = ++latestMenu
    const { current } = capture()
    const items = (groups: MenuDefinitions): MenuItem[][] =>
      groups.map(group =>
        group.map(({ label, icon, danger, disabled, children, run: select }) => ({
          id: `panel-action-${++serial}`,
          label,
          iconName: icon,
          danger,
          disabled,
          children: children && items(children),
          onSelect:
            select && !disabled
              ? () => {
                  if (token === latestMenu && current()) run(select)
                }
              : undefined
        }))
      )
    return items(groups)
  }
  return {
    revision: () => revision.value,
    capture,
    report,
    run,
    menu,
    confirmation: () => confirmation.value,
    confirm,
    dismiss,
    settle,
    get disposed() {
      return disposed
    }
  }
}
