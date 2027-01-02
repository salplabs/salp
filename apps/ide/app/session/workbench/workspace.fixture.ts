import { createEditorFiles } from '~/files/editorFiles'
import { workspaceDefaults } from '../../../test/editorWorkspace'
import { createSignal } from '@solidjs/signals'
import { vi } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { useWorkspace } from '../../../test/workspace'
import { createEditorCommands } from '~/workbench/editor/editorCommands'
import { editorServices } from '../../../test/editorServices'
import { installFeatureTabProject } from '../../../test/featureTabProject'
import { savesText } from '../../../test/savedFiles'
import type { EditorGroup } from '~/workbench/editor/group'
import type { EditorWorkspaceDependencies } from './workspace'
import { createWorkbenchWorkspace } from './workspace'

export const flushPromises = () => new Promise<void>(resolve => setTimeout(resolve, 0))

/** What a test has to close again, last one first. */
export const cleanups: (() => void | Promise<void>)[] = []
export async function closeWorkspaces() {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  document.body.replaceChildren()
}

/** A tab strip bound to a group; each tab is 100px wide, so its middle half groups tabs. */
export async function bindStrip(group: EditorGroup, tabIds: readonly string[]) {
  const strip = document.body.appendChild(document.createElement('div'))
  strip.dataset.salpTabStrip = ''
  const tabs = strip.appendChild(document.createElement('div'))
  for (const id of tabIds) {
    const tab = tabs.appendChild(document.createElement('div'))
    tab.dataset.tabId = id
    tab.getBoundingClientRect = () => new DOMRect(0, 0, 100, 30)
  }
  const pane = document.body.appendChild(document.createElement('div'))
  const unbind = group.bind({
    tabs,
    insertLine: strip.appendChild(document.createElement('span')),
    content: document.body.appendChild(document.createElement('div')),
    pane
  })
  await whenSettled()
  return { pane, tab: (id: string) => strip.querySelector(`[data-tab-id="${id}"]`)!, unbind }
}

/** The editor workspace of the app with two open text files. */
export async function openWorkspace() {
  const scope = createLifetime()
  const fixture = scope.run(() => {
    const documents = useWorkspace()
    const first = documents.open({ path: 'one.txt', content: '{"one":1}', preview: false }).tab
    const second = documents.open({ path: 'two.txt', content: '{"two":2}', preview: false }).tab
    const close = vi.fn(),
      saveText = vi.fn(async () => true)
    documents.provideServices(() => editorServices({ saveText: savesText(saveText) }))
    const editorGroups = createEditorCommands(documents)
    const editor = editorGroups.commands
    const owner = {}
    const [revision, setRevision] = createSignal(1)
    installFeatureTabProject(
      documents,
      () => owner,
      () => String(revision())
    )
    const session = {
      editorGroups,
      shell: {},
      editor: {
        documents,
        colorMode: 'dark',
        theme: null,
        prefs: {
          fontSize: () => 13,
          tabSize: () => 4,
          indentSpaces: () => null
        },
        language: {
          client: () => null,
          connection: () => null,
          workspace: () => null
        },
        toFileUri: null,
        requestClose: close,
        openPath: vi.fn(),
        selectTab: (select: () => void) => {
          back.push(documents.groupStore.getActiveTab()?.id)
          select()
        },
        openSource: vi.fn(),
        openWith: vi.fn(),
        revealPath: vi.fn(),
        preservesFocus: () => preservesFocus
      },
      command: { resolveProjectFileIcon: null },
      status: { cursor: null, setHints: vi.fn() }
    } as unknown as EditorWorkspaceDependencies
    const back: (string | undefined)[] = []
    let preservesFocus = false
    const workspace = createWorkbenchWorkspace(session)
    const group = (id = documents.focusedGroupId()) =>
      workspace.groups().find(group => group.id === id)!
    return {
      documents,
      setRevision,
      first,
      second,
      workspace,
      group,
      back,
      /** Whether tabs activate without taking the focus. */
      preserveFocus: (value: boolean) => void (preservesFocus = value),
      close,
      saveText,
      files: createEditorFiles({ documents, ...workspaceDefaults() }),
      editor
    }
  })!
  cleanups.push(
    () => fixture.documents.disposeActivation(),
    () => scope.dispose()
  )
  await flushPromises()
  return fixture
}
