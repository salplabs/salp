import { EditorDocument } from '@salplabs/pegea/document'
import { describe, expect, it, vi } from 'vite-plus/test'
import { FlowLayoutFile } from './layoutFile'

type Places = [string, [number, number]][]
const layout = (places: Places, collapsed: string[] = []) => ({
  places: new Map(places),
  collapsed: new Set(collapsed)
})

function open(source: string) {
  const document = new EditorDocument(source)
  const file = new FlowLayoutFile(document)
  const write = (key: string, value: ReturnType<typeof layout>) => {
    const changes = file.write(key, value)
    document.edit({ changes })
    return changes
  }
  return { document, file, write, text: () => document.text.toString() }
}

describe('the layout file', () => {
  it('starts empty and reads back what was written', () => {
    const { file, write, text } = open('')
    expect(file.read('a.json')).toBeNull()
    write('a.json', layout([['/events/a', [20, -40]]], ['/events/a']))
    expect(text()).toBe(`{
  "version": 3,
  "layouts": {
    "a.json": {
      "cards": {
        "/events/a": [20, -40]
      },
      "collapsed": ["/events/a"]
    }
  }
}
`)
    expect(file.read('a.json')).toEqual(layout([['/events/a', [20, -40]]], ['/events/a']))
  })

  it('reads and moves a card without slicing the whole edited file', () => {
    const { document, file, write } = open('')
    write('a', layout([['/x', [0, 0]]]))
    write('b', layout([['/y', [1, 1]]]))
    const slice = vi.spyOn(document.text, 'slice')
    expect(file.error).toBeNull()
    expect(file.read('a')?.places.get('/x')).toEqual([0, 0])
    expect(file.sourceOf('a')).toContain('"/x"')
    expect(file.move('a', new Map([['/x', [1, 2]]]))).toHaveLength(2)
    expect(slice).not.toHaveBeenCalledWith(0, document.text.length)
    slice.mockRestore()
  })

  it.each([' \t\n', '\uFEFF', '\u00A0'])(
    'treats whitespace after a valid file as empty: %j',
    source => {
      const { document, file, write } = open('{"version":3,"layouts":{"a":{}}}')
      const { text } = document
      document.apply([{ from: 0, to: text.length, insert: text.create(source) }])
      expect(file.error).toBeNull()
      expect(file.read('a')).toBeNull()
      expect(file.sourceOf('a')).toBe('')
      expect(file.move('a', new Map())).toBeNull()
      expect(file.write('a', null)).toEqual([])
      write('b', layout([['/b', [2, 3]]]))
      expect(file.read('b')?.places.get('/b')).toEqual([2, 3])
      expect(file.read('a')).toBeNull()
    }
  )

  it('protects invalid text after a valid file', () => {
    const { document, file, write } = open('{"version":3,"layouts":{"a":{}}}')
    document.apply([{ from: 0, to: 1, insert: document.text.create('!') }])
    expect(file.error).toBe('The Flow layout file is not valid JSON.')
    expect(file.read('a')).toBeNull()
    expect(file.sourceOf('a')).toBe('')
    expect(file.move('a', new Map())).toBeNull()
    expect(write('b', layout([]))).toEqual([])
  })

  it('changes only the numbers of a card that moved, and nothing if none did', () => {
    const { write, text } = open('')
    const places: Places = [
      ['/a', [0, 0]],
      ['/b', [1, 1]]
    ]
    write('a', layout(places))
    write('b', layout([['/a', [5, 5]]]))
    expect(write('a', layout(places))).toHaveLength(0)
    const before = text()
    const [change, ...others] = write('a', layout([places[0]!, ['/b', [2, 1]]]))
    expect(others).toEqual([])
    expect(change!.insert.toString()).toBe('2')
    expect(text()).toBe(before.replace('[1, 1]', '[2, 1]'))
    write('a', layout([...places, ['/c', [3, 3]]]))
    write('a', layout([['/c', [3, 3]]]))
    expect(JSON.parse(text()).layouts).toEqual({
      a: { cards: { '/c': [3, 3] } },
      b: { cards: { '/a': [5, 5] } }
    })
  })

  it.each([
    '// comment',
    '/* comment */',
    '{"version": 3, "layouts": {',
    '[]',
    '{"version": 1, "layouts": {"a": {}}}',
    '{"version": 2, "layouts": {"a": {}}}',
    '{"version": 4, "layouts": {}}'
  ])('never writes to a file it cannot read: %s', source => {
    const { file, write, text } = open(source)
    expect(file.read('a')).toBeNull()
    expect(file.error).toBeTruthy()
    expect(write('a', layout([['/x', [0, 0]]]))).toHaveLength(0)
    expect(text()).toBe(source)
  })
})

it('removes an entry', () => {
  const document = new EditorDocument('{ "version": 3, "layouts": { "a": { "cards": {} } } }')
  const file = new FlowLayoutFile(document)
  document.edit({ changes: file.write('a', null) })
  expect(file.read('a')).toBeNull()
  expect(file.write('a', null)).toEqual([])
})
