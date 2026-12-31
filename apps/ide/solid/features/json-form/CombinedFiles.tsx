import { createMemo, createSignal, For, Show } from 'solid-js'
import { Button, hintRef, Menu, Select, ToolbarButton, type QuickPickSection } from '@salplabs/ui'
import {
  addCombinedFile,
  changeCombinedFile,
  combinedFiles,
  fileChoices,
  inWords,
  nameOf,
  pathFrom,
  removeCombinedFile,
  resolvePath,
  statementIssues,
  type CombinedFile,
  type CombinedFileChange,
  type FileChoices
} from '../../../app/features/json-form/buildSettings'
import type { JsonPane } from '../../../app/features/json-form/jsonPane'
import { FormIssues } from './FormIssues'
import { MOST_RESULTS, SearchButton } from './SearchButton'

const WINNERS = [
  { value: 'this', label: 'This file wins' },
  { value: 'other', label: 'Other file wins' }
]
/** Before the path of somebody who types one instead of choosing a file. */
const TYPED = 'typed:'

/** The files that a build merges with this one, and which of the two counts in a conflict. */
export function CombinedFiles(props: { pane: JsonPane; onOpenFile(path: string): void }) {
  const { pane } = props
  const statements = () => pane.transformers.statements
  const files = createMemo(() => combinedFiles(statements()))
  const [isPicking, setPicking] = createSignal(false)
  /** The file that the next choice replaces, or none to add one. */
  let replaced: CombinedFile | undefined
  let addButton: HTMLButtonElement | undefined

  const change = (file: CombinedFile, change: CombinedFileChange) =>
    pane.transformers.edit(changeCombinedFile(statements(), file, change))
  const remove = (file: CombinedFile) => {
    pane.transformers.edit(removeCombinedFile(statements(), file))
    // The menu that had the focus is gone.
    addButton?.focus({ preventScroll: true })
  }
  const pick = (id: string) => {
    const path = id.startsWith(TYPED) ? id.slice(TYPED.length) : pathFrom(pane.filePath, id)
    if (replaced) change(replaced, { path })
    else pane.transformers.edit(addCombinedFile(path))
  }
  return (
    <section class="flex flex-col items-start gap-1.5" aria-label="Combine with other files">
      <h3 class="text-xs font-medium text-[var(--salp-text-highlighted)]">
        Combine with other files
      </h3>
      <Show when={files().length}>
        <ul role="list" class="flex w-full flex-col gap-2">
          <For each={files()} keyed={false}>
            {file => (
              <FileRow
                pane={pane}
                file={file()}
                onOpen={props.onOpenFile}
                onChange={next => change(file(), next)}
                onReplace={() => {
                  replaced = file()
                  setPicking(true)
                }}
                onRemove={() => remove(file())}
              />
            )}
          </For>
        </ul>
      </Show>
      <SearchButton
        label="Add file…"
        placeholder="Find a file or type its path"
        disabled={pane.isReadonly.value}
        open={isPicking()}
        onOpenChange={open => {
          if (!open) replaced = undefined
          setPicking(open)
        }}
        ref={button => {
          addButton = button
        }}
        load={() => searchFiles(pane, files())}
        emptyText="No file found"
        onPick={pick}
      />
    </section>
  )
}

