//! File-backed credential store for desktop debug builds only.
//!
//! macOS binds keychain item access to the creating binary's code signature.
//! `tauri dev` rebuilds get a new ad-hoc signature each time, so every rebuild
//! prompted for the login password. Debug builds instead keep credentials in a
//! user-only file under the (separate) development data directory. Release
//! builds never compile this module and always use the OS credential store.
//!
//! Debug runs under the production identifier (e.g. `tauri dev` without the
//! dev config) keep the OS store: their data directory holds the release
//! session, whose key lives in the keychain.
//!
//! Set `SOUNDGRAMMY_DEV_KEYCHAIN=1` to use the real OS keychain in a debug build.

use std::any::Any;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use keyring_core::api::{CredentialApi, CredentialStoreApi};
use keyring_core::{Credential, CredentialPersistence, Entry, Error, Result};

const DIR_NAME: &str = "dev-keyring";
const FILE_NAME: &str = "credentials.json";
const OPT_OUT_ENV: &str = "SOUNDGRAMMY_DEV_KEYCHAIN";
/// Release application identifier; never moved off the OS credential store.
const PRODUCTION_NAMESPACE: &str = "com.soundgrammy.app";

/// service -> user -> base64 secret
type Contents = BTreeMap<String, BTreeMap<String, String>>;

fn opted_out() -> bool {
    std::env::var_os(OPT_OUT_ENV).is_some_and(|v| v == "1")
}

fn uses_os_store(namespace: &str) -> bool {
    namespace == PRODUCTION_NAMESPACE || opted_out()
}

/// Installs the credential store for a debug build: file-backed for a development
/// `namespace`, or the OS store for the production one or when the developer opted
/// out. Must run before any credential access.
pub(crate) fn initialize_store(namespace: &str, data_dir: &Path) -> std::io::Result<()> {
    if uses_os_store(namespace) {
        // Debug builds read credentials through `keyring_core`, which has no store
        // until `keyring` installs the OS one here.
        match keyring::Entry::store_status() {
            Ok(()) => tracing::info!("debug build: using the OS keychain"),
            Err(error) => tracing::warn!(%error, "debug build: OS keychain unavailable"),
        }
        return Ok(());
    }
    keyring_core::set_default_store(FileStore::open(data_dir)?);
    tracing::info!("debug build: using file-backed development credential store");
    Ok(())
}

#[derive(Debug)]
struct Inner {
    path: PathBuf,
    lock: Mutex<()>,
}

impl Inner {
    fn read(&self) -> Result<Contents> {
        match std::fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| {
                Error::BadStoreFormat(format!(
                    "{}: {e} (delete it to reset development credentials)",
                    self.path.display()
                ))
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Contents::new()),
            Err(e) => Err(Error::PlatformFailure(Box::new(e))),
        }
    }

    fn write(&self, contents: &Contents) -> Result<()> {
        let bytes =
            serde_json::to_vec_pretty(contents).map_err(|e| Error::PlatformFailure(Box::new(e)))?;
        crate::atomic_file::write(&self.path, &bytes)
            .and_then(|()| restrict_to_owner(&self.path, 0o600))
            .map_err(|e| Error::PlatformFailure(Box::new(e)))
    }

    fn update<T>(&self, f: impl FnOnce(&mut Contents) -> Result<T>) -> Result<T> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut contents = self.read()?;
        let value = f(&mut contents)?;
        self.write(&contents)?;
        Ok(value)
    }
}

#[cfg(unix)]
fn restrict_to_owner(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}
#[cfg(not(unix))]
fn restrict_to_owner(_path: &Path, _mode: u32) -> std::io::Result<()> {
    Ok(())
}

#[derive(Debug)]
pub(crate) struct FileStore {
    inner: Arc<Inner>,
}

impl FileStore {
    pub(crate) fn open(data_dir: &Path) -> std::io::Result<Arc<Self>> {
        let dir = data_dir.join(DIR_NAME);
        std::fs::create_dir_all(&dir)?;
        // Temp files from atomic writes land here too, so restrict the directory.
        restrict_to_owner(&dir, 0o700)?;
        Ok(Arc::new(Self {
            inner: Arc::new(Inner {
                path: dir.join(FILE_NAME),
                lock: Mutex::new(()),
            }),
        }))
    }
}

impl CredentialStoreApi for FileStore {
    fn vendor(&self) -> String {
        "soundgrammy dev file store".into()
    }

