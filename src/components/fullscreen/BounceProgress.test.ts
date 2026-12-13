// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BounceStatus } from '@/hooks/use-artwork-bounce'
import { onBounceProgress } from '@/lib/api'
import { useCacheStore } from '@/stores/cache-store'
import { useFullscreenStore } from '@/stores/fullscreen-store'
import type { BounceProgress as BounceProgressEvent } from '@/types'
import { BounceProgress } from './BounceProgress'
import { BounceSwitch } from './BounceSwitch'

const unlisten = vi.fn()
vi.mock('@/lib/api', () => ({ api: {}, onCacheChanged: vi.fn(), onDownloadProgress: vi.fn(), onBounceProgress: vi.fn() }))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn() }))

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.mocked(onBounceProgress).mockReset().mockResolvedValue(unlisten)
  unlisten.mockReset()
  useCacheStore.setState({ cachedIds: new Set(), progressById: new Map() })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const show = (status: BounceStatus) => act(async () => root.render(createElement(BounceProgress, { trackId: 7, status, colors: [] })))
const analyzed = (event: BounceProgressEvent) => act(async () => vi.mocked(onBounceProgress).mock.calls[0][0](event))
const percent = () => Number(container.querySelector('[role=progressbar]')!.getAttribute('aria-valuenow'))

describe('BounceProgress', () => {
  it('follows the analysis of a cached track', async () => {
    useCacheStore.setState({ cachedIds: new Set([7]) })
    await show('preparing')
    expect(percent()).toBe(0)
    await analyzed({ trackId: 8, progress: 0.9 })
    expect(percent()).toBe(0)
    await analyzed({ trackId: 7, progress: 0.4 })
    expect(percent()).toBe(40)
  })

  it('never runs backwards from download to analysis', async () => {
    await show('preparing')
    const steps = [percent()]
    for (const ratio of [0.25, 1]) {
      await act(async () => useCacheStore.getState().setProgress(7, ratio))
      steps.push(percent())
    }
    // The store forgets the ratio before the finished file is announced.
    await act(async () => useCacheStore.getState().clearProgress(7))
    steps.push(percent())
    await act(async () => useCacheStore.getState().markCached([7]))
    steps.push(percent())
    await analyzed({ trackId: 7, progress: 0.5 })
    steps.push(percent())
    await show('ready')
    steps.push(percent())
    expect(steps).toEqual([0, 20, 80, 80, 80, 90, 100])
  })

  it('stops listening and hides once it is done', async () => {
    await show('preparing')
    await show('ready')
    expect(unlisten).toHaveBeenCalledOnce()
    expect(container.firstElementChild!.getAttribute('aria-hidden')).toBe('true')
  })
})

describe('BounceSwitch', () => {
  it('explains itself when the system asks for less motion', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    useFullscreenStore.setState({ bounce: { enabled: true } })
    await act(async () => root.render(createElement(BounceSwitch)))
    const control = container.querySelector<HTMLElement>('[role=switch]')!
    expect(control.getAttribute('aria-checked')).toBe('false')
    expect(control.title).toContain('reduce motion')
    await act(async () => control.click())
    expect(useFullscreenStore.getState().bounce.enabled).toBe(true)
  })

  it('turns dynamic visuals on and off', async () => {
    useFullscreenStore.setState({ bounce: { enabled: false } })
    await act(async () => root.render(createElement(BounceSwitch)))
    const control = container.querySelector<HTMLElement>('[role=switch]')!
    expect(control.getAttribute('aria-checked')).toBe('false')
    expect(control.querySelectorAll('svg')).toHaveLength(2)
    await act(async () => control.click())
    expect(useFullscreenStore.getState().bounce.enabled).toBe(true)
    expect(control.getAttribute('aria-checked')).toBe('true')
  })
})
