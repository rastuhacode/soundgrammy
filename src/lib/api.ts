import type {
  CacheJobResult,
  CacheClearResult,
  AuthOutcome,
  AuthStatus,
  AuthUser,
  ArtworkChanged,
  BounceProfileResponse,
  BounceProgress,
  PhoneSendCodeOutcome,
  CacheChanged,
  CacheTracksProgress,
  LastFmPendingAction,
  LastFmStatus,
  LibraryBatch,
  PlaylistDownloadProgress,
  PlaylistDownloadResult,
  PlaylistImportPreview,
  PlaylistImportResult,
  PlaylistRecipeSource,
  ProxySettings,
  ProxySettingsView,
  QrOutcome,
  SyncResult,
  SyncMode,
  TrackListenStats,
  TrackMetadata,
} from '@/types'
import { z } from 'zod'
import { trackSchema, artworkChangedSchema, libraryPageSchema, libraryBatchSchema, playlistsBundleSchema, likedPlaylistSchema, customPlaylistSchema, trackListenStatsSchema, cacheSettingsSchema, cacheUsageSchema } from '@/types'
import type { PlayerCommand } from '@/types/playback'
import type { AudioTrackRequest } from '@/types/audio'
import { invoke as tauriInvoke, convertFileSrc } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { appLogger } from '@/lib/app-logger'
import { contractIssues } from '@/lib/errors'

export interface Profile {
  tgUserId: number
  firstName: string
  lastName: string | null
  username: string | null
  phone: string | null
}

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await tauriInvoke<T>(command, args)
  }
  catch (error) {
    // Never include command arguments: auth and proxy commands can carry secrets.
    appLogger.error({
      source: 'backend',
      title: 'Backend command failed',
      description: `The ${command} command returned an error.`,
      error,
      context: { command },
    })
    throw error
  }
}

/** Parse data at IPC ingress; diagnostics contain field paths, never raw payloads. */
async function invokeParsed<S extends z.ZodType>(schema: S, command: string, args?: Record<string, unknown>): Promise<z.infer<S>> {
  const response = await invoke<unknown>(command, args)
  const parsed = schema.safeParse(response)
  if (parsed.success) return parsed.data
  appLogger.error({
    source: 'backend', title: 'Invalid backend response',
    context: { command, issues: contractIssues(parsed.error.issues) },
  })
  throw new Error(`The ${command} response did not match its expected format.`)
}

// ---- auth ----------------------------------------------------------------

/** Only membership IDs cross the command boundary; Rust supplies playback metadata. */
function playerIntent(command: PlayerCommand): unknown {
  if (command.type === 'setQueue' || command.type === 'playPlaylist') {
    const queue = command.queue
    return {
      ...command,
      queue: {
        ...queue,
        tracks: queue.tracks.map(({ id }) => ({ id })),
        baseEntries: queue.baseEntries?.map(entry => ({ ...entry, track: { id: entry.track.id } })) ?? null,
      },
    }
  }
  if (command.type === 'playTrack') return { ...command, track: { id: command.track.id } }
  if (command.type === 'insert' || command.type === 'realign' || command.type === 'refresh') {
    return { ...command, tracks: command.tracks.map(({ id }) => ({ id })) }
  }
  return command
}

