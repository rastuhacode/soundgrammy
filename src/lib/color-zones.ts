/** Paints the frequency zones behind the artwork. Each of them has an area on
 * either side, and all ten share one small canvas that the page scales up. That
 * keeps a 5K display at a few thousand pixels of work, and lets neighboring
 * colors mix by weight instead of stacking layer on layer.
 */
import { followEnergy } from '@/lib/bounce'

export type Rgb = [number, number, number]

/** A zone's color as it rests, and as it is struck. */
export interface ZoneColor {
  active: Rgb
  peak: Rgb
}

export interface ZoneFrame {
  /** Brightness of every area: left, then right, from the lowest zone up. */
  glow: ArrayLike<number>
  /** Springy travel of every area, dipping below zero on the way back. */
  rise: ArrayLike<number>
}

export const ZONE_COUNT = 5
export const AREA_COUNT = ZONE_COUNT * 2
export const ZONE_CANVAS = { width: 80, height: 50 }
export const RESTING_ZONES: ZoneFrame = { glow: new Array(AREA_COUNT).fill(0), rise: new Array(AREA_COUNT).fill(0) }

const COLOR_EASE_MS = 420
const REST_WEIGHT = 0.12
/** How much of a hit becomes light. Hue alone cannot show on a near-black cover. */
const LIGHT_SHARE = 0.34
/** Colors reach further than the glow that shows them, so that neighboring zones
 * fade into each other. One height for all of them keeps the fades even.
 */
const TINT_HEIGHT = 0.18
const TINT_WIDENING = 1.8

/** Positions and radii as a share of the screen, from sub up to air. Outer
 * zones push in from their edge. Middle ones push out, clear of the artwork.
 */
const SHAPES = [
  { y: 1.04, offset: 0.17, width: 0.30, height: 0.17, travelX: 0.02, travelY: -0.17 },
  { y: 0.81, offset: 0.33, width: 0.21, height: 0.13, travelX: 0.03, travelY: -0.11 },
  { y: 0.54, offset: 0.39, width: 0.18, height: 0.12, travelX: 0.05, travelY: -0.04 },
  { y: 0.26, offset: 0.34, width: 0.20, height: 0.12, travelX: 0.03, travelY: 0.09 },
  { y: -0.03, offset: 0.19, width: 0.28, height: 0.15, travelX: 0.02, travelY: 0.15 },
]

const clamp = (value: number) => Math.min(1, Math.max(0, value))

function gaussian(length: number, center: number, radius: number): Float32Array {
  return Float32Array.from({ length }, (_, index) => {
    const distance = ((index + 0.5) / length - center) / radius
    return Math.exp(-distance * distance)
  })
}

/** Write straight RGBA pixels for a frame: the colors, and the light of the hits. */
export function renderZones(
  pixels: Uint8ClampedArray,
  lightPixels: Uint8ClampedArray,
  { width, height }: { width: number, height: number },
  { glow, rise }: ZoneFrame,
  colors: ZoneColor[],
  seconds = 0,
) {
  const areas = Array.from({ length: AREA_COUNT }, (_, index) => {
    const zone = index >> 1
    const side = index % 2 === 0 ? -1 : 1
    const shape = SHAPES[zone]
    const lift = rise[index]
    // Wander a little, so a held note or a rest never looks frozen.
    const sway = Math.sin(seconds * 0.21 + index * 1.9)
    const bob = Math.cos(seconds * 0.17 + index * 2.6)
    const growth = 1 + 0.55 * Math.max(0, lift)
    const light = clamp(glow[index])
    const { active, peak } = colors[zone]
    const x = 0.5 + side * (shape.offset + shape.travelX * lift) + sway * 0.025
    const y = shape.y + shape.travelY * lift + bob * 0.015
    return {
      columns: gaussian(width, x, shape.width * (1 + 0.25 * Math.max(0, lift))),
      rows: gaussian(height, y, shape.height * growth),
      tintColumns: gaussian(width, x, shape.width * TINT_WIDENING),
      tintRows: gaussian(height, y, TINT_HEIGHT),
      weight: REST_WEIGHT + (0.94 - REST_WEIGHT) * light,
      light: light ** 1.4 * LIGHT_SHARE,
      // Squared, because mixing light instead of RGB values keeps blends clear.
      color: active.map((value, channel) => (value + (peak[channel] - value) * light) ** 2),
    }
  })
  for (let y = 0, offset = 0; y < height; y++) {
    for (let x = 0; x < width; x++, offset += 4) {
      let red = 0
      let green = 0
      let blue = 0
      let total = 0
      let clear = 1
      let dark = 1
      for (const { columns, rows, tintColumns, tintRows, weight, light, color } of areas) {
        const reach = columns[x] * rows[y]
        const share = weight * tintColumns[x] * tintRows[y]
        red += color[0] * share
        green += color[1] * share
        blue += color[2] * share
        total += share
        clear *= 1 - weight * reach
        dark *= 1 - light * reach
      }
      if (total > 0) {
        red = Math.sqrt(red / total)
        green = Math.sqrt(green / total)
        blue = Math.sqrt(blue / total)
      }
      pixels[offset] = lightPixels[offset] = red
      pixels[offset + 1] = lightPixels[offset + 1] = green
      pixels[offset + 2] = lightPixels[offset + 2] = blue
      pixels[offset + 3] = (1 - clear) * 255
      lightPixels[offset + 3] = (1 - dark) * 255
    }
  }
}

export class ZonePainter {
  private readonly layers: { context: CanvasRenderingContext2D, image: ImageData }[]
  private target: ZoneColor[] = []
  private shown: ZoneColor[] = []

  constructor(color: HTMLCanvasElement, light: HTMLCanvasElement) {
    this.layers = [color, light].flatMap((canvas) => {
      canvas.width = ZONE_CANVAS.width
      canvas.height = ZONE_CANVAS.height
      const context = canvas.getContext('2d')
      return context ? [{ context, image: context.createImageData(canvas.width, canvas.height) }] : []
    })
  }

  setColors(colors: ZoneColor[]) {
    this.target = colors
    if (this.shown.length !== colors.length) this.shown = structuredClone(colors)
  }

  /** Without elapsed time there is no next frame, so land on the new colors. */
  paint(frame: ZoneFrame, seconds = 0, elapsedMs = Infinity) {
    const [color, light] = this.layers
    if (!color || !light || this.target.length === 0) return
    for (const [zone, { active, peak }] of this.target.entries()) {
      const shown = this.shown[zone]
      for (let channel = 0; channel < 3; channel++) {
        shown.active[channel] = followEnergy(shown.active[channel], active[channel], elapsedMs, COLOR_EASE_MS, COLOR_EASE_MS)
        shown.peak[channel] = followEnergy(shown.peak[channel], peak[channel], elapsedMs, COLOR_EASE_MS, COLOR_EASE_MS)
      }
    }
    renderZones(color.image.data, light.image.data, ZONE_CANVAS, frame, this.shown, seconds)
    for (const { context, image } of this.layers) context.putImageData(image, 0, 0)
  }
}
