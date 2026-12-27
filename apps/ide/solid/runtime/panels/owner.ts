import { createEffect, createSignal, onCleanup, runWithOwner, untrack } from '@solidjs/signals'

import type { SidebarHost } from '~/shared/sidebarHost'
import type { NotificationSink } from '~/utils/notifications'
import type { PanelMenu, PanelMenuItem } from '../../panels/contracts'

type MenuDefinition = Omit<PanelMenuItem, 'id' | 'children'> & {
  run?: () => unknown
  children?: MenuDefinitions
}
type MenuDefinitions = readonly (readonly MenuDefinition[])[]

export type PanelDependencies = {
  uiExtensions?: import('@salpland/ide-extension-api').UiExtensionHost | null
  host: SidebarHost
  toast: NotificationSink
  ownerRevision?: () => number
}
export function usePanelOwner(options: PanelDependencies) {
  let version = 0,
    disposed = false
  const revision = createSignal(version)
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
      runWithOwner(null, () => revision[1](version))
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
    get disposed() {
      return disposed
    }
  }
}
