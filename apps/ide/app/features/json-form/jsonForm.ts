import {
  FormDocument,
  type FormIssueSeverity,
  type FormOptions,
  type FormSchema
} from '@salplabs/editor-json-form'
import { FormView, menuOf, type FormCommand, type FormHost } from '@salplabs/editor-json-form/view'
import { NONE } from '@salplabs/json-source/tape'
import type { Hover } from '@salplabs/pegea-lsp'
import type { EditorDocument } from '@salplabs/pegea/document'
import { writeClipboardText, type MenuItem } from '@salplabs/ui'
import { displayKeybindParts, resolveKeybind } from '~/utils/actions'
import { Cell } from '~/utils/cell'
import type { CodeEditorInput } from '~/workbench/codeEditor/types'
import { openCodeField, paintCode } from './formCode'
import { FormSchemas } from './formSchemas'
import { createJsonFormRowActionGroup } from './jsonFormCommands'

export interface JsonFormOptions extends FormOptions {
  readonly filePath?: string
  /** Tells the code fields of this form from those of others. */
  readonly identity: string
  codeOptions?(): Partial<CodeEditorInput>
  commandForKey?(event: KeyboardEvent): FormCommand | undefined
}

/** What there is to say about the active row. */
export interface FormAbout {
  readonly name: string
  readonly text: string
  readonly tone: FormIssueSeverity | 'help'
}

/** The keys of row commands, as the user has set them. */
const shortcutsOf = () =>
  new Map(
    createJsonFormRowActionGroup({}).actions.flatMap(action => {
      const keys = resolveKeybind(action)
      return keys ? [[action.id.slice('jsonForm.'.length), displayKeybindParts(keys)] as const] : []
    })
  )

const NAME_SHARE = 'salp:json-form:name-share'

/** A form for JSON, wherever the IDE has one: the text, its rows, and what the server knows. */
export class JsonForm implements FormHost {
  readonly form: FormDocument
  readonly view: FormView
  readonly schemas: FormSchemas
  readonly about = new Cell<FormAbout | null>(null)
  readonly menuItems = new Cell<readonly (readonly MenuItem[])[]>([])
  readonly commandForKey: FormHost['commandForKey']
  goToDefinition?: () => void
  gesture: FormHost['gesture']
  readonly paintCode = paintCode
  onMoved: (() => void) | undefined
  private hover: Hover | undefined
  private isGone = false

  constructor(
    document: EditorDocument,
    private readonly settings: JsonFormOptions
  ) {
    this.commandForKey = settings.commandForKey
    this.form = new FormDocument(document, settings)
    this.schemas = new FormSchemas(this.form, settings.filePath ?? '')
    this.view = new FormView(this.form, this)
    const share = Number(localStorage.getItem(NAME_SHARE))
    if (share) this.view.setNameShare(share)
    this.view.element.addEventListener('pointerenter', () => void this.loadHover(), { once: true })
  }

  /** Nobody needs the explanations before there is a pointer on the form, or before they ask. */
  private async loadHover(): Promise<Hover | undefined> {
    const { hoverProblems } = await import('./formHover')
    if (!this.isGone) return (this.hover ??= hoverProblems(this.view))
  }

  /** A popup about a row is not a part of the form, so it would stay when the form hides. */
  hideHover(): void {
    this.hover?.hide()
  }

  setReadonly(isReadonly: boolean): void {
    if (this.form.isReadonly === isReadonly) return
    // What somebody has typed so far is still theirs.
    this.view.field.finish(true)
    this.form.isReadonly = isReadonly
    this.view.refresh()
  }

  /** Opens the list of what fits as soon as that is known, unless the user has moved on by then. */
  addOnceKnown(): void {
    const { form, schemas, view } = this
    schemas.onWaiting = schemas.isWaiting ? () => this.addOnceKnown() : undefined
    const isUntouched = form.active <= 0 && document.activeElement === view.element
    if (!schemas.isWaiting && isUntouched) view.add(form.root)
  }

