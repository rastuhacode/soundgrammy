import { useEffect, useState } from 'react'
import { appLogger } from '@/lib/app-logger'
import { ZONE_COUNT, type Rgb, type ZoneColor } from '@/lib/color-zones'

const FALLBACK_PALETTE: ArtworkPalette = { colors: ['#141414', '#202020', '#272727'], hues: [] }
const SAMPLE_SIZE = 48
const BUCKET_SIZE = 32
const MIN_COLOR_DISTANCE = 72
const MIN_TINT_SAMPLES = Math.ceil(SAMPLE_SIZE ** 2 * 0.02)

const HUE_BIN = 20
const MIN_HUE_DISTANCE = 28

type RgbColor = Rgb

interface ArtworkPalette {
  colors: string[]
  /** Distinct colors of the artwork, strongest first. Empty for a neutral one. */
  hues: string[]
}

interface ColorBucket {
  color: RgbColor
  count: number
  shadowSum?: RgbColor
  chromaSum: number
}

interface ArtworkColorRange {
  rest: string
}

function colorHue([red, green, blue]: RgbColor): number {
  const max = Math.max(red, green, blue)
  const delta = max - Math.min(red, green, blue)
  if (delta === 0) return 0
  const sector = max === red ? (green - blue) / delta : max === green ? (blue - red) / delta + 2 : (red - green) / delta + 4
  return (sector * 60 + 360) % 360
}

function hslToRgb(hue: number, saturation: number, lightness: number): RgbColor {
  const chroma = saturation * Math.min(lightness, 1 - lightness)
  return [0, 8, 4].map((offset) => {
    const sector = (offset + hue / 30) % 12
    return Math.round(255 * (lightness - chroma * Math.max(-1, Math.min(sector - 3, 9 - sector, 1))))
  }) as RgbColor
}

function toHsl(hex: string) {
  const rgb = [1, 3, 5].map(index => Number.parseInt(hex.slice(index, index + 2), 16) / 255) as RgbColor
  const max = Math.max(...rgb)
  const min = Math.min(...rgb)
  const lightness = (max + min) / 2
  const delta = max - min
  return { hue: colorHue(rgb), saturation: delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1)), lightness }
}

/** The calm tone a color lends to the ambient gradient. */
export function artworkColorRange(hex: string): ArtworkColorRange {
  const { hue, saturation, lightness } = toHsl(hex)
  const level = Math.min(0.36, lightness * 0.65)
  return { rest: `hsl(${hue.toFixed(1)} ${(saturation * 45).toFixed(1)}% ${(level * 100).toFixed(1)}%)` }
}

/** One color per frequency zone, or null when the artwork has none to give. */
export function zoneColors(hues: string[]): ZoneColor[] | null {
  if (hues.length === 0) return null
  const tones = hues.slice(0, ZONE_COUNT).map(toHsl)
  // Too few hues: fan out around the strong ones, staying in their family.
  for (let step = 1; tones.length < ZONE_COUNT; step++) {
    const source = tones[(step - 1) % Math.min(hues.length, ZONE_COUNT)]
    const turn = (step % 2 === 1 ? 1 : -1) * 14 * Math.ceil(step / (2 * hues.length))
    tones.push({ ...source, hue: (source.hue + turn + 360) % 360 })
  }
  // Walk the color wheel from its widest gap, so the zones read as one gradient.
  tones.sort((a, b) => a.hue - b.hue)
  let start = 0
  let widest = -1
  for (const [index, tone] of tones.entries()) {
    const gap = (tone.hue - tones[(index + ZONE_COUNT - 1) % ZONE_COUNT].hue + 360) % 360
    if (gap > widest) [start, widest] = [index, gap]
  }
  return [...tones.slice(start), ...tones.slice(0, start)].map(({ hue, saturation }) => ({
    // Lightness is the backdrop's. These only carry hue and how much of it.
    active: hslToRgb(hue, Math.min(0.8, 0.22 + saturation * 0.55), 0.5),
    peak: hslToRgb(hue, Math.min(1, 0.5 + saturation * 0.6), 0.5),
  }))
}

function toHex(value: number): string {
  return Math.max(0, Math.min(255, value)).toString(16).padStart(2, '0')
}

function rgbToHex(color: RgbColor): string {
  return `#${color.map(toHex).join('')}`
}

function colorDistance(a: RgbColor, b: RgbColor): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

function mixColors(a: RgbColor, b: RgbColor): RgbColor {
  return a.map((value, index) => Math.round((value + b[index]) / 2)) as RgbColor
}

function shiftTone(color: RgbColor, amount: number): RgbColor {
  const target = amount > 0 ? 255 : 0
  return color.map(value => Math.round(value + (target - value) * Math.abs(amount))) as RgbColor
}

export function completeArtworkPalette(colors: RgbColor[]): RgbColor[] {
  if (colors.length === 0) return []
  if (colors.length >= 3) return colors.slice(0, 3)
  if (colors.length === 2) return [colors[0], colors[1], mixColors(colors[0], colors[1])]

  const color = colors[0]
  if (Math.max(...color) < BUCKET_SIZE * 1.5) {
    return [color, shiftTone(color, -0.14), shiftTone(color, -0.25)]
  }
  const brightness = (color[0] + color[1] + color[2]) / 3
  return brightness < 128
    ? [color, shiftTone(color, 0.18), shiftTone(color, -0.25)]
    : [color, shiftTone(color, -0.18), shiftTone(color, 0.12)]
}

