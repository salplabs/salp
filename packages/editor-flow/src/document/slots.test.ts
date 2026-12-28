import { expect, it } from 'vite-plus/test'
import { eventSlots } from './slots'

it('groups the places that can trigger an event by their component', () => {
  const place = (path: string, ...titles: string[]) => ({ path: path.split(' '), titles })
  const slots = eventSlots([
    place('minecraft:interact interactions * on_interact event', 'Interact', 'Interactions'),
    place('minecraft:on_death event', 'On death', 'Event'),
    place('minecraft:timer time_down_event event', 'Timer', 'Event: Time Down', 'Event'),
    place('minecraft:timer on_done', 'Timer')
  ])
  expect(Object.fromEntries(slots)).toEqual({
    'minecraft:interact': [
      {
        path: ['interactions', '*', 'on_interact'],
        title: 'Interactions › On Interact',
        isDefinition: true
      }
    ],
    'minecraft:on_death': [{ path: ['event'], title: 'Event', isDefinition: false }],
    'minecraft:timer': [
      { path: ['time_down_event'], title: 'Time Down', isDefinition: true },
      { path: ['on_done'], title: 'On Done', isDefinition: false }
    ]
  })
})
