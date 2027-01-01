import type { FileOpenTarget } from '@salplabs/ide-core'
import type { FileOpenerDefinition } from '~/shared/fileOpeners'
import type { IdeActionGroup } from '~/utils/actions'
import type { EditorDefinition, EditorParts } from './defineEditor'
import type { EditorDefinitionRegistry, SessionDefinition } from './editorDefinitions'
import type { EditorRecoveryDraft } from './editorTabRecovery'
import type { IdeTab } from './ideTabs'

/** An opener with the kind of the tabs that it opens. */
export type CatalogOpener = FileOpenerDefinition & { editorKind: IdeTab['kind'] }

/** All editors of the app. Those with `load` have their sessions and panes once they are loaded. */
export class EditorCatalog implements EditorDefinitionRegistry {
  readonly openers: readonly CatalogOpener[]
  private readonly loaded = new Map<string, EditorParts>()

  constructor(readonly definitions: readonly EditorDefinition[]) {
    for (const { kind, parts } of definitions) if (parts) this.loaded.set(kind, parts)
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
  async ensure(kind: string): Promise<void> {
    const editor = this.definitions.find(editor => editor.kind === kind)
    if (!editor?.load || this.loaded.has(kind)) return
    this.loaded.set(kind, await editor.load())
  }

  /** Loads the editors that can open a draft whose tab is gone. */
  async ensureRecovery(draft: EditorRecoveryDraft): Promise<void> {
    if (draft.kind === 'session' && draft.editorKind) {
      if (!this.definitions.some(editor => editor.kind === draft.editorKind))
        throw new Error('There is no editor of the kind ' + draft.editorKind)
      await this.ensure(draft.editorKind)
    } else if (draft.kind === 'binary') {
      const openers = this.openers.filter(opener => opener.supports({ path: draft.path }))
      await Promise.all(openers.map(opener => this.ensure(opener.editorKind)))
    }
  }

  get(kind: IdeTab['kind']): SessionDefinition {
    const parts = this.loaded.get(kind)
    if (!parts) throw new Error('No editor definition registered for ' + kind)
    return parts.session
  }

  /** The sessions of the loaded editors. */
  list(): readonly SessionDefinition[] {
    return this.definitions.flatMap(({ kind }) => this.loaded.get(kind)?.session ?? [])
  }

  /** Whether the code of an editor loads on first use. Such an editor takes long to build. */
  isStudio(kind: string): boolean {
    return this.definitions.some(editor => editor.kind === kind && !!editor.load)
  }

  findFileOpener(id: string): CatalogOpener | undefined {
    return this.openers.find(opener => opener.id === id)
  }

  defaultFileOpener(target: FileOpenTarget): CatalogOpener | undefined {
    return this.openers.find(opener => opener.opensByDefault?.(target))
  }

  /** The commands of all editors, as far as they are known without opening one. */
  commands(): readonly IdeActionGroup[] {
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

let installed: EditorCatalog | null = null

/** Gives the app its editors, before the workbench is created. */
export function installEditors(catalog: EditorCatalog): EditorCatalog {
  return (installed = catalog)
}

export function editorCatalog(): EditorCatalog {
  if (!installed) throw new Error('The editors are not installed.')
  return installed
}
