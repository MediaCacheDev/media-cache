use std::ffi::{c_char, c_void, CString};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::ffi::{self, Status};
use crate::log::{log_trampoline, LogFn, LogLevel, LogRecord};
use crate::{codes, sys, Error, ExtError, Transport};

/// A signed fetch URL, from [`Config::sign_url`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedUrl {
    pub url: String,
    /// When the signature expires, epoch ms; `None` when unknown.
    pub expires_at_ms: Option<i64>,
}

type SignFn = dyn Fn(&str) -> Result<Option<SignedUrl>, ExtError> + Send + Sync;
type FreeBytesFn = dyn Fn() -> Option<u64> + Send + Sync;
type RawEdit = Box<dyn FnOnce(&mut sys::mc_config_t)>;

/// Whether an expired entry may be served when the network attempt fails
/// (RFC 5861 stale-if-error).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StaleIfError {
    Never,
    Unlimited,
    /// Only within this long past the entry's expiry.
    Within(Duration),
}

impl StaleIfError {
    fn as_raw(self) -> i64 {
        match self {
            StaleIfError::Never => sys::MC_STALE_IF_ERROR_NEVER as i64,
            StaleIfError::Unlimited => sys::MC_STALE_IF_ERROR_UNLIMITED as i64,
            StaleIfError::Within(d) => d.as_secs().max(1) as i64,
        }
    }
}

/// An implementation chosen by its registered type name, with the JSON
/// object of scalars its factory reads.
struct Named {
    type_name: String,
    config_json: Option<String>,
}

/// The settings a [`Cache`] is created with. Anything the C config has that
/// this does not is reachable through [`Config::raw`].
pub struct Config {
    base_path: PathBuf,
    name: Option<String>,
    max_size_bytes: u64,
    ttl: Option<Duration>,
    strategy: Option<String>,
    strategy_config_json: Option<String>,
    strategies_json: Option<String>,
    max_concurrent_downloads: u32,
    log_level: Option<LogLevel>,
    log: Option<Box<LogFn>>,
    http: Option<Transport>,
    connectivity: Option<Connectivity>,
    retry_config_json: Option<String>,
    negative_cache_json: Option<String>,
    index_tuning_json: Option<String>,
    include_query_string: Option<bool>,
    ignore_server_headers: bool,
    stale_if_error: Option<StaleIfError>,
    connect_timeout: Option<Duration>,
    stall_timeout: Option<Duration>,
    max_in_memory_body_bytes: u64,
    storage: Option<Named>,
    index: Option<Named>,
    eviction: Option<Named>,
    plugins: Vec<Named>,
    sign_url: Option<Box<SignFn>>,
    device_free_bytes: Option<Box<FreeBytesFn>>,
    raw: Vec<RawEdit>,
}

impl Config {
    /// A cache rooted at `base_path`, with every other setting at its default.
    pub fn new(base_path: impl Into<PathBuf>) -> Self {
        Config {
            base_path: base_path.into(),
            name: None,
            max_size_bytes: 0,
            ttl: None,
            strategy: None,
            strategy_config_json: None,
            strategies_json: None,
            max_concurrent_downloads: 0,
            log_level: None,
            log: None,
            http: None,
            connectivity: None,
            retry_config_json: None,
            negative_cache_json: None,
            index_tuning_json: None,
            include_query_string: None,
            ignore_server_headers: false,
            stale_if_error: None,
            connect_timeout: None,
            stall_timeout: None,
            max_in_memory_body_bytes: 0,
            storage: None,
            index: None,
            eviction: None,
            plugins: Vec::new(),
            sign_url: None,
            device_free_bytes: None,
            raw: Vec::new(),
        }
    }

    /// Names this cache in every log record's `cacheId`.
    pub fn name(mut self, name: impl Into<String>) -> Self {
        self.name = Some(name.into());
        self
    }

    /// The byte budget; the default is 500 MB.
    pub fn max_size_bytes(mut self, bytes: u64) -> Self {
        self.max_size_bytes = bytes;
        self
    }

    /// An explicit lifetime for every entry, ignoring server headers. Zero
    /// stores entries already stale. Unset, the cache follows
    /// `Cache-Control` / `Expires`.
    pub fn ttl(mut self, ttl: Duration) -> Self {
        self.ttl = Some(ttl);
        self
    }

    /// The cache-level strategy by type: a built-in such as
    /// `"stale-while-revalidate"`, or a registered type.
    pub fn strategy(mut self, type_name: impl Into<String>) -> Self {
        self.strategy = Some(type_name.into());
        self
    }

