import { For } from 'solid-js'
import { ToggleGroup, ToolbarToggleButton } from '@salplabs/ui'
import { runPanelKey } from '../../app/workbench/codeEditor/keys'
import type { EditorPanels, EditorSearchModel } from '../../app/workbench/codeEditor/panels'

import { SearchToolbar } from './SearchToolbar'

const options = [
  { key: 'matchesCase', label: 'Match case', icon: 'case-sensitive' },
  { key: 'wholeWord', label: 'Match whole word', icon: 'whole-word' },
  { key: 'inSelection', label: 'Find in selection', icon: 'square-dashed' },
  { key: 'isRegex', label: 'Use regex', icon: 'regex' }
] as const

export function CodeSearch(props: { panels: EditorPanels; model: EditorSearchModel }) {
  return (
    <SearchToolbar
      focus={props.model.focus}
      request={props.model.request}
      readonly={props.model.readonly}
      disabled={props.model.disabled}
      invalid={props.model.invalid}
      error={props.model.error}
      status={props.model.status}
      text={props.model.query.text}
      replacement={props.model.query.replacement ?? ''}
      onText={text => props.panels.setQuery({ text })}
      onReplacement={replacement => props.panels.setQuery({ replacement })}
      onKey={event => runPanelKey(props.panels, event)}
      onFind={direction => props.panels.withSearch(search => search.go(direction))}
      onSelectAll={() => props.panels.withSearch(search => search.selectAll())}
      onReplace={() => props.panels.withSearch(search => search.replace())}
      onReplaceAll={() => props.panels.withSearch(search => search.replaceAll())}
      onClose={() => props.panels.closeSearch()}
      findOptions={
        <ToggleGroup ariaLabel="Find options" density="compact">
          <For each={options} keyed={option => option.key}>
            {option => (
              <ToolbarToggleButton
                icon={option().icon}
                label={option().label}
                size="2xs"
                disabled={option().key === 'inSelection' && !props.model.hasSelection}
                pressed={!!props.model.query[option().key]}
                onPressedChange={pressed => props.panels.setQuery({ [option().key]: pressed })}
              />
            )}
          </For>
        </ToggleGroup>
      }
      replaceOptions={
        <ToolbarToggleButton
          icon="case-sensitive"
          label="Preserve case"
          size="2xs"
          pressed={!!props.model.query.preserveCase}
          onPressedChange={preserveCase => props.panels.setQuery({ preserveCase })}
        />
      }
    />
  )
}
