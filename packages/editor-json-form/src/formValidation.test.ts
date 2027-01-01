import { describe, expect, it } from 'vite-plus/test'
import { formIssuesByPointer, validateDynamicKey, formIssuesFromLsp } from './formValidation'

describe('form issues', () => {
  it('groups language-server diagnostics by pointer', () => {
    const issues = formIssuesByPointer([
      { pointer: '/a', message: 'One' },
      { pointer: '/a', message: 'Two', severity: 'warning' }
    ])
    expect(issues.get('/a')).toEqual([
      { message: 'One', severity: 'error' },
      { message: 'Two', severity: 'warning' }
    ])
  })

  it('validates new dynamic keys', () => {
    const dynamic = { keyPatterns: ['^[a-z]+:'], keyPatternRequired: true, namePatterns: [] }
    expect(validateDynamicKey(' ', dynamic, [])).toBe('Enter a name.')
    expect(validateDynamicKey('demo:a', dynamic, ['demo:a'])).toBe(
      'An entry with that name already exists.'
    )
    expect(validateDynamicKey('nope', dynamic, [])).toBe('The name must match ^[a-z]+:.')
    expect(validateDynamicKey('demo:b', dynamic, [])).toBeNull()
  })

  it('explains names the schema rejects with its message', () => {
    const dynamic = {
      keyPatterns: ['^animation\\..+$'],
      keyPatternRequired: false,
      namePatterns: [{ pattern: '^animation\\..+$', message: 'Start with `animation.`.' }]
    }
    expect(validateDynamicKey('walk', dynamic, [])).toBe(
      '`walk` is not a valid name. Start with `animation.`.'
    )
    expect(validateDynamicKey('animation.walk', dynamic, [])).toBeNull()
    expect(
      validateDynamicKey(
        'animation.walk',
        { ...dynamic, namePatterns: [...dynamic.namePatterns, { pattern: 'run$' }] },
        []
      )
    ).toBe('The name must match run$.')
    expect(validateDynamicKey('walk', null, [])).toBeNull()
    expect(
      validateDynamicKey('walk', { ...dynamic, namePatterns: [{ pattern: '^animation' }] }, [])
    ).toBe('The name must match ^animation.')
  })
})

describe('language-server diagnostics', () => {
  it('groups by the pointer the server attached and keeps fixes', () => {
    const { issues, transformers } = formIssuesFromLsp([
      {
        message: 'Expected boolean.',
        severity: 1,
        source: 'salp',
        code: 'type',
        data: {
          pointer: '/a',
          help: 'Use a switch.',
          fixes: [
            { title: 'Change to `true`', pointer: '/a', value: true },
            { title: 'Remove `a`', pointer: '/a' },
            { title: 'Change to `b`', pointer: '/a', rename: 'b' }
          ]
        }
      },
      {
        message: 'Unknown transformer `@x`.',
        severity: 2,
        data: { transformer: 'x', rule: 'std/transformer/unknown' }
      },
      {
        message: 'File not found.',
        severity: 1,
        data: { rule: 'std/transformer/missing-file' }
      },
      { message: 'Missing `format_version`.', severity: 1 }
    ])
    expect(issues.get('/a')).toEqual([
      {
        message: 'Expected boolean.',
        severity: 'error',
        help: 'Use a switch.',
        source: 'salp',
        code: 'type',
        fixes: [
          { title: 'Change to `true`', edit: { kind: 'set', pointer: '/a', value: true } },
          { title: 'Remove `a`', edit: { kind: 'remove', pointer: '/a' } },
          { title: 'Change to `b`', edit: { kind: 'rename', pointer: '/a', key: 'b' } }
        ]
      }
    ])
    expect(issues.get('')?.[0]?.message).toBe('Missing `format_version`.')
    expect(transformers).toEqual([
      {
        message: 'Unknown transformer `@x`.',
        severity: 'warning',
        fixes: [],
        transformer: 'x',
        rule: 'std/transformer/unknown',
        about: ''
      },
      {
        message: 'File not found.',
        severity: 'error',
        fixes: [],
        transformer: null,
        rule: 'std/transformer/missing-file',
        about: ''
      }
    ])
  })
})