    /// Options for [`strategy`](Self::strategy), as a JSON object of scalars.
    pub fn strategy_config_json(mut self, json: impl Into<String>) -> Self {
        self.strategy_config_json = Some(json.into());
        self
    }

    /// Named strategy descriptors, `[{"type": ..., ...scalars}]`.
    pub fn strategies_json(mut self, json: impl Into<String>) -> Self {
        self.strategies_json = Some(json.into());
        self
    }

    pub fn max_concurrent_downloads(mut self, count: u32) -> Self {
        self.max_concurrent_downloads = count;
        self
    }

    pub fn log_level(mut self, level: LogLevel) -> Self {
        self.log_level = Some(level);
        self
    }

    /// Where this cache's records go. Called from any thread; never call
    /// back into the cache from it.
    pub fn log(mut self, sink: impl Fn(&LogRecord<'_>) + Send + Sync + 'static) -> Self {
        self.log = Some(Box::new(sink));
        self
    }

    /// The client to fetch with. Without one the cache never touches the
    /// network.
    pub fn http(mut self, transport: &Transport) -> Self {
        self.http = Some(transport.clone());
        self
    }

    /// Reports online and offline to the cache; without one it is always
    /// online.
    pub fn connectivity(mut self, observer: &Connectivity) -> Self {
        self.connectivity = Some(observer.clone());
        self
    }

    /// The retry policy as the C API's JSON schema.
    pub fn retry_config_json(mut self, json: impl Into<String>) -> Self {
        self.retry_config_json = Some(json.into());
        self
    }

    /// The negative cache, such as `{"enabled": true}`.
    pub fn negative_cache_json(mut self, json: impl Into<String>) -> Self {
        self.negative_cache_json = Some(json.into());
        self
    }

    /// Index write cadence and coherence,
    /// `{"indexPersistence": {...}, "indexCoherence": {...}}`.
    pub fn index_tuning_json(mut self, json: impl Into<String>) -> Self {
        self.index_tuning_json = Some(json.into());
        self
    }

    /// Whether the query string is part of the cache key; the default is yes.
    pub fn include_query_string(mut self, include: bool) -> Self {
        self.include_query_string = Some(include);
        self
    }

    pub fn ignore_server_headers(mut self, ignore: bool) -> Self {
        self.ignore_server_headers = ignore;
        self
    }

    /// The default is unlimited.
    pub fn stale_if_error(mut self, rule: StaleIfError) -> Self {
        self.stale_if_error = Some(rule);
        self
    }

    /// TCP + TLS handshake; the default is 15 s.
    pub fn connect_timeout(mut self, timeout: Duration) -> Self {
        self.connect_timeout = Some(timeout);
        self
    }

    /// No bytes received for this long aborts the attempt; the default is 30 s.
    pub fn stall_timeout(mut self, timeout: Duration) -> Self {
        self.stall_timeout = Some(timeout);
        self
    }

    /// Largest body a network-only get holds in memory; the default is 100 MB.
    pub fn max_in_memory_body_bytes(mut self, bytes: u64) -> Self {
        self.max_in_memory_body_bytes = bytes;
        self
    }

    /// The storage adapter registered as `type_name` - `"sqlite"`, or one
    /// your C++ registers - with the JSON object of scalars its factory reads.
    pub fn storage_adapter_type(mut self, type_name: impl Into<String>, config_json: Option<String>) -> Self {
        self.storage = Some(Named { type_name: type_name.into(), config_json });
        self
    }

    pub fn index_adapter_type(mut self, type_name: impl Into<String>, config_json: Option<String>) -> Self {
        self.index = Some(Named { type_name: type_name.into(), config_json });
        self
    }

    /// The eviction policy registered as `type_name`: `"lru"`, `"lfu"`,
    /// `"decay"` (the default), or one your C++ registers.
    pub fn eviction_policy_type(mut self, type_name: impl Into<String>, config_json: Option<String>) -> Self {
        self.eviction = Some(Named { type_name: type_name.into(), config_json });
        self
    }

    /// Appends the plugin registered as `type_name`; plugins run in the order
    /// they were added. [`Cache::new`] fails when nothing is registered
    /// under the name.
    pub fn plugin(mut self, type_name: impl Into<String>, config_json: Option<String>) -> Self {
        self.plugins.push(Named { type_name: type_name.into(), config_json });
        self
    }

    /// Signs the URL each fetch is about to use, given the cache key. Runs
    /// on a worker thread before every fetch with no unexpired signature
    /// stored; `None` fetches the plain URL, an error fails the fetch.
    pub fn sign_url(
        mut self,
        signer: impl Fn(&str) -> Result<Option<SignedUrl>, ExtError> + Send + Sync + 'static,
    ) -> Self {
        self.sign_url = Some(Box::new(signer));
        self
    }

    /// Replaces the free-space probe behind storage pressure. Runs on the
    /// background thread: answer quickly, never call into the cache. `None`
    /// reads as unknown, which is no pressure.
    pub fn device_free_bytes(mut self, probe: impl Fn() -> Option<u64> + Send + Sync + 'static) -> Self {
        self.device_free_bytes = Some(Box::new(probe));
        self
    }

    /// Edits the C config directly, after everything above is applied.
    ///
    /// # Safety
    /// Pointers stored in the config must stay valid until [`Cache::new`]
    /// returns, and handles stored in it are owned by the cache from then on.
    pub unsafe fn raw(mut self, edit: impl FnOnce(&mut sys::mc_config_t) + 'static) -> Self {
        self.raw.push(Box::new(edit));
        self
    }
}

/// Callbacks the core holds a pointer to; they outlive the cache's threads.
struct Callbacks {
    log: Option<Box<LogFn>>,
    sign_url: Option<Box<SignFn>>,
    device_free_bytes: Option<Box<FreeBytesFn>>,
}

unsafe extern "C" fn sign_trampoline(ctx: *mut c_void, key: sys::mc_str_t, call: *mut sys::mc_call_t) {
    let callbacks = &*(ctx as *const Callbacks);
    ffi::run(call, |c| {
        let Some(signer) = callbacks.sign_url.as_ref() else { return Ok(Status::NotFound) };
        match signer(ffi::text(key)?)? {
            Some(signed) => {
                c.set_bytes(signed.url.as_bytes());
                if let Some(expiry) = signed.expires_at_ms {
                    c.set_int(expiry);
                }
                Ok(Status::Ok)
            }
            None => Ok(Status::NotFound),
        }
    })
}

unsafe extern "C" fn free_bytes_trampoline(ctx: *mut c_void) -> i64 {
    let callbacks = &*(ctx as *const Callbacks);
    ffi::guard(-1, || {
        callbacks.device_free_bytes.as_ref().and_then(|probe| probe()).map_or(-1, |n| n.min(i64::MAX as u64) as i64)
    })
}

/// Plugins built by name, released unless `mc_create` takes them over.
struct PluginHandles(Vec<sys::mc_cache_plugin_t>);

impl PluginHandles {
    fn create(plugins: &[Named]) -> Result<Self, Error> {
        let mut handles = PluginHandles(Vec::with_capacity(plugins.len()));
        for Named { type_name, config_json } in plugins {
            let name = ffi::cstring(type_name)?;
            let config = config_json.as_deref().map(ffi::cstring).transpose()?;
            let handle = unsafe {
                sys::mc_cache_plugin_create(name.as_ptr(), config.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()))
            };
            if handle.is_null() {
                let error = Error::last();
                return Err(if error.message.is_empty() {
                    Error::new(codes::CONFIG_ERROR, format!("no cache plugin is registered as {type_name:?}"))
                } else {
                    error
                });
            }
            handles.0.push(handle);
        }
        Ok(handles)
    }
}

