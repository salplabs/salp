import { describe, expect, it } from 'vite-plus/test'
import { identifierSlug, isNamespacedIdentifier } from './identifiers'

describe('identifiers', () => {
  it('slugs text for identifiers', () => {
    expect(identifierSlug(' My Add-on! ')).toBe('my_add-on')
    expect(identifierSlug('***')).toBe('')
  })

  it('checks namespaced identifiers, with paths only when asked', () => {
    expect(isNamespacedIdentifier('demo:mud_pig')).toBe(true)
    expect(isNamespacedIdentifier('Demo:pig')).toBe(false)
    expect(isNamespacedIdentifier('demo:pool/start')).toBe(false)
    expect(isNamespacedIdentifier('demo:pool/start', { paths: true })).toBe(true)
  })
})
