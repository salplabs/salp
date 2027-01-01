/**
 * Create Feature's pinned bases: project metadata beside the saved tab groups
 * (`salp/tab-groups.json`), so pins travel with the project, survive reloads
 * and never leak into another project.
 */
import type { FeatureBaseRef } from '~/project/featurePlanning'
import { createVersionedJsonFile, type ProjectMetadataIo } from '~/project/projectMetadata'

export const FEATURE_PINS_FILE = 'salp/feature-pins.json'
/** More than anyone pins by hand; bounds a hand-edited file. */
export const PIN_LIMIT = 256

const samePin = (a: FeatureBaseRef, b: FeatureBaseRef) =>
  a.kind === b.kind && a.source === b.source && a.path === b.path

function checked(value: unknown): FeatureBaseRef | null {
  if (!value || typeof value !== 'object') return null
  const entry = value as Partial<FeatureBaseRef>
  if (
    typeof entry.kind !== 'string' ||
    !entry.kind ||
    (entry.source !== 'project' && entry.source !== 'vanilla' && entry.source !== 'template') ||
    typeof entry.path !== 'string' ||
    !entry.path ||
    entry.path.length > 1024
  )
    return null
  return { kind: entry.kind, source: entry.source, path: entry.path }
}

/** Pins in the given order, once each and bounded; entries that cannot be read are dropped. */
function pinList(values: readonly unknown[]): FeatureBaseRef[] {
  const pins: FeatureBaseRef[] = []
  for (const value of values) {
    if (pins.length >= PIN_LIMIT) break
    const pin = checked(value)
    if (pin && !pins.some(entry => samePin(entry, pin))) pins.push(pin)
  }
  return pins
}

/** A change to the pins as they are on disk; null leaves the file untouched. */
export type PinChange = (pins: FeatureBaseRef[]) => FeatureBaseRef[] | null

/**
 * One project's pins: a missing file is none; changes run one at a time, in
 * call order, each on the file as it is then, so pins changed outside the IDE
 * (such as by a pull) are kept.
 */
export function createFeaturePinStore(io: ProjectMetadataIo) {
  const file = createVersionedJsonFile<FeatureBaseRef>(io, {
    label: 'Pinned features file',
    key: 'pins',
    decode: pinList
  })
  return {
    /** The pins on disk, read after the changes before it are written. */
    read: () => file.update(pins => ({ entries: pins, result: pins, write: false })),
    /** Apply `change` to the pins on disk; resolves with the pins the file then holds. */
    update: (change: PinChange) =>
      file.update(current => {
        const next = change(current)
        if (!next) return { entries: current, result: current, write: false }
        const pins = pinList(next)
        return { entries: pins, result: pins }
      })
  }
}
