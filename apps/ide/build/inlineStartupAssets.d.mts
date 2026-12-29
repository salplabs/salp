import type { Plugin } from 'vite'

export function inlineStartupAssets(html: string, sources: { theme: string }): string
export function inlineStartupScripts(options: { root: string }): Plugin
export function htmlModuleFiles(html: string): Set<string>
