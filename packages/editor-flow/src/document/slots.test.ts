import type { JsonEditorProperty } from '@salpland/protocol'
import { expect, it } from 'vite-plus/test'
import { eventSlots } from './slots'

const property = (name: string, more: Partial<JsonEditorProperty> = {}): JsonEditorProperty => ({
  name,
  values: [],
  value_descriptions: {},
  value_options: [],
  types: [],
  default_snippets: [],
  deprecated: false,
  do_not_suggest: false,
  read_only: false,
  required: false,
  properties: [],
  ...more
})
const event = property('event', { reference: { kind: 'entity', key: 'event' } as never })

it('finds everything in a component that can trigger an event', () => {
  const slots = eventSlots([
    property('time'),
    property('time_down_event', { title: 'Time down', properties: [event, property('target')] }),
    property('old_event', { deprecated: true, properties: [event] }),
    property('interactions', {
      items: property('', { properties: [property('on_interact', { properties: [event] })] })
    }),
    property('on_done', { reference: { kind: 'entity', key: 'event' } as never })
  ])
  expect(slots).toEqual([
    { path: ['time_down_event'], title: 'Time down', isDefinition: true },
    {
      path: ['interactions', '*', 'on_interact'],
      title: 'Interactions › On Interact',
      isDefinition: true
    },
    { path: ['on_done'], title: 'On Done', isDefinition: false }
  ])
})