impl Drop for PluginHandles {
    fn drop(&mut self) {
        for handle in self.0.drain(..) {
            unsafe { sys::mc_cache_plugin_release(handle) };
        }
    }
}

/// Keeps the C strings a config points at alive until `mc_create` returns.
#[derive(Default)]
struct Strings(Vec<CString>);

impl Strings {
    fn add(&mut self, s: &str) -> Result<*const c_char, Error> {
        self.0.push(ffi::cstring(s)?);
        Ok(self.0.last().unwrap().as_ptr())
    }

    fn path(&mut self, p: &Path) -> Result<*const c_char, Error> {
        self.0.push(ffi::path_cstring(p)?);
        Ok(self.0.last().unwrap().as_ptr())
    }

    fn opt(&mut self, s: &Option<String>) -> Result<*const c_char, Error> {
        s.as_deref().map_or(Ok(std::ptr::null()), |s| self.add(s))
    }
}

fn millis(d: Option<Duration>) -> i64 {
    d.map_or(0, |d| d.as_millis().clamp(1, i64::MAX as u128) as i64)
}

fn bytes(n: u64) -> i64 {
    n.min(i64::MAX as u64) as i64
}

/// How [`Cache::invalidate`] treats an entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Invalidation {
    /// Deletes the bytes and the row.
    Hard,
    /// Keeps the bytes and marks the entry stale, so the next get
    /// revalidates and stale-if-error can still fall back to it.
    Soft,
}

