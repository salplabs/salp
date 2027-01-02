import desktop from '../../../desktop/src-tauri/tauri.conf.json'
import extension from '../../../vscode/package.json'
import { SITE_LINKS } from './siteLinks'

/** The release that the site is deployed with. */
export const VERSION = desktop.version
export const RELEASE_PAGE = `${SITE_LINKS.releases}/tag/v${VERSION}`
const fileUrl = (name: string) => `${SITE_LINKS.releases}/download/v${VERSION}/${name}`

/** The first file is the one that the download buttons start. */
export const SYSTEMS = [
  {
    id: 'mac',
    name: 'Mac',
    icon: 'simple-icons:apple',
    needs: 'Apple silicon (M1 or newer)',
    shortNeeds: 'Apple silicon (M1 or newer)',
    files: [{ label: 'Disk image', type: '.dmg', url: fileUrl('salp-ide-darwin-aarch64.dmg') }],
    steps: [
      'Open the file, accept the license and drag <b>Salp IDE</b> into <b>Applications</b>.',
      'Open Salp IDE. macOS says that it can’t verify the app, because Salp isn’t notarized by Apple. Click <b>Done</b>.',
      'Go to <b>System Settings → Privacy &amp; Security</b>, scroll down and click <b>Open Anyway</b>. You only do this once.'
    ]
  },
  {
    id: 'windows',
    name: 'Windows',
    icon: 'simple-icons:windows',
    needs: 'Windows 10 or 11, 64-bit',
    shortNeeds: 'Windows 10 or 11',
    files: [
      { label: 'Installer', type: '.exe', url: fileUrl('salp-ide-windows-x86_64-setup.exe') }
    ],
    steps: [
      'Open the installer. If your browser holds the file back, choose to keep it.',
      'Windows may say that it protected your PC, because the installer isn’t signed with a Microsoft-trusted certificate. Click <b>More info</b>, then <b>Run anyway</b>.'
    ]
  },
  {
    id: 'linux',
    name: 'Linux',
    icon: 'simple-icons:linux',
    needs: '64-bit Intel or AMD, such as Ubuntu 22.04 or newer',
    shortNeeds: '64-bit Intel or AMD',
    files: [
      { label: 'AppImage', type: '.AppImage', url: fileUrl('salp-ide-linux-x86_64.AppImage') },
      { label: 'Debian and Ubuntu', type: '.deb', url: fileUrl('salp-ide-linux-x86_64.deb') }
    ],
    steps: [
      '<b>AppImage:</b> allow the file to run with <code>chmod +x salp-ide-linux-x86_64.AppImage</code>, then open it.',
      '<b>Debian and Ubuntu:</b> install the package with <code>sudo apt install ./salp-ide-linux-x86_64.deb</code>.'
    ]
  }
] as const

export const EXTENSION_PAGE = `https://marketplace.visualstudio.com/items?itemName=${extension.publisher}.${extension.name}`
export const EXTENSION_FILES = [
  { label: 'Mac', target: 'darwin-arm64' },
  { label: 'Windows', target: 'win32-x64' },
  { label: 'Linux', target: 'linux-x64' }
].map(({ label, target }) => ({
  label,
  url: fileUrl(`${extension.name}-${target}-${extension.version}.vsix`)
}))

/** The size of a release file, or nothing if GitHub can't be reached or doesn't have it yet. */
export async function fileSize(url: string): Promise<string | undefined> {
  const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(5000) }).catch(
    () => undefined
  )
  const bytes = response?.ok ? Number(response.headers.get('content-length')) : 0
  return bytes ? `${Math.round(bytes / 1e6)} MB` : undefined
}

export const DOWNLOAD_PAGE = {
  headline: 'Download Salp',
  description:
    'The free add-on maker for Minecraft Bedrock, for Mac, Windows and Linux. It is in alpha, so keep a backup of your add-on.'
}