export const api = {
  nativePlayerCommand: (command: PlayerCommand) => invoke<unknown>('native_player_command', { command: playerIntent(command) }),
  nativeAudioCapabilities: () => invoke<{ available: boolean, streaming: boolean, codecs: string[] }>('native_audio_capabilities'),
  nativeAudioSnapshot: () => invoke<unknown>('native_audio_snapshot'),
  nativeAudioLoad: (request: AudioTrackRequest) => invoke<unknown>('native_audio_load', { request }),
  nativeAudioUnload: () => invoke<unknown>('native_audio_unload'),
  nativeAudioPlay: () => invoke<unknown>('native_audio_play'),
  nativeAudioPause: () => invoke<unknown>('native_audio_pause'),
  nativeAudioSeek: (seconds: number, attemptId?: string) => invoke<unknown>('native_audio_seek', { seconds, attemptId }),
  nativeAudioSetVolume: (percent: number) => invoke<unknown>('native_audio_set_volume', { percent }),
  authStatus: () => invoke<AuthStatus>('auth_status'),
  refreshAuth: () => invoke<AuthStatus>('refresh_auth'),
  phoneSendCode: (phone: string) =>
    invoke<PhoneSendCodeOutcome>('phone_send_code', { phone }),
  phoneSignIn: (code: string) => invoke<AuthOutcome>('phone_sign_in', { code }),
  phoneCheckPassword: (password: string) =>
    invoke<AuthUser>('phone_check_password', { password }),
  qrStart: () => invoke<QrOutcome>('qr_start'),
  qrPoll: () => invoke<QrOutcome>('qr_poll'),
  qrRestart: () => invoke<QrOutcome>('qr_restart'),
  qrCheckPassword: (password: string) =>
    invoke<AuthUser>('qr_check_password', { password }),
  logout: () => invoke<void>('logout'),

  // ---- library ----------------------------------------------------------
  syncSavedMusic: (mode: SyncMode = 'soft') => invoke<SyncResult>('sync_saved_music', { mode }),
  prepareFullReindex: () => invokeParsed(libraryBatchSchema, 'prepare_full_reindex'),
  listTracks: () => invokeParsed(z.array(trackSchema), 'list_tracks'),
  listTracksPage: (offset = 0, revision?: number) =>
    invokeParsed(libraryPageSchema, 'list_tracks_page', { offset, limit: 500, revision: revision ?? null }),
  getProfile: () => invoke<Profile | null>('get_profile'),
  syncStatus: () => invoke<string | null>('sync_status'),
  setFullscreenDisplayAwake: (enabled: boolean) =>
    invoke<void>('set_fullscreen_display_awake', { enabled }),

  // ---- media ------------------------------------------------------------
  downloadTrack: (trackId: number) =>
    invoke<string>('download_track', { trackId }),
  prefetchTrack: (trackId: number) =>
    invoke<void>('prefetch_track', { trackId }),
  cacheTrack: (trackId: number) =>
    invoke<void>('cache_track', { trackId }),
  cacheTracks: (trackIds: number[], jobId?: string | null) =>
    invoke<CacheJobResult>('cache_tracks', {
      trackIds,
      jobId: jobId ?? null,
    }),
  removeTrackFromCache: (trackId: number) =>
    invoke<void>('remove_track_from_cache', { trackId }),
  clearAudioCache: () => invoke<CacheClearResult>('clear_audio_cache'),
  getCacheStatus: () => invoke<number[]>('get_cache_status'),
  getCacheSettings: () => invokeParsed(cacheSettingsSchema, 'get_cache_settings'),
  setCacheSettings: (input: {
    limitBytes?: number | null
    ttlSecs?: number | null
  }) =>
    invokeParsed(cacheSettingsSchema, 'set_cache_settings', {
      limitBytes: input.limitBytes ?? null,
      ttlSecs: input.ttlSecs ?? null,
    }),
  getCacheUsage: () => invokeParsed(cacheUsageSchema, 'get_cache_usage'),
  getProxySettings: () => invoke<ProxySettingsView>('get_proxy_settings'),
  setProxySettings: (input: {
    enabled: boolean
    server: string
    port: number
    secret: string
  }) =>
    invoke<ProxySettingsView>('set_proxy_settings', {
      enabled: input.enabled,
      server: input.server,
      port: input.port,
      secret: input.secret,
    }),
  parseProxyLink: (link: string) =>
    invoke<ProxySettings>('parse_proxy_link', { link }),
  exportTrack: (trackId: number) =>
    invoke<string>('export_track', { trackId }),
  exportTracks: (trackIds: number[]) =>
    invoke<PlaylistDownloadResult>('export_tracks', { trackIds }),
  downloadPlaylist: (name: string, trackIds: number[], jobId: string) =>
    invoke<PlaylistDownloadResult>('download_playlist', {
      name,
      trackIds,
      jobId,
    }),
  getTrackThumbnail: (trackId: number, highQuality = false) =>
    invoke<string | null>('get_track_thumbnail', { trackId, highQuality }),
  getUserAvatar: () => invoke<string | null>('get_user_avatar'),
  trackMetadata: (trackId: number) =>
    invoke<TrackMetadata>('track_metadata', { trackId }),
  getTrackBounceProfile: (trackId: number) =>
    invoke<BounceProfileResponse>('get_track_bounce_profile', { trackId }),

  // ---- playlists --------------------------------------------------------
  listPlaylists: () => invokeParsed(playlistsBundleSchema, 'list_playlists'),
  createPlaylist: (input: { name: string, trackIds?: number[] }) =>
    invokeParsed(customPlaylistSchema, 'create_playlist', {
      name: input.name,
      trackIds: input.trackIds ?? [],
    }),
  updatePlaylist: (input: {
    playlistId: number
    name?: string | null
  }) =>
    invokeParsed(customPlaylistSchema, 'update_playlist', {
      playlistId: input.playlistId,
      name: input.name ?? null,
    }),
  deletePlaylist: (playlistId: number) =>
    invoke<void>('delete_playlist', { playlistId }),
  addTrackToPlaylist: (playlistId: number, trackId: number) =>
    invoke<string>('add_track_to_playlist', { playlistId, trackId }),
  addTracksToPlaylist: (playlistId: number, trackIds: number[]) =>
    invoke<string>('add_tracks_to_playlist', { playlistId, trackIds }),
  removeTracksFromPlaylist: (playlistId: number, positions: number[], expectedTrackIds: number[]) =>
    invoke<string>('remove_tracks_from_playlist', { playlistId, positions, expectedTrackIds }),
  reorderPlaylistTracks: (playlistId: number, trackIds: number[], expectedTrackIds: number[], moveIndices?: [number, number]) =>
    invoke<string>('reorder_playlist_tracks', { playlistId, trackIds, expectedTrackIds, moveIndices: moveIndices ?? null }),
  toggleLike: (trackId: number) => invokeParsed(likedPlaylistSchema, 'toggle_like', { trackId }),
  exportPlaylistJson: (source: PlaylistRecipeSource, path: string) =>
    invoke<void>('export_playlist_json', { source, path }),
  analyzePlaylistJson: (path: string) =>
    invoke<PlaylistImportPreview>('analyze_playlist_json', { path }),
  importPlaylistJson: (path: string, name?: string | null) =>
    invoke<PlaylistImportResult>('import_playlist_json', {
      path,
      name: name ?? null,
    }),

  // ---- listen statistics ----------------------------------------------
  getListenStatisticsEnabled: () =>
    invoke<boolean>('get_listen_statistics_enabled'),
  setListenStatisticsEnabled: (enabled: boolean) =>
    invoke<void>('set_listen_statistics_enabled', { enabled }),
  getTrackListenStats: (trackId: number) =>
    invokeParsed(trackListenStatsSchema.nullable(), 'get_track_listen_stats', { trackId }),
  listListenStats: () => invokeParsed(z.array(trackListenStatsSchema), 'list_listen_stats'),
  rebuildListenStats: () => invoke<void>('rebuild_listen_stats'),
  clearListenStatistics: () => invoke<void>('clear_listen_statistics'),

  // ---- Last.fm ---------------------------------------------------------
  getLastFmStatus: () => invoke<LastFmStatus>('get_lastfm_status'),
  startLastFmAuth: () => invoke<LastFmStatus>('start_lastfm_auth'),
  completeLastFmAuth: () => invoke<LastFmStatus>('complete_lastfm_auth'),
  cancelLastFmAuth: () => invoke<LastFmStatus>('cancel_lastfm_auth'),
  setLastFmEnabled: (enabled: boolean) =>
    invoke<LastFmStatus>('set_lastfm_enabled', { enabled }),
  disconnectLastFm: (pendingAction?: LastFmPendingAction) =>
    invoke<LastFmStatus>('disconnect_lastfm', {
      pendingAction: pendingAction ?? null,
    }),
  openLastFmProfile: () => invoke<void>('open_lastfm_profile'),
  flushLastFmQueue: () => invoke<void>('flush_lastfm_queue'),
}

