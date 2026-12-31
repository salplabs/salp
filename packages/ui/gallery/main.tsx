import { render } from '@solidjs/web'
import { createIconRegistry, IconProvider } from '@salplabs/ui'
import lucide from '@iconify-json/lucide/icons.json'
import { ComponentWorkbench } from './ComponentWorkbench'
import './styles.css'

const dark = matchMedia('(prefers-color-scheme: dark)').matches
document.documentElement.classList.toggle('dark', dark)
document.documentElement.classList.toggle('light', !dark)
const icons = createIconRegistry([lucide])
const dispose = render(
  () => (
    <IconProvider registry={icons}>
      <ComponentWorkbench />
    </IconProvider>
  ),
  document.getElementById('gallery-root')!
)
if (import.meta.hot) import.meta.hot.dispose(dispose)
