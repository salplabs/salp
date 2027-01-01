import { For, Show } from 'solid-js'
import { Button, Icon, ListGroup, ListItem, SegmentedControl } from '@salplabs/ui'
import { resolveFileIcon } from '@salplabs/ide-runtime/browser/shell'
import type { FeatureFile, FeatureFileChoice } from '~/project/featurePlanning'
import type { FeatureStudio } from '../createFeatureStudio'
import { fileRole } from '../featureDraft'

const ROLE = {
  copied: { label: 'Own copy', hint: 'Part of the copy, under its new name.' },
  linked: { label: 'Shared', hint: 'The copy uses the original’s file.' },
  shared: { label: 'Adds entries', hint: 'The copy adds its entries to this file.' }
} as const

const choices = [
  { value: 'share' as const, label: 'Share' },
  { value: 'copy' as const, label: 'Copy' }
]

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** The original's files, what the copy does with each, and the choice for linked ones. */
export function MadeOf(props: { studio: FeatureStudio; files: readonly FeatureFile[] }) {
  const studio = props.studio
  const choosable = () => props.files.filter(file => file.choosable)
  const copying = () =>
    choosable().filter(file => fileRole(file, studio.draft() ?? { files: {} }) === 'copied').length
  return (
    <section aria-labelledby="feature-made-of" class="flex flex-col gap-2">
      <div class="flex flex-wrap items-end gap-x-3 gap-y-1">
        <div class="min-w-0 flex-1">
          <h2 id="feature-made-of" class="text-sm font-medium text-[var(--salp-text-highlighted)]">
            Made of
          </h2>
          <p class="text-xs text-[var(--salp-text-muted)]">
            <Show
              when={choosable().length}
              fallback={`${props.files.length} file${props.files.length === 1 ? '' : 's'}.`}
            >
              Share a file to keep using the original’s, or copy it to change it on its own.
            </Show>
          </p>
        </div>
        <Show when={choosable().length > 1}>
          <Button
            size="xs"
            variant="ghost"
            disabled={studio.busy()}
            onClick={() =>
              studio.act.chooseAllFiles(copying() === choosable().length ? 'share' : 'copy')
            }
          >
            {copying() === choosable().length ? 'Share all' : 'Copy all'}
          </Button>
        </Show>
      </div>
      <ListGroup>
        <For each={props.files} keyed={file => file.path}>
          {file => {
            const role = () => fileRole(file(), studio.draft() ?? { files: {} })
            const choice = (): FeatureFileChoice => (role() === 'copied' ? 'copy' : 'share')
            return (
              <ListItem
                data-file={file().path}
                leading={
                  <Icon
                    name={resolveFileIcon(file().path, null, file().kind).icon}
                    size={14}
                    class="text-[var(--salp-text-muted)]"
                  />
                }
                title={<span class="font-mono">{fileName(file().path)}</span>}
                meta={ROLE[role()].hint}
                onActivate={() => studio.act.openFile(file().openPath)}
                activateLabel={`Open ${file().path}`}
                actions={
                  <Show
                    when={file().choosable}
                    fallback={
                      <span class="px-1 text-xs text-[var(--salp-text-muted)]">
                        {ROLE[role()].label}
                      </span>
                    }
                  >
                    <SegmentedControl
                      label={`Copy or share ${fileName(file().path)}`}
                      value={choice()}
                      options={choices}
                      disabled={studio.busy()}
                      onValueChange={value => studio.act.chooseFile(file().path, value)}
                    />
                  </Show>
                }
              />
            )
          }}
        </For>
      </ListGroup>
    </section>
  )
}
