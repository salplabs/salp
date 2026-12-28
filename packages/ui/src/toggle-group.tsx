import { omit } from 'solid-js'
import { Toolbar, type ToolbarProps } from './toolbar'
import { classes } from './classes'

export type ToggleGroupProps = ToolbarProps & {
  density?: 'default' | 'compact'
  wrap?: boolean
}

/** A toolbar of independently controlled toggles and actions with shared labeling and spacing. */
export function ToggleGroup(props: ToggleGroupProps) {
  const rest = omit(props, 'density', 'wrap', 'class')
  return (
    <Toolbar
      {...rest}
      data-density={props.density ?? 'default'}
      class={classes(
        'salp-toggle-group inline-flex max-w-full items-center',
        props.wrap ? 'flex-wrap' : 'flex-nowrap',
        props.density === 'compact' ? 'gap-1' : 'gap-1.5',
        props.class
      )}
    />
  )
}
