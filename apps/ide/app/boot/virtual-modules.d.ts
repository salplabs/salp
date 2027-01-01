declare module 'virtual:salp-icons' {
  const collections: readonly import('@salplabs/ui').IconCollection[]
  export default collections
}

declare module 'virtual:salp-icon-loader' {
  export function loadIcon(name: string): Promise<import('@salplabs/ui').IconData | undefined>
}
