import { createEffect, createMemo, createSignal, onCleanup, untrack } from '@solidjs/signals'
import { createKeySet } from '@salplabs/ui/key-set'
import type { ExplorerHost } from './explorerHost'
import type { useExplorerTree } from './useExplorerTree'
import { inNextFrame } from '~/shared/nextFrame'
import { whenSettled } from '~/shared/settled'

type RevealRequest = {
  /** Without one, only the tree takes the focus. */
  key: string | null
  focus: boolean
  align: 'auto' | 'center' | 'start'
}

export function createExplorerNavigation(
  host: Pick<
    ExplorerHost,
    'captureProjectOperation' | 'activePath' | 'revealRequest' | 'focusRequest'
  >,
  tree: Pick<
    ReturnType<typeof useExplorerTree>,
    'isFiltering' | 'setFilterInput' | 'expandAncestors'
  >,
  activation: () => unknown,
  shown: (() => boolean) | undefined,
  safely: (operation: () => unknown) => Promise<void>
) {
  let revealSerial = 0
  let disposed = false
  const { setFilterInput } = tree
  const [revealRequest, requestReveal] = createSignal<RevealRequest | null>(
    () => (activation(), null)
  )
  function reveal(
    key: string,
    focus = false,
    align: RevealRequest['align'] = 'auto',
    serial = ++revealSerial
  ) {
    void whenSettled(() => {
      if (serial === revealSerial) requestReveal({ key, focus, align })
    })
  }
  /** What someone asked for since the tab changed wins over following the tab. */
  let requests = 0
  // Another tab shows its text first. Finding its row in the tree costs as much again.
  const followed = createMemo<string | null>(path =>
    path === undefined || (shown?.() ?? true) ? host.activePath : path
  )
  const active = inNextFrame(() => ({ path: followed(), requests }))
  /** The tab changed, or did while the Explorer was hidden, and the tree has yet to go there. */
  const isBehind = () => !!host.activePath && active().path !== host.activePath
  let focusOnArrival = false
  const activePaths = createKeySet(() => {
    const { path } = active()
    return path ? [path] : []
  })
  /** Follows the active tab, or goes where someone asked, which also takes the focus and the filter. */
  async function revealPath(
    path: string,
    asked: boolean,
    align: RevealRequest['align'],
    focus = asked
  ) {
    const owner = host.captureProjectOperation()
    if (!owner || (!asked && tree.isFiltering())) return
    if (asked) setFilterInput('')
    // Reserve the reveal before loading. A later request can finish first.
    const serial = ++revealSerial
    await owner.run(() => tree.expandAncestors(path))
    if (!disposed && owner.isCurrent()) reveal(path, focus, align, serial)
  }

  createEffect(activation, () => {
    revealSerial++
  })
  onCleanup(() => {
    disposed = true
    revealSerial++
  })
  createEffect(
    active,
    ({ path, requests: before }) => {
      const focus = focusOnArrival
      focusOnArrival = false
      if (path && before === requests) void safely(() => revealPath(path, false, 'auto', focus))
    },
    { defer: true }
  )
  createEffect(
    () => host.revealRequest,
    request => {
      requests++
      if (request) void safely(() => revealPath(request.path, true, 'center'))
    },
    { defer: true }
  )
  createEffect(
    () => host.focusRequest,
    request => {
      if (request?.pane !== 'explorer') return
      if (untrack(isBehind)) focusOnArrival = true
      else {
        requests++
        revealSerial++
      }
      requestReveal({ key: null, focus: true, align: 'auto' })
    },
    { defer: true }
  )

  return { revealRequest, reveal, isBehind, activePaths }
}