impl Invalidation {
    fn as_raw(self) -> i32 {
        (match self {
            Invalidation::Hard => sys::MC_INVALIDATE_HARD,
            Invalidation::Soft => sys::MC_INVALIDATE_SOFT,
        }) as i32
    }
}

/// A download's priority.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Priority {
    High,
    Normal,
    Low,
    Background,
}

/// Options for one get or put. Unset fields inherit the entry's stored
/// defaults, then the cache's.
#[derive(Debug, Clone, Default)]
pub struct GetOptions {
    pub cache_key: Option<String>,
    pub strategy: Option<String>,
    pub strategy_config_json: Option<String>,
    /// As for [`Config::ttl`].
    pub ttl: Option<Duration>,
    pub tags: Vec<String>,
    pub headers: Vec<(String, String)>,
    pub pinned: bool,
    pub priority: Option<Priority>,
    pub ignore_server_headers: bool,
    pub include_query_string: Option<bool>,
    /// A byte slice of the resource, end exclusive.
    pub byte_range: Option<Range<u64>>,
    pub stale_if_error: Option<StaleIfError>,
    pub retry_config_json: Option<String>,
    /// Sparse-merged over the cache's policy; `{"consult": false}` bypasses
    /// an active suppression window for this one request.
    pub negative_cache_json: Option<String>,
    pub connect_timeout: Option<Duration>,
    pub stall_timeout: Option<Duration>,
    pub max_in_memory_body_bytes: Option<u64>,
    pub filename: Option<String>,
    pub version: Option<String>,
}

impl GetOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cache_key(mut self, key: impl Into<String>) -> Self {
        self.cache_key = Some(key.into());
        self
    }

    pub fn strategy(mut self, type_name: impl Into<String>) -> Self {
        self.strategy = Some(type_name.into());
        self
    }

    pub fn ttl(mut self, ttl: Duration) -> Self {
        self.ttl = Some(ttl);
        self
    }

    pub fn tag(mut self, tag: impl Into<String>) -> Self {
        self.tags.push(tag.into());
        self
    }

    pub fn header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    pub fn pinned(mut self, pinned: bool) -> Self {
        self.pinned = pinned;
        self
    }

    pub fn priority(mut self, priority: Priority) -> Self {
        self.priority = Some(priority);
        self
    }

    pub fn byte_range(mut self, range: Range<u64>) -> Self {
        self.byte_range = Some(range);
        self
    }

    /// Builds the C struct, valid for the closure.
    fn with_raw<R>(&self, f: impl FnOnce(&sys::mc_get_options_t) -> R) -> Result<R, Error> {
        let mut strings = Strings::default();
        let mut o = sys::mc_get_options_t::default();
        unsafe { sys::mc_get_options_init(&mut o) };
        o.cache_key = strings.opt(&self.cache_key)?;
        o.strategy = strings.opt(&self.strategy)?;
        o.strategy_config_json = strings.opt(&self.strategy_config_json)?;
        o.ttl = self.ttl.map_or(sys::MC_TTL_UNSET as i64, |d| d.as_secs() as i64);
        let mut tags: Vec<*const c_char> = Vec::with_capacity(self.tags.len());
        for tag in &self.tags {
            tags.push(strings.add(tag)?);
        }
        o.tags = tags.as_mut_ptr();
        o.tag_count = tags.len() as i32;
        let mut header_keys: Vec<*const c_char> = Vec::with_capacity(self.headers.len());
        let mut header_values: Vec<*const c_char> = Vec::with_capacity(self.headers.len());
        for (name, value) in &self.headers {
            header_keys.push(strings.add(name)?);
            header_values.push(strings.add(value)?);
        }
        o.header_keys = header_keys.as_mut_ptr();
        o.header_values = header_values.as_mut_ptr();
        o.header_count = header_keys.len() as i32;
        o.pinned = self.pinned as i32;
        o.priority = self.priority.map_or(-1, |p| p as i32);
        o.priority_set = self.priority.is_some() as i32;
        o.ignore_server_headers = self.ignore_server_headers as i32;
        o.include_query_string = self.include_query_string.map_or(-1, |b| b as i32);
        let (from, to) = self.byte_range.as_ref().map_or((-1, -1), |r| (bytes(r.start), bytes(r.end)));
        o.from_bytes = from;
        o.to_bytes = to;
        o.from_seconds = -1.0;
        o.to_seconds = -1.0;
        o.stale_if_error = self.stale_if_error.map_or(0, StaleIfError::as_raw);
        o.retry_config_json = strings.opt(&self.retry_config_json)?;
        o.negative_cache_json = strings.opt(&self.negative_cache_json)?;
        o.connect_timeout_ms = millis(self.connect_timeout);
        o.stall_timeout_ms = millis(self.stall_timeout);
        o.max_in_memory_body_bytes = self.max_in_memory_body_bytes.map_or(0, bytes);
        o.filename = strings.opt(&self.filename)?;
        o.version = strings.opt(&self.version)?;
        Ok(f(&o))
    }
}

