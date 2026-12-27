import type { ReloadPolicy } from '@salpland/protocol'

export type ReloadPolicyOption = { value: ReloadPolicy; label: string; description: string }

/**
 * What builds reload: the project's choice covers Minecraft and the Dedicated
 * Server, which can also have its own. Both decide the same way.
 */
export const reloadPolicies: Record<'project' | 'server', ReloadPolicyOption[]> = {
  project: [
    {
      value: 'ask',
      label: 'Ask first',
      description: 'Reload scripts and functions; show a button before reopening the world'
    },
    {
      value: 'smart',
      label: 'Smart',
      description: 'Reload scripts and functions; reopen the world when anything else changes'
    },
    { value: 'reload', label: 'Reload only', description: 'Always run /reload' },
    {
      value: 'restart',
      label: 'Always reopen',
      description: 'Reopen the world after every build; the server restarts'
    },
    {
      value: 'manual',
      label: 'Off',
      description: 'Only when you choose Run → Reload Minecraft World'
    }
  ],
  server: [
    {
      value: 'ask',
      label: 'Ask first',
      description: 'Reload scripts and functions; show a button before restarting'
    },
    {
      value: 'smart',
      label: 'Smart',
      description: 'Reload scripts and functions; restart when anything else changes'
    },
    { value: 'reload', label: 'Reload only', description: 'Always run /reload' },
    {
      value: 'restart',
      label: 'Always restart',
      description: 'Restart the server after every build'
    },
    {
      value: 'manual',
      label: 'Off',
      description: 'Update the packs and leave the server alone'
    }
  ]
}

/** What the server does while it follows the project: it asks only by its own choice. */
export const followedPolicy = (project: ReloadPolicy): ReloadPolicy =>
  project === 'ask' ? 'smart' : project

/** What a policy means on the Dedicated Server. */
export const reloadPolicyLabel = (policy: ReloadPolicy) =>
  reloadPolicies.server.find(option => option.value === policy)!.label
