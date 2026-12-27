import { describe, expect, it } from 'vitest'
import { tokenizeMcfunction, tokenizeMolang } from './codePreview'

const roles = (tokens: ReturnType<typeof tokenizeMolang>) =>
  tokens.filter(token => token.role).map(token => `${token.role}:${token.text}`)

describe('code preview tokens', () => {
  it('highlights Molang queries, variables, numbers, strings and keywords', () => {
    expect(roles(tokenizeMolang("q.is_baby ? v.speed * 1.5 : return 'idle';"))).toEqual([
      'function:q.is_baby',
      'operator:?',
      'property:v.speed',
      'operator:*',
      'number:1.5',
      'operator::',
      'keyword:return',
      "string:'idle'",
      'punctuation:;'
    ])
  })

  it('keeps every character of the source', () => {
    const source = 'math.sin(query.anim_time * 90) + variable.x'
    expect(
      tokenizeMolang(source)
        .map(token => token.text)
        .join('')
    ).toBe(source)
  })

  it('highlights the mcfunction command, selectors, coordinates and strings', () => {
    expect(roles(tokenizeMcfunction('/tp @e[type=cow] ~ ~1 ~ "x"'))).toEqual([
      'keyword:/tp',
      'property:@e[type=cow]',
      'number:~',
      'number:~1',
      'number:~',
      'string:"x"'
    ])
  })
})
