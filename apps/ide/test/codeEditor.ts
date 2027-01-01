import { EditorDocument, singleSelection, Text } from '@salplabs/pegea'
import { TestServer } from '@salplabs/pegea-lsp/testServer'
import { vi } from 'vitest'
import type * as lsp from 'vscode-languageserver-protocol'
import { createCodeEditor } from '~/workbench/codeEditor/codeEditor'
import type { CodeEditorInput, CodeEditorOptions } from '~/workbench/codeEditor/types'
import { IdeLanguageClient, type LanguageClientOptions } from '~/workbench/lsp/ideLanguageClient'

const cleanups: (() => void)[] = []

/** Tells an editor when it is on the page, like a browser does. Only editors have a size in tests. */
class PageObserver {
  #timer: ReturnType<typeof setTimeout> | undefined
  constructor(private readonly report: () => void) {}
  observe(element: Element): void {
    if (!element.classList.contains('salp-code')) return
    this.#timer = setTimeout(() => (element.isConnected ? this.report() : this.observe(element)))
  }
  unobserve(): void {}
  disconnect(): void {
    clearTimeout(this.#timer)
  }
}

/** Call it after each test. */
export function closeEditors(): void {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  // Tests of the language client alone have no page.
  globalThis.document?.body.replaceChildren()
}

/** Shows an editor in the page. `press` sends a key to it and tells whether something used it. */
export function openEditor(
  input: CodeEditorInput = {},
  options: Partial<Omit<CodeEditorOptions, 'input'>> = {}
) {
  let current = input
  vi.stubGlobal('ResizeObserver', PageObserver)
  const host = createCodeEditor({ ...options, input: () => current })
  const parent = document.body.appendChild(document.createElement('div'))
  host.mount(parent)
  cleanups.push(() => host.dispose())
  const editor = () => host.editor!
  return {
    host,
    parent,
    get editor() {
      return editor()
    },
    get panels() {
      return host.getSnapshot().panels
    },
    text: () => editor().document.text.toString(),
    select: (anchor: number, head = anchor) => editor().model.select(singleSelection(anchor, head)),
    /** The ends of the selected ranges. */
    selection: () =>
      editor().model.selection.ranges.map(({ anchor, head }) =>
        anchor === head ? head : [anchor, head]
      ),
    insert: (from: number, text: string, to = from) =>
      editor().model.edit({ changes: [{ from, to, insert: Text.of(text) }] }),
    update: (change: Partial<CodeEditorInput>) => {
      current = { ...current, ...change }
      host.update()
    },
    press(key: string, init: KeyboardEventInit = {}): boolean {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
      editor().view.content.dispatchEvent(event)
      return event.defaultPrevented
    }
  }
}

export const uriOf = (path: string) => `file:///project/${path}`

/** A language client for a project whose files are only in memory. */
export async function connectProject(
  capabilities: lsp.ServerCapabilities = {},
  files: Record<string, string> = {}
) {
  const documents = new Map<string, EditorDocument>()
  const project = {
    rootUri: 'file:///project',
    toFileUri: uriOf,
    toProjectPath: (uri: string) =>
      uri.startsWith('file:///project/') ? uri.slice('file:///project/'.length) : null,
    documentOf: (path: string) => documents.get(path),
    workspaceDocuments: () => documents,
    loadFile: vi.fn(async (path: string) =>
      path in files ? { path, content: files[path]! } : null
    ),
    openDocument: vi.fn(async (path: string, text: string) => {
      const document = new EditorDocument(text)
      documents.set(path, document)
      return document
    }),
    openLocation: vi.fn(),
    onDiagnostics: vi.fn(),
    knownProblems: vi.fn((): readonly lsp.Diagnostic[] => []),
    onServerLog: vi.fn(),
    storeText: vi.fn(),
    renameFile: vi.fn(async () => true),
    createFile: vi.fn(async () => true as const),
    deleteFile: vi.fn(async () => true),
    layeredDefinitions: vi.fn(
      async (): Promise<Awaited<ReturnType<LanguageClientOptions['layeredDefinitions'] & {}>>> => []
    )
  } satisfies LanguageClientOptions
  const client = new IdeLanguageClient(project)
  const server = new TestServer(true, capabilities)
  await client.connect(server)
  cleanups.push(() => client.disconnect())
  return { client, server, project, documents, files }
}
