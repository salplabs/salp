import type { Plugin } from 'vite'

export function sharedModulesCode(shared?: {
  apiVersion: number
  modules: Record<string, string[]>
}): string
export function sharedModulesPlugin(): Plugin
