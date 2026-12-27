import type { Extension } from '@codemirror/state'
import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { CodeMirrorRuntimeInput } from '../../../app/workbench/codemirror/runtime/types'
import {
  createCodeMirrorDocumentPort,
  createCodeMirrorViewStatePort
} from '../../../app/workbench/codemirror/resourcePorts'
import type { TexturePreviewResolver } from '../../../app/workbench/codemirror/texturePreviewKey'
import { documentResourceFor } from '../../../app/workbench/editor/editorBindings'
import type { ScriptDebugger } from '../../../app/workbench/debugger/scriptDebugger'
import type { GitChangesSource } from '../../../app/workbench/codemirror/gitChangesKey'
import { usePreferenceValues } from '../../../app/utils/idePreferences'
import { menuSectionsFromActions } from '../../../app/utils/contextMenu'
import type { NativePane } from '../../editor/nativePane'
import { codeMirrorPaneHandle } from '../../editor/nativePane'
import { createEditorChrome } from './chrome'
import type { NativePaneAdapterInput } from './nativePaneInput'

let debuggerExtensionFactory:
  | typeof import('../../../app/workbench/debugger/debuggerExtension').debuggerExtension
  | undefined
let debuggerExtensionPromise: Promise<void> | null = null
const scriptPath = /\.[cm]?[jt]s$/i

type GitChangesModule = typeof import('../../../app/workbench/codemirror/gitChanges')
let gitChangesModule: GitChangesModule | undefined
let gitChangesPromise: Promise<void> | null = null

/** Load the change gutter (and its diff engine) once; a failed import is retried on the next request. */
function loadGitChanges() {
  return (gitChangesPromise ??= import('../../../app/workbench/codemirror/gitChanges').then(
    module => {
      gitChangesModule = module
    },
    cause => {
      gitChangesPromise = null
      throw cause
    }
  ))
}

/** Load the debugger extension once; a failed import is retried on the next request. */
function loadDebuggerExtension() {
  return (debuggerExtensionPromise ??=
    import('../../../app/workbench/debugger/debuggerExtension').then(
      module => {
        debuggerExtensionFactory = module.debuggerExtension
      },
      cause => {
        debuggerExtensionPromise = null
        throw cause
      }
    ))
}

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
  const [debuggerReady, setDebuggerReady] = createSignal(!!debuggerExtensionFactory, {
    ownedWrite: true
  })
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
  createEffect(
    () => debugTarget() !== null,
    needed => {
      if (!needed) return
      if (debuggerExtensionFactory) {
        setDebuggerReady(true)
        return
      }
      loadDebuggerExtension().then(
        () => setDebuggerReady(true),
        cause => console.warn('Could not load the script debugger', cause)
      )
    }
  )
  const debugExtensions = createMemo(() => {
    const target = debugTarget()
    return debuggerReady() && debuggerExtensionFactory && target
      ? [debuggerExtensionFactory(target.debug, target.path)]
      : []
  })
  const showGitChanges = usePreferenceValues().editorGitChanges
  const [gitChangesReady, setGitChangesReady] = createSignal(!!gitChangesModule, {
    ownedWrite: true
  })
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
  createEffect(
    () => gitTarget() !== null,
    needed => {
      if (!needed) return
      if (gitChangesModule) {
        setGitChangesReady(true)
        return
      }
      loadGitChanges().then(
        () => setGitChangesReady(true),
        cause => console.warn('Could not load the git change gutter', cause)
      )
    }
  )
  const gitExtensions = createMemo(() => {
    const target = gitTarget()
    if (!gitChangesReady() || !gitChangesModule || !target) return []
    const { source, path, resource } = target
    return [
      gitChangesModule.gitChangeGutter({
        source,
        path,
        dirty: () => !!resource?.snapshot().dirty
      })
    ]
  })
  const extensions = createMemo<Extension[]>(previous => {
    const next = [
      ...((input.props().extensions as Extension[] | undefined) ?? []),
      ...debugExtensions(),
      ...gitExtensions()
    ]
    return previous &&
      next.length === previous.length &&
      next.every((extension, index) => extension === previous[index])
      ? previous
      : next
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
      const failure = input.error()
      if (failure) return { type: 'error', key, message: failure, retry: input.retry }
      return null
    }
    const resource = documentResourceFor(context)
    // Subscribe to Solid's settled canonical publication. The imperative ports
    // below separately read the command draft, including same-interaction edits.
    resource?.read()
    const resolved = { ...(input.props() as CodeMirrorRuntimeInput), extensions: extensions() }
    const document = createCodeMirrorDocumentPort(resource)
    const viewState = createCodeMirrorViewStatePort(
      session.viewState,
      session.updateViewState ? edit => session.updateViewState!(edit) : undefined,
      session.snapshotViewState ? () => session.snapshotViewState!() : undefined
    )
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
      connect: runtime => {
        if (!untrack(() => input.isCurrent(session, key))) return () => {}
        disconnect()
        const paneHandle = codeMirrorPaneHandle(runtime)
        setHandle(paneHandle)
        const chrome = createEditorChrome(() => ({
          hasProject: true,
          dirtyCount: 0,
          editorFocused: true
        }))
        const unregister = input.binding.registerCode(
          () =>
            chrome.menu(
              menuSectionsFromActions(runtime.contextMenuActions(), {
                hasProject: true,
                dirtyCount: resource?.snapshot().dirty ? 1 : 0,
                editorFocused: true
              }),
              `code:${key}`
            ),
          id => {
            void chrome.runMenu(id)
          }
        )
        const publish = () => input.binding.publishCode(runtime.getSnapshot())
        const unsubscribe = runtime.subscribe(publish)
        publish()
        const owner = {
          key,
          session,
          detach: () => {
            if (connected !== owner) return
            connected = undefined
            unsubscribe()
            unregister()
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
