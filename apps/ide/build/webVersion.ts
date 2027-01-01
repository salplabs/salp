import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { Plugin } from 'vite'
import { walkFiles } from './files.mjs'

/** Paths of the app that a version consists of, with their integrity. */
function versionFiles(dir: string): Record<string, string> {
  const files: Record<string, string> = {}
  for (const file of walkFiles(dir)) {
    const path = `/${relative(dir, file).split(sep).join('/')}`
    // The manifest of the build, the page for phones and the development page are not part of it.
    if (path === '/index.html') files['/'] = ''
    else if (!/^\/\.|\.(?:html|map)$|^\/sw\.js$/.test(path))
      files[path] = `sha256-${createHash('sha256').update(readFileSync(file)).digest('base64')}`
  }
  return files
}

/**
 * Write the service worker of this version, `sw.js`, and let the page hold a lock with the name of
 * its version. See `app/boot/host/web/serviceWorker.js`.
 */
export function webVersion({ root }: { root: string }): Plugin {
  const source = join(root, 'app/boot/host/web/serviceWorker.js')
  return {
    name: 'salp-web-version',
    apply: 'build',
    writeBundle: {
      order: 'post',
      sequential: true,
      handler({ dir }) {
        if (!dir) return
        const files = versionFiles(dir)
        const index = join(dir, 'index.html')
        const html = readFileSync(index, 'utf8')
        const worker = readFileSync(source)
        const version = createHash('sha256')
          .update(JSON.stringify(files))
          .update(html)
          .update(worker)
          .digest('hex')
          .slice(0, 12)
        const lock = `navigator.locks?.request('salp-version:${version}',{mode:'shared'},()=>new Promise(()=>{}))`
        const versioned = html.replace('<head>', () => `<head>\n    <script>${lock}</script>`)
        if (versioned === html) this.error('index.html has no <head> for the version')
        writeFileSync(index, versioned)
        writeFileSync(
          join(dir, 'sw.js'),
          `const VERSION = '${version}'\nconst FILES = ${JSON.stringify(files)}\n${worker.toString('utf8')}`
        )
      }
    }
  }
}
