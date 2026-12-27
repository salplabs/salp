import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { projectHue, projectInitials } from '../../app/utils/libraryCatalog'
import type { WorkbenchProject } from '../runtime/host'
import { shellStyles as s } from './shell.styles'

export function ProjectIcon(props: { project: WorkbenchProject }) {
  return (
    <span
      class={s.projectIcon}
      aria-hidden="true"
      style={{ '--project-hue': projectHue(props.project.name) } as JSX.CSSProperties}
    >
      <Show
        when={props.project.icon}
        fallback={<span class={s.projectMonogram}>{projectInitials(props.project.name)}</span>}
      >
        <img
          class={s.projectImage}
          src={props.project.icon?.url}
          alt=""
          draggable="false"
          data-pixelated={props.project.icon?.pixelated ? '' : undefined}
        />
      </Show>
    </span>
  )
}
