import { ARRAY, NONE, STRING } from '@salplabs/json-source/tape'
import { CODE, COLOR, GROUP, LIST, TOGGLE } from '../control'
import { ABSENT, COMMENT, FIELD, PROBLEM } from '../rows'
import type { FormView } from './formView'

export const FORM_COMMANDS = [
  ['nextRow', { key: 'ArrowDown' }],
  ['previousRow', { key: 'ArrowUp' }],
  ['firstRow', { key: 'Home' }],
  ['lastRow', { key: 'End' }],
  ['expand', { key: 'ArrowRight' }],
  ['collapse', { key: 'ArrowLeft' }],
  ['edit', { key: 'Enter' }],
  ['add', { key: 'Enter', primary: true }],
  ['goToDefinition', { key: 'F12' }],
  ['rename', { key: 'F2' }],
  ['selectAlike', { key: 'l', primary: true }],
  ['moveDown', { key: 'ArrowDown', alt: true }],
  ['moveUp', { key: 'ArrowUp', alt: true }],
  ['toggleComment', { key: '/', primary: true }],
  ['duplicate', { key: 'd', primary: true }],
  ['delete', { key: 'Delete' }],
  ['deleteBackward', { key: 'Backspace' }]
] as const

export type FormCommand = (typeof FORM_COMMANDS)[number][0]

const KEYS: Record<string, FormCommand> = {}
for (const [command, bind] of FORM_COMMANDS) {
  const modifier = 'primary' in bind ? 'Mod+' : 'alt' in bind ? 'Alt+' : ''
  KEYS[modifier + bind.key] = command
}

/** The usual keys, for forms that nobody has given others. */
export function commandForKey(event: KeyboardEvent): FormCommand | undefined {
  if (event.shiftKey) return undefined
  const isMod = event.metaKey || event.ctrlKey
  return KEYS[`${isMod ? 'Mod+' : ''}${event.altKey ? 'Alt+' : ''}${event.key}`]
}

export function canRun({ form, host }: FormView, command: FormCommand): boolean {
  const { active, rows } = form
  switch (command) {
    case 'nextRow':
    case 'previousRow':
    case 'firstRow':
    case 'lastRow':
      return rows.count > 0
    case 'expand':
    case 'collapse':
    case 'edit':
      return active !== NONE
    case 'goToDefinition':
      return (
        !!host.goToDefinition &&
        active !== NONE &&
        rows.kind[active] === FIELD &&
        !form.isBroken &&
        form.tape.kind(rows.entry[active]!) === STRING &&
        !!form.schemaOf(active)?.reference
      )
    case 'add':
      return form.canAdd(addOwner(active, form))
    case 'toggleComment':
      return form.canToggleComment
    case 'rename':
      return form.hasName(active) && form.isRemovable(rows.entry[active]!)
    case 'selectAlike':
      return form.hasName(active)
    default:
      return form.targets().some(entry => form.isRemovable(entry))
  }
}

/** The group that something new goes to: the row itself if it is open, or what it is in. */
function addOwner(row: number, form: FormView['form']): number {
  if (row === NONE) return form.root
  return form.hasMembers(row) && !form.isPaged ? form.rows.entry[row]! : form.ownerOf(row)
}

export function run(view: FormView, command: FormCommand): boolean {
  if (!canRun(view, command)) return false
  const { form } = view
  const { active } = form
  switch (command) {
    case 'nextRow':
      view.go(active + 1)
      break
    case 'previousRow':
      // The root is the first row, and what is around it comes before it.
      if (active === 0 && form.canWiden) view.go(view.widen() - 1)
      else view.go(active === NONE ? form.rows.count - 1 : active - 1)
      break
    case 'firstRow':
      view.go(0)
      break
    case 'lastRow':
      view.go(form.rows.count - 1)
      break
    case 'expand':
      if (!form.hasMembers(active)) return false
      if (form.isPaged) view.enter(form.rows.entry[active]!)
      else if (!form.showsMembers(active)) form.setOpen(form.rows.entry[active]!, true)
      else view.go(active + 1)
      break
    case 'collapse':
      if (form.isPaged) view.leave()
      else if (form.rows.parent[active] === NONE && form.canWiden) {
        view.widen()
        view.go(0)
      } else if (form.hasMembers(active) && form.showsMembers(active) && !form.query)
        form.setOpen(form.rows.entry[active]!, false)
      else if (form.rows.parent[active] !== NONE) view.go(form.rows.parent[active]!)
      break
    case 'goToDefinition':
      view.host.goToDefinition!()
      break
    case 'edit':
      use(view, active)
      break
    case 'add':
      view.add(addOwner(active, form))
      break
    case 'rename':
      view.field.rename(active)
      break
    case 'selectAlike':
      form.selectAlike(form.rows.entry[active]!)
      view.invalidate()
      break
    case 'moveDown':
      form.move(1)
      break
    case 'moveUp':
      form.move(-1)
      break
    case 'duplicate':
      form.duplicate()
      break
    case 'toggleComment': {
      const result = form.toggleComment()
      if (typeof result === 'string') view.host.commentError?.(result)
      else if (result !== NONE) view.go(result)
      break
    }
    case 'delete':
    case 'deleteBackward':
      form.remove()
      break
  }
  return true
}

