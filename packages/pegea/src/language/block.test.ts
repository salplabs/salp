import { describe, expect, it } from 'vite-plus/test'
import { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import { insertNewline } from '../model/newline'
import { createSelection, mainRange, singleSelection } from '../model/selection'
import { createBlockLanguage } from './block'

const yaml = createBlockLanguage({
  name: 'yaml',
  lineComment: '#',
  indentation: {
    width: 2,
    increaseAfter: [':'],
    onEnter: {
      continuePrefix: '- ',
      literalBlockMarkers: ['|', '>'],
      literalBlockModifiers: '+-123456789',
      literalIndentDigits: true,
      multilineQuotes: ['single', 'double'],
      flowBrackets: ['[]', '{}'],
      valuePrefixes: ['&', '!']
    }
  }
})

function editor(text: string, caret = text.length) {
  const model = new EditorModel(new EditorDocument(text, yaml))
  model.select(singleSelection(caret))
  const enter = (isSmart = true) =>
    insertNewline(model, { unit: yaml.indentUnit!, tabSize: 4 }, isSmart)
  return { model, enter, text: () => model.text.toString() }
}

describe('Enter in a language of blocks', () => {
  it('continues a list, and leaves it from an item without anything', () => {
    const source = "mobs:\n  - 'zombie # [tag]' # [comment"
    const { model, enter, text } = editor(source)
    enter()
    expect(text()).toBe(`${source}\n  - `)
    enter()
    expect(text()).toBe(`${source}\n`)
    model.undo()
    expect(text()).toBe(`${source}\n  - `)
    model.undo()
    expect(text()).toBe(source)
  })

  it.each([
    ['    description:', '\n      '],
    ['text: |2-\n  - words', '\n  '],
    ['text:\n  |\n  - ', '\n  '],
    ['text:\n  >\n  - words', '\n  '],
    ['text: |\n  first\n    deeper\n  - ', '\n  '],
    ['text: |2\n    deeper\n  - ', '\n  '],
    ['- &literal |\n  - words', '\n  '],
    ['text: "first\n  - words', '\n  '],
    ["text: 'first\n  - words", '\n  '],
    ['text: [\n  - words', '\n  '],
    ['  - key:', '\n      '],
    ['  - key: # comment', '\n      '],
    ['  - key: |', '\n      '],
    ['  - key: |4-', '\n        '],
    ["description: rock 'n roll\nkey:", '\n  '],
    ['label: Wave (east\nitems:\n  - zombie', '\n  - '],
    ['label: A [plain\nitems:\n  - zombie', '\n  - '],
    ['label: [http:"plain]\nitems:\n  - zombie', '\n  - '],
    ['label: She said "hello\nitems:\n  - zombie', '\n  - '],
    ['items:\n  - content ends in |', '\n  - ']
  ])('gives %j the right next line', (source, added) => {
    const { enter, text } = editor(source)
    enter()
    expect(text()).toBe(source + added)
  })

  it.each([
    ['parent:\n  items:\n  - ', 'parent:\n  items:\n  '],
    ['items:\n    - first\n    - ', 'items:\n    - first\n'],
    ['items:\n  - key:\n      - ', 'items:\n  - key:\n    ']
  ])('leaves the list in %j', (source, expected) => {
    const { enter, text } = editor(source)
    enter()
    expect(text()).toBe(expected)
  })

  it('stays inside of an item that has more', () => {
    const { enter, text, model } = editor('- name: x\n  value: y', '- name: x'.length)
    enter()
    expect(text()).toBe('- name: x\n  \n  value: y')
    expect(mainRange(model.selection).head).toBe(12)
  })

  it('goes on behind a text with brackets and quotes that nobody closes', () => {
    const source = 'text: |\n  [literal "text\nmobs:\n  - zombie'
    const { enter, text } = editor(source)
    enter()
    expect(text()).toBe(`${source}\n  - `)
  })

  it('works for several carets, and only starts a line with Shift', () => {
    const { model, enter, text } = editor('- one\n- two')
    model.select(
      createSelection(
        [
          { anchor: 5, head: 5 },
          { anchor: 11, head: 11 }
        ],
        0
      )
    )
    enter()
    expect(text()).toBe('- one\n- \n- two\n- ')
    model.select(singleSelection(14))
    enter(false)
    expect(text()).toBe('- one\n- \n- two\n\n- ')
  })

  it('opens brackets', () => {
    const { enter, text } = editor('a: [1, {}]', 8)
    enter()
    expect(text()).toBe('a: [1, {\n  \n}]')
  })
})
