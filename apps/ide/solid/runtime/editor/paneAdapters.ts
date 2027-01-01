import {
  createEffect,
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  untrack,
  type Accessor
} from '@solidjs/signals'
import { createLifetime, type Lifetime } from '~/runtime/owner'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { EditorPane } from '~/workbench/editor/editorPane'
import type { PaneAdapter, PaneAdapterInput } from '~/workbench/editor/paneInput'
import { ideContributions } from '../../../app/workbench/editor/ideCompositionStore'
import type { PaneRegistrations } from '~/workbench/editor/paneRegistrations'

export function usePaneAdapters(
  input: PaneAdapterInput,
  readRegistrations: Accessor<PaneRegistrations> = () => ideContributions().paneRegistrations
) {
  type Instance = ReturnType<PaneAdapter>
  const owner = getOwner()
  const instances = new Map<PaneAdapter, { lifetime: Lifetime; instance: Instance }>()
  let active = true
  let registrations = untrack(readRegistrations)
  const [revision, setRevision] = createSignal(0)
  const changed = () => {
    const registered = new Set(registrations.adapters())
    for (const [factory, owned] of instances) {
      if (registered.has(factory)) continue
      instances.delete(factory)
      owned.lifetime.dispose()
    }
    runWithOwner(null, () => setRevision(value => value + 1))
  }
  let unsubscribe = registrations.subscribe(changed)
  createEffect(readRegistrations, next => {
    if (next === registrations) return
    unsubscribe()
    for (const { lifetime } of instances.values()) lifetime.dispose()
    instances.clear()
    registrations = next
    unsubscribe = registrations.subscribe(changed)
    changed()
  })
  /** Adapters stay for the next tab of their kind, so each is created once. */
  function instanceOf(create: PaneAdapter): Instance {
    const known = instances.get(create)
    if (known) return known.instance
    const lifetime = createLifetime(owner)
    try {
      const scopedInput: PaneAdapterInput = {
        ...input,
        isCurrent(session, key) {
          return (
            active &&
            lifetime.active &&
            untrack(readRegistrations) === registrations &&
            registrations.adapter(session.tab.kind) === create &&
            input.isCurrent(session, key)
          )
        }
      }
      const instance = lifetime.run(() => create(scopedInput))
      instances.set(create, { lifetime, instance })
      return instance
    } catch (cause) {
      lifetime.dispose()
      throw cause
    }
  }
  // Known in the same round as the kind, so nobody sees a tab without its adapter. Toolbar/context
  // projections may read pane capabilities; selection depends only on registration and kind, never
  // on that presentation feedback.
  const selected = createMemo(() => {
    revision()
    const kind = input.kind?.() ?? input.session()?.tab.kind
    const create = kind ? registrations.adapter(kind) : undefined
    return create ? untrack(() => instanceOf(create)) : null
  })
  const hasAdapter = createMemo(() => selected() !== null)
  const pane = createMemo<EditorPane | null>(
    () =>
      selected()?.pane() ??
      (hasAdapter() && input.loading()
        ? { type: 'loading', key: input.key(), message: 'Loading editor…' }
        : hasAdapter() && input.error()
          ? { type: 'error', key: input.key(), message: input.error()!, retry: input.retry }
          : null)
  )
  const handle = createMemo(() => selected()?.handle() ?? null)
  createEffect(pane, value => input.binding.showPane(value))
  onCleanup(() => {
    active = false
    unsubscribe()
    for (const { lifetime } of instances.values()) lifetime.dispose()
    instances.clear()
    input.binding.showPane(null)
  })
  const ownsSession = (session: EditorSession, key: string) => {
    const create = registrations.adapter(session.tab.kind)
    const owned = create && instances.get(create)
    return (
      active &&
      !!owned?.lifetime.active &&
      owned.instance === untrack(selected) &&
      untrack(readRegistrations) === registrations &&
      input.isCurrent(session, key)
    )
  }
  return { hasAdapter, handle, pane, ownsSession }
}
