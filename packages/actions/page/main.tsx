/**
 * Draws `salp-visuals.json`: how a pull request's models, particles, textures
 * and sounds were and are. The preview puts this script and the data in one
 * page that loads nothing.
 */
import { createIconRegistry, IconProvider } from '@salpland/ui'
import type { CiVisuals } from '@salpland/protocol'
import { render } from '@solidjs/web'
import { App } from './App'
import { Files } from './files'
import logo from '../src/images/logo.png?inline'
import styles from './page.css?inline'

/** Lucide icons that Salp UI doesn't have itself; see `vite.config.ts`. */
declare const __ICONS__: Record<string, { body: string }>

const style = document.createElement('style')
style.textContent = styles
const icon = document.createElement('link')
icon.rel = 'icon'
icon.href = logo
document.head.append(style, icon)

const visuals = JSON.parse(document.querySelector('#visuals')!.textContent!) as CiVisuals
const app = document.querySelector<HTMLElement>('#app')!
const { number = '', url = '', commit = '' } = app.dataset
const icons = createIconRegistry([{ prefix: 'lucide', icons: __ICONS__ }])
render(
  () => (
    <IconProvider registry={icons}>
      <App visuals={visuals} files={new Files(visuals.files)} pr={{ number, url, commit }} />
    </IconProvider>
  ),
  app
)