/// Bytes a get held in memory instead of storing - a network-only result.
pub struct Body(sys::mc_body_t);

// SAFETY: an immutable buffer the caller owns.
unsafe impl Send for Body {}
unsafe impl Sync for Body {}

impl std::ops::Deref for Body {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        let data = unsafe { sys::mc_body_data(self.0) };
        let size = unsafe { sys::mc_body_size(self.0) };
        if data.is_null() || size <= 0 {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(data, size as usize) }
        }
    }
}

impl Drop for Body {
    fn drop(&mut self) {
        unsafe { sys::mc_body_release(self.0) }
    }
}

impl std::fmt::Debug for Body {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Body").field("len", &self.len()).finish()
    }
}

/// What a successful get produced.
#[derive(Debug)]
pub struct GetResult {
    /// The stored file; `None` when the bytes are not one file - a
    /// segmented slice, an adapter that keeps no files, or a network-only
    /// result, whose bytes are in `body`.
    pub path: Option<PathBuf>,
    pub cache_key: String,
    pub from_cache: bool,
    /// A plugin's `handler_did_error` answered a failed get with this entry.
    pub from_fallback: bool,
    pub size_bytes: i64,
    pub body: Option<Body>,
}

/// One entry's metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub cache_key: String,
    pub url: String,
    /// `None` while unknown.
    pub total_size: Option<u64>,
    pub cached_bytes: u64,
    pub complete: bool,
    /// Epoch ms.
    pub created_at: i64,
    pub last_accessed_at: i64,
    /// `None` for no expiry.
    pub expires_at: Option<i64>,
    pub pinned: bool,
    pub filename: Option<String>,
    pub strategy: Option<String>,
    pub version: Option<String>,
    pub tags: Vec<String>,
    pub request_headers: Vec<(String, String)>,
}

impl Entry {
    unsafe fn from_raw(e: &sys::mc_entry_t) -> Self {
        Entry {
            cache_key: ffi::owned(e.cache_key).unwrap_or_default(),
            url: ffi::owned(e.url).unwrap_or_default(),
            total_size: (e.total_size >= 0).then_some(e.total_size as u64),
            cached_bytes: e.cached_bytes.max(0) as u64,
            complete: e.complete != 0,
            created_at: e.created_at,
            last_accessed_at: e.last_accessed_at,
            expires_at: (e.expires_at != 0).then_some(e.expires_at),
            pinned: e.pinned != 0,
            filename: ffi::owned(e.filename).filter(|s| !s.is_empty()),
            strategy: ffi::owned(e.strategy).filter(|s| !s.is_empty()),
            version: ffi::owned(e.version).filter(|s| !s.is_empty()),
            tags: ffi::owned(e.tags_json).and_then(|j| ffi::parse_string_array(&j)).unwrap_or_default(),
            request_headers: ffi::owned(e.request_headers_json)
                .and_then(|j| ffi::parse_string_map(&j))
                .unwrap_or_default(),
        }
    }
}

/// A cache's size and download counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stats {
    pub total_size_bytes: u64,
    pub max_size_bytes: u64,
    pub entry_count: usize,
    pub active_downloads: usize,
    pub queued_downloads: usize,
}

/// What [`Cache::sync`] reconciled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SyncResult {
    pub orphaned_entries: usize,
    pub orphaned_files: usize,
    pub removed_files: usize,
    pub repaired_entries: usize,
}

/// A media cache. Thread-safe: share it behind an `Arc`.
pub struct Cache {
    raw: sys::mc_cache_t,
    // Dropped after mc_destroy has joined every thread that could call them.
    _callbacks: Box<Callbacks>,
}

// SAFETY: the core is thread-safe; the callbacks are Send + Sync.
unsafe impl Send for Cache {}
unsafe impl Sync for Cache {}