/** Turns an absolute cache path into an `asset:` URL for images. */
export function fileSrc(path: string): string {
  return convertFileSrc(path)
}

export function streamSrc(trackId: number): string {
  return convertFileSrc(String(trackId), 'stream')
}

// ---- events --------------------------------------------------------------

export interface SyncProgress {
  done: number
  total: number
}

export interface SyncError {
  message: string
}

export interface DownloadProgress {
  trackId: number
  received: number
  total: number
  ranges: Array<{ start: number, end: number }>
  complete: boolean
}

export function onSyncStart(cb: () => void): Promise<UnlistenFn> {
  return listen('sync:start', () => cb())
}

export function onLibraryBatch(cb: (batch: LibraryBatch) => void): Promise<UnlistenFn> {
  return listen<unknown>('library:batch', (event) => {
    const parsed = libraryBatchSchema.safeParse(event.payload)
    if (parsed.success) cb(parsed.data)
    else appLogger.error({
      source: 'backend', title: 'Invalid backend event',
      context: { event: 'library:batch', issues: contractIssues(parsed.error.issues) },
    })
  })
}

export function onSyncProgress(
  cb: (p: SyncProgress) => void,
): Promise<UnlistenFn> {
  return listen<SyncProgress>('sync:progress', e => cb(e.payload))
}

