import { For, Show } from 'solid-js'
import {
  Button,
  CommandRow,
  Icon,
  ListGroup,
  ListItem,
  PageSection,
  ResultPanel
} from '@salpland/ui'
import type { CreatedFeature, FeatureBase } from '~/shared/featurePlanning'
import type { FeatureStudio } from './createFeatureStudio'

/** After a create: what was made, how to try it, its files, and where to go next. */
export function SuccessView(props: {
  studio: FeatureStudio
  created: CreatedFeature & { base: FeatureBase }
}) {
  const studio = props.studio
  const noun = () => (studio.currentKind()?.label ?? 'feature').toLowerCase()
  const commands = () => props.created.nextSteps.filter(step => step.command)
  const files = () => props.created.files.length
  return (
    <div
      class="min-h-0 flex-1 overflow-y-auto"
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault()
          studio.act.browse()
        }
      }}
    >
      <ResultPanel
        class="mx-auto max-w-2xl p-4 @xl/main:p-8"
        autoFocus
        title={`Created ${props.created.displayName}`}
        subtitle={props.created.identifier}
        description={`A new ${noun()} from ${props.created.base.displayName}. Wrote ${files()} file${files() === 1 ? '' : 's'}.`}
        actions={
          <>
            <Button
              tone="primary"
              variant="solid"
              icon="file-code"
              onClick={() => studio.act.openFile(props.created.primaryPath)}
            >
              Open definition
            </Button>
            <Button icon="copy-plus" onClick={studio.act.createAnother}>
              {`Create another from ${props.created.base.displayName}`}
            </Button>
            <Button variant="ghost" icon="arrow-left" onClick={studio.act.browse}>
              Back to browsing
            </Button>
          </>
        }
      >
        <Show when={commands().length}>
          <PageSection title="Try it in game">
            <div class="flex flex-col gap-1.5">
              <For each={commands()} keyed={step => step.command!}>
                {step => (
                  <CommandRow
                    label={step().label}
                    command={step().command!}
                    onCopy={command => studio.commands().copyText(command)}
                  />
                )}
              </For>
            </div>
          </PageSection>
        </Show>
        <PageSection title="Files" count={files()}>
          <ListGroup>
            <For each={props.created.files} keyed={path => path}>
              {path => (
                <ListItem
                  density="compact"
                  leading={
                    <Icon
                      name={path() === props.created.primaryPath ? 'file-code' : 'file'}
                      size={14}
                      class="text-[var(--salp-text-muted)]"
                    />
                  }
                  title={<span class="font-mono font-normal">{path()}</span>}
                  onActivate={() => studio.act.openFile(path())}
                  activateLabel={`Open ${path()}`}
                />
              )}
            </For>
          </ListGroup>
        </PageSection>
      </ResultPanel>
    </div>
  )
}