  // What the view asks for

  options(entry: number) {
    return this.schemas.options(entry)
  }

  openCode(parent: HTMLElement, row: number, leave: (isApplied: boolean, step?: 1 | -1) => void) {
    const { identity, filePath = '', codeOptions } = this.settings
    const options = codeOptions?.() ?? {}
    return openCodeField(parent, { form: this.form, row, leave, identity, filePath, options })
  }

  menu(): void {
    const { form } = this
    const shortcuts = shortcutsOf()
    const groups: MenuItem[][] = menuOf(this.view).map(group =>
      group.map(({ id, label, icon, command, isDanger, run }) => ({
        id,
        label,
        iconName: icon,
        danger: isDanger,
        shortcuts: command && shortcuts.get(command),
        onSelect: run
      }))
    )
    // For those who can't point at the row.
    if (form.active !== NONE && form.severityOf(form.active))
      groups.unshift([
        {
          id: 'explain',
          label: 'Show what is wrong',
          iconName: 'circle-alert',
          onSelect: () => void this.explain(form.active)
        }
      ])
    this.menuItems.set(groups)
  }

  copy(text: string): void {
    void writeClipboardText(text)
  }

  drawn(first: number, last: number): void {
    this.schemas.show(first, last)
  }

  private async explain(row: number): Promise<void> {
    const hover = await this.loadHover()
    const { form } = this
    if (row === form.active && form.severityOf(row)) await hover?.showAt(row)
  }

  commentError(text: string): void {
    this.warn('Comment', text)
  }

  /** Says something at the bottom, until another row is active. */
  warn(name: string, text: string): void {
    this.about.set({ name, text, tone: 'warning' })
  }

  moved(): void {
    this.hideHover()
    this.describe()
    this.onMoved?.()
  }

  resized(share: number): void {
    localStorage.setItem(NAME_SHARE, share.toFixed(3))
  }

  private describe(): void {
    const { form } = this
    const { active } = form
    const { now } = this.about
    if (active === NONE) {
      if (now) this.about.set(null)
      return
    }
    const about = this.aboutRow(active)
    if (about.name !== now?.name || about.text !== now.text || about.tone !== now.tone)
      this.about.set(about)
  }

  private aboutRow(row: number): FormAbout {
    const { form } = this
    if (form.selectedCount > 1)
      return {
        name: `${form.selectedCount} selected`,
        text: 'What you type goes into all of them.',
        tone: 'help'
      }
    const severity = form.severityOf(row)
    if (severity) {
      const problem = form.problemsOf(row).find(at => form.problems[at]!.severity === severity)!
      const { help } = form.problems[problem]!
      const message = form.messageOf(row, problem)
      return { name: '', text: help ? `${message} ${help}` : message, tone: severity }
    }
    const schema = form.schemaOf(row)
    return { name: form.isItem(row) ? '' : form.nameOf(row), text: textOf(schema), tone: 'help' }
  }

  dispose(): void {
    this.isGone = true
    this.hover?.dispose()
    this.view.dispose()
    this.schemas.dispose()
    this.form.dispose()
  }
}

function textOf(schema: FormSchema | null): string {
  if (!schema) return ''
  const { title, constraints, default: usual } = schema
  const description = schema.description === title ? '' : schema.description
  const { minimum, maximum } = constraints
  const facts: string[] = []
  if (minimum !== undefined && maximum !== undefined) facts.push(`${minimum} to ${maximum}`)
  else if (minimum !== undefined) facts.push(`At least ${minimum}`)
  else if (maximum !== undefined) facts.push(`At most ${maximum}`)
  if (usual !== undefined && usual !== null && typeof usual !== 'object' && usual !== '')
    facts.push(`Default ${String(usual)}`)
  const text = facts.join(' · ')
  return description && text ? `${description} (${text})` : (description ?? '') || text
}
