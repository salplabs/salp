import { isProjectTypesPath } from '@salplabs/ide-runtime/protocol'
import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js'
import type { CodeEditorInput, EditorFeature } from '../../../app/workbench/codeEditor/types'
import { languageFromPath } from '../../../app/workbench/codeEditor/editorLanguage'
import { viewStateOf } from '../../../app/workbench/codeEditor/viewState'
import { cursorDetail } from '../../../app/workbench/codeEditor/cursorDetail'
import type { TexturePreviewResolver } from '../../../app/workbench/codeEditor/texturePreviewKey'
import { documentResourceFor } from '../../../app/workbench/editor/editorBindings'
import type { ScriptDebugger } from '../../../app/workbench/debugger/scriptDebugger'
import type { GitChangesSource } from '../../../app/workbench/codeEditor/gitChangesKey'
import { usePreferenceValues } from '../../../app/utils/idePreferences'
import { editorMenuSections } from './editorMenuSections'
import { shallowEqual } from '~/utils/shallowEqual'
import type { IdeFileTab } from '~/workbench/editor/ideTabs'
import type { PaneStatus, TextPane } from '~/workbench/editor/editorPane'
import { menuGroups } from '../../shell/menuItems'
import type { EditorCode, SessionPane } from '~/workbench/editor/paneInput'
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
    return createMemo(() => {
      arrival()
      return isNeeded() ? loaded : undefined
    })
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

type TextPaneServices = {
  texturePreview?: TexturePreviewResolver
  debugger?: ScriptDebugger | null
  gitChanges?: GitChangesSource | null
}

/** The text of a file, for the editor that the workbench keeps for all text tabs. */
export function textPane(
  pane: SessionPane<IdeFileTab>,
  services: TextPaneServices = {}
): Accessor<TextPane | PaneStatus> {
  const { session, key, context } = pane
  const { path } = session.tab
  const resource = documentResourceFor(session)
  const debuggerModule = useDebuggerFeature(
    () => !!services.debugger?.available() && scriptPath.test(path)
  )
  const debugFeature = createMemo(() => debuggerModule()?.debuggerFeature(services.debugger!, path))
  const showGitChanges = usePreferenceValues().editorGitChanges
  const gitModule = useGitChanges(() => !!services.gitChanges && !!path && showGitChanges())
  const gitFeature = createMemo(() =>
    gitModule()?.gitChanges({
      source: services.gitChanges!,
      path,
      dirty: () => !!resource?.snapshot().dirty
    })
  )
  // The editor starts features again when the list has others.
  const features = createMemo<EditorFeature[]>(
    () => [debugFeature(), gitFeature()].filter(feature => !!feature),
    { equals: shallowEqual }
  )
  // The editor follows the text by itself, so a key must not reach it from here. It still has to
  // hear when the text has arrived, and of an undo that waited for other files.
  const failure = createMemo(() => {
    const state = resource && waitForText(resource, key)
    return state?.type === 'error' ? state : null
  })
  // A text that is there stays the same while its value is still parsed.
  const awaitsText = createMemo(() => !!resource?.loading.value && !resource.document?.text.length)
  const restored = createMemo(() => {
    void resource?.revision.value
    return resource?.historyRestore?.()
  })
  const connectionId = Symbol('text')
  const viewState = viewStateOf(session)
  let disconnect = () => {}
  onCleanup(() => disconnect())
  return createMemo(() => {
    const failed = failure()
    if (failed) return failed
    awaitsText()
    restored()
    const { readonly, lspClient, lspUri, fontSize, tabSize, indentSpaces, onCursor } = context()
    const input: CodeEditorInput = {
      documentKey: session.tab.id,
      language: languageFromPath(path),
      readonly: readonly || isProjectTypesPath(path),
      lspClient,
      lspUri,
      filePath: path,
      fontSize,
      tabSize,
      indentSpaces,
      features: features()
    }
    return {
      type: 'text',
      key,
      connectionId,
      options: {
        input: () => input,
        document: () => resource,
        viewState: () => viewState,
        texturePreview: services.texturePreview,
        onCursor
      },
      connect(editor) {
        if (!pane.isCurrentNow()) return () => {}
        disconnect()
        const release = pane.connect(editor.handle)
        const surroundings: Omit<EditorCode, 'panels' | 'error'> = {
          menu: () =>
            menuGroups(
              editorMenuSections(editor.contextMenuActions(), {
                hasProject: true,
                dirtyCount: resource?.snapshot().dirty ? 1 : 0,
                editorFocused: true
              })
            ),
          detail: () => (editor.editor ? cursorDetail(editor.editor.model) : undefined)
        }
        const show = () => pane.showCode({ ...surroundings, ...editor.getSnapshot() })
        const unsubscribe = editor.subscribe(show)
        show()
        let isConnected = true
        return (disconnect = () => {
          if (!isConnected) return
          isConnected = false
          unsubscribe()
          pane.showCode(null)
          release()
        })
      }
    }
  })
}
