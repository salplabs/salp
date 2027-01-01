import { createMemo, createSignal, For, Show } from 'solid-js'
import { Button, hintRef, Menu, Select, ToolbarButton, type QuickPickSection } from '@salplabs/ui'
import {
  addCombinedFile,
  changeCombined,
  combinedGroups,
  fileChoices,
  inWords,
  pathFrom,
  removeCombinedFile,
  replaceCombinedFile,
  resolvePath,
  statementIssues,
  type CombinedFile,
  type CombinedGroup,
  type CombinedSettings,
  type FileChoices
} from '../../../app/features/json-form/buildSettings'
import type { JsonPane } from '../../../app/features/json-form/jsonPane'
import { baseName } from '../../../app/utils/fileTree'
import { showMessage } from '../../../app/utils/showMessage'
import { FormIssues } from './FormIssues'
import { MOST_RESULTS, SearchButton } from './SearchButton'

/** Before the path of somebody who types one instead of choosing a file. */
const TYPED = 'typed:'

/** The files that a build merges with this one, and which of the two counts in a conflict. */
export function CombinedFiles(props: { pane: JsonPane; onOpenFile(path: string): void }) {
  const { pane } = props
  const statements = () => pane.transformers.statements
  const groups = createMemo(() => combinedGroups(statements()))
  const [isPicking, setPicking] = createSignal(false)
  /** The file that the next choice replaces, or none to add one. */
  let replaced: { file: CombinedFile; find(): number } | undefined
  let addButton: HTMLButtonElement | undefined

  const remove = (file: CombinedFile) => {
    pane.transformers.edit(removeCombinedFile(statements(), file))
    // The menu that had the focus is gone.
    addButton?.focus({ preventScroll: true })
  }
  const pick = (id: string) => {
    const path = id.startsWith(TYPED) ? id.slice(TYPED.length) : pathFrom(pane.filePath, id)
    if (!replaced) {
      pane.transformers.edit(addCombinedFile(path))
      return
    }
    const statement = replaced.find()
    if (statement < 0) {
      const title = 'Nothing was replaced, because the text changed meanwhile.'
      showMessage('json-form', title, 'warning')
      return
    }
    const file = { ...replaced.file, statement }
    pane.transformers.edit(replaceCombinedFile(statements(), file, path))
  }
  return (
    <section class="flex flex-col items-start gap-1.5" aria-label="Combine with other files">
      <h3 class="text-xs font-medium text-[var(--salp-text-highlighted)]">
        Combine with other files
      </h3>
      <Show when={groups().length}>
        <ul role="list" class="flex w-full flex-col gap-2">
          <For each={groups()} keyed={false}>
            {group => (
              <GroupRow
                pane={pane}
                group={group()}
                onOpen={props.onOpenFile}
                onChange={change =>
                  pane.transformers.edit(changeCombined(statements(), group().statement, change))
                }
                onReplace={file => {
                  replaced = { file, find: pane.transformers.track(file.statement) }
                  setPicking(true)
                }}
                onRemove={remove}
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
        load={() => searchFiles(pane, groups())}
        emptyText="No file found"
        onPick={pick}
      />
    </section>
  )
}

interface RowActions {
  onOpen(path: string): void
  onChange(change: Partial<CombinedSettings>): void
  onReplace(file: CombinedFile): void
  onRemove(file: CombinedFile): void
}

/** The files of one statement, with one choice of the winner for all of them. */
function GroupRow(props: { pane: JsonPane; group: CombinedGroup } & RowActions) {
  const isShared = () => props.group.files.length > 1
  const notes = () => {
    const { replacesLists, isLeftOut } = props.group
    return [
      isShared() && 'These files share their settings',
      replacesLists && 'Replaces lists',
      isLeftOut && 'Left out of the build itself'
    ]
      .filter(Boolean)
      .join(' · ')
  }
  return (
    <li class="flex flex-col gap-0.5">
      <For each={props.group.files} keyed={false}>
        {(file, index) => (
          <FileRow {...props} file={file()} isShared={isShared()} hasWinner={index === 0} />
        )}
      </For>
      <Show when={notes()}>
        <p class="text-2xs text-[var(--salp-text-muted)]">{notes()}</p>
      </Show>
    </li>
  )
}

function FileRow(
  props: {
    pane: JsonPane
    group: CombinedGroup
    file: CombinedFile
    isShared: boolean
    hasWinner: boolean
  } & RowActions
) {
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
  const name = () => baseName(props.file.path) || 'No file'
  const pathHint = hintRef({
    get content() {
      return props.file.path
    }
  })
  return (
    <>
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
        <Show when={props.hasWinner}>
          <Select
            size="xs"
            class="w-32 shrink-0"
            ariaLabel={`Who wins, this file or ${props.isShared ? 'the others' : name()}`}
            options={[
              { value: 'this', label: 'This file wins' },
              { value: 'other', label: props.isShared ? 'Other files win' : 'Other file wins' }
            ]}
            value={props.group.winner}
            disabled={pane.isReadonly.value}
            onValueChange={winner =>
              props.onChange({ winner: winner as CombinedSettings['winner'] })
            }
          />
        </Show>
        <Menu
          ariaLabel={`Options for ${name()}`}
          placement="bottom-end"
          disabled={pane.isReadonly.value}
          groups={[
            [
              {
                id: 'join',
                label: props.isShared ? 'Join lists of all files' : 'Join lists of both files',
                checked: !props.group.replacesLists,
                closeOnSelect: true,
                onCheckedChange: () => props.onChange({ replacesLists: false })
              },
              {
                id: 'replace',
                label: 'Replace lists',
                checked: props.group.replacesLists,
                closeOnSelect: true,
                onCheckedChange: () => props.onChange({ replacesLists: true })
              }
            ],
            [
              {
                id: 'leave-out',
                label: `Leave the other ${props.isShared ? 'files' : 'file'} out of the build`,
                checked: props.group.isLeftOut,
                closeOnSelect: true,
                onCheckedChange: isLeftOut => props.onChange({ isLeftOut })
              }
            ],
            [
              {
                id: 'change',
                label: 'Choose another file…',
                iconName: 'file-search',
                onSelect: () => props.onReplace(props.file)
              },
              {
                id: 'remove',
                label: 'Remove',
                iconName: 'trash-2',
                danger: true,
                onSelect: () => props.onRemove(props.file)
              }
            ]
          ]}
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
      <Show when={issues().length}>
        <FormIssues issues={issues()} />
      </Show>
    </>
  )
}

/** Asks for the files of the project, and then finds those that fit. */
async function searchFiles(pane: JsonPane, groups: readonly CombinedGroup[]) {
  const taken = new Set(
    groups.flatMap(({ files }) => files.map(({ path }) => resolvePath(pane.filePath, path)))
  )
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
    label: baseName(path),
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
