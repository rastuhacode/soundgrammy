import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { Minimize2, Music } from 'lucide-react'
import type { Track } from '@/lib/db'
import { useCachedThumbnail } from '@/hooks/use-cached-thumbnail'
import { artworkColorRange, useImagePalette, zoneColors } from '@/hooks/use-image-palette'
import { useArtworkBounce } from '@/hooks/use-artwork-bounce'
import { ZONE_COUNT, type ZoneColor } from '@/lib/color-zones'
import { formatTime } from '@/lib/format-time'
import { updateFullscreenWakeLock } from '@/lib/fullscreen-wake-lock'
import { cn } from '@/lib/utils'
import { useFullscreenStore } from '@/stores/fullscreen-store'
import { usePlayerStore } from '@/stores/player-store'
import { LikeButton } from '../audio/LikeButton'
import { AudioMainOperations } from '../audio/operations/AudioMainOperations'
import {
  AudioProgressBar,
  type AudioBufferedRange,
} from '../audio/AudioProgressBar'
import { AudioVolume } from '../audio/AudioVolume'
import { QueueButton } from '../audio/queue/QueueButton'
import { BounceProgress } from './BounceProgress'
import { BounceSwitch } from './BounceSwitch'

const CONTROLS_HIDE_DELAY = 3000
/** A black and white cover pulses in soft light instead of color. */
const NEUTRAL_ZONES: ZoneColor[] = Array.from({ length: ZONE_COUNT }, () => ({ active: [120, 120, 120], peak: [190, 190, 190] }))

interface AudioFullscreenPlayerProps {
  track: Track
  currentTime: number
  duration: number
  bufferedRanges: AudioBufferedRange[]
  showInitialLoading: boolean
  isSeeking?: boolean
  volume: number
  onVolumeChange: (volume: number) => void
  onMuteToggle: () => void
  onSeek: (time: number) => void
  onSeekStart: () => void
  onSeekEnd: () => void
  isActuallyPlaying: boolean
}

