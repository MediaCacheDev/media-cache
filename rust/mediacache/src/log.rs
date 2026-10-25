use std::ffi::{c_void, CStr, CString};
use std::path::PathBuf;

use crate::ffi;
use crate::sys;

/// A record's severity, as `mc_log_level_t` numbers them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum LogLevel {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
    Silent,
}

impl LogLevel {
    pub fn as_raw(self) -> i32 {
        (match self {
            LogLevel::Trace => sys::mc_log_level_t_MC_LOG_TRACE,
            LogLevel::Debug => sys::mc_log_level_t_MC_LOG_DEBUG,
            LogLevel::Info => sys::mc_log_level_t_MC_LOG_INFO,
            LogLevel::Warn => sys::mc_log_level_t_MC_LOG_WARN,
            LogLevel::Error => sys::mc_log_level_t_MC_LOG_ERROR,
            LogLevel::Silent => sys::mc_log_level_t_MC_LOG_SILENT,
        }) as i32
    }

    /// The level at or below `raw`, so an unknown in-between number still
    /// lands somewhere sensible.
    pub fn from_raw(raw: i32) -> Self {
        match raw {
            i32::MIN..=10 => LogLevel::Trace,
            11..=20 => LogLevel::Debug,
            21..=30 => LogLevel::Info,
            31..=40 => LogLevel::Warn,
            41..=50 => LogLevel::Error,
            _ => LogLevel::Silent,
        }
    }
}

/// One typed field of a log record.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Field<'a> {
    Str(&'a str),
    I64(i64),
    F64(f64),
    Bool(bool),
}

impl<'a> From<&'a str> for Field<'a> {
    fn from(v: &'a str) -> Self {
        Field::Str(v)
    }
}
impl From<i64> for Field<'_> {
    fn from(v: i64) -> Self {
        Field::I64(v)
    }
}
impl From<f64> for Field<'_> {
    fn from(v: f64) -> Self {
        Field::F64(v)
    }
}
impl From<bool> for Field<'_> {
    fn from(v: bool) -> Self {
        Field::Bool(v)
    }
}

/// A structured record, borrowed for the duration of the callback that
/// receives it.
pub struct LogRecord<'a> {
    level: i32,
    event: &'a CStr,
    fields: &'a [sys::mc_log_field_t],
}

impl<'a> LogRecord<'a> {
    pub fn level(&self) -> LogLevel {
        LogLevel::from_raw(self.level)
    }

    /// The event name, such as `cache.hit`; see the log vocabulary.
    pub fn event(&self) -> &'a str {
        self.event.to_str().unwrap_or("")
    }

    pub fn fields(&self) -> impl Iterator<Item = (&'a str, Field<'a>)> + '_ {
        self.fields.iter().map(|f| {
            // SAFETY: keys and string values are NUL-terminated and valid for
            // the callback.
            let key = unsafe { cstr(f.key) };
            let value = match f.type_ as u32 {
                sys::mc_field_type_t_MC_FIELD_I64 => Field::I64(f.i),
                sys::mc_field_type_t_MC_FIELD_F64 => Field::F64(f.d),
                sys::mc_field_type_t_MC_FIELD_BOOL => Field::Bool(f.i != 0),
                _ => Field::Str(unsafe { cstr(f.s) }),
            };
            (key, value)
        })
    }

    pub fn field(&self, key: &str) -> Option<Field<'a>> {
        self.fields().find(|(k, _)| *k == key).map(|(_, v)| v)
    }
}

unsafe fn cstr<'a>(p: *const std::ffi::c_char) -> &'a str {
    if p.is_null() {
        ""
    } else {
        CStr::from_ptr(p).to_str().unwrap_or("")
    }
}

