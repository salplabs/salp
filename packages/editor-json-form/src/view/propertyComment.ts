import { Strings } from '@salpland/columns'
import { commaAfter, NONE, OBJECT, Tape } from '@salpland/json-source/tape'
import { propertyOf } from '../formSchema'
import { COMMENT } from '../rows'
import type { FormView } from './formView'

// Split the outer block between * and / so even strings and nested comments round trip.
const SPLIT = '**//*/'
const AMBIGUOUS = 'Use one complete quoted property per comment. Edit other forms in Source.'

export function toggleProperty(view: FormView): void {
  const { form, host } = view
  const { tape, rows, active } = form
  const { text } = tape
  const entry = rows.entry[active]!
  const restore = rows.kind[active] === COMMENT
  const owner = restore ? entry : tape.parent(entry)
  const reject = (message = AMBIGUOUS) => host.commentError?.(message)
  if (tape.kind(owner) !== OBJECT || !form.canAdd(owner))
    return reject('Choose an editable object property.')
  if (form.query) return reject('Clear the filter before toggling a comment.')
  const ranges = tape.comments!
  if (!restore) {
    const key = tape.key(entry)
    for (let i = owner + 1; i < tape.after(owner); i = tape.after(i))
      if (i !== entry && tape.key(i) === key)
        return reject('Resolve duplicate keys in Source first.')
    const from = tape.memberStart(entry)
    const comma = commaAfter(tape, owner, entry)
    const to = comma === NONE ? tape.end(entry) : comma + 1
    const body = text.slice(from, to)
    const changes = body.includes('*/')
      ? [{ from, to, insert: text.create('/*' + body.replaceAll('*/', SPLIT) + '*/') }]
      : [
          { from, to: from, insert: text.create('/*') },
          { from: to, to, insert: text.create('*/') }
        ]
    if (form.apply(changes)) view.go(active)
    return
  }

  const index = form.commentIndex(active)
  const from = ranges.start(index)
  if (tape.entryAt(from + 1) !== owner) return reject()
  let to = ranges.end(index)
  const block = text.slice(from, from + 2) === '/*'
  if (block) {
    for (
      let i = index + 1;
      i < ranges.count && ranges.start(i) === to && text.slice(to - 3, to + 3) === SPLIT;
      i++
    )
      to = ranges.end(i)
  } else if (text.slice(to - 1, to) === '\r') to--
  let body = block
    ? text.slice(from + 2, to - 2).replaceAll(SPLIT, '*/')
    : text.slice(from + 2, to).replace(/^ /, '')
  // Parse only on explicit restore. The closing brace also catches an unterminated line comment.
  const part = new Tape('{' + body + '}', new Strings())
  if (part.isBroken || part.count < 2 || part.after(1) !== part.count) return reject()
  const name = part.strings.text(part.key(1))
  const shape = form.shapeOf(owner, form.schemaAt(owner))
  if ((propertyOf(shape, name)?.schema ?? shape?.dynamic?.schema)?.readOnly)
    return reject('This setting is read-only.')
  let previous = NONE
  let next = NONE
  const key = tape.strings.find(name)
  for (let i = owner + 1; i < tape.after(owner); i = tape.after(i)) {
    if (tape.key(i) === key)
      return reject('Rename or remove the active property with this key first.')
    if (tape.memberStart(i) < from) previous = i
    else if (next === NONE) next = i
  }
  const separator = previous === NONE ? NONE : commaAfter(tape, owner, previous)
  const comma = commaAfter(part, 0, 1)
  if (separator >= to && comma !== NONE) body = body.slice(0, comma - 1) + body.slice(comma)
  if (next !== NONE && separator < from && comma === NONE) body += ','
  const changes = [{ from, to, insert: text.create(body) }]
  if (previous !== NONE && (separator === NONE || separator >= to)) {
    const at = tape.end(previous)
    changes.unshift({ from: at, to: at, insert: text.create(',') })
  }
  // Earlier siblings retain their tape positions. The restored member follows immediately.
  if (form.apply(changes))
    view.go(form.reveal(previous === NONE ? owner + 1 : tape.after(previous)))
}
