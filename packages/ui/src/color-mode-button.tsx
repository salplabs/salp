import { ToolbarButton } from './toolbar'

export function ColorModeButton(props: {
  mode: 'light' | 'dark'
  onModeChange(mode: 'light' | 'dark'): void
}) {
  return (
    <ToolbarButton
      icon={props.mode === 'dark' ? 'sun' : 'moon'}
      label={`Use ${props.mode === 'dark' ? 'light' : 'dark'} theme`}
      variant="ghost"
      onClick={() => props.onModeChange(props.mode === 'dark' ? 'light' : 'dark')}
    />
  )
}
