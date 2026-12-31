import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { CodeEditorInput, EditorFeature } from '../../../app/workbench/codeEditor/types'
import { viewStateOf } from '../../../app/workbench/codeEditor/viewState'
import { cursorDetail } from '../../../app/workbench/codeEditor/cursorDetail'
import type { TexturePreviewResolver } from '../../../app/workbench/codeEditor/texturePreviewKey'
import { documentResourceFor } from '../../../app/workbench/editor/editorBindings'
import type { ScriptDebugger } from '../../../app/workbench/debugger/scriptDebugger'
import type { GitChangesSource } from '../../../app/workbench/codeEditor/gitChangesKey'
import { usePreferenceValues } from '../../../app/utils/idePreferences'
import { editorMenuSections } from './editorMenuSections'
import type { NativePane } from '../../editor/nativePane'
import { menuGroups } from '../../shell/menuItems'
import type { EditorCode } from './group'
import type { NativePaneAdapterInput } from './nativePaneInput'
import { waitForText } from './waitForText'

const scriptPath = /\.[cm]?[jt]s$/i

/** A module that is loaded once it is needed. A failed import is retried with the next request. */
function lazyModule<Module>(load: () => Promise<Module>, failure: string) {
  let loaded: Module | undefined
  let pending: Promise<void> | null = null
  /** The module as long as it is needed, and undefined until it is there. */
  return (isNeeded: () => boolean): (() => Module | undefined) => {
    const [arrival, setArrival] = createSignal(0, { ownedWrite: true })
    createEffect(isNeeded, needed => {
      if (!needed || loaded) return
      pending ??= load().then(
        value => {
          loaded = value
        },
        cause => {
          pending = null
          throw cause
        }
      )
      pending.then(
        () => setArrival(count => count + 1),
        cause => console.warn(failure, cause)
      )
    })
    return () => {
      arrival()
      return isNeeded() ? loaded : undefined
    }
  }
}
const useDebuggerFeature = lazyModule(
  () => import('../../../app/workbench/debugger/debuggerFeature'),
  'Could not load the script debugger'
)
const useGitChanges = lazyModule(
  () => import('../../../app/workbench/codeEditor/gitChanges'),
  'Could not load the git change gutter'
)

type NativeTextPaneServices = {
  texturePreview?: TexturePreviewResolver
  debugger?: ScriptDebugger | null
  gitChanges?: GitChangesSource | null
}

/** Canonical session data crosses this boundary; Solid owns all text rendering. */
export function useNativeTextPane(
  input: NativePaneAdapterInput,
  services: NativeTextPaneServices = {}
) {
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null, { ownedWrite: true })
  const debugTarget = createMemo(
    () => {
      const tab = input.context()?.tab
      if (tab?.kind !== 'file') return null
      const path = tab.path
      const debug = services.debugger
      return debug?.available() && path && scriptPath.test(path) ? { debug, path } : null
    },
    { equals: (previous, next) => previous?.debug === next?.debug && previous?.path === next?.path }
  )
  const debuggerModule = useDebuggerFeature(() => debugTarget() !== null)
  const debugFeature = createMemo(() => {
    const target = debugTarget()
    return target && debuggerModule()?.debuggerFeature(target.debug, target.path)
  })
  const showGitChanges = usePreferenceValues().editorGitChanges
  // Keyed by file and resource so unrelated context updates never rebuild the gutter or refetch its base.
  const gitTarget = createMemo(
    () => {
      const context = input.context()
      const source = services.gitChanges
      if (!source || !showGitChanges() || context?.tab.kind !== 'file' || !context.tab.path)
        return null
      return { source, path: context.tab.path, resource: documentResourceFor(context) }
    },
    {
      equals: (previous, next) =>
        previous?.source === next?.source &&
        previous?.path === next?.path &&
        previous?.resource === next?.resource
    }
  )
  const gitModule = useGitChanges(() => gitTarget() !== null)
  const gitFeature = createMemo(() => {
    const target = gitTarget()
    if (!target) return null
    const { source, path, resource } = target
    return gitModule()?.gitChanges({ source, path, dirty: () => !!resource?.snapshot().dirty })
  })
  // The editor starts features again when the list has others.
  const features = createMemo<EditorFeature[]>(previous => {
    const next = [
      ...((input.props().features as EditorFeature[] | undefined) ?? []),
      debugFeature(),
      gitFeature()
    ].filter(feature => !!feature)
    return previous &&
      next.length === previous.length &&
      next.every((feature, index) => feature === previous[index])
      ? previous
      : next
  })
  // The editor follows the text by itself, so a key must not reach it from here. It still has to
  // hear when the text has arrived, and of an undo that waited for other files.
  const resource = createMemo(() => {
    const context = input.context()
    return context ? documentResourceFor(context) : undefined
  })
  // A text that is there stays the same while its value is still parsed.
  const awaitsText = createMemo(() => {
    const document = resource()
    return !!document?.loading.value && !document.document?.text.length
  })
  const failure = createMemo(() => {
    const document = resource()
    const state = document && waitForText(document, input.key())
    return state?.type === 'error' ? state : null
  })
  const restored = createMemo(() => {
    void resource()?.revision.value
    return resource()?.historyRestore?.()
  })
  const connectionId = Symbol('native-text-pane')
  let connected: { key: string; session: EditorSession; detach(): void } | undefined
  const disconnect = () => connected?.detach()
  const pane = createMemo<NativePane | null>(() => {
    const context = input.context(),
      session = input.session(),
      key = input.key()
    if (context?.tab.kind !== 'file' || !session) {
      if (input.loading()) return { type: 'loading', key, message: 'Loading editor…' }
      const message = input.error()
      if (message) return { type: 'error', key, message, retry: input.retry }
      return null
    }
    const failed = failure()
    if (failed) return failed
    const document = resource()
    awaitsText()
    restored()
    const resolved: CodeEditorInput = { ...input.props(), features: features() }
    const viewState = viewStateOf(session)
    return {
      type: 'text',
      key,
      connectionId,
      options: {
        input: () => resolved,
        document: () => document,
        viewState: () => viewState,
        texturePreview: services.texturePreview,
        onCursor: context.onCursor
      },
      connect: editor => {
        if (!untrack(() => input.isCurrent(session, key))) return () => {}
        disconnect()
        setHandle(editor.handle)
        const surroundings: Omit<EditorCode, 'panels' | 'error'> = {
          menu: () =>
            menuGroups(
              editorMenuSections(editor.contextMenuActions(), {
                hasProject: true,
                dirtyCount: document?.snapshot().dirty ? 1 : 0,
                editorFocused: true
              })
            ),
          detail: () => (editor.editor ? cursorDetail(editor.editor.model) : undefined)
        }
        const show = () => input.binding.showCode({ ...surroundings, ...editor.getSnapshot() })
        const unsubscribe = editor.subscribe(show)
        show()
        const owner = {
          key,
          session,
          detach: () => {
            if (connected !== owner) return
            connected = undefined
            unsubscribe()
            input.binding.showCode(null)
            setHandle(null)
          }
        }
        connected = owner
        return owner.detach
      }
    }
  })
  createEffect(
    () => ({ key: input.key(), session: input.session() }),
    ({ key, session }) => {
      if (connected && (connected.key !== key || connected.session !== session)) disconnect()
    }
  )
  onCleanup(disconnect)
  // Structural ports keep the adapter boundary readonly; their graph is native.
  return { pane, handle }
}
