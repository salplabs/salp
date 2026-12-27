import { EditorState } from '@codemirror/state'
import { foldNodeProp, getIndentation, matchBrackets, syntaxTree } from '@codemirror/language'
import { getStyleTags, tags, type Tag } from '@lezer/highlight'
import { describe, expect, it } from 'vitest'
import { jsonc, languageExtension } from './languageSupport'
import { parser } from './jsoncParser'

function nodeNames(source: string) {
  const names: string[] = []
  parser.parse(source).iterate({
    enter(node) {
      names.push(node.name)
    }
  })
  return names
}

describe('local JSONC structural grammar', () => {
  it('installs the local grammar for JSON and JSONC while retaining JavaScript highlighting', () => {
    for (const language of ['json', 'jsonc'] as const) {
      const state = EditorState.create({
        doc: '{ "value": true }',
        extensions: [languageExtension(language)]
      })
      expect(syntaxTree(state).topNode.name).toBe('JsonText')
    }

    const javascriptState = EditorState.create({
      doc: 'const value = true',
      extensions: [languageExtension('javascript')]
    })
    let hasJavaScriptStyle = false
    syntaxTree(javascriptState).iterate({
      enter(node) {
        hasJavaScriptStyle ||= getStyleTags(node) !== null
      }
    })
    expect(hasJavaScriptStyle).toBe(true)
  })

  it('skips JSON-looking line and multiline comment contents', () => {
    const source = `{
  "outer": /*
    { "fake": true, "number": 42 }
    // fake line comment
  */ { "real": 1 }
}`
    const names = nodeNames(source)

    expect(names.filter(name => name === 'JsonObject')).toHaveLength(2)
    expect(names.filter(name => name === 'Property')).toHaveLength(2)
    expect(names).not.toContain('True')
    expect(names.filter(name => name === 'JsonNumber')).toHaveLength(1)
  })

  it('supports incomplete multiline comments through EOF', () => {
    const source = '{ "value": 1 } /* { "fake": true, "number": 2 }'
    const names = nodeNames(source)

    expect(names.filter(name => name === 'JsonObject')).toHaveLength(1)
    expect(names.filter(name => name === 'Property')).toHaveLength(1)
    expect(names.filter(name => name === 'JsonNumber')).toHaveLength(1)
    expect(names).not.toContain('True')
  })

  it('keeps objects and arrays structural when comments separate them', () => {
    const source = '[ /* object */ { "items": [ /* values */ 1, 2 ] } ]'
    const names = nodeNames(source)

    expect(names.filter(name => name === 'JsonObject')).toHaveLength(1)
    expect(names.filter(name => name === 'JsonArray')).toHaveLength(2)
    expect(names.filter(name => name === 'JsonNumber')).toHaveLength(2)
  })

  it('tolerates trailing commas structurally for the LSP to diagnose', () => {
    expect(nodeNames('{ "value": 1, }')).not.toContain('⚠')
    expect(nodeNames('[1,]')).not.toContain('⚠')
  })

  it('keeps Minecraft multiline strings in one String node', () => {
    const source = `{
  "text": "line one
{ this is text, not structure }
line three",
  "after": false
}`
    const names = nodeNames(source)

    expect(names.filter(name => name === 'JsonObject')).toHaveLength(1)
    expect(names.filter(name => name === 'Property')).toHaveLength(2)
    expect(names.filter(name => name === 'JsonString')).toHaveLength(1)
    expect(names.filter(name => name === 'False')).toHaveLength(1)
  })

  it('provides local syntax tags without masking embedded-language strings', () => {
    const state = EditorState.create({
      doc: '{ "key": "value", "count": 1, "enabled": true, "empty": null }',
      extensions: [jsonc()]
    })
    const styles = new Map<string, readonly Tag[]>()
    syntaxTree(state).iterate({
      enter(node) {
        const style = getStyleTags(node)
        if (style?.tags.length) styles.set(node.name, style.tags)
      }
    })

    expect(styles.get('PropertyName')).toContain(tags.propertyName)
    // JSON strings are intentionally left to LSP semantic highlighting. A
    // quoted value may contain embedded Molang or mcfunction syntax, and a
    // broad local string tag would mask those semantic token styles.
    expect(styles.get('JsonString')).toBeUndefined()
    expect(styles.get('JsonNumber')).toContain(tags.number)
    expect(styles.get('True')).toContain(tags.bool)
    expect(styles.get('Null')).toContain(tags.null)
  })

  it('folds objects and arrays across comments', () => {
    const source = '{ /* comment */ "items": [ 1, 2 ] }'
    const state = EditorState.create({
      doc: source,
      extensions: [jsonc()]
    })
    const tree = syntaxTree(state)
    let object: ReturnType<typeof tree.resolveInner> | undefined
    let array: ReturnType<typeof tree.resolveInner> | undefined
    tree.iterate({
      enter(node) {
        if (node.name === 'JsonObject') object ??= node.node
        if (node.name === 'JsonArray' && !array) array = node.node
      }
    })
    expect(object).toBeDefined()
    expect(array).toBeDefined()
    const foldObject = object!.type.prop(foldNodeProp)
    const foldArray = array!.type.prop(foldNodeProp)

    expect(foldObject?.(object!, state)).toEqual({ from: 1, to: source.length - 1 })
    expect(foldArray?.(array!, state)).toEqual({
      from: source.indexOf('[') + 1,
      to: source.indexOf(']')
    })
  })

  it('matches brackets while ignoring strings and comments', () => {
    const source = '{ "text": "not }", /* { [ ] } */ "items": [1] }'
    const state = EditorState.create({
      doc: source,
      extensions: [jsonc()]
    })
    const objectOpen = source.indexOf('{')
    const arrayOpen = source.indexOf('[')

    expect(matchBrackets(state, objectOpen, 1)).toMatchObject({
      start: { from: objectOpen, to: objectOpen + 1 },
      end: { from: source.lastIndexOf('}'), to: source.length },
      matched: true
    })
    expect(matchBrackets(state, arrayOpen, 1)).toMatchObject({
      start: { from: arrayOpen, to: arrayOpen + 1 },
      end: { from: source.indexOf(']', arrayOpen), to: source.indexOf(']', arrayOpen) + 1 },
      matched: true
    })
  })

  it('provides JSON auto-closing and closing-delimiter indentation data', () => {
    const state = EditorState.create({
      doc: '{\n  "items": [\n    1\n  ]\n}',
      extensions: [jsonc()]
    })
    const closeBrackets = state.languageDataAt('closeBrackets', 0)[0] as { brackets: string[] }
    const indentOnInput = state.languageDataAt('indentOnInput', state.doc.length - 1)[0]

    expect(closeBrackets.brackets).toEqual(['[', '{', '"'])
    expect(indentOnInput).toBeInstanceOf(RegExp)
    expect((indentOnInput as RegExp).test('}')).toBe(true)
    expect(getIndentation(state, state.doc.length - 1)).toBe(0)
  })
})