/** What a click on a value or the Enter key does. */
export function use(view: FormView, row: number, part = 0, isSwatch = false): void {
  const { form } = view
  const { rows } = form
  if (rows.kind[row] === COMMENT) return view.field.comment(row)
  if (rows.kind[row] === PROBLEM) {
    const problem = rows.detail[row]!
    const [fix] = form.fixesOf(problem)
    if (fix) form.fix(form.problems[problem]!, fix)
    return
  }
  const control = form.control(row)
  if (control === GROUP || control === LIST) {
    if (rows.kind[row] === ABSENT) form.commitStarter(row)
    else if (form.isPaged) view.enter(rows.entry[row]!)
    else form.setOpen(rows.entry[row]!, !form.showsMembers(row))
    return
  }
  if (!form.isEditable(row)) return
  if (control === TOGGLE) toggle(view, row)
  else if (control === COLOR && isSwatch) view.field.pickColor(row)
  else if (rows.kind[row] === ABSENT && control === CODE) {
    form.commit(row, '')
    view.field.start(form.active)
  } else view.field.start(row, part)
}

export function toggle({ form }: FormView, row: number): void {
  const now = form.rows.kind[row] === ABSENT ? form.schemaOf(row)?.default : form.value(row)
  form.commit(row, now !== true)
}

interface FormMenuItem {
  readonly id: string
  readonly label: string
  readonly icon: string
  readonly command?: FormCommand
  readonly isDanger?: boolean
  run(): void
}

const TYPE_NAMES = {
  string: 'text',
  number: 'a number',
  integer: 'a whole number',
  boolean: 'on or off',
  null: 'nothing',
  object: 'a group',
  array: 'a list'
}

/** What can be done with the active row or the selection. */
export function menuOf(view: FormView): FormMenuItem[][] {
  const { form } = view
  const { active, rows, tape } = form
  if (active === NONE) return []
  const item = (id: string, label: string, icon: string, run: () => void): FormMenuItem => ({
    id,
    label,
    icon,
    run
  })
  const command = (id: FormCommand, label: string, icon: string, isDanger?: boolean) =>
    canRun(view, id)
      ? [{ ...item(id, label, icon, () => void run(view, id)), command: id, isDanger }]
      : []
  // The menu can stay open while somebody else edits the file.
  const place = form.placeAt(active)
  const here = () => form.values.entryOf(place.handle)
  const comment = form.commentIndex(active)
  const editComment =
    comment === NONE || !form.isEditable(active)
      ? []
      : [
          item('editComment', 'Edit comment', 'pencil', () => {
            if (form.active === active && form.commentIndex(active) === comment)
              view.field.comment(active)
          })
        ]
  const kind = rows.kind[active]
  const isField = kind === FIELD
  const entry = rows.entry[active]!
  const fixes = form.problemsOf(active).flatMap(problem => {
    const part = form.partOf(active, problem)
    const offered = form.problems[problem]!
    return form
      .fixesOf(problem)
      .map((fix, index) =>
        item(`fix-${problem}-${index}`, part + fix.title.replaceAll('`', ''), 'wand-sparkles', () =>
          form.fix(offered, fix)
        )
      )
  })
  const groups: FormMenuItem[][] =
    kind === COMMENT
      ? [
          editComment.length
            ? [...editComment, ...command('toggleComment', 'Uncomment', 'message-square')]
            : []
        ]
      : kind === PROBLEM
        ? [fixes]
        : [
            fixes,
            [
              ...command('goToDefinition', 'Go to definition', 'arrow-up-right'),
              ...command('add', form.hasMembers(active) ? 'Add inside' : 'Add next to it', 'plus'),
              ...editComment,
              ...command('toggleComment', 'Comment out', 'message-square'),
              ...command('rename', 'Rename', 'pencil'),
              ...command('duplicate', 'Duplicate', 'copy-plus')
            ],
            form
              .otherTypes(active)
              .map(type =>
                item(`type-${type}`, `Change to ${TYPE_NAMES[type]}`, 'replace', () =>
                  form.commitStarter(form.active, type)
                )
              ),
            [
              ...(isField
                ? [item('copy', 'Copy', 'copy', () => view.host.copy?.(form.copy()!))]
                : []),
              ...(isField && tape.key(entry) >= 0
                ? [
                    item('copyName', 'Copy key', 'key-round', () =>
                      view.host.copy?.(form.nameOf(form.active))
                    )
                  ]
                : []),
              ...command('selectAlike', 'Select all alike', 'list-checks')
            ],
            isField && tape.kind(entry) <= ARRAY && !form.isPaged
              ? [
                  item('openAll', 'Open everything inside', 'unfold-vertical', () =>
                    form.setOpen(here(), true, true)
                  ),
                  item('closeAll', 'Close everything inside', 'fold-vertical', () =>
                    form.setOpen(here(), false, true)
                  )
                ]
              : [],
            [
              ...command('moveUp', 'Move up', 'arrow-up'),
              ...command('moveDown', 'Move down', 'arrow-down'),
              ...command('delete', 'Remove', 'trash-2', true)
            ]
          ]
  return groups.filter(group => group.length)
}