impl Cache {
    pub fn new(config: Config) -> Result<Cache, Error> {
        let Config {
            base_path,
            name,
            max_size_bytes,
            ttl,
            strategy,
            strategy_config_json,
            strategies_json,
            max_concurrent_downloads,
            log_level,
            log,
            http,
            connectivity,
            retry_config_json,
            negative_cache_json,
            index_tuning_json,
            include_query_string,
            ignore_server_headers,
            stale_if_error,
            connect_timeout,
            stall_timeout,
            max_in_memory_body_bytes,
            storage,
            index,
            eviction,
            plugins,
            sign_url,
            device_free_bytes,
            raw,
        } = config;

        let has_log = log.is_some();
        let has_signer = sign_url.is_some();
        let has_probe = device_free_bytes.is_some();
        let callbacks = Box::new(Callbacks { log, sign_url, device_free_bytes });
        let ctx = &*callbacks as *const Callbacks as *mut c_void;

        let mut strings = Strings::default();
        let mut c = sys::mc_config_t::default();
        unsafe { sys::mc_config_init(&mut c) };
        // Strings first: a bad one must fail before any handle is given away.
        c.base_path = strings.path(&base_path)?;
        c.name = strings.opt(&name)?;
        c.strategy = strings.opt(&strategy)?;
        c.strategy_config_json = strings.opt(&strategy_config_json)?;
        c.strategies_json = strings.opt(&strategies_json)?;
        c.retry_config_json = strings.opt(&retry_config_json)?;
        c.negative_cache_json = strings.opt(&negative_cache_json)?;
        c.index_tuning_json = strings.opt(&index_tuning_json)?;
        if let Some(Named { type_name, config_json }) = &storage {
            c.storage_adapter_type = strings.add(type_name)?;
            c.storage_adapter_config_json = strings.opt(config_json)?;
        }
        if let Some(Named { type_name, config_json }) = &index {
            c.index_adapter_type = strings.add(type_name)?;
            c.index_adapter_config_json = strings.opt(config_json)?;
        }
        if let Some(Named { type_name, config_json }) = &eviction {
            c.eviction_policy_type = strings.add(type_name)?;
            c.eviction_policy_config_json = strings.opt(config_json)?;
        }
        let mut plugin_handles = PluginHandles::create(&plugins)?;

        c.max_size_bytes = bytes(max_size_bytes);
        c.ttl = ttl.map_or(sys::MC_TTL_UNSET as i64, |d| d.as_secs() as i64);
        c.max_concurrent_downloads = max_concurrent_downloads.min(i32::MAX as u32) as i32;
        c.log_level = log_level.map_or(0, LogLevel::as_raw);
        if has_log {
            c.log_callback = Some(log_trampoline);
            c.log_user_data = callbacks.log.as_ref().unwrap() as *const Box<LogFn> as *mut c_void;
        }
        c.http = http.as_ref().map_or(std::ptr::null_mut(), Transport::as_raw);
        c.connectivity = connectivity.as_ref().map_or(std::ptr::null_mut(), Connectivity::as_raw);
        c.include_query_string = include_query_string.map_or(-1, |b| b as i32);
        c.ignore_server_headers = ignore_server_headers as i32;
        c.stale_if_error = stale_if_error.map_or(0, StaleIfError::as_raw);
        c.connect_timeout_ms = millis(connect_timeout);
        c.stall_timeout_ms = millis(stall_timeout);
        c.max_in_memory_body_bytes = bytes(max_in_memory_body_bytes);
        c.storage_pressure_min_budget_bytes = -1;
        if has_signer {
            c.sign_url = Some(sign_trampoline);
            c.sign_url_ctx = ctx;
        }

        c.plugins = plugin_handles.0.as_mut_ptr();
        c.plugin_count = plugin_handles.0.len() as i32;

        for edit in raw {
            edit(&mut c);
        }

        let handle = unsafe { sys::mc_create(&c) };
        // mc_create took the plugins over, whether or not it succeeded.
        plugin_handles.0.clear();
        drop(strings);
        if handle.is_null() {
            return Err(Error::last());
        }
        if has_probe {
            unsafe { sys::mc_set_device_free_bytes_provider(handle, Some(free_bytes_trampoline), ctx) };
        }
        Ok(Cache { raw: handle, _callbacks: callbacks })
    }

    /// The `mc_cache_t`, for C API calls this crate does not wrap. Valid
    /// while the cache lives.
    pub fn as_raw(&self) -> sys::mc_cache_t {
        self.raw
    }

    /// Fetches `url` - or serves it from cache - under the cache's defaults.
    pub fn get(&self, url: &str) -> Result<GetResult, Error> {
        self.get_with(url, &GetOptions::default())
    }

