import { describe, expect, it } from 'vitest'
import { CompletionContext } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import { expressionVariableCompletionSource } from './expressionVariableModel'

const source = expressionVariableCompletionSource(() => [
  { name: 'particle_age', detail: 'Bedrock built-in' },
  { name: 'size', detail: 'Set by this effect' }
])

function complete(doc: string) {
  const state = EditorState.create({ doc })
  return source(new CompletionContext(state, doc.length, false))
}

describe('expression variable completions', () => {
  it('completes members after variable. and v.', () => {
    const short = complete('1 + v.pa') as { from: number; options: Array<{ label: string }> }
    expect(short.from).toBe(6)
    expect(short.options.map(option => option.label)).toEqual(['particle_age', 'size'])
    expect((complete('variable.') as { from: number }).from).toBe(9)
  })

  it('stays out of other namespaces', () => {
    expect(complete('q.anim')).toBeNull()
    expect(complete('math.')).toBeNull()
    expect(complete('xv.')).toBeNull()
  })
})
