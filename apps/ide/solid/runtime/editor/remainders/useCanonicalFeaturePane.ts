import { createEffect, createMemo, createSignal, getOwner, untrack } from 'solid-js'
import { createNativePaneOwner } from '../nativePaneOwner'
import { updatePreference } from '../../../../app/utils/idePreferences'
import { useIdePrefs } from '../../../../app/composables/useIdePrefs'
import type { EditorPaneHandle } from '../../../../app/workbench/editor/editorRegistry'
import { editorPanelCacheForSession } from '../../../../app/workbench/panels/editorPanelLayoutCache'
import type { DocumentResource } from '../../../../app/workbench/resources/editorResources'
import type { NativeFeaturePane } from '../../../editor/nativePane'
import type {
  CanonicalFeatureModel,
  CanonicalFeatureSnapshot
} from '../../../features/studio/canonicalFeature'
import type { NativePaneAdapterInput } from '../nativePaneInput'

/** Framework chrome that never participates in presentation identity. */
const FRAMEWORK_PRESENTATION_IGNORE = new Set(['class'])

type CanonicalFeaturePaneOptions = {
  /**
   * Contribution-declared prop keys that change without replacing the presentation
   * (action chrome, local toolbar groups). Event handlers (`on*`) are always ignored.
   */
  ignorePresentationKeys?: readonly string[]
}

function presentationProps(props: Record<string, unknown>, ignore: ReadonlySet<string>) {
  return Object.entries(props).filter(
    ([key]) => !key.startsWith('on') && !FRAMEWORK_PRESENTATION_IGNORE.has(key) && !ignore.has(key)
  )
}

/** Canonical admission only. Each renderer owns its native controller graph. */
export function useCanonicalFeaturePane(
  input: NativePaneAdapterInput,
  kinds: readonly string[],
  renderer: string,
  options?: CanonicalFeaturePaneOptions
) {
  const ignorePresentationKeys = new Set(options?.ignorePresentationKeys ?? [])
  const [pane, setPane] = createSignal<NativeFeaturePane | null>(null)
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null)
  const { previewLocale } = useIdePrefs()
  const parent = getOwner()
  const admission = createMemo(
    () => ({ key: input.key(), session: input.session(), ready: !!input.context() }),
    {
      equals: (a, b) => a.key === b.key && a.session === b.session && a.ready === b.ready
    }
  )
  createEffect(admission, ({ key, session, ready }) => {
    setPane(null)
    setHandle(null)
    if (!ready || !session || !kinds.includes(session.tab.kind)) return
    const lifetime = createNativePaneOwner(input, session, key, setHandle, parent)
    const current = lifetime.current
    const document = () =>
      session.resources.find(resource => resource.kind === 'document') as
        | DocumentResource<unknown>
        | undefined
    const snapshot = lifetime.run(() =>
      createMemo<CanonicalFeatureSnapshot<Record<string, unknown>>>(
        () => {
          const incoming = input.props(),
            context = input.context()
          return {
            kind: session.tab.kind,
            props: { ...incoming, readonly: incoming.readonly ?? context?.readonly },
            locale: previewLocale()
          }
        },
        {
          equals: (a, b) => {
            if (a.kind !== b.kind || a.locale !== b.locale) return false
            const previous = presentationProps(a.props, ignorePresentationKeys)
            const next = presentationProps(b.props, ignorePresentationKeys)
            return (
              previous.length === next.length &&
              previous.every(
                ([key, value], index) =>
                  key === next[index]?.[0] && Object.is(value, next[index]?.[1])
              )
            )
          }
        }
      )
    )
    const model: CanonicalFeatureModel<Record<string, unknown>> = {
      getSnapshot: () => untrack(snapshot),
      subscribe: lifetime.subscribe,
      commands: {
        isCurrent: current,
        document,
        viewState: () => session.snapshotViewState?.() ?? session.viewState,
        updateViewState(edit) {
          if (lifetime.active) session.updateViewState?.(edit)
        },
        panelCache: editorPanelCacheForSession(session),
        setLocale(locale) {
          if (current()) updatePreference('previewLocale', locale)
        },
        emit(name, ...args) {
          if (!current()) return
          const key = name.startsWith('on')
            ? name
            : `on${name.replace(/(^|-)(\w)/g, (_match, _separator, letter: string) => letter.toUpperCase())}`
          const callback = untrack(input.props)[key]
          if (typeof callback === 'function') Reflect.apply(callback, undefined, args)
        },
        codeOptions: () =>
          untrack(() => {
            const context = input.context()
            return {
              lspClient: context?.lspClient,
              lspUri: context?.lspUri,
              colorMode: context?.colorMode,
              theme: context?.theme,
              fontSize: context?.fontSize,
              tabSize: context?.tabSize,
              indentSpaces: context?.indentSpaces
            }
          }),
        connect: lifetime.connect
      }
    }
    lifetime.run(() =>
      createEffect(
        snapshot,
        () => {
          lifetime.publish()
        },
        { defer: true }
      )
    )
    setPane({
      type: 'feature',
      renderer,
      key,
      connectionId: Symbol(renderer),
      model
    })
    return () => {
      try {
        void lifetime.persistTransientState()
      } finally {
        lifetime.dispose()
      }
    }
  })
  return { pane, handle }
}
