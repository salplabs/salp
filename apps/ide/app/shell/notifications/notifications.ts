export type NotificationSink = {
  add: (notification: {
    id?: string | number
    duration?: number
    progress?: boolean
    title: string
    description?: string
    color?: 'error' | 'primary' | 'secondary' | 'success' | 'info' | 'warning' | 'neutral'
    icon?: string
    actions?: Array<{ label: string; onClick: (event: MouseEvent) => unknown }>
  }) => unknown
  remove?: (id: string | number) => void
}
