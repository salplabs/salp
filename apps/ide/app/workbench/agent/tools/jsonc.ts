/** Strip a byte order mark, comments and trailing commas so JSONC project files parse. */
export function parseJsonc(text: string): unknown {
  let out = ''
  let inString = false
  for (let index = text.startsWith('\uFEFF') ? 1 : 0; index < text.length; index++) {
    const char = text[index]!
    if (inString) {
      out += char
      if (char === '\\') out += text[++index] ?? ''
      else if (char === '"') inString = false
    } else if (char === '"') {
      inString = true
      out += char
    } else if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index++
      out += '\n'
    } else if (char === '/' && text[index + 1] === '*') {
      index = text.indexOf('*/', index + 2)
      if (index < 0) break
      index++
    } else {
      out += char
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'))
}