export function AudioFullscreenPlayer(props: AudioFullscreenPlayerProps) {
  const { url, failed, onError } = useCachedThumbnail(props.track.id, { quality: 'high' })
  const { colors, hues } = useImagePalette(url)
  const exitFullscreen = useFullscreenStore(state => state.exitFullscreen)
  const syncFullscreen = useFullscreenStore(state => state.syncFullscreen)
  const keepDisplayAwake = useFullscreenStore(state => state.keepDisplayAwake)
  const queue = usePlayerStore(state => state.queue)
  const [controlsVisible, setControlsVisible] = useState(true)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const artworkBounceRef = useRef<HTMLDivElement>(null)
  const zonesRef = useRef<HTMLCanvasElement>(null)
  const zoneLightRef = useRef<HTMLCanvasElement>(null)
  const [topColor, centerColor, bottomColor] = colors.map(color => artworkColorRange(color).rest)
  const chromaticZones = useMemo(() => zoneColors(hues), [hues])
  const colorsByZone = chromaticZones ?? NEUTRAL_ZONES

  const bounceStatus = useArtworkBounce({
    trackId: props.track.id,
    elementRef: artworkBounceRef,
    zonesRef,
    zoneLightRef,
    zoneColors: colorsByZone,
    currentTime: props.currentTime,
    isActuallyPlaying: props.isActuallyPlaying,
  })

  useEffect(() => {
    updateFullscreenWakeLock(keepDisplayAwake)
    return () => {
      updateFullscreenWakeLock(false)
    }
  }, [keepDisplayAwake])

  const hideControlsLater = useCallback(() => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    hideTimerRef.current = setTimeout(() => setControlsVisible(false), CONTROLS_HIDE_DELAY)
  }, [])

  const showControls = useCallback(() => {
    setControlsVisible(true)
    hideControlsLater()
  }, [hideControlsLater])

  useEffect(() => {
    hideControlsLater()
    const onKeyDown = (event: KeyboardEvent) => {
      showControls()
      if (event.key === 'Escape') exitFullscreen()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    }
  }, [exitFullscreen, hideControlsLater, showControls])

  useEffect(() => {
    syncFullscreen()
    let disposed = false
    let unlisten: (() => void) | undefined
    getCurrentWindow()
      .onResized(() => syncFullscreen())
      .then((stop) => {
        if (disposed) stop()
        else unlisten = stop
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [syncFullscreen])

  const queuePosition = queue.cursor >= 0 && queue.tracks.length > 1
    ? `${queue.cursor + 1} of ${queue.tracks.length}`
    : null

  return (
    <section
      aria-label="Fullscreen player"
      onPointerMove={showControls}
      onFocusCapture={showControls}
      className={cn(
        'fullscreen-player fixed inset-0 z-200 h-dvh w-dvw overflow-hidden bg-[#141414] text-white',
        !controlsVisible && 'cursor-none',
      )}
      style={{
        '--fullscreen-color-one': topColor,
        '--fullscreen-color-two': centerColor,
        '--fullscreen-color-three': bottomColor,
      } as React.CSSProperties}
    >
      {url
        ? (
            <div
              key={`${props.track.id}:${url}`}
              aria-hidden
              className="fullscreen-artwork-backdrop absolute inset-0"
              style={{ backgroundImage: `url("${url}")` }}
            />
          )
        : <div className="absolute inset-0 bg-[#141414]" />}
      <div aria-hidden className="fullscreen-palette absolute inset-0" />
      <canvas
        ref={zonesRef}
        aria-hidden
        className={cn(
          'fullscreen-zones absolute inset-0 size-full transition-opacity duration-700',
          !chromaticZones && 'opacity-0',
        )}
      />
      <canvas
        ref={zoneLightRef}
        aria-hidden
        className="fullscreen-zone-light absolute inset-0 size-full"
      />
      <div className="absolute inset-0 bg-black/45" />

      <button
        type="button"
        aria-label="Exit fullscreen player"
        onClick={exitFullscreen}
        className={cn(
          'absolute right-6 top-6 z-20 flex size-10 items-center justify-center rounded-full border border-white/10 bg-black/15 text-white/85 backdrop-blur-xl transition-all hover:bg-white/10 hover:text-white focus-visible:opacity-100',
          controlsVisible ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
      >
        <Minimize2 className="size-5" />
      </button>

      <div className="relative z-10 flex h-full items-center justify-center px-10 pb-44 pt-12">
        <div
          key={props.track.id}
          className="fullscreen-art-enter relative aspect-square w-[min(58vh,54vw)] min-w-64"
        >
          <div
            ref={artworkBounceRef}
            className="size-full overflow-hidden rounded-2xl border border-white/10 bg-white/5 shadow-[0_35px_100px_rgba(0,0,0,0.55)]"
          >
            {failed || !url
              ? (
                  <div className="flex size-full items-center justify-center text-muted-foreground">
                    <Music className="size-20" />
                  </div>
                )
              : (
                  <img
                    src={url}
                    alt={`${props.track.title ?? 'Unknown title'} artwork`}
                    onError={onError}
                    className="size-full object-cover"
                  />
                )}
          </div>
          {bounceStatus !== 'off' && (
            <div className="pointer-events-none absolute inset-x-1/4 top-full pt-6">
              <BounceProgress trackId={props.track.id} status={bounceStatus} colors={colorsByZone} />
            </div>
          )}
        </div>
      </div>

      <div
        className={cn(
          'absolute inset-x-0 bottom-0 z-20 flex justify-center bg-linear-to-t from-black/75 via-black/35 to-transparent px-8 pb-7 pt-24 transition-all duration-500',
          controlsVisible
            ? 'translate-y-0 opacity-100'
            : 'pointer-events-none translate-y-4 opacity-0',
        )}
      >
        <div className="w-full max-w-4xl">
          <div className="mb-5 flex items-end justify-between gap-8">
            <div className="min-w-0">
              <h1 className="truncate text-2xl font-semibold tracking-tight">
                {props.track.title ?? 'Unknown Title'}
              </h1>
              <p className="mt-1 truncate text-sm text-white/65">
                {props.track.performer ?? 'Unknown Artist'}
                {queue.source ? ` · ${queue.source.name}` : ''}
                {queuePosition ? ` · ${queuePosition}` : ''}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <BounceSwitch className="mr-1" />
              <LikeButton className="text-white hover:bg-white/10 hover:text-white" />
              <QueueButton
                className="text-white hover:bg-white/10 hover:text-white"
                classes={{ positioner: 'z-[250]' }}
              />
              <AudioVolume
                classes={{ positioner: 'z-[250]' }}
                volume={props.volume}
                onVolumeChange={props.onVolumeChange}
                onMuteToggle={props.onMuteToggle}
              />
            </div>
          </div>

          <div className="relative">
            <AudioProgressBar
              currentTime={props.currentTime}
              duration={props.duration}
              bufferedRanges={props.bufferedRanges}
              showInitialLoading={props.showInitialLoading}
              isSeeking={props.isSeeking}
              onSeek={props.onSeek}
              onSeekStart={props.onSeekStart}
              onSeekEnd={props.onSeekEnd}
              className="relative top-auto z-auto h-6"
            />
          </div>

          <div className="mt-2 grid grid-cols-3 items-center">
            <span className="font-mono text-xs tabular-nums text-white/55">
              {formatTime(props.currentTime)}
            </span>
            <div className="flex justify-center">
              <AudioMainOperations />
            </div>
            <span className="text-right font-mono text-xs tabular-nums text-white/55">
              {formatTime(props.duration)}
            </span>
          </div>
        </div>
      </div>
    </section>
  )
}
