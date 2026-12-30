import { EditorDocument, Text } from '@salpland/pegea/document'
import {
  FormDocument,
  formSchemaFromEditorModel,
  StringMatches,
  type FormSchema
} from '../../src/index'
import { FormView } from '../../src/view/index'

/** The page that `bench/browser.mjs` drives. */
let document_: EditorDocument
let form: FormDocument
let view: FormView

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))

const numbers = new Int32Array(4096)
/** Always the same work. How long it takes says how fast the computer runs right now. */
function work(): void {
  let hash = 1
  for (let index = 0; index < 150_000; index++) {
    hash = Math.imul(hash ^ index, 16_777_619)
    numbers[(hash >>> 8) & 4095]! += hash
  }
}

/** An entity with as many component groups. Each has about 40 values. */
function entity(count: number): string {
  const groups: Record<string, unknown> = {}
  for (let index = 0; index < count; index++) {
    const group: Record<string, unknown> = {}
    for (let at = 0; at < 6; at++)
      group[`minecraft:behavior.example_${at}`] = {
        priority: at,
        speed_multiplier: 1.25,
        must_reach: at % 2 === 0,
        name: `value ${index}`,
        filters: { test: 'is_family', subject: 'other', value: 'player' }
      }
    groups[`salp:group_${index}`] = group
  }
  return JSON.stringify({ format_version: '1.21.0', groups }, null, 2)
}

/** One property the way the language server describes it. */
const property = (name: string, types: string[], more: object = {}) => ({
  name,
  title: null,
  description: `What ${name} does, in a sentence that is about as long as the usual ones are.`,
  values: [],
  value_descriptions: {},
  value_options: [],
  types,
  default_snippets: [],
  deprecated: false,
  do_not_suggest: false,
  read_only: false,
  required: false,
  properties: [],
  ...more
})
const model = (properties: object[]) =>
  formSchemaFromEditorModel({ properties, dynamicProperties: null } as never)

/** Groups of the same kind share their schema: 200 components, as many as an entity can have. */
const SCHEMAS: Record<string, FormSchema> = {
  file: model([property('format_version', ['string']), property('groups', ['object'])]),
  group: model(
    Array.from({ length: 200 }, (_, at) =>
      property(`minecraft:${at < 100 ? 'behavior.example' : 'component'}_${at}`, ['object'])
    )
  ),
  component: model([
    property('priority', ['integer'], { constraints: { minimum: 0, maximum: 10 } }),
    property('speed_multiplier', ['number'], { default: 1 }),
    property('must_reach', ['boolean']),
    property('name', ['string']),
    property('filters', ['object']),
    property('cooldown', ['number'], { required: true })
  ]),
  filter: model([
    property('test', ['string'], {
      value_options: ['is_family', 'has_tag'].map(value => ({ value }))
    }),
    property('subject', ['string']),
    property('value', ['string'])
  ])
}
const schemaOf = (pointer: string): FormSchema | null => {
  const depth = pointer ? pointer.split('/').length - 1 : 0
  return [SCHEMAS.file, null, SCHEMAS.group, SCHEMAS.component, SCHEMAS.filter][depth] ?? null
}

/** Answers what the form wants to know, as the language server does. */
function answer(first: number, last: number, count: number): void {
  const ids = form.wanted(first, last)
  const schemas = ids.map(id => schemaOf(form.tape.pointer(form.entryOf(id))))
  form.setModels(ids, schemas, document_.version, problems(count))
}

/** A problem in every fourth group. */
function problems(count: number, text = 'is not a name') {
  const issues = new Map<string, { message: string; severity: 'error' }[]>()
  for (let index = 0; index < count; index += 4)
    issues.set(`/groups/salp:group_${index}/minecraft:behavior.example_0/name`, [
      { message: `\`value ${index}\` ${text}`, severity: 'error' }
    ])
  return issues
}

let source = ''
let folds: string[] = []
let shown: readonly [number, number] = [0, 0]
let groups = 0
let edits = 0
const pointer = (type: string, target: Element, clientX: number, clientY: number) =>
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, clientX, clientY, pointerId: 1, pointerType: 'mouse' })
  )
const lines = () => [...view.rowsElement.querySelectorAll<HTMLElement>('.form-row')]
let grabbed: Element

const tape_ = (pointer: string) => form.tape.find(pointer)
const memberOf = (_frame: number) => form.tape.after(form.tape.find('/groups/salp:group_1') + 1)

