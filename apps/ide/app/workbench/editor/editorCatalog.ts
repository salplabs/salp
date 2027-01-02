import { describeTabs } from '~/workbench/tabs/tabs'
import type { EditorFileCategory } from '~/files/editorDefaults'
import type { FileOpenTarget } from '@salplabs/ide-core'
import { canOpen, type FileOpenerDefinition } from '~/files/fileOpeners'
import type { AppActionGroup } from '~/shell/actions/actions'
import type { EditorDefinition, EditorParts } from './defineEditor'
import type { SessionDefinition } from './editorDefinitions'
import type { EditorRecoveryDraft } from '~/workbench/tabs/editorTabRecovery'
import type { EditorTab } from '~/workbench/tabs/editorTabs'

/** An opener with the kind of the tabs that it opens. */
type CatalogOpener = FileOpenerDefinition & { editorKind: EditorTab['kind'] }

/** All editors of the app. Those with `load` have their sessions and panes once they are loaded. */
export class EditorCatalog {
  readonly tabs = describeTabs(kind => this.byKind.get(kind)?.tab)
  readonly categories: readonly EditorFileCategory[]
  readonly openers: readonly CatalogOpener[]
  private readonly byKind: ReadonlyMap<string, EditorDefinition>
  private readonly loading = new Map<string, Promise<void>>()
  private readonly loaded = new Map<string, EditorParts>()

  constructor(readonly definitions: readonly EditorDefinition[]) {
    this.definitions = Object.isFrozen(definitions) ? definitions : Object.freeze([...definitions])
    this.byKind = new Map(definitions.map(editor => [editor.kind, editor]))
    for (const { kind, parts } of definitions) if (parts) this.loaded.set(kind, parts)
    this.categories = definitions
      .flatMap(editor => editor.categories ?? [])
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    this.openers = definitions.flatMap(editor =>
      (editor.openers ?? []).map(opener => ({
        ...opener,
        editorKind: editor.kind,
        open: editor.load ? this.openOnceLoaded(editor, opener) : opener.open
      }))
    )
  }

  /** The parts of an editor that has loaded. */
  parts(kind: string): EditorParts | undefined {
    return this.loaded.get(kind)
  }

  /** Loads an editor. A failed load can be tried again. */
  ensure(kind: string): Promise<void> {
    const editor = this.byKind.get(kind)
    if (!editor?.load || this.loaded.has(kind)) return Promise.resolve()
    const pending = this.loading.get(kind)
    if (pending) return pending
    const load = async () => {
      this.loaded.set(kind, await editor.load())
    }
    const request = load()
    this.loading.set(kind, request)
    const clear = () => this.loading.delete(kind)
    void request.then(clear, clear)
    return request
  }

  get(kind: EditorTab['kind']): SessionDefinition {
    const parts = this.loaded.get(kind)
    if (!parts) throw new Error('No editor definition registered for ' + kind)
    return parts.session
  }

  /** The sessions of the loaded editors. */
  list(): readonly SessionDefinition[] {
    return this.definitions.flatMap(({ kind }) => this.loaded.get(kind)?.session ?? [])
  }

  paneLifetime(kind: string) {
    return this.byKind.get(kind)?.paneLifetime ?? 'shared'
  }

  /** The editor that takes a draft without a stored tab. */
  tabForDraft(draft: EditorRecoveryDraft): EditorTab | null {
    for (const { tab } of this.definitions) {
      const opened = tab.openDraft?.(draft)
      if (opened) return opened
    }
    return null
  }

  findFileOpener(id: string, target?: FileOpenTarget): CatalogOpener | undefined {
    return this.openers.find(opener => opener.id === id && (!target || canOpen(opener, target)))
  }

  /** The commands of all editors, as far as they are known without opening one. */
  commands(): readonly AppActionGroup[] {
    return this.definitions.flatMap(
      ({ kind, commands }) =>
        commands?.() ?? this.loaded.get(kind)?.session.actionAdapter.createSettingsGroups?.() ?? []
    )
  }

  private openOnceLoaded(
    editor: EditorDefinition,
    opener: FileOpenerDefinition
  ): FileOpenerDefinition['open'] {
    const { open } = opener
    return (
      open &&
      (async (request, host) => {
        const isCurrent = () => request.isCurrent?.() !== false
        if (!isCurrent()) return
        try {
          await this.ensure(editor.kind)
        } catch (error) {
          if (isCurrent()) throw error
        }
        if (isCurrent()) await open(request, host)
      })
    )
  }
}
