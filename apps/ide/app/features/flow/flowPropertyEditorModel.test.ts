import { describe, expect, it } from 'vitest'
import { property } from '../../../test/flowProperty'
import { propertyStarter } from '@salpland/editor-flow'

describe('Flow schema property model', () => {
  it('uses schema starters in deterministic precedence order', () => {
    expect(
      propertyStarter(
        property({
          name: 'value',
          types: ['string'],
          default: 'default',
          default_snippets: ['snippet'],
          value_options: [{ value: 'option' }],
          values: ['value']
        })
      )
    ).toBe('default')
    expect(
      propertyStarter(
        property({
          name: 'value',
          types: ['string'],
          default_snippets: ['snippet'],
          value_options: [{ value: 'option' }],
          values: ['value']
        })
      )
    ).toBe('snippet')
    expect(
      propertyStarter(
        property({
          name: 'value',
          types: ['string'],
          value_options: [{ value: 'option' }],
          values: ['value']
        })
      )
    ).toBe('option')
    expect(propertyStarter(property({ name: 'value', types: ['string'], values: ['value'] }))).toBe(
      'value'
    )
    expect(
      propertyStarter(
        property({
          name: 'items',
          types: ['array', 'null'],
          default: null,
          items: property({ name: '[]', types: ['string'] })
        })
      )
    ).toEqual([])
  })

  it('prefers a non-null empty value for nullable unions without defaults', () => {
    expect(propertyStarter(property({ name: 'value', types: ['null', 'string'] }))).toBe('')
    expect(
      propertyStarter(property({ name: 'value', types: ['integer'], constraints: { minimum: 1 } }))
    ).toBe(1)
  })
})
