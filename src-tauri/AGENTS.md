# Backend (`src-tauri/`) — agent notes

Rust Tauri 2 app: Telegram via ferogram, library in SQLite, media cache + stream protocol.

## Module map

| Module | Role |
|--------|------|
| `src/commands.rs` | Tauri IPC handlers |
| `src/audio/` | Native queue policy, shuffle, playback transport, and UI reattachment snapshots |
| `src/lib.rs` | App setup and command registration |
| `src/db.rs` | SQLite (`library.db`) |
| `src/telegram/` | Client, auth, saved music sync, download |
| `src/session.rs` | Encrypted ferogram `SessionBackend` + platform credential store |
| `src/android_keyring.rs` | Android Keystore-backed credential store initialization |
| `src/dev_keyring.rs` | Desktop debug-only file credential store (avoids keychain prompts on dev rebuilds) |
| `src/config.rs` | `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` (runtime resolve) |
| `build.rs` | Embeds API credentials from env or `.env.local` |
| `src/streaming.rs` | Verified range downloads for uncached tracks |
| `src/cache.rs` | On-disk media/thumbnail paths, size limit, TTL, eviction |
| `src/export.rs` | Export tracks and playlists to Downloads, with M3U8 for playlists |
| `src/proxy_settings.rs` | MTProto proxy persistence + link parse |
| `src/playlist_recipe.rs` | JSON playlist recipe export/import (same-account sync) |
| `src/listen_stats.rs` | Listen qualification, aggregates, likeness |
| `src/state.rs` | Shared `AppState` (swappable ferogram client) |

## Adding a command

1. Implement in `commands.rs`.
2. Register in `lib.rs` `invoke_handler!`.
3. Mirror in `src/lib/api.ts` and types in `src/types/` if the UI needs it.

## Dependencies

- Do **not** enable ferogram `sqlite-session` (conflicts with our rusqlite usage pattern / dual session stores).
- Prefer `cargo check` from this directory after Rust changes.

## High-risk (minimal diffs)

- `session.rs` — AES-GCM session file + OS keyring (`SessionBackend`)
- `config.rs` — API credentials
- `telegram/auth.rs` — login / QR / 2FA flows

See [docs/security.md](../docs/security.md) for constraints.
