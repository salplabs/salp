import { createJsonFormRowActionGroup } from './jsonFormCommands'
import type { IdeActionGroup } from '~/utils/actions'
import type { EditorPaneCapabilities } from '~/workbench/editor/editorRegistry'

/** Problems listed in the action bar's menu; the rest are reached with "next". */
const MAX_LISTED_PROBLEMS = 40

type JsonFormActionTarget = NonNullable<EditorPaneCapabilities['jsonForm']>

/** The Visual Editor's controls, shown in the shared editor action bar. */
export function createJsonFormActionGroups(target: JsonFormActionTarget): IdeActionGroup[] {
  const problems = () => target.problemCount?.() ?? 0
  // Panel toggles (the outline) come from JSON_FORM_PANELS.
  const groups: IdeActionGroup[] = [
    createJsonFormRowActionGroup(target),
    {
      id: 'json-form-find',
      actions: [],
      entries: [
        {
          type: 'search',
          id: 'jsonForm.find',
          label: 'Find a setting',
          placeholder: 'Find a setting…',
          value: () => target.query?.() ?? '',
          onInput: value => target.setQuery?.(value),
          onKeydown: event => {
            if (event.key === 'Escape') target.setQuery?.('')
          }
        }
      ]
    },
    {
      id: 'json-form-view',
      actions: [
        {
          id: 'jsonForm.showAllOptional',
          title: 'Show every optional setting inline',
          icon: 'i-lucide-list-plus',
          control: 'toggle',
          pressed: () => target.showAllOptional?.() ?? false,
          run: () => target.toggleShowAllOptional?.()
        },
        {
          id: 'jsonForm.showKeys',
          title: 'Show JSON keys instead of names',
          icon: 'i-lucide-braces',
          control: 'toggle',
          pressed: () => target.showKeys?.() ?? false,
          run: () => target.toggleShowKeys?.()
        }
      ]
    },
    {
      id: 'json-form-document',
      placement: 'end',
      actions: [
        {
          id: 'jsonForm.nextProblem',
          title: () => {
            const count = problems()
            return count
              ? `${count} problem${count === 1 ? '' : 's'} — go to the next one`
              : 'No problems'
          },
          icon: 'i-lucide-circle-alert',
          color: 'error',
          badge: () => problems(),
          badgeColor: () => {
            const details = target.problems?.()
            return details?.length && details.every(problem => problem.severity === 'warning')
              ? 'warning'
              : 'error'
          },
          disabled: () => problems() === 0,
          // The pill opens the list; the command and its shortcut go to the next one.
          submenu: () => [
            {
              id: 'json-form-problems-next',
              actions: [
                {
                  id: 'jsonForm.nextProblem.go',
                  title: 'Go to next problem',
                  icon: 'i-lucide-arrow-down',
                  surfaces: { command: false },
                  run: () => target.nextProblem?.()
                }
              ]
            },
            {
              id: 'json-form-problems-list',
              actions: (target.problems?.() ?? [])
                .slice(0, MAX_LISTED_PROBLEMS)
                .map((problem, index) => ({
                  id: `jsonForm.problem.${index}`,
                  title: `${problem.location} — ${problem.message.replace(/`/g, '')}`,
                  icon:
                    problem.severity === 'warning'
                      ? 'i-lucide-triangle-alert'
                      : 'i-lucide-circle-x',
                  surfaces: { command: false },
                  run: () => target.revealProblem?.(problem.pointer)
                }))
            }
          ],
          run: () => target.nextProblem?.()
        },
        {
          id: 'jsonForm.openSource',
          title: 'Open in text editor',
          icon: 'i-lucide-file-code',
          run: () => target.openSource?.()
        }
      ]
    }
  ]
  return groups.map(group => ({
    ...group,
    actions: group.actions.map(action => ({ category: 'Visual Editor', ...action }))
  }))
}