pub(crate) type LogFn = dyn Fn(&LogRecord<'_>) + Send + Sync;

/// `mc_log_callback_t` over a `LogFn` passed as user data.
pub(crate) unsafe extern "C" fn log_trampoline(
    level: i32,
    event: *const std::ffi::c_char,
    fields: *const sys::mc_log_field_t,
    field_count: i32,
    user_data: *mut c_void,
) {
    let sink = &*(user_data as *const Box<LogFn>);
    let record = LogRecord {
        level,
        event: if event.is_null() { c"" } else { CStr::from_ptr(event) },
        fields: if fields.is_null() || field_count <= 0 {
            &[]
        } else {
            std::slice::from_raw_parts(fields, field_count as usize)
        },
    };
    ffi::guard((), || sink(&record));
}

/// Sets the process-wide level, for records that belong to no cache or to a
/// cache without a level of its own.
pub fn set_log_level(level: LogLevel) {
    unsafe { sys::mc_set_log_level(level.as_raw()) }
}

/// Sends records that belong to no cache - such as the one explaining why a
/// cache could not be created - and those of caches without a sink of their
/// own to `sink`. `None` stops them.
///
/// A sink swapped while records are in flight may still be called once more,
/// so every sink set here is kept for the life of the process: set it once.
pub fn set_log_callback(sink: Option<Box<LogFn>>) {
    match sink {
        Some(sink) => {
            // The outer box is what makes user_data a thin pointer.
            #[allow(clippy::borrowed_box)]
            let sink: &'static Box<LogFn> = Box::leak(Box::new(sink));
            unsafe {
                sys::mc_set_log_callback(Some(log_trampoline), sink as *const Box<LogFn> as *mut c_void)
            }
        }
        None => unsafe { sys::mc_set_log_callback(None, std::ptr::null_mut()) },
    }
}

/// What a cache offers the extensions it uses: its logger, and for storage
/// adapters the paths its layout gives keys.
///
/// Valid from `attach` until the extension is dropped, from any thread; do
/// not keep a copy anywhere that outlives the extension.
#[derive(Clone, Copy)]
pub struct Host(*const sys::mc_ext_host_t);

// SAFETY: the host's services may be called from any thread.
unsafe impl Send for Host {}
unsafe impl Sync for Host {}

impl Host {
    pub(crate) fn new(raw: *const sys::mc_ext_host_t) -> Self {
        Host(raw)
    }

    /// Whether a record at `level` would go anywhere, to skip building
    /// fields nobody reads.
    pub fn log_enabled(&self, level: LogLevel) -> bool {
        unsafe { sys::mc_ext_log_enabled(self.0, level.as_raw()) != 0 }
    }

    /// Emits a record through the owning cache's logger, so it carries the
    /// cache's `cacheId`. Prefix `event` with the extension's name.
    pub fn log(&self, level: LogLevel, event: &str, fields: &[(&str, Field<'_>)]) {
        if !self.log_enabled(level) {
            return;
        }
        let event = ffi::message(event);
        let mut strings: Vec<CString> = Vec::with_capacity(fields.len() * 2);
        let mut raw: Vec<sys::mc_log_field_t> = Vec::with_capacity(fields.len());
        for (key, value) in fields {
            strings.push(ffi::message(key));
            let mut field =
                sys::mc_log_field_t { key: strings.last().unwrap().as_ptr(), ..Default::default() };
            match *value {
                Field::Str(s) => {
                    strings.push(ffi::message(s));
                    field.type_ = sys::mc_field_type_t_MC_FIELD_STR as i32;
                    field.s = strings.last().unwrap().as_ptr();
                }
                Field::I64(i) => {
                    field.type_ = sys::mc_field_type_t_MC_FIELD_I64 as i32;
                    field.i = i;
                }
                Field::F64(d) => {
                    field.type_ = sys::mc_field_type_t_MC_FIELD_F64 as i32;
                    field.d = d;
                }
                Field::Bool(b) => {
                    field.type_ = sys::mc_field_type_t_MC_FIELD_BOOL as i32;
                    field.i = b as i64;
                }
            }
            raw.push(field);
        }
        unsafe { sys::mc_ext_log(self.0, level.as_raw(), event.as_ptr(), raw.as_ptr(), raw.len() as i32) }
    }

    /// Storage adapters only: the file the cache's layout gives a physical
    /// key, for an adapter that keeps its bytes in files of its own. `None`
    /// when the key has no path, or this is not a storage adapter's host.
    pub fn resolve_path(&self, key: &str) -> Option<PathBuf> {
        let mut buf = vec![0u8; 512];
        loop {
            let len = unsafe { sys::mc_ext_resolve_path(self.0, ffi::view(key.as_bytes()), buf.as_mut_ptr().cast(), buf.len()) };
            if len < 0 {
                return None;
            }
            let len = len as usize;
            if len < buf.len() {
                buf.truncate(len);
                #[cfg(unix)]
                {
                    use std::os::unix::ffi::OsStringExt;
                    return Some(PathBuf::from(std::ffi::OsString::from_vec(buf)));
                }
                #[cfg(not(unix))]
                return Some(PathBuf::from(String::from_utf8_lossy(&buf).into_owned()));
            }
            buf.resize(len + 1, 0);
        }
    }
}
