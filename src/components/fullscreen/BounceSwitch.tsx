import { AudioLines, AudioLinesOff } from 'lucide-react'
import { Switch } from '@/components/ui/switch'
import { usePrefersReducedMotion } from '@/hooks/use-prefers-reduced-motion'
import { cn } from '@/lib/utils'
import { useFullscreenStore } from '@/stores/fullscreen-store'

const ICONS = { on: <AudioLines />, off: <AudioLinesOff /> }

export function BounceSwitch({ className }: { className?: string }) {
  const enabled = useFullscreenStore(state => state.bounce.enabled)
  const setEnabled = useFullscreenStore(state => state.setBounceEnabled)

  const reducedMotion = usePrefersReducedMotion()
  const title = reducedMotion
    ? 'Dynamic visuals are off because your system is set to reduce motion'
    : enabled ? 'Turn off dynamic visuals' : 'Turn on dynamic visuals'

  return (
    <Switch
      checked={enabled && !reducedMotion}
      disabled={reducedMotion}
      onCheckedChange={setEnabled}
      icons={ICONS}
      aria-label="Dynamic visuals"
      title={title}
      className={cn('bg-white/20', className)}
      // Over artwork, the handle stays light in either theme.
      classes={{ thumb: 'bg-white text-neutral-900' }}
    />
  )
}
