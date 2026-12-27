import { SITE_LINKS } from './siteLinks'

/** The links at the top of every page. `active` marks the one that `path` belongs to. */
export function mainNav(path: string) {
  return [
    { label: 'Docs', href: SITE_LINKS.docs, active: path.startsWith('/docs') },
    { label: 'Guides', href: SITE_LINKS.guides, active: path.startsWith('/guides') },
    { label: 'Blog', href: SITE_LINKS.blog, active: path.startsWith('/blog') },
    { label: 'Web app', href: SITE_LINKS.webApp, active: false },
    { label: 'GitHub', href: SITE_LINKS.repository, external: true, active: false }
  ]
}
