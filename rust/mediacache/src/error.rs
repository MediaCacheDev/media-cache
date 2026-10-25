use std::cell::RefCell;
use std::ffi::CStr;
use std::fmt;

use crate::sys;

/// A failed call into the cache: the `MC_ERROR_*` code and message the C API
/// left in `mc_last_error`, or the code a get result carried.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error {
    /// One of the [`codes`] constants, or empty when the failure has none.
    pub code: String,
    pub message: String,
}

impl Error {
    pub(crate) fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Error { code: code.into(), message: message.into() }
    }

    /// What the last `mc_*` call on this thread left behind.
    pub(crate) fn last() -> Self {
        // SAFETY: both return NUL-terminated thread-local strings, valid until
        // the next mc_* call on this thread; they are copied here.
        let (code, message) = unsafe {
            (
                CStr::from_ptr(sys::mc_last_error_code()).to_string_lossy().into_owned(),
                CStr::from_ptr(sys::mc_last_error()).to_string_lossy().into_owned(),
            )
        };
        Error { code, message }
    }

    /// Like [`Error::last`], with a factory's own message when one of this
    /// thread's factories failed during the call.
    pub(crate) fn last_with_factory_error() -> Self {
        let mut error = Error::last();
        if let Some(reason) = take_factory_error() {
            error.message = if error.message.is_empty() { reason } else { format!("{}: {reason}", error.message) };
        }
        error
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.code.is_empty() {
            f.write_str(&self.message)
        } else {
            write!(f, "{}: {}", self.code, self.message)
        }
    }
}

impl std::error::Error for Error {}

/// How an extension method declines or fails. `Ok(None)` - where a method's
/// result is an `Option` - is the method's "absent" answer instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExtError {
    /// The core does what it would do with no method at all.
    Unsupported,
    /// The operation fails. `code` is one of the [`codes`] constants; `None`
    /// reports `EXTENSION_FAILED`.
    Failed { code: Option<&'static str>, message: String },
}

impl ExtError {
    pub fn failed(message: impl Into<String>) -> Self {
        ExtError::Failed { code: None, message: message.into() }
    }

    pub fn with_code(code: &'static str, message: impl Into<String>) -> Self {
        ExtError::Failed { code: Some(code), message: message.into() }
    }
}

impl fmt::Display for ExtError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ExtError::Unsupported => f.write_str("unsupported"),
            ExtError::Failed { code: Some(code), message } => write!(f, "{code}: {message}"),
            ExtError::Failed { code: None, message } => f.write_str(message),
        }
    }
}

impl From<std::io::Error> for ExtError {
    fn from(error: std::io::Error) -> Self {
        ExtError::with_code(codes::STORAGE_ERROR, error.to_string())
    }
}

impl From<String> for ExtError {
    fn from(message: String) -> Self {
        ExtError::failed(message)
    }
}

impl From<&str> for ExtError {
    fn from(message: &str) -> Self {
        ExtError::failed(message)
    }
}

thread_local! {
    static FACTORY_ERROR: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// Factories run on the thread calling `mc_create`, which only sees a
/// non-zero return; the reason waits here for [`Error::last_with_factory_error`].
pub(crate) fn set_factory_error(message: String) {
    FACTORY_ERROR.with(|slot| *slot.borrow_mut() = Some(message));
}

pub(crate) fn take_factory_error() -> Option<String> {
    FACTORY_ERROR.with(|slot| slot.borrow_mut().take())
}

const fn code(bytes: &'static [u8]) -> &'static str {
    match bytes.split_last() {
        // SAFETY: the MC_ERROR_* constants are ASCII.
        Some((&0, text)) => unsafe { std::str::from_utf8_unchecked(text) },
        _ => panic!("MC_ERROR_* constants are NUL-terminated"),
    }
}

/// The stable `MC_ERROR_*` codes, as [`Error::code`] carries them and
/// [`ExtError::with_code`] accepts them.
pub mod codes {
    use super::code;
    use crate::sys;

    pub const CACHE_ONLY_MISS: &str = code(sys::MC_ERROR_CACHE_ONLY_MISS);
    pub const HTTP_ERROR: &str = code(sys::MC_ERROR_HTTP_ERROR);
    pub const SIGNED_URL_EXPIRED: &str = code(sys::MC_ERROR_SIGNED_URL_EXPIRED);
    pub const CONTENT_LENGTH_MISMATCH: &str = code(sys::MC_ERROR_CONTENT_LENGTH_MISMATCH);
    pub const NETWORK_TIMEOUT: &str = code(sys::MC_ERROR_NETWORK_TIMEOUT);
    pub const OFFLINE: &str = code(sys::MC_ERROR_OFFLINE);
    pub const ABORTED: &str = code(sys::MC_ERROR_ABORTED);
    pub const CONFIG_ERROR: &str = code(sys::MC_ERROR_CONFIG_ERROR);
    pub const STORAGE_ERROR: &str = code(sys::MC_ERROR_STORAGE_ERROR);
    pub const PLATFORM_ERROR: &str = code(sys::MC_ERROR_PLATFORM_ERROR);
    pub const PLUGIN_ERROR: &str = code(sys::MC_ERROR_PLUGIN_ERROR);
    pub const BRIDGE_ERROR: &str = code(sys::MC_ERROR_BRIDGE_ERROR);
    pub const UNKNOWN_STRATEGY: &str = code(sys::MC_ERROR_UNKNOWN_STRATEGY);
    pub const STRATEGY_TYPE_CONFLICT: &str = code(sys::MC_ERROR_STRATEGY_TYPE_CONFLICT);
    pub const STRATEGY_RESULT_INVALID: &str = code(sys::MC_ERROR_STRATEGY_RESULT_INVALID);
    pub const DEADLINE_EXCEEDED: &str = code(sys::MC_ERROR_DEADLINE_EXCEEDED);
    pub const BODY_UNAVAILABLE: &str = code(sys::MC_ERROR_BODY_UNAVAILABLE);
    pub const BODY_TOO_LARGE: &str = code(sys::MC_ERROR_BODY_TOO_LARGE);
    pub const ENTRY_NOT_FOUND: &str = code(sys::MC_ERROR_ENTRY_NOT_FOUND);
    pub const NO_SOURCE_URL: &str = code(sys::MC_ERROR_NO_SOURCE_URL);
    pub const EXTENSION_FAILED: &str = code(sys::MC_ERROR_EXTENSION_FAILED);
    pub const EXTENSION_TIMEOUT: &str = code(sys::MC_ERROR_EXTENSION_TIMEOUT);
    pub const STORAGE_UNREADABLE: &str = code(sys::MC_ERROR_STORAGE_UNREADABLE);
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_error_code_in_the_header_has_a_constant() {
        let bindings = include_str!("../../mediacache-sys/src/bindings.rs");
        let this = include_str!("error.rs");
        for line in bindings.lines().filter(|l| l.starts_with("pub const MC_ERROR_")) {
            let name = line["pub const ".len()..].split(':').next().unwrap();
            assert!(this.contains(&format!("(sys::{name})")), "codes is missing {name}");
        }
    }
}
