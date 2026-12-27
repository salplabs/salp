import { render } from '@solidjs/web'
import { createIconRegistry, IconProvider } from '@salpland/ui'
import iconCollections from 'virtual:salp-solid-icons'
import { loadIcon } from 'virtual:salp-solid-icon-loader'
import '../app/assets/css/main.css'
import '../solid/app-shell.tokens.css'
import './sidecar.css'
import { Sidecar } from './Sidecar'
import { connectSidecar } from './connection'

const icons = createIconRegistry(iconCollections, { load: loadIcon })
const connection = connectSidecar()
render(
  () => (
    <IconProvider registry={icons}>
      <Sidecar connection={connection} />
    </IconProvider>
  ),
  document.getElementById('sidecar-root')!
)
