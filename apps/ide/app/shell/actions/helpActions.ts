import type { ActionContext, IdeAction } from './actions'
import { GUIDED_TOURS, type GuidedTourId } from '../tours/guidedTours'
import { DOCUMENTATION_LINKS } from './documentationLinks'
import type { NotificationSink } from '../notifications/notifications'
import { controlsDialog } from '~/workbench/editorPanels/controlsDialog'
import { openDocumentationUrl } from '@salplabs/ide-runtime/browser/shell'
import { inProject, type ActiveEditorOptions } from './activeEditor'
import { reportFailure } from './reportFailure'

export interface HelpActionOptions extends ActiveEditorOptions {
  toast: NotificationSink
  openAbout?: () => void
  /** Shows a guided tour from its first step; omitted by hosts without the tour overlay. */
  startGuidedTour?: (id: GuidedTourId) => void
}

export function helpActions(options: HelpActionOptions): IdeAction[] {
  const { editor, toast } = options
  return [
    {
      id: 'work.controls',
      title: 'Show Keyboard and Mouse Controls',
      category: 'Help',
      menuGroup: 'Help',
      menuSection: 'Help',
      icon: 'i-lucide-keyboard',
      keywords: ['shortcuts', 'hints', 'keys', 'mouse', 'help', 'controls'],
      when: inProject,
      disabled: () => !editor()?.getFooterHints?.().length,
      run: () => controlsDialog.toggle()
    },
    ...DOCUMENTATION_LINKS.map(link => ({
      id: `help.documentation.${link.id}`,
      title: link.title,
      category: 'Help',
      menuGroup: 'Help',
      menuSection: 'Documentation',
      icon: 'i-lucide-book-open',
      keywords: ['documentation', 'reference', 'help'],
      run: () =>
        reportFailure(toast, 'Could not open documentation', () => openDocumentationUrl(link.url))
    })),
    {
      id: 'help.guidedTours',
      title: 'Guided Tours',
      category: 'Help',
      menuGroup: 'Help',
      menuSection: 'Learn',
      icon: 'i-lucide-signpost',
      keywords: ['tour', 'onboarding', 'tutorial', 'walkthrough', 'getting started'],
      when: () => !!options.startGuidedTour,
      submenu: () => [
        ...(['start', 'studio'] as const).map(group => ({
          id: `help.guidedTours.${group}`,
          entries: GUIDED_TOURS.filter(tour => tour.group === group).map(tour => ({
            id: `help.tour.${tour.id}`,
            title: tour.title,
            description: tour.description,
            category: 'Help',
            icon: tour.icon,
            keywords: ['tour', tour.description],
            when: (ctx: ActionContext) => !tour.requiresProject || ctx.hasProject,
            run: () => options.startGuidedTour?.(tour.id)
          })),
          actions: []
        }))
      ]
    },
    {
      id: 'help.about',
      title: 'About Salp…',
      category: 'Help',
      menuGroup: 'Help',
      menuSection: 'About',
      icon: 'i-lucide-info',
      when: () => !!options.openAbout,
      run: () => options.openAbout?.()
    }
  ]
}