function shadowTint({ count, shadowSum, chromaSum }: ColorBucket): RgbColor | undefined {
  if (!shadowSum) return
  const average = shadowSum.map(value => Math.round(value / count)) as RgbColor
  const max = Math.max(...average)
  const min = Math.min(...average)
  const chroma = max - min
  // A visible average tint must survive averaging most of the original chroma.
  // This filters out weak and mixed-color noise around neutral shadows.
  if (chroma >= Math.max(3, (max + min) * 0.08, chromaSum / count * 0.65)) return average
}

/** Group pixels by hue, so a small vivid area counts beside a large dull one. */
export function findArtworkHues(pixels: Uint8ClampedArray): string[] {
  const bins = Array.from({ length: 360 / HUE_BIN }, () => ({ sum: [0, 0, 0] as RgbColor, count: 0, chroma: 0 }))
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] < 180) continue
    const color: RgbColor = [pixels[index], pixels[index + 1], pixels[index + 2]]
    const max = Math.max(...color)
    const chroma = max - Math.min(...color)
    // A dark tint counts, gray noise of the same size in a bright area does not.
    if (chroma < Math.max(6, max * 0.12)) continue
    const bin = bins[Math.floor(colorHue(color) / HUE_BIN) % bins.length]
    for (let channel = 0; channel < 3; channel++) bin.sum[channel] += color[channel] * chroma
    bin.count++
    bin.chroma += chroma
  }
  const found: RgbColor[] = []
  for (const { sum, count, chroma } of [...bins].sort((a, b) => b.chroma - a.chroma)) {
    if (count < MIN_TINT_SAMPLES / 2 || found.length === ZONE_COUNT) continue
    const color = sum.map(value => Math.round(value / chroma)) as RgbColor
    const apart = found.every((other) => {
      const distance = Math.abs(colorHue(other) - colorHue(color))
      return Math.min(distance, 360 - distance) >= MIN_HUE_DISTANCE
    })
    if (apart) found.push(color)
  }
  return found.map(rgbToHex)
}

function extractPalette(image: HTMLImageElement): ArtworkPalette {
  const canvas = document.createElement('canvas')
  canvas.width = SAMPLE_SIZE
  canvas.height = SAMPLE_SIZE
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return FALLBACK_PALETTE

  context.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE)
  const pixels = context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data
  const buckets = new Map<string, ColorBucket>()

  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] < 180) continue
    const red = pixels[index]
    const green = pixels[index + 1]
    const blue = pixels[index + 2]
    const color = [red, green, blue].map(value => Math.min(255, Math.round(value / BUCKET_SIZE) * BUCKET_SIZE)) as RgbColor
    const key = color.join(',')
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { color, count: 0, chromaSum: 0 }
      buckets.set(key, bucket)
    }
    bucket.count += 1
    if (Math.max(...color) <= BUCKET_SIZE) {
      const sum = bucket.shadowSum ??= [0, 0, 0]
      sum[0] += red
      sum[1] += green
      sum[2] += blue
      bucket.chromaSum += Math.max(red, green, blue) - Math.min(red, green, blue)
    }
  }

  const candidates = [...buckets.values()].sort((a, b) => b.count - a.count)
  const preferredColors = candidates.flatMap((bucket) => {
    if (bucket.shadowSum && bucket.count < MIN_TINT_SAMPLES) return []
    const tint = shadowTint(bucket)
    if (tint) return [tint]
    const brightness = (bucket.color[0] + bucket.color[1] + bucket.color[2]) / 3
    return brightness >= 12 && brightness <= 244 ? [bucket.color] : []
  })
  const selected: RgbColor[] = []
  for (const candidate of preferredColors.length > 0 ? preferredColors : candidates.map(bucket => bucket.color)) {
    if (selected.every(color => colorDistance(color, candidate) >= MIN_COLOR_DISTANCE)) {
      selected.push(candidate)
    }
    if (selected.length === 3) break
  }

  const palette = completeArtworkPalette(selected)
  if (palette.length === 0) return FALLBACK_PALETTE

  return { colors: palette.map(rgbToHex), hues: findArtworkHues(pixels) }
}

export function useImagePalette(url: string | null): ArtworkPalette {
  const [palette, setPalette] = useState(FALLBACK_PALETTE)
  if (!url && palette !== FALLBACK_PALETTE) setPalette(FALLBACK_PALETTE)

  useEffect(() => {
    if (!url) return

    let cancelled = false
    const image = new Image()
    // Tauri artwork is served from the asset protocol, outside the WebView's
    // origin. Opt into its CORS response before loading so canvas pixels remain
    // readable; a normal <img> can display it even when readback is forbidden.
    image.crossOrigin = 'anonymous'
    image.decoding = 'async'
    image.onload = () => {
      if (cancelled) return
      try {
        setPalette(extractPalette(image))
      }
      catch (error) {
        appLogger.warning({
          source: 'ui',
          title: 'Artwork palette extraction failed',
          description: 'The artwork loaded, but its pixels could not be read for fullscreen colors.',
          context: {
            errorName: error && typeof error === 'object' && 'name' in error && typeof error.name === 'string' ? error.name : 'Unknown',
          },
        })
        setPalette(FALLBACK_PALETTE)
      }
    }
    image.onerror = () => {
      if (cancelled) return
      appLogger.warning({
        source: 'ui',
        title: 'Artwork palette image failed to load',
        description: 'Fullscreen colors are using the neutral fallback because the palette image could not load.',
      })
      setPalette(FALLBACK_PALETTE)
    }
    image.src = url

    return () => {
      cancelled = true
    }
  }, [url])

  // Until the next artwork is read, the last colors beat a flash of gray. The
  // same cover also gets a new URL whenever the window comes back.
  return palette
}
