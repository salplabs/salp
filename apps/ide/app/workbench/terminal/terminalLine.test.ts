import { describe, expect, it } from 'vite-plus/test'
import { createTerminalLine } from './terminalLine'

describe('terminal line editor', () => {
  it('edits in place, submits whole lines and recalls history', () => {
    const line = createTerminalLine()
    expect(line.handle('echo hi')).toEqual([])
    expect(line.render('$ ')).toBe('\r\u001b[2K$ echo hi')
    line.handle('\u001b[D')
    line.handle('\u007f')
    expect(line.render('$ ')).toBe('\r\u001b[2K$ echo \u001b7i\u001b8')
    expect(line.handle('\r')).toEqual([{ kind: 'submit', text: 'echo i' }])
    expect(line.render('$ ')).toBe('\r\u001b[2K$ ')
    line.handle('\u001b[A')
    expect(line.render('$ ')).toBe('\r\u001b[2K$ echo i')
    line.handle('\u001b[B')
    expect(line.render('$ ')).toBe('\r\u001b[2K$ ')
  })

  it('splits pasted lines, ignores blanks and reports interrupt/clear', () => {
    const line = createTerminalLine()
    expect(line.handle('a\r\r b\nc')).toEqual([
      { kind: 'submit', text: 'a' },
      { kind: 'submit', text: ' b' }
    ])
    expect(line.handle('\u0003')).toEqual([{ kind: 'interrupt' }])
    expect(line.render('')).toBe('\r\u001b[2K')
    expect(line.handle('\u000c')).toEqual([{ kind: 'clear' }])
  })
})

it.each([
  ['backspace', ['echo 😀', '\u007f']],
  ['delete', ['echo 😀', '\u001b[D', '\u001b[3~']],
  ['right', ['😀echo ', '\u0001', '\u001b[C', '\b']]
] as const)('keeps Unicode characters intact during %s', (_, inputs) => {
  const line = createTerminalLine()
  for (const input of inputs) line.handle(input)
  expect(line.handle('\r')).toEqual([{ kind: 'submit', text: 'echo ' }])
})