function FileRow(props: {
  pane: JsonPane
  file: CombinedFile
  onOpen(path: string): void
  onChange(change: CombinedFileChange): void
  onReplace(): void
  onRemove(): void
}) {
  const { pane } = props
  const statement = () => pane.transformers.statements[props.file.statement]
  const issues = createMemo(() => {
    const current = statement()
    if (!current) return []
    const text = pane.transformers.textOf(current)
    return statementIssues(pane.transformerProblems(), current, text, props.file.argument).map(
      inWords
    )
  })
  const target = () => resolvePath(pane.filePath, props.file.path)
  const isMissing = () => issues().some(({ rule }) => rule.endsWith('/missing-file'))
  const extras = () => {
    const { replacesLists, isLeftOut } = props.file
    return [replacesLists && 'Replaces lists', isLeftOut && 'Left out of the build itself']
      .filter(Boolean)
      .join(' · ')
  }
  const name = () => nameOf(props.file.path) || 'No file'
  const pathHint = hintRef({
    get content() {
      return props.file.path
    }
  })
  const isOther = () => props.file.winner === 'other'
  return (
    <li class="flex flex-col gap-0.5">
      <div class="flex items-center gap-1">
        <div class="flex min-w-0 flex-1">
          <Button
            ref={pathHint}
            size="xs"
            variant="ghost"
            class="-ms-2 min-w-0 max-w-full font-normal"
            aria-label={`Open ${name()}`}
            disabled={!target() || isMissing()}
            onClick={() => props.onOpen(target()!)}
          >
            {name()}
          </Button>
        </div>
        <Select
          size="xs"
          class="w-32 shrink-0"
          ariaLabel={`Who wins, this file or ${name()}`}
          options={WINNERS}
          value={props.file.winner}
          disabled={pane.isReadonly.value}
          onValueChange={winner => props.onChange({ winner: winner as CombinedFile['winner'] })}
        />
        <Menu
          ariaLabel={`Options for ${name()}`}
          placement="bottom-end"
          disabled={pane.isReadonly.value}
          groups={[
            [
              {
                id: 'join',
                label: 'Join lists of both files',
                checked: !props.file.replacesLists,
                closeOnSelect: true,
                onCheckedChange: () => props.onChange({ replacesLists: false })
              },
              {
                id: 'replace',
                label: 'Replace lists',
                checked: props.file.replacesLists,
                closeOnSelect: true,
                onCheckedChange: () => props.onChange({ replacesLists: true })
              }
            ],
            isOther()
              ? [
                  {
                    id: 'leave-out',
                    label: 'Leave the other file out of the build',
                    checked: props.file.isLeftOut,
                    closeOnSelect: true,
                    onCheckedChange: (isLeftOut: boolean) => props.onChange({ isLeftOut })
                  }
                ]
              : [],
            [
              {
                id: 'change',
                label: 'Choose another file…',
                iconName: 'file-search',
                onSelect: () => props.onReplace()
              },
              {
                id: 'remove',
                label: 'Remove',
                iconName: 'trash-2',
                danger: true,
                onSelect: () => props.onRemove()
              }
            ]
          ].filter(group => group.length)}
          renderTrigger={attributes => (
            <ToolbarButton
              {...attributes}
              size="xs"
              icon="ellipsis"
              label={`Options for ${name()}`}
              tooltip="Options"
            />
          )}
        />
      </div>
      <Show when={extras()}>
        <p class="text-2xs text-[var(--salp-text-muted)]">{extras()}</p>
      </Show>
      <Show when={issues().length}>
        <FormIssues issues={issues()} />
      </Show>
    </li>
  )
}

/** Asks for the files of the project, and then finds those that fit. */
async function searchFiles(pane: JsonPane, combined: readonly CombinedFile[]) {
  const taken = new Set(combined.map(({ path }) => resolvePath(pane.filePath, path)))
  const paths = (await pane.listFiles()).filter(path => !taken.has(path))
  const choices = fileChoices(pane.filePath, paths)
  return (query: string) => fileSections(choices, query)
}

function fileSections({ search, folder, near }: FileChoices, query: string): QuickPickSection[] {
  const closest: string[] = []
  const others: string[] = []
  for (const index of search.find(query)) {
    const group = index < near ? closest : others
    if (group.length < MOST_RESULTS) group.push(search.paths[index]!)
    else if (group === others) break
  }
  const item = (path: string, start: number) => ({
    id: path,
    label: nameOf(path),
    detail: path.slice(start, path.lastIndexOf('/')) || undefined
  })
  const isPath = /[./]/.test(query) && !closest.concat(others).includes(query)
  return [
    { id: 'near', label: folder, items: closest.map(path => item(path, folder.length + 1)) },
    { id: 'others', label: 'Other files', items: others.map(path => item(path, 0)) },
    {
      id: 'typed',
      label: 'Path',
      items: isPath ? [{ id: TYPED + query, label: `Use “${query}”` }] : []
    }
  ]
}
