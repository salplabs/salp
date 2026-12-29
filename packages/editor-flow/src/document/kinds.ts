import { rowBits } from '@salpland/catena/graph'

/** What cards are. */
export const DEFAULTS = 0
export const COMPONENT = 1
export const GROUP = 2
export const EVENT = 3
export const STEPS = 4
/** An event or a component group that is only mentioned here. */
export const MENTIONED = 5

/**
 * What pins are. One rule holds for every card: the pin of a header, or of a step, makes something
 * new, and the pin of any other row is something that the file has already.
 */
export const EVENT_IN = 1
export const GROUP_IN = 2
export const STEPS_IN = 3
/** Of an event or a step: adds or removes a group, or triggers another event. */
export const RESPOND = 4
/** Of a component or a component group: triggers an event. */
export const FIRE = 5
export const EVENT_LINK = 6
export const ADD_LINK = 7
export const REMOVE_LINK = 8
export const STEPS_LINK = 9
export const PIN_NAMES = [
  '',
  'Event',
  'Component group',
  'Steps',
  'New response',
  'New trigger',
  'Event',
  'Added groups',
  'Removed groups',
  'Steps'
]

/** What wires are. */
export const TRIGGERS = 0
export const ADDS = 1
export const REMOVES = 2
export const CONTINUES = 3

/**
 * Every connection there is, for highlighting, validation and the edit alike: which pins on the left
 * of a card each pin on the right can be wired to, one bit each.
 */
const LEGAL = new Uint16Array(16)
LEGAL[RESPOND] = (1 << EVENT_IN) | (1 << GROUP_IN)
LEGAL[FIRE] = (1 << EVENT_IN) | (1 << GROUP_IN)
LEGAL[EVENT_LINK] = 1 << EVENT_IN
LEGAL[ADD_LINK] = 1 << GROUP_IN
LEGAL[REMOVE_LINK] = 1 << GROUP_IN

/** The types a pin can be wired to, on the other side. */
export function legalTypes(type: number, isRight: boolean): number {
  if (isRight) return LEGAL[type]!
  let types = 0
  for (let other = 0; other < LEGAL.length; other++)
    if ((LEGAL[other]! >> type) & 1) types |= 1 << other
  return types
}

export const EVENT_HEADER = rowBits(EVENT_IN, RESPOND)
export const GROUP_HEADER = rowBits(GROUP_IN, FIRE)