    pub fn get_with(&self, url: &str, options: &GetOptions) -> Result<GetResult, Error> {
        let url = ffi::cstring(url)?;
        let raw = options.with_raw(|o| unsafe { sys::mc_get(self.raw, url.as_ptr(), o) })?;
        // SAFETY: the result's strings are thread-local until the next mc_get
        // on this thread; they are copied before anything else runs.
        unsafe {
            let body = (!raw.body.is_null()).then(|| Body(raw.body));
            if let Some(message) = ffi::owned(raw.error) {
                return Err(Error::new(ffi::owned(raw.error_code).unwrap_or_default(), message));
            }
            Ok(GetResult {
                path: ffi::owned_path(raw.uri),
                cache_key: ffi::owned(raw.cache_key).unwrap_or_default(),
                from_cache: raw.from_cache != 0,
                from_fallback: raw.from_fallback != 0,
                size_bytes: raw.size_bytes,
                body,
            })
        }
    }

    /// Stores `data` without fetching: the resolved cache key. With no
    /// `url`, `options.cache_key` is required.
    pub fn put(&self, url: Option<&str>, data: &[u8], options: &GetOptions) -> Result<String, Error> {
        let url = url.map(ffi::cstring).transpose()?;
        let mut key = vec![0u8; key_capacity(url.as_ref(), options)];
        let status = options.with_raw(|o| unsafe {
            sys::mc_put(
                self.raw,
                url.as_ref().map_or(std::ptr::null(), |u| u.as_ptr()),
                data.as_ptr(),
                data.len() as i64,
                o,
                key.as_mut_ptr().cast(),
                key.len() as i32,
            )
        })?;
        put_outcome(status, key)
    }

    /// Stores the file at `src` - an absolute path outside the cache -
    /// moving it when `move_file`, copying it otherwise.
    pub fn put_file(&self, url: Option<&str>, src: &Path, move_file: bool, options: &GetOptions) -> Result<String, Error> {
        let url = url.map(ffi::cstring).transpose()?;
        let src = ffi::path_cstring(src)?;
        let mut key = vec![0u8; key_capacity(url.as_ref(), options)];
        let status = options.with_raw(|o| unsafe {
            sys::mc_put_from_path(
                self.raw,
                url.as_ref().map_or(std::ptr::null(), |u| u.as_ptr()),
                src.as_ptr(),
                move_file as i32,
                o,
                key.as_mut_ptr().cast(),
                key.len() as i32,
            )
        })?;
        put_outcome(status, key)
    }

    pub fn has(&self, cache_key: &str) -> bool {
        ffi::cstring(cache_key).is_ok_and(|key| unsafe { sys::mc_has(self.raw, key.as_ptr()) == 1 })
    }

    pub fn entry(&self, cache_key: &str) -> Option<Entry> {
        let key = ffi::cstring(cache_key).ok()?;
        let mut raw = sys::mc_entry_t::default();
        // SAFETY: the entry's strings are thread-local until the next
        // mc_get_entry on this thread; from_raw copies them.
        unsafe { (sys::mc_get_entry(self.raw, key.as_ptr(), &mut raw) == 1).then(|| Entry::from_raw(&raw)) }
    }

    pub fn entries(&self) -> Vec<Entry> {
        let mut capacity = self.entry_count() + 16;
        loop {
            let mut raw = vec![sys::mc_entry_t::default(); capacity];
            let n = unsafe { sys::mc_list_all(self.raw, raw.as_mut_ptr(), capacity as i32) }.max(0) as usize;
            if n < capacity {
                return raw[..n].iter().map(|e| unsafe { Entry::from_raw(e) }).collect();
            }
            capacity *= 2;
        }
    }

    pub fn entry_count(&self) -> usize {
        unsafe { sys::mc_entry_count(self.raw) }.max(0) as usize
    }

    pub fn invalidate(&self, cache_key: &str, mode: Invalidation) {
        if let Ok(key) = ffi::cstring(cache_key) {
            unsafe { sys::mc_invalidate_mode(self.raw, key.as_ptr(), mode.as_raw()) }
        }
    }

    /// Invalidates `cache_keys` under one index lock: how many had an entry.
    pub fn invalidate_many(&self, cache_keys: &[&str], mode: Invalidation) -> Result<usize, Error> {
        let keys: Vec<CString> = cache_keys.iter().map(|k| ffi::cstring(k)).collect::<Result<_, _>>()?;
        let mut ptrs: Vec<*const c_char> = keys.iter().map(|k| k.as_ptr()).collect();
        let n = unsafe { sys::mc_invalidate_many_mode(self.raw, ptrs.as_mut_ptr(), ptrs.len() as i32, mode.as_raw()) };
        if n < 0 {
            Err(Error::last())
        } else {
            Ok(n as usize)
        }
    }

