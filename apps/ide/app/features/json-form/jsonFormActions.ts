import { createJsonFormRowActionGroup } from './jsonFormCommands'
import type { IdeActionGroup } from '~/shell/actions/actions'
import type { EditorPaneCapabilities } from '~/workbench/editor/editorRegistry'

/** Problems listed in the action bar's menu; the rest are reached with "next". */
const MAX_LISTED_PROBLEMS = 40

/** Its button is where the build settings open. */
export const BUILD_ACTION = 'jsonForm.build'

type JsonFormActionTarget = NonNullable<EditorPaneCapabilities['jsonForm']>

/** The Visual Editor's controls, shown in the shared editor action bar. */
export function createJsonFormActionGroups(target: JsonFormActionTarget): IdeActionGroup[] {
  const problems = () => target.problemCount?.() ?? 0
  const groups: IdeActionGroup[] = [
    createJsonFormRowActionGroup(target),
    {
      id: 'json-form-view',
      actions: [
        {
          id: 'jsonForm.find',
          title: 'Find a setting',
          icon: 'i-lucide-search',
          control: 'toggle',
          pressed: () => !!target.searchMode?.(),
          run: () => target.setSearch?.(target.searchMode?.() ? null : 'find')
        },
        {
          id: 'jsonForm.replace',
          title: 'Replace string values',
          icon: 'i-lucide-replace',
          surfaces: { tabBar: false },
          disabled: () => !target.canReplace?.(),
          run: () => target.setSearch?.('replace')
        },
        {
          id: 'jsonForm.showAllOptional',
          title: 'Show every possible setting',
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
        },
        {
          id: BUILD_ACTION,
          title: 'Build settings',
          icon: 'i-lucide-hammer',
          keywords: ['transformer', 'import', 'extend', 'omit', 'debug', 'merge', 'template'],
          surfaces: { tabBar: !target.build?.isAtBottom() },
          control: 'toggle',
          pressed: () => target.build?.isOpen() ?? false,
          badge: () => (target.build?.isUnreadable() ? '!' : target.build?.count()),
          badgeColor: () =>
            target.build?.isUnreadable() ? 'error' : (target.build?.worstProblem() ?? 'neutral'),
          disabled: () => !target.build?.isAvailable(),
          run: () => target.build?.toggle()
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
          badgeColor: () => (target.hasErrors?.() === false ? 'warning' : 'error'),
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
              actions: (target.problems?.(MAX_LISTED_PROBLEMS) ?? []).map((problem, index) => ({
                id: `jsonForm.problem.${index}`,
                title: `${problem.location} — ${problem.message.replace(/`/g, '')}`,
                icon:
                  problem.severity === 'warning' ? 'i-lucide-triangle-alert' : 'i-lucide-circle-x',
                surfaces: { command: false },
                run: () => target.revealProblem?.(index)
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
