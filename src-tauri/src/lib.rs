//! SoundGrammy desktop backend: Tauri builder, state, and command registration.

mod atomic_file;
mod audio;

#[cfg(target_os = "android")]
mod android_keyring;

#[cfg(target_os = "android")]
mod android_downloads;

mod bounce_analysis;
mod cache;
mod commands;
mod config;
mod db;
#[cfg(all(debug_assertions, desktop))]
mod dev_keyring;
mod display_wake;
mod error;
mod export;
mod lastfm;
mod listen_stats;
mod playlist_recipe;
mod proxy_settings;
mod session;
mod state;
mod streaming;
mod telegram;
mod time;

use tauri::Manager;

use crate::state::AppState;

/// Builds and runs the Tauri application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Started
            {
                if let Some(state) = webview.try_state::<AppState>() {
                    state.audio.page_loading();
                }
            }
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle();

            #[cfg(target_os = "android")]
            android_keyring::initialize_store().map_err(error::AppError::msg)?;

            app.manage(display_wake::DisplayWakeState::new()?);

            #[cfg(all(target_os = "android", debug_assertions))]
            let debug_suffix = handle
                .config()
                .bundle
                .android
                .debug_application_id_suffix
                .as_deref();
            #[cfg(not(all(target_os = "android", debug_assertions)))]
            let debug_suffix = None;
            session::initialize_namespace(&session::app_namespace(
                &handle.config().identifier,
                debug_suffix,
            ));
            let config = config::Config::load()?;

            let data_dir = handle.path().app_data_dir()?;
            let cache_dir = handle.path().app_cache_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            std::fs::create_dir_all(&cache_dir)?;

            #[cfg(all(debug_assertions, desktop))]
            dev_keyring::initialize_store(session::credential_namespace(), &data_dir)?;

            #[cfg(target_os = "android")]
            session::repair_android_restored_session(&data_dir)?;

            let db = db::Db::open(&data_dir.join("library.db"))?;
            app.manage(AppState::new(
                config, db, None, data_dir, cache_dir, false, None,
            ));

            audio::media::initialize(app.handle());

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<AppState>();
                let _ = cache::enforce_ttl(&state, &handle).await;
            });

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(lastfm::LastFmService::worker_loop(handle));

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::audio::native_player_command,
            commands::audio::native_audio_capabilities,
            commands::audio::native_audio_snapshot,
            commands::audio::native_audio_load,
            commands::audio::native_audio_unload,
            commands::audio::native_audio_play,
            commands::audio::native_audio_pause,
            commands::audio::native_audio_seek,
            commands::audio::native_audio_set_volume,
            commands::auth::auth_status,
            commands::auth::refresh_auth,
            commands::auth::phone_send_code,
            commands::auth::phone_sign_in,
            commands::auth::phone_check_password,
            commands::auth::qr_start,
            commands::auth::qr_poll,
            commands::auth::qr_restart,
            commands::auth::qr_check_password,
            commands::auth::logout,
            commands::sync_saved_music,
            commands::prepare_full_reindex,
            commands::list_tracks,
            commands::list_tracks_page,
            commands::get_profile,
            commands::sync_status,
            commands::set_fullscreen_display_awake,
            commands::get_track_bounce_profile,
            commands::download_track,
            commands::prefetch_track,
            commands::cache_track,
            commands::cache_tracks,
            commands::remove_track_from_cache,
            commands::clear_audio_cache,
            commands::get_cache_status,
            commands::get_cache_settings,
            commands::set_cache_settings,
            commands::get_cache_usage,
            commands::export_track,
            commands::export_tracks,
            commands::download_playlist,
            commands::get_track_thumbnail,
            commands::get_user_avatar,
            commands::track_metadata,
            commands::playlists::list_playlists,
            commands::playlists::create_playlist,
            commands::playlists::update_playlist,
            commands::playlists::delete_playlist,
            commands::playlists::add_track_to_playlist,
            commands::playlists::add_tracks_to_playlist,
            commands::playlists::remove_tracks_from_playlist,
            commands::playlists::reorder_playlist_tracks,
            commands::playlists::toggle_like,
            commands::playlists::export_playlist_json,
            commands::playlists::analyze_playlist_json,
            commands::playlists::import_playlist_json,
            commands::listen_stats::get_listen_statistics_enabled,
            commands::listen_stats::set_listen_statistics_enabled,
            commands::listen_stats::get_track_listen_stats,
            commands::listen_stats::list_listen_stats,
            commands::listen_stats::rebuild_listen_stats,
            commands::listen_stats::clear_listen_statistics,
            commands::lastfm::get_lastfm_status,
            commands::lastfm::start_lastfm_auth,
            commands::lastfm::complete_lastfm_auth,
            commands::lastfm::cancel_lastfm_auth,
            commands::lastfm::set_lastfm_enabled,
            commands::lastfm::disconnect_lastfm,
            commands::lastfm::open_lastfm_profile,
            commands::lastfm::flush_lastfm_queue,
            commands::get_proxy_settings,
            commands::set_proxy_settings,
            commands::parse_proxy_link,
        ])
        .build(tauri::generate_context!())
        .expect("error while building SoundGrammy")
        .run(|app, event| {
            // Activity/WebView destruction must not tear down the process-owned player.
            // Explicit app exit remains honored; the OS may still terminate the process.
            #[cfg(any(target_os = "android", target_os = "ios"))]
            if let tauri::RunEvent::ExitRequested {
                code: None,
                ref api,
                ..
            } = event
            {
                api.prevent_exit();
            }
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<AppState>().audio.shutdown();
                audio::media::shutdown(app);
            }
        });
}

#[cfg(test)]
mod build_flavor_tests {
    use serde_json::Value;

    #[test]
    fn development_build_uses_an_isolated_app_identity() {
        let release: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let development: Value =
            serde_json::from_str(include_str!("../tauri.dev.conf.json")).unwrap();
        let package: Value = serde_json::from_str(include_str!("../../package.json")).unwrap();

        assert_eq!(release["identifier"], "com.soundgrammy.app");
        assert_eq!(development["identifier"], "com.soundgrammy.app.dev");
        assert_ne!(release["identifier"], development["identifier"]);
        assert_eq!(development["productName"], "SoundGrammy Dev");
        assert_eq!(
            package["scripts"]["tauri:dev"],
            "tauri dev --config src-tauri/tauri.dev.conf.json"
        );
    }
}
