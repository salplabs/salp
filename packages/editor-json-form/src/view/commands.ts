import { ARRAY, NONE } from '@salpland/json-source/tape'
import { CODE, COLOR, GROUP, LIST, TOGGLE } from '../control'
import { toggleProperty } from './propertyComment'
import { starterValue } from '../formValues'
import { ABSENT, COMMENT, FIELD, PROBLEM } from '../rows'
import type { FormView } from './formView'

export type FormCommand =
  | 'nextRow'
  | 'previousRow'
  | 'firstRow'
  | 'lastRow'
  | 'expand'
  | 'collapse'
  | 'edit'
  | 'add'
  | 'rename'
  | 'selectAlike'
  | 'moveDown'
  | 'moveUp'
  | 'duplicate'
  | 'toggleComment'
  | 'delete'
  | 'deleteBackward'

const KEYS: Readonly<Record<string, FormCommand>> = {
  ArrowDown: 'nextRow',
  ArrowUp: 'previousRow',
  Home: 'firstRow',
  End: 'lastRow',
  ArrowRight: 'expand',
  ArrowLeft: 'collapse',
  Enter: 'edit',
  F2: 'rename',
  Delete: 'delete',
  Backspace: 'deleteBackward',
  'Alt+ArrowDown': 'moveDown',
  'Alt+ArrowUp': 'moveUp',
  'Mod+Enter': 'add',
  'Mod+/': 'toggleComment',
  'Mod+d': 'duplicate',
  'Mod+l': 'selectAlike'
}

/** The usual keys, for forms that nobody has given others. */
export function commandForKey(event: KeyboardEvent): FormCommand | undefined {
  if (event.shiftKey) return undefined
  const isMod = event.metaKey || event.ctrlKey
  return KEYS[`${isMod ? 'Mod+' : ''}${event.altKey ? 'Alt+' : ''}${event.key}`]
}

export function canRun({ form }: FormView, command: FormCommand): boolean {
  const { active, rows } = form
  const isField = active !== NONE && rows.kind[active] === FIELD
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
    case 'add':
      return form.canAdd(addOwner(form.active, form))
    case 'toggleComment':
      return (
        !!form.tape.comments &&
        active !== NONE &&
        form.selectedCount <= 1 &&
        form.isEditable(active) &&
        (rows.kind[active] === COMMENT ||
          (isField && !form.isItem(active) && form.isRemovable(rows.entry[active]!)))
      )
    case 'rename':
      return isField && !form.isItem(active) && form.isRemovable(rows.entry[active]!)
    case 'selectAlike':
      return isField && !form.isItem(active)
    default:
      return form.targets().some(entry => form.isRemovable(entry))
  }
}

/** The group that something new goes to: the row itself if it is open, or what it is in. */
export function addOwner(row: number, form: FormView['form']): number {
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
    case 'toggleComment':
      toggleProperty(view)
      break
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
    const [fix] = form.fixesOf(row)
    if (fix) form.fix(row, fix)
    return
  }
  const control = form.control(row)
  if (control === GROUP || control === LIST) {
    if (rows.kind[row] === ABSENT) form.commit(row, starterValue(form.schemaOf(row)))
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

export interface FormMenuItem {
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
  const command = (id: FormCommand, label: string, icon: string, isDanger?: boolean) =>
    canRun(view, id)
      ? [{ id, label, icon, command: id, isDanger, run: () => void run(view, id) }]
      : []
  // The menu can stay open while somebody else edits the file.
  const place = form.placeAt(active)
  const here = () => form.entryOf(place.handle)
  const comment = form.commentIndex(active)
  const editComment =
    comment === NONE || !form.isEditable(active)
      ? []
      : [
          {
            id: 'editComment',
            label: 'Edit comment',
            icon: 'pencil',
            run: () => {
              if (form.active === active && form.commentIndex(active) === comment)
                view.field.comment(active)
            }
          }
        ]
  if (rows.kind[active] === COMMENT)
    return editComment.length
      ? [[...editComment, ...command('toggleComment', 'Uncomment', 'message-square')]]
      : []
  if (rows.kind[active] === PROBLEM) {
    const fixes = form.fixesOf(active).map(({ title }, index) => ({
      id: `fix-${index}`,
      label: title.replaceAll('`', ''),
      icon: 'wand-sparkles',
      run: () => {
        const row = form.rowAt(place)
        const fix = form.fixesOf(row).find(fix => fix.title === title)
        if (fix) form.fix(row, fix)
      }
    }))
    return fixes.length ? [fixes] : []
  }
  const entry = rows.entry[active]!
  const isField = rows.kind[active] === FIELD
  const isGroup = isField && tape.kind(entry) <= ARRAY
  const types = form.otherTypes(active)
  return [
    [
      ...command('add', form.hasMembers(active) ? 'Add inside' : 'Add next to it', 'plus'),
      ...editComment,
      ...command('toggleComment', 'Comment out', 'message-square'),
      ...command('rename', 'Rename', 'pencil'),
      ...command('duplicate', 'Duplicate', 'copy-plus')
    ],
    types.map(type => ({
      id: `type-${type}`,
      label: `Change to ${TYPE_NAMES[type]}`,
      icon: 'replace',
      run: () => void form.commit(form.active, starterValue(form.schemaOf(form.active), type))
    })),
    [
      ...(isField
        ? [
            { id: 'copy', label: 'Copy', icon: 'copy', run: () => view.host.copy?.(form.copy()!) },
            ...(tape.key(entry) >= 0
              ? [
                  {
                    id: 'copyName',
                    label: 'Copy key',
                    icon: 'key-round',
                    run: () => view.host.copy?.(form.nameOf(form.active))
                  }
                ]
              : [])
          ]
        : []),
      ...command('selectAlike', 'Select all alike', 'list-checks')
    ],
    isGroup && !form.isPaged
      ? [
          {
            id: 'openAll',
            label: 'Open everything inside',
            icon: 'unfold-vertical',
            run: () => form.setOpen(here(), true, true)
          },
          {
            id: 'closeAll',
            label: 'Close everything inside',
            icon: 'fold-vertical',
            run: () => form.setOpen(here(), false, true)
          }
        ]
      : [],
    [
      ...command('moveUp', 'Move up', 'arrow-up'),
      ...command('moveDown', 'Move down', 'arrow-down'),
      ...command('delete', 'Remove', 'trash-2', true)
    ]
  ].filter(group => group.length)
}