    /// Invalidates every entry tagged `tag`: how many.
    pub fn invalidate_by_tag(&self, tag: &str, mode: Invalidation) -> Result<usize, Error> {
        let tag = ffi::cstring(tag)?;
        let n = unsafe { sys::mc_invalidate_by_tag_mode(self.raw, tag.as_ptr(), mode.as_raw()) };
        if n < 0 {
            Err(Error::last())
        } else {
            Ok(n as usize)
        }
    }

    pub fn clear(&self) {
        unsafe { sys::mc_clear(self.raw) }
    }

    pub fn pin(&self, cache_key: &str) {
        if let Ok(key) = ffi::cstring(cache_key) {
            unsafe { sys::mc_pin(self.raw, key.as_ptr()) }
        }
    }

    pub fn unpin(&self, cache_key: &str) {
        if let Ok(key) = ffi::cstring(cache_key) {
            unsafe { sys::mc_unpin(self.raw, key.as_ptr()) }
        }
    }

    /// Copies `range` of what the cache holds for `cache_key` into `dst`,
    /// waiting up to 10 s for bytes still downloading: the count copied, or
    /// `None` when they did not arrive.
    pub fn read(&self, cache_key: &str, range: Range<u64>, dst: &mut [u8]) -> Option<usize> {
        let key = ffi::cstring(cache_key).ok()?;
        let n = unsafe {
            sys::mc_read_blocking(self.raw, key.as_ptr(), bytes(range.start), bytes(range.end), dst.as_mut_ptr(), dst.len())
        };
        (n >= 0).then_some(n as usize)
    }

    pub fn stats(&self) -> Stats {
        let s = unsafe { sys::mc_get_stats(self.raw) };
        Stats {
            total_size_bytes: s.total_size_bytes.max(0) as u64,
            max_size_bytes: s.max_size_bytes.max(0) as u64,
            entry_count: s.entry_count.max(0) as usize,
            active_downloads: s.active_downloads.max(0) as usize,
            queued_downloads: s.queued_downloads.max(0) as usize,
        }
    }

    /// Writes pending index changes now rather than at the next flush.
    pub fn flush_index(&self) {
        unsafe { sys::mc_flush_index(self.raw) }
    }

    /// Reconciles the index against storage, on this thread.
    pub fn sync(&self, remove_orphans: bool) -> SyncResult {
        let r = unsafe { sys::mc_sync(self.raw, remove_orphans as i32) };
        SyncResult {
            orphaned_entries: r.orphaned_entries.max(0) as usize,
            orphaned_files: r.orphaned_files.max(0) as usize,
            removed_files: r.removed_files.max(0) as usize,
            repaired_entries: r.repaired_entries.max(0) as usize,
        }
    }
}

impl Drop for Cache {
    fn drop(&mut self) {
        unsafe { sys::mc_destroy(self.raw) }
    }
}

fn key_capacity(url: Option<&CString>, options: &GetOptions) -> usize {
    url.map_or(0, |u| u.as_bytes().len()) + options.cache_key.as_ref().map_or(0, String::len) + 1024
}

fn put_outcome(status: i32, key: Vec<u8>) -> Result<String, Error> {
    if status != 0 {
        return Err(Error::last());
    }
    let end = key.iter().position(|&b| b == 0).unwrap_or(key.len());
    Ok(String::from_utf8_lossy(&key[..end]).into_owned())
}

struct ConnectivityHandle(sys::mc_connectivity_t);

// SAFETY: the observer is thread-safe.
unsafe impl Send for ConnectivityHandle {}
unsafe impl Sync for ConnectivityHandle {}

impl Drop for ConnectivityHandle {
    fn drop(&mut self) {
        unsafe { sys::mc_destroy_connectivity_observer(self.0) }
    }
}

/// Tells the caches created with it when the device goes offline, so
/// downloads wait for the network instead of failing. Each cache keeps its
/// own reference.
#[derive(Clone)]
pub struct Connectivity(Arc<ConnectivityHandle>);

impl Connectivity {
    pub fn new() -> Self {
        Connectivity(Arc::new(ConnectivityHandle(unsafe { sys::mc_create_connectivity_observer() })))
    }

    pub fn set_online(&self, online: bool) {
        unsafe { sys::mc_set_online(self.0 .0, online as i32) }
    }

    pub fn as_raw(&self) -> sys::mc_connectivity_t {
        self.0 .0
    }
}

impl Default for Connectivity {
    fn default() -> Self {
        Self::new()
    }
}