export function onSyncDone(cb: () => void): Promise<UnlistenFn> {
  return listen('sync:done', () => cb())
}

export function onSyncError(cb: (error: SyncError) => void): Promise<UnlistenFn> {
  return listen<SyncError>('sync:error', event => cb(event.payload))
}

export function onDownloadProgress(
  cb: (p: DownloadProgress) => void,
): Promise<UnlistenFn> {
  return listen<DownloadProgress>('download:progress', e => cb(e.payload))
}

export function onLastFmStatusChanged(
  cb: (status: LastFmStatus) => void,
): Promise<UnlistenFn> {
  return listen<LastFmStatus>('lastfm:status_changed', event => cb(event.payload))
}

export function onPlaylistDownloadProgress(
  cb: (p: PlaylistDownloadProgress) => void,
): Promise<UnlistenFn> {
  return listen<PlaylistDownloadProgress>(
    'download_playlist:progress',
    e => cb(e.payload),
  )
}

export function onCacheTracksProgress(
  cb: (p: CacheTracksProgress) => void,
): Promise<UnlistenFn> {
  return listen<CacheTracksProgress>(
    'cache_tracks:progress',
    e => cb(e.payload),
  )
}

export function onCacheChanged(
  cb: (p: CacheChanged) => void,
): Promise<UnlistenFn> {
  return listen<CacheChanged>('cache:changed', e => cb(e.payload))
}

export function onArtworkChanged(cb: (artwork: ArtworkChanged) => void): Promise<UnlistenFn> {
  return listen<unknown>('artwork:changed', (event) => {
    const parsed = artworkChangedSchema.safeParse(event.payload)
    if (parsed.success) cb(parsed.data)
  })
}

export function onBounceProgress(cb: (progress: BounceProgress) => void): Promise<UnlistenFn> {
  return listen<BounceProgress>('bounce:progress', event => cb(event.payload))
}

export function onAuthRevoked(cb: () => void): Promise<UnlistenFn> {
  return listen('auth:revoked', () => cb())
}

/** Native transport payloads are validated by the proxy before publication. */
export const onNativeAudioState = (callback: (value: unknown) => void) =>
  listen<unknown>('audio:state', event => callback(event.payload))
export const onNativeAudioEvent = (callback: (value: unknown) => void) =>
  listen<unknown>('audio:event', event => callback(event.payload))

export const onNativeListenStats = (callback: (stats: TrackListenStats) => void) =>
  listen<TrackListenStats>('listen:stats', event => callback(event.payload))
