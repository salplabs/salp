import { values } from './bench/deviceValues.ts'

/** Drops comments, spaces and the zeros around a decimal point. A preprocessor directive keeps its own line. */
export function packShader(text) {
  return text
    .replace(/\/\/[^\n]*/g, '')
    .split(/^([ \t]*#.*)$/m)
    .map((code, i) =>
      i % 2
        ? '\n' + code.trim() + '\n'
        : code.replace(/\s+/g, ' ').replace(/ ?([{}();,=+*/<>?:&|!-]) ?/g, '$1')
    )
    .join('')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/(?<![\w.])0(\.\d*[1-9])0*(?![\w.])/g, '$1')
    .replace(/(?<![\w.])(\d+\.)0+(?![\w.])/g, '$1')
}

// Work on parsed expressions after TypeScript lowering. Shader interpolations
// remain separate JS expressions.
export const deviceLiterals = {
  name: 'pyrosome-device-literals',
  apply: 'build',
  enforce: 'post',
  transform(code, id) {
    if (!id.replaceAll('\\', '/').includes('/packages/pyrosome/src/') || !id.endsWith('.ts')) return
    const edits = []
    // The variants inside a shader's interpolations are shader text as well.
    function walk(node, shader) {
      if (!node || typeof node !== 'object') return
      if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier') {
        const v = values[node.object.name]?.[node.property.name]
        if (typeof v === 'number') edits.push([node.start, node.end, String(v)])
      }
      if (node.type === 'TemplateLiteral') {
        shader ||= node.quasis.some(q =>
          /vec[234]|uniform |gl_Position|@vertex|textureSample/.test(q.value.raw)
        )
        if (shader)
          for (const { start, end, value } of node.quasis) {
            if (!value.raw.includes('\n')) continue
            const packed = packShader(value.raw)
            if (value.raw !== packed) edits.push([start, end, packed])
          }
      }
      for (const value of Object.values(node)) walk(value, shader)
    }
    walk(this.parse(code), false)
    for (const [a, b, v] of edits.sort((a, b) => b[0] - a[0]))
      code = code.slice(0, a) + v + code.slice(b)
    return code
  }
}
