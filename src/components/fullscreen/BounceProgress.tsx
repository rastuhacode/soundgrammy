import { useEffect, useState } from 'react'
import type { BounceStatus } from '@/hooks/use-artwork-bounce'
import { onBounceProgress } from '@/lib/api'
import type { ZoneColor } from '@/lib/color-zones'
import { cn } from '@/lib/utils'
import { useCacheStore } from '@/stores/cache-store'

/** Analysis is quick next to the download that has to come first. */
const DOWNLOAD_SHARE = 0.8

interface BounceProgressProps {
  trackId: number
  status: BounceStatus
  colors: ZoneColor[]
}

/** How far the visuals of a track are. Key it by track: it remembers whether
 * the track still had to be downloaded when it started.
 */
export function BounceProgress({ trackId, status, colors }: BounceProgressProps) {
  const [downloads] = useState(() => !useCacheStore.getState().isCached(trackId))
  const cached = useCacheStore(state => state.cachedIds.has(trackId))
  const downloaded = useCacheStore(state => state.progressById.get(trackId))
  const [reached, setReached] = useState(0)
  // A finished download drops its ratio a moment before the track counts as cached.
  if (downloaded !== undefined && downloaded > reached) setReached(downloaded)
  const [analyzed, setAnalyzed] = useState(0)
  const preparing = status === 'preparing'

  useEffect(() => {
    if (!preparing) return
    let disposed = false
    let unlisten: (() => void) | undefined
    onBounceProgress((event) => {
      if (!disposed && event.trackId === trackId) setAnalyzed(event.progress)
    }).then((stop) => {
      if (disposed) stop()
      else unlisten = stop
    }).catch(() => {
      // The bar still moves, it only cannot tell how far along it is.
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [preparing, trackId])

  const download = cached || analyzed > 0 ? 1 : reached
  const progress = status === 'ready'
    ? 1
    : downloads ? download * DOWNLOAD_SHARE + analyzed * (1 - DOWNLOAD_SHARE) : analyzed
  const percent = Math.round(progress * 100)
  // Lifted toward white, or a deep blue would vanish on its own backdrop.
  const stops = colors.map(({ peak }) => `rgb(${peak.map(value => Math.round(value + (255 - value) * 0.35)).join(' ')})`).join(', ')

  return (
    <div
      aria-hidden={!preparing}
      className={cn('transition-opacity duration-700', !preparing && 'opacity-0')}
    >
      {/* Profiles that are ready at once never get to show a bar. */}
      <div className="fullscreen-preparing-enter flex flex-col items-center gap-2">
        <div
          role="progressbar"
          aria-label="Preparing visuals"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="relative h-1 w-full overflow-hidden rounded-full bg-white/15"
        >
          <div
            className="absolute inset-0 rounded-full transition-[clip-path] duration-300 ease-out"
            style={{
              backgroundImage: `linear-gradient(90deg, ${stops})`,
              clipPath: `inset(0 ${100 - percent}% 0 0 round 999px)`,
            }}
          />
          {preparing && <div className="fullscreen-preparing-shimmer absolute inset-y-0 w-1/3" />}
        </div>
        <span aria-hidden className="text-xs text-white/65">Preparing visuals</span>
      </div>
    </div>
  )
}
