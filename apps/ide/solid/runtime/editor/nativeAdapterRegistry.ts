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
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { NativePane } from '../../editor/nativePane'
import type { NativePaneAdapterInput } from './nativePaneInput'
import { ideContributions } from '../../../app/workbench/editor/ideCompositionStore'
import type { NativeEditorRegistrations } from '../../editor/nativeRegistrations'

export type NativeEditorAdapter = (input: NativePaneAdapterInput) => {
  pane: Accessor<NativePane | null>
  handle: Accessor<EditorPaneHandle | null>
}
export function registerNativeEditorAdapter(
  kind: string,
  adapter: NativeEditorAdapter,
  registrations: NativeEditorRegistrations = ideContributions().nativeEditors
): () => void {
  return registrations.registerAdapter(kind, adapter)
}
export function useNativeEditorAdapters(
  input: NativePaneAdapterInput,
  readRegistrations: Accessor<NativeEditorRegistrations> = () => ideContributions().nativeEditors
) {
  type Instance = ReturnType<NativeEditorAdapter>
  const owner = getOwner()
  const instances = new Map<NativeEditorAdapter, { lifetime: Lifetime; instance: Instance }>()
  let active = true
  let selectedFactory: NativeEditorAdapter | undefined
  let registrations = untrack(readRegistrations)
  let unbind = input.binding.bindNativeRegistrations?.(registrations)
  const [selected, setSelected] = createSignal<Instance | null>(null)
  const [revision, setRevision] = createSignal(0)
  const changed = () => {
    const registered = new Set(registrations.adapters())
    for (const [factory, owned] of instances) {
      if (registered.has(factory)) continue
      instances.delete(factory)
      if (selectedFactory === factory) {
        selectedFactory = undefined
        runWithOwner(null, () => setSelected(null))
      }
      owned.lifetime.dispose()
    }
    runWithOwner(null, () => setRevision(value => value + 1))
  }
  let unsubscribe = registrations.subscribe(changed)
  createEffect(readRegistrations, next => {
    if (next === registrations) return
    unsubscribe()
    unbind?.()
    for (const { lifetime } of instances.values()) lifetime.dispose()
    instances.clear()
    selectedFactory = undefined
    setSelected(null)
    registrations = next
    unsubscribe = registrations.subscribe(changed)
    unbind = input.binding.bindNativeRegistrations?.(registrations)
    changed()
  })
  // Toolbar/context projections may read pane capabilities; selection depends
  // only on registration and kind, never on that presentation feedback.
  createEffect(
    () => {
      revision()
      return input.kind?.() ?? input.session()?.tab.kind
    },
    kind => {
      const create = kind ? registrations.adapter(kind) : undefined
      if (!create) {
        selectedFactory = undefined
        setSelected(null)
        return
      }
      let owned = instances.get(create)
      if (!owned) {
        const lifetime = createLifetime(owner)
        try {
          const scopedInput: NativePaneAdapterInput = {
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
          owned = { lifetime, instance: lifetime.run(() => create(scopedInput)) }
          instances.set(create, owned)
        } catch (cause) {
          lifetime.dispose()
          throw cause
        }
      }
      selectedFactory = create
      setSelected(owned.instance)
    }
  )
  const native = createMemo(() => selected() !== null)
  const pane = createMemo<NativePane | null>(
    () =>
      selected()?.pane() ??
      (native() && input.loading()
        ? { type: 'loading', key: input.key(), message: 'Loading editor…' }
        : native() && input.error()
          ? { type: 'error', key: input.key(), message: input.error()!, retry: input.retry }
          : null)
  )
  const handle = createMemo(() => selected()?.handle() ?? null)
  createEffect(pane, value => input.binding.publishPane(value))
  onCleanup(() => {
    active = false
    selectedFactory = undefined
    unsubscribe()
    unbind?.()
    for (const { lifetime } of instances.values()) lifetime.dispose()
    instances.clear()
    input.binding.publishPane(null)
  })
  const ownsSession = (session: EditorSession, key: string) =>
    active &&
    !!selectedFactory &&
    untrack(readRegistrations) === registrations &&
    registrations.adapter(session.tab.kind) === selectedFactory &&
    instances.get(selectedFactory)?.lifetime.active === true &&
    input.isCurrent(session, key)
  return { native, handle, pane, ownsSession }
}
