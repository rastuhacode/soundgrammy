//! Native user-idle sleep inhibition for audio playback and the fullscreen player.
//!
//! Active playback keeps the system awake but lets the display turn off, like
//! desktop music players. The fullscreen player also keeps the display on.

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod platform {
    use std::sync::{mpsc, Mutex};
    use std::thread::{self, JoinHandle};

    use crate::error::{AppError, AppResult};

    enum WakeRequest {
        Fullscreen {
            enabled: bool,
            response: mpsc::SyncSender<Result<(), String>>,
        },
        Playback {
            active: bool,
        },
    }

    /// The single native lease derived from every wake reason.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Hold {
        /// Display and system stay awake while the fullscreen player is open.
        Display,
        /// The system stays awake for playback; the display may still turn off.
        System,
    }

    impl Hold {
        fn desired(fullscreen: bool, playback: bool) -> Option<Self> {
            if fullscreen {
                Some(Self::Display)
            } else if playback {
                Some(Self::System)
            } else {
                None
            }
        }

        fn reason(self) -> &'static str {
            match self {
                Self::Display => "Fullscreen player is open",
                Self::System => "Playing audio",
            }
        }
    }

    /// Owns the worker that holds the native wake lease.
    ///
    /// Windows execution-state requests are thread-scoped, and a lease restores
    /// the previous thread state when dropped, so all reasons share one lease on
    /// one owner thread. This also serializes rapid transitions deterministically.
    pub struct WakeState {
        requests: Option<mpsc::Sender<WakeRequest>>,
        playback: Mutex<bool>,
        worker: Mutex<Option<JoinHandle<()>>>,
    }

    impl WakeState {
        pub fn new() -> std::io::Result<Self> {
            let (requests, receiver) = mpsc::channel();
            let worker = thread::Builder::new()
                .name("wake".into())
                .spawn(move || run_worker(receiver))?;
            Ok(Self {
                requests: Some(requests),
                playback: Mutex::new(false),
                worker: Mutex::new(Some(worker)),
            })
        }

        /// Enables or disables display/system idle inhibition for fullscreen.
        ///
        /// `sleep(false)` is intentional: explicit/forced sleep such as closing a
        /// laptop lid, selecting Sleep, or an emergency power event stays under OS
        /// control.
        pub fn set_fullscreen(&self, enabled: bool) -> AppResult<()> {
            let requests = self
                .requests
                .as_ref()
                .ok_or_else(|| AppError::msg("wake worker is unavailable"))?;
            let (response, result) = mpsc::sync_channel(1);
            requests
                .send(WakeRequest::Fullscreen { enabled, response })
                .map_err(|_| AppError::msg("wake worker stopped unexpectedly"))?;
            result
                .recv()
                .map_err(|_| AppError::msg("wake worker stopped unexpectedly"))?
                .map_err(AppError::msg)
        }

        /// Keeps the system out of idle sleep while playback is active or
        /// buffering. Never blocks the caller; failures are logged by the worker.
        pub fn set_playback(&self, active: bool) {
            let mut current = self.playback.lock().unwrap_or_else(|p| p.into_inner());
            if *current == active {
                return;
            }
            let Some(requests) = self.requests.as_ref() else {
                return;
            };
            if requests.send(WakeRequest::Playback { active }).is_ok() {
                *current = active;
            }
        }
    }

    impl Drop for WakeState {
        fn drop(&mut self) {
            // Closing the request channel lets the worker drop its native lease on
            // the same thread that acquired it, then exit cleanly.
            self.requests.take();
            if let Ok(worker) = self.worker.get_mut() {
                if let Some(worker) = worker.take() {
                    let _ = worker.join();
                }
            }
        }
    }

    fn run_worker(receiver: mpsc::Receiver<WakeRequest>) {
        let mut lease: Option<(Hold, keepawake::KeepAwake)> = None;
        let mut fullscreen = false;
        let mut playback = false;
        while let Ok(request) = receiver.recv() {
            match request {
                WakeRequest::Fullscreen { enabled, response } => {
                    fullscreen = enabled;
                    let result = update_lease(&mut lease, Hold::desired(fullscreen, playback));
                    let _ = response.send(result);
                }
                WakeRequest::Playback { active } => {
                    playback = active;
                    if let Err(error) =
                        update_lease(&mut lease, Hold::desired(fullscreen, playback))
                    {
                        tracing::warn!(%error, "Playback sleep inhibition unavailable");
                    }
                }
            }
        }
    }

    fn update_lease(
        lease: &mut Option<(Hold, keepawake::KeepAwake)>,
        next: Option<Hold>,
    ) -> Result<(), String> {
        if lease.as_ref().map(|(hold, _)| *hold) == next {
            return Ok(());
        }
        // Release first: on Windows, dropping a lease restores the thread state
        // captured when it was created, which would clear a newer lease.
        lease.take();
        let Some(hold) = next else {
            return Ok(());
        };
        let awake = keepawake::Builder::default()
            .display(hold == Hold::Display)
            .idle(true)
            .sleep(false)
            .reason(hold.reason())
            .app_name("SoundGrammy")
            .app_reverse_domain("com.soundgrammy.app")
            .create()
            .map_err(|error| format!("failed to keep the system awake: {error}"))?;
        *lease = Some((hold, awake));
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn disabling_an_inactive_lease_is_idempotent() {
            let state = WakeState::new().unwrap();
            state.set_fullscreen(false).unwrap();
            state.set_fullscreen(false).unwrap();
            state.set_playback(false);
        }

        #[test]
        fn playback_never_keeps_the_display_on() {
            assert_eq!(Hold::desired(false, false), None);
            assert_eq!(Hold::desired(false, true), Some(Hold::System));
            assert_eq!(Hold::desired(true, false), Some(Hold::Display));
            assert_eq!(Hold::desired(true, true), Some(Hold::Display));
        }
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
mod platform {
    use crate::error::AppResult;

    /// Mobile placeholder. Android playback holds its wake lock in
    /// `PlaybackService`; iOS uses the playback audio session.
    pub struct WakeState;

    impl WakeState {
        pub fn new() -> std::io::Result<Self> {
            Ok(Self)
        }

        pub fn set_fullscreen(&self, _enabled: bool) -> AppResult<()> {
            Ok(())
        }

        pub fn set_playback(&self, _active: bool) {}
    }
}

pub use platform::WakeState;
