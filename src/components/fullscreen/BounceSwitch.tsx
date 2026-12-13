import { AudioLines, AudioLinesOff } from 'lucide-react'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { useFullscreenStore } from '@/stores/fullscreen-store'

const ICONS = { on: <AudioLines />, off: <AudioLinesOff /> }

export function BounceSwitch({ className }: { className?: string }) {
  const enabled = useFullscreenStore(state => state.bounce.enabled)
  const setEnabled = useFullscreenStore(state => state.setBounceEnabled)

  return (
    <Switch
      checked={enabled}
      onCheckedChange={setEnabled}
      icons={ICONS}
      aria-label="Dynamic visuals"
      title={enabled ? 'Turn off dynamic visuals' : 'Turn on dynamic visuals'}
      className={cn('bg-white/20', className)}
      // Over artwork, the handle stays light in either theme.
      classes={{ thumb: 'bg-white text-neutral-900' }}
    />
  )
}
