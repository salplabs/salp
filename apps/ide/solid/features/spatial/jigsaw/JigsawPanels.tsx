import { Match, Show, Switch } from 'solid-js'
import { Badge, Button, PanelIdentity, ToolbarButton } from '@salpland/ui'
import { shortIdentifier } from '../../../../app/features/structure/jigsaw/jigsawModel'
import { toIdentifier, worldgenName } from '../../../../app/features/structure/jigsaw/jigsawSetup'
import type { SpatialRuntime } from '../useSpatialRuntime'
import type { JigsawRuntime } from './createJigsawRuntime'
import { JigsawInspector } from './JigsawInspector'
import { JigsawOutline, JigsawProblems } from './JigsawOutline'
import { JigsawStart } from './JigsawStart'
import { inspectorIdentity } from './inspectorModel'

type PanelProps = { runtime: SpatialRuntime; jigsaw: JigsawRuntime }
const fileName = (path: string) => path.split('/').at(-1) ?? path

export function JigsawPartsTitle(props: PanelProps) {
  const e = () => props.jigsaw.editor
  const identifier = () => (e().structureSet() ?? e().structure())?.identifier ?? ''
  const unsaved = () => {
    const files = props.runtime.props.files
    void files?.linkedRevision()
    return files?.hasUnsavedChanges() ?? false
  }
  return (
    <PanelIdentity
      icon={e().structureSet() ? 'map' : 'puzzle'}
      title={shortIdentifier(identifier()) || fileName(props.runtime.props.path)}
      subtitle={fileName(props.runtime.props.path)}
      hint={`${identifier()}\n${props.runtime.props.path}`.trim()}
      status={
        <Show when={unsaved()}>
          <Badge shape="dot" tone="warning" aria-label="Unsaved changes" />
        </Show>
      }
    />
  )
}

export function JigsawInspectorTitle(props: PanelProps) {
  const e = () => props.jigsaw.editor
  return (
    <Switch fallback={<PanelIdentity icon="puzzle" title="Inspector" />}>
      <Match when={props.jigsaw.problems()}>
        <PanelIdentity icon="circle-alert" title="Problems" />
      </Match>
      <Match when={e().undefinedKind()}>
        {kind => (
          <PanelIdentity
            icon={kind() === 'set' ? 'map' : 'puzzle'}
            title={shortIdentifier(
              toIdentifier(worldgenName(props.runtime.props.path), e().namespace())
            )}
            subtitle={kind() === 'set' ? 'New structure set' : 'New jigsaw structure'}
          />
        )}
      </Match>
      <Match when={inspectorIdentity(e())}>
        {identity => (
          <PanelIdentity
            icon={identity().icon}
            title={identity().title}
            subtitle={identity().subtitle}
            hint={identity().hint}
          />
        )}
      </Match>
    </Switch>
  )
}

/** Beside the inspector's title: the problems, and the file behind the selection. */
export function JigsawInspectorActions(props: PanelProps) {
  const e = () => props.jigsaw.editor
  const count = () => e().issues().length
  return (
    <Show
      when={!props.jigsaw.problems()}
      fallback={
        <Button
          label="Inspector"
          icon="arrow-left"
          size="xs"
          variant="ghost"
          onClick={() => props.jigsaw.showProblems(false)}
        />
      }
    >
      <Show when={count()}>
        <Button
          label={String(count())}
          aria-label={`${count()} problem${count() === 1 ? '' : 's'}`}
          icon="circle-alert"
          size="xs"
          variant="ghost"
          tone={
            e()
              .issues()
              .some(issue => issue.severity === 'error')
              ? 'danger'
              : 'warning'
          }
          onClick={() => props.jigsaw.showProblems(true)}
        />
      </Show>
      <Show when={inspectorIdentity(e())?.source}>
        {source => (
          <ToolbarButton
            label="Open source"
            icon="file-code-2"
            size="xs"
            onClick={() => props.runtime.openSource(source())}
          />
        )}
      </Show>
    </Show>
  )
}

export function JigsawParts(props: PanelProps) {
  return (
    <JigsawOutline
      editor={props.jigsaw.editor}
      readonly={!!props.runtime.props.readonly}
      onInspect={props.jigsaw.reveal}
    />
  )
}

export function JigsawInspectorPanel(props: PanelProps & { blocks(): readonly string[] }) {
  const readonly = () => !!props.runtime.props.readonly
  return (
    <div class="min-h-0 flex-1 overflow-y-auto">
      <Switch
        fallback={
          <fieldset disabled={readonly()} class="min-w-0">
            <JigsawInspector
              editor={props.jigsaw.editor}
              onOpen={props.runtime.openPath}
              blocks={props.blocks}
            />
          </fieldset>
        }
      >
        <Match when={props.jigsaw.problems()}>
          <JigsawProblems editor={props.jigsaw.editor} onInspect={props.jigsaw.reveal} />
        </Match>
        <Match when={props.jigsaw.editor.undefinedKind()}>
          <JigsawStart
            editor={props.jigsaw.editor}
            path={props.runtime.props.path}
            readonly={readonly()}
            onInspect={props.jigsaw.reveal}
            onOpenSource={props.runtime.openSource}
          />
        </Match>
      </Switch>
    </div>
  )
}
