import type { FooterHint } from './footerHints'

/** One labelled section of an editor's keyboard and mouse reference. */
export type ControlGroup = {
  label: string
  rows: ReadonlyArray<Pick<FooterHint, 'label' | 'keys' | 'keybind' | 'keybindId'>>
}

/**
 * Flatten declared control groups into footer hints, which the controls dialog
 * regroups by `group`. Editors declare `controls` on their pane definition and
 * never touch the hint API or the dialog. Rows backed by an action pass its
 * `keybind` so keys are never restated next to the action definition.
 */
export function controlHints(groups: readonly ControlGroup[], idPrefix: string): FooterHint[] {
  return groups.flatMap((group, groupIndex) =>
    group.rows.map((row, rowIndex): FooterHint => ({
      id: `${idPrefix}.${groupIndex}.${rowIndex}`,
      ...row,
      group: group.label
    }))
  )
}
