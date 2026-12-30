import { values } from './bench/deviceValues.ts'

// Work on parsed expressions after TypeScript lowering. Shader interpolations
// remain separate JS expressions. Preserve preprocessor line boundaries.
export const deviceLiterals = {
  name: 'pyrosome-device-literals',
  apply: 'build',
  enforce: 'post',
  transform(code, id) {
    if (!id.replaceAll('\\', '/').includes('/packages/pyrosome/src/') || !id.endsWith('.ts')) return
    const edits = []
    function walk(node) {
      if (!node || typeof node !== 'object') return
      if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier') {
        const v = values[node.object.name]?.[node.property.name]
        if (typeof v === 'number') edits.push([node.start, node.end, String(v)])
      }
      if (
        node.type === 'TemplateLiteral' &&
        node.quasis.some(q =>
          /vec[234]|uniform |gl_Position|@vertex|textureSample/.test(q.value.raw)
        )
      )
        for (const part of node.quasis) {
          if (!part.value.raw.includes('\n') || part.value.raw.includes('#')) continue
          const raw = part.value.raw
          const packed = raw
            .replace(/\/\/[^\n]*/g, '')
            .replace(/\s+/g, ' ')
            .replace(/ ?([{}();,=+*/<>?:&|!-]) ?/g, '$1')
          if (raw !== packed) edits.push([part.start, part.end, packed])
        }
      for (const value of Object.values(node)) walk(value)
    }
    walk(this.parse(code))
    for (const [a, b, v] of edits.sort((a, b) => b[0] - a[0]))
      code = code.slice(0, a) + v + code.slice(b)
    return code
  }
}