const actions: Record<string, (frame: number) => void> = {
  work,
  line: frame => (view.element.scrollTop += frame % 200 < 100 ? 28 : -28),
  page: frame => (view.element.scrollTop += frame % 40 < 20 ? 800 : -800),
  jump: frame => (view.element.scrollTop = ((frame * 7919) % 400) * 1000),
  arrow: frame => view.go(form.active + (frame % 200 < 100 ? 1 : -1)),
  hover: frame => {
    const all = lines()
    pointer('pointerover', all[(frame * 7) % all.length]!.children[0]!, 100, 100)
  },
  number: frame => pointer('pointermove', grabbed, 700 + (frame % 200), 100),
  type: () => {
    // A character in a text that is above everything else.
    edits++
    const at = form.tape.end(1) - 2
    document_.edit({
      changes: [{ from: at, to: at + 1, insert: Text.of(String(edits % 10)) }]
    })
  },
  open: frame => {
    const entry = form.tape.find('/groups/salp:group_1')
    form.setOpen(entry, frame % 2 === 0)
  },
  add: frame => {
    const entry = form.tape.find('/groups/salp:group_1')
    if (frame % 2) form.edit({ kind: 'remove', pointer: '/groups/salp:group_1/extra' })
    else form.addMember(entry, 'extra', 1)
  },
  search: frame => form.setQuery('example_1'.slice(0, 1 + (frame % 9))),
  // As the search does it with every key: finds all, and shows one.
  'find strings': frame => {
    const matches = new StringMatches(form, 'player'.slice(0, 1 + (frame % 6)))
    matches.at(matches.count - 1)
  },
  'replace strings': frame => {
    const [from, to] = frame % 2 ? ['mob', 'player'] : ['player', 'mob']
    new StringMatches(form, from!).replace(to!)
  },
  problems: frame => form.setIssues(problems(groups, frame % 2 ? 'is not a name' : 'is no name')),
  'all open': frame => form.setOpen(0, frame % 2 === 0, true),
  move: frame => {
    const { tape } = form
    form.moveTo(tape.find(`/groups/salp:group_1/${tape.keyText(memberOf(frame))}`), 0)
  },
  'edit many': frame => {
    if (!form.selectedCount)
      form.selectAlike(tape_('/groups/salp:group_1/minecraft:behavior.example_0/priority'))
    form.commit(
      form.rows.of(tape_('/groups/salp:group_1/minecraft:behavior.example_0/priority')),
      frame % 7
    )
  },
  undo: frame => (frame % 2 ? form.redo() : form.undo()),
  // As the app does it: the form stays, and catches up with the text.
  'switch tab': () => {
    const { parentElement } = view.element
    view.element.remove()
    form.pause()
    form.resume()
    parentElement!.append(view.element)
    view.restoreScroll()
  }
}

// The app has shown text long before it opens a form, so the first fonts are not a part of that.
const text = document.createElement('p')
text.innerHTML = 'Text <b style="font-weight:500">Text</b> <i>Text</i>'
document.body.append(text)
text.getBoundingClientRect()
text.remove()

Object.assign(globalThis, {
  bench: {
    isReady: true,
    nextFrame,
    /** The file and its folds, which the app has before it opens a form. */
    prepare(count: number, comments = false): void {
      source = entity(count)
      if (comments)
        source = source
          .replaceAll('"priority":', '// Behavior order\n          "priority":')
          .replaceAll('"speed_multiplier": 1.25,', '"speed_multiplier": 1.25, // Speed')
      groups = count
      folds = ['', '/groups']
      for (let index = 0; index < count; index++) {
        const group = `/groups/salp:group_${index}`
        folds.push(group)
        for (let at = 0; at < 6; at++)
          folds.push(
            `${group}/minecraft:behavior.example_${at}`,
            `${group}/minecraft:behavior.example_${at}/filters`
          )
      }
      // As they come from where the app keeps them.
      folds = JSON.parse(JSON.stringify(folds)) as string[]
    },
    /** From the text to the first rows on the screen. */
    async open(): Promise<void> {
      document_ = new EditorDocument(source)
      form = new FormDocument(document_, { comments: true, open: folds })
      view = new FormView(form, { drawn: (first, last) => (shown = [first, last]) })
      document.getElementById('form')!.append(view.element)
      await nextFrame()
    },
    /** The first answer of the language server, which only knows what is on the screen. */
    async schemas(): Promise<void> {
      answer(...shown, groups)
      await nextFrame()
    },
    /** Everything else that somebody sees in the course of time. */
    async learn(): Promise<void> {
      answer(0, form.rows.count, groups)
      await nextFrame()
    },
    look(top: number): void {
      view.element.scrollTop = top
      view.focus()
    },
    grab(): void {
      const row = lines().find(line => line.className.includes('form-number'))!
      grabbed = row.children[1]!
      pointer('pointerdown', grabbed, 600, 100)
      pointer('pointermove', grabbed, 610, 100)
    },
    drop: () => pointer('pointerup', grabbed, 700, 100),
    async run(action: string, frames: number): Promise<void> {
      for (let frame = 0; frame < frames; frame++) {
        actions[action]!(frame)
        await nextFrame()
      }
    },
    endSearch: () => form.setQuery(''),
    openAll: () => form.setOpen(0, true, true),
    close(): void {
      view.dispose()
      form.dispose()
      document_ = view = form = grabbed = undefined as never
    },
    counts: () => ({
      rows: form.rows.count,
      elements: view.element.querySelectorAll('*').length
    })
  }
})
