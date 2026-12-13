//! Native user-idle sleep inhibition for audio playback and the fullscreen player.
//!
//! Active playback keeps the system awake but lets the display turn off, like
//! desktop music players. The fullscreen player can also keep the display on
//! while a track plays. Nothing is held while playback is paused.

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod platform {
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use std::sync::{mpsc, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;

    use crate::error::{AppError, AppResult};

    /// Delay between attempts while a wanted hold could not be acquired.
    const RETRY_INTERVAL: Duration = Duration::from_secs(30);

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
        /// Display and system stay awake for playback in the fullscreen player.
        Display,
        /// The system stays awake for playback; the display may still turn off.
        System,
    }

    impl Hold {
        fn desired(fullscreen: bool, playback: bool) -> Option<Self> {
            match (playback, fullscreen) {
                (false, _) => None,
                (true, true) => Some(Self::Display),
                (true, false) => Some(Self::System),
            }
        }

        fn reason(self) -> &'static str {
            match self {
                Self::Display => "Playing audio in fullscreen",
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

        /// Sets whether active playback also keeps the display awake, which the
        /// fullscreen player requests when its setting is on. Holds nothing by itself.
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
        /// buffering. Never blocks the caller; the worker logs and retries failures.
        pub fn set_playback(&self, active: bool) {
            let mut current = self.playback.lock().unwrap_or_else(|p| p.into_inner());
            if *current == active {
                return;
            }
            let Some(requests) = self.requests.as_ref() else {
                return;
            };
            *current = active;
            if requests.send(WakeRequest::Playback { active }).is_err() {
                tracing::warn!("wake worker stopped unexpectedly");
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
        let mut worker = Worker::new(create_lease);
        loop {
            let request = if worker.needs_retry() {
                match receiver.recv_timeout(RETRY_INTERVAL) {
                    Ok(request) => request,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        if let Err(error) = worker.update_lease() {
                            tracing::warn!(%error, "Sleep inhibition still unavailable");
                        }
                        continue;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            } else {
                match receiver.recv() {
                    Ok(request) => request,
                    Err(_) => break,
                }
            };
            match request {
                WakeRequest::Fullscreen { enabled, response } => {
                    worker.fullscreen = enabled;
                    let _ = response.send(worker.update_lease());
                }
                WakeRequest::Playback { active } => {
                    worker.playback = active;
                    if let Err(error) = worker.update_lease() {
                        tracing::warn!(%error, "Playback sleep inhibition unavailable");
                    }
                }
            }
        }
        worker.release();
    }

    /// Wake reasons and the lease they currently justify. Generic over the
    /// native lease so failure handling can be tested without an OS service.
    struct Worker<L, F> {
        create: F,
        lease: Option<(Hold, L)>,
        fullscreen: bool,
        playback: bool,
    }

    impl<L, F: FnMut(Hold) -> Result<L, String>> Worker<L, F> {
        fn new(create: F) -> Self {
            Self {
                create,
                lease: None,
                fullscreen: false,
                playback: false,
            }
        }

        /// A hold is wanted but none could be acquired.
        fn needs_retry(&self) -> bool {
            self.lease.is_none() && Hold::desired(self.fullscreen, self.playback).is_some()
        }

        fn update_lease(&mut self) -> Result<(), String> {
            let next = Hold::desired(self.fullscreen, self.playback);
            if self.lease.as_ref().map(|(hold, _)| *hold) == next {
                return Ok(());
            }
            // Release first: on Windows, dropping a lease restores the thread state
            // captured when it was created, which would clear a newer lease.
            self.release();
            let Some(hold) = next else {
                return Ok(());
            };
            match (self.create)(hold) {
                Ok(lease) => {
                    self.lease = Some((hold, lease));
                    Ok(())
                }
                Err(error) => {
                    // Losing the display hold must not also let playback sleep.
                    if hold == Hold::Display {
                        match (self.create)(Hold::System) {
                            Ok(lease) => self.lease = Some((Hold::System, lease)),
                            Err(error) => {
                                tracing::warn!(%error, "Playback sleep inhibition unavailable");
                            }
                        }
                    }
                    Err(error)
                }
            }
        }

        /// keepawake unwraps the D-Bus release call on Linux. Contain that panic
        /// so a vanished screen saver service cannot stop this worker.
        fn release(&mut self) {
            if let Some((_, lease)) = self.lease.take() {
                if catch_unwind(AssertUnwindSafe(|| drop(lease))).is_err() {
                    tracing::warn!("Releasing sleep inhibition failed");
                }
            }
        }
    }

    fn create_lease(hold: Hold) -> Result<keepawake::KeepAwake, String> {
        keepawake::Builder::default()
            .display(hold == Hold::Display)
            .idle(true)
            .sleep(false)
            .reason(hold.reason())
            .app_name("SoundGrammy")
            .app_reverse_domain("com.soundgrammy.app")
            .create()
            .map_err(|error| format!("failed to keep the system awake: {error}"))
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
        fn only_active_playback_holds_anything() {
            assert_eq!(Hold::desired(false, false), None);
            assert_eq!(Hold::desired(true, false), None);
            assert_eq!(Hold::desired(false, true), Some(Hold::System));
            assert_eq!(Hold::desired(true, true), Some(Hold::Display));
        }

        fn held<L, F>(worker: &Worker<L, F>) -> Option<Hold> {
            worker.lease.as_ref().map(|(hold, _)| *hold)
        }

        #[test]
        fn lease_follows_fullscreen_and_playback() {
            let mut worker = Worker::new(|_| Ok(()));
            for (fullscreen, playback, expected) in [
                (false, true, Some(Hold::System)),
                (true, true, Some(Hold::Display)),
                (true, false, None), // Paused in fullscreen.
                (true, true, Some(Hold::Display)),
                (false, true, Some(Hold::System)),
                (false, false, None),
            ] {
                worker.fullscreen = fullscreen;
                worker.playback = playback;
                worker.update_lease().unwrap();
                assert_eq!(held(&worker), expected);
                assert!(!worker.needs_retry());
            }
        }

        #[test]
        fn failed_display_hold_still_protects_playback() {
            let mut worker = Worker::new(|hold| match hold {
                Hold::Display => Err("no screen saver service".into()),
                Hold::System => Ok(()),
            });
            worker.playback = true;
            worker.update_lease().unwrap();

            worker.fullscreen = true;
            assert!(worker.update_lease().is_err());
            assert_eq!(held(&worker), Some(Hold::System));

            worker.playback = false;
            worker.update_lease().unwrap();
            assert_eq!(held(&worker), None);
        }

        #[test]
        fn failed_playback_hold_is_retried_until_acquired() {
            let available = std::cell::Cell::new(false);
            let mut worker = Worker::new(|_| {
                if available.get() {
                    Ok(())
                } else {
                    Err("unavailable".into())
                }
            });
            assert!(!worker.needs_retry());
            worker.playback = true;
            assert!(worker.update_lease().is_err());
            assert!(worker.needs_retry());

            available.set(true);
            worker.update_lease().unwrap();
            assert_eq!(held(&worker), Some(Hold::System));
            assert!(!worker.needs_retry());
        }

        #[test]
        fn panicking_release_does_not_stop_the_worker() {
            struct PanicsOnDrop(bool);
            impl Drop for PanicsOnDrop {
                fn drop(&mut self) {
                    assert!(!self.0, "release failed");
                }
            }
            let mut worker = Worker::new(|hold| Ok(PanicsOnDrop(hold == Hold::Display)));
            worker.fullscreen = true;
            worker.playback = true;
            worker.update_lease().unwrap();

            worker.fullscreen = false;
            worker.update_lease().unwrap();
            assert_eq!(held(&worker), Some(Hold::System));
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
