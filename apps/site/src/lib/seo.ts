import type { Crumb } from './docs'

/** A page's public path. Built pages report their file name: `/docs/x.html`, `/index.html`. */
export function publicPath(url: URL): string {
  return url.pathname.replace(/(?:\/index)?\.html$|\/$/, '') || '/'
}

/** The browser title, which names Salp once. */
export function pageTitle(headline: string): string {
  return headline.includes('Salp') ? headline : `${headline} · Salp`
}

/** Tells search engines the site's name and what Salp is. */
export function homeData(site: URL) {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebSite', name: 'Salp', url: site.href },
      {
        '@type': 'SoftwareApplication',
        name: 'Salp',
        description: 'A free, open source IDE for Minecraft Bedrock add-ons.',
        url: site.href,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'macOS, Windows, Linux, Web',
        offers: { '@type': 'Offer', price: 0, priceCurrency: 'USD' }
      }
    ]
  }
}

/** Search results show this instead of the address. A section's first page is its own section link, so it is listed once. */
export function breadcrumbData(crumbs: readonly Crumb[], site: URL) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: crumbs
      .filter((crumb, index) => crumb.href !== crumbs[index + 1]?.href)
      .map((crumb, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        name: crumb.label,
        item: new URL(crumb.href, site).href
      }))
  }
}

export function blogPostingData(
  post: {
    headline: string
    description: string
    publishedAt: Date
    author: string
    tags: string[]
  },
  path: string,
  site: URL
) {
  const url = new URL(path, site).href
  return {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: post.headline,
    description: post.description,
    datePublished: post.publishedAt.toISOString(),
    author: { '@type': 'Person', name: post.author },
    publisher: { '@type': 'Organization', name: 'Salp', url: site.href },
    image: new URL(`/og${path}.png`, site).href,
    mainEntityOfPage: url,
    url,
    ...(post.tags.length > 0 && { keywords: post.tags })
  }
}
