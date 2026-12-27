import { icons } from '@iconify-json/lucide'

/** Only what the page shows, of the 1,500 there are. */
const ICONS = [
  'chevrons-left-right',
  'columns-2',
  'diff',
  'folder-tree',
  'git-pull-request',
  'list',
  'rotate-3d',
  'rotate-ccw',
  'scan',
  'volume-2'
]

export const comparisonIcons = Object.fromEntries(ICONS.map(name => [name, icons.icons[name]]))