    fn id(&self) -> String {
        self.inner.path.display().to_string()
    }

    fn build(
        &self,
        service: &str,
        user: &str,
        _modifiers: Option<&HashMap<&str, &str>>,
    ) -> Result<Entry> {
        Ok(Entry::new_with_credential(Arc::new(FileCredential {
            store: self.inner.clone(),
            service: service.into(),
            user: user.into(),
        })))
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn persistence(&self) -> CredentialPersistence {
        CredentialPersistence::UntilDelete
    }
}

#[derive(Debug)]
struct FileCredential {
    store: Arc<Inner>,
    service: String,
    user: String,
}

impl CredentialApi for FileCredential {
    fn set_secret(&self, secret: &[u8]) -> Result<()> {
        self.store.update(|contents| {
            contents
                .entry(self.service.clone())
                .or_default()
                .insert(self.user.clone(), B64.encode(secret));
            Ok(())
        })
    }

    fn get_secret(&self) -> Result<Vec<u8>> {
        let _guard = self.store.lock.lock().unwrap_or_else(|e| e.into_inner());
        let encoded = self
            .store
            .read()?
            .get(&self.service)
            .and_then(|users| users.get(&self.user))
            .cloned()
            .ok_or(Error::NoEntry)?;
        B64.decode(encoded.as_bytes())
            .map_err(|e| Error::BadDataFormat(encoded.into_bytes(), Box::new(e)))
    }

    fn delete_credential(&self) -> Result<()> {
        self.store.update(|contents| {
            let users = contents.get_mut(&self.service).ok_or(Error::NoEntry)?;
            users.remove(&self.user).ok_or(Error::NoEntry)?;
            if users.is_empty() {
                contents.remove(&self.service);
            }
            Ok(())
        })
    }

    fn get_credential(&self) -> Result<Option<Arc<Credential>>> {
        self.get_secret()?;
        Ok(None)
    }

    fn get_specifiers(&self) -> Option<(String, String)> {
        Some((self.service.clone(), self.user.clone()))
    }

    fn as_any(&self) -> &dyn Any {
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "soundgrammy-dev-keyring-{:016x}",
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn round_trips_and_persists_across_store_instances() {
        let dir = temp_dir();
        let store = FileStore::open(&dir).unwrap();
        let entry = store.build("svc", "user", None).unwrap();
        assert!(matches!(entry.get_password(), Err(Error::NoEntry)));
        entry.set_password("secret").unwrap();
        store
            .build("svc", "other", None)
            .unwrap()
            .set_password("x")
            .unwrap();

        let reopened = FileStore::open(&dir).unwrap();
        let entry = reopened.build("svc", "user", None).unwrap();
        assert_eq!(entry.get_password().unwrap(), "secret");

        entry.delete_credential().unwrap();
        assert!(matches!(entry.get_password(), Err(Error::NoEntry)));
        assert!(matches!(entry.delete_credential(), Err(Error::NoEntry)));
        assert_eq!(
            reopened
                .build("svc", "other", None)
                .unwrap()
                .get_password()
                .unwrap(),
            "x"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn credential_directory_and_file_are_user_only() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: PathBuf| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let dir = temp_dir();
        let store = FileStore::open(&dir).unwrap();
        store
            .build("svc", "user", None)
            .unwrap()
            .set_password("x")
            .unwrap();
        assert_eq!(mode(dir.join(DIR_NAME)), 0o700);
        assert_eq!(mode(dir.join(DIR_NAME).join(FILE_NAME)), 0o600);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn production_namespace_keeps_os_store() {
        assert!(uses_os_store(PRODUCTION_NAMESPACE));
        assert_eq!(uses_os_store("com.soundgrammy.app.dev"), opted_out());
    }

    /// Goes through the app's own credential alias, so it also covers machines
    /// without an OS credential store, such as headless Linux.
    /// This is the only test that touches the process-wide default store.
    #[test]
    fn app_credentials_use_file_store_after_initialization() {
        if opted_out() {
            return;
        }
        let dir = temp_dir();
        initialize_store("com.soundgrammy.app.dev", &dir).unwrap();
        crate::session::credential_store::Entry::new("soundgrammy.test", "user")
            .unwrap()
            .set_password("from-app")
            .unwrap();
        let stored = FileStore::open(&dir)
            .unwrap()
            .build("soundgrammy.test", "user", None)
            .unwrap()
            .get_password()
            .unwrap();
        assert_eq!(stored, "from-app");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
