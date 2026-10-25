//! Cache strategies: which building blocks a whole-asset get runs.

use std::ffi::c_void;
use std::marker::{PhantomData, PhantomPinned};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::time::Duration;

use crate::eviction::PolicyEntry;
use crate::ffi;
use crate::{sys, Error, ExtError, Host};

/// Where an entry sits on the HTTP freshness curve.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Freshness {
    Fresh,
    /// Servable: stale-while-revalidate or must-revalidate.
    Stale,
    Expired,
    Missing,
}

/// What byte-range, streaming and member fetches do under a strategy: they
/// run per range or segment and never call [`CacheStrategy::handle`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Streaming {
    CacheFirst,
    NetworkFirst,
    CacheOnly,
    NetworkOnly,
}

impl Streaming {
    fn as_raw(self) -> i32 {
        (match self {
            Streaming::CacheFirst => sys::MC_STREAMING_CACHE_FIRST,
            Streaming::NetworkFirst => sys::MC_STREAMING_NETWORK_FIRST,
            Streaming::CacheOnly => sys::MC_STREAMING_CACHE_ONLY,
            Streaming::NetworkOnly => sys::MC_STREAMING_NETWORK_ONLY,
        }) as i32
    }
}

/// One get's building blocks, lent to one [`CacheStrategy::handle`] call.
/// The blocks may be called in any order, any number of times.
#[repr(C)]
pub struct Handler {
    _opaque: [u8; 0],
    _not_send: PhantomData<(*mut u8, PhantomPinned)>,
}

/// What a block produced, valid for the `handle` call that produced it -
/// which the lifetime enforces.
#[derive(Clone, Copy)]
pub struct StrategyResult<'h> {
    raw: *const sys::mc_strategy_result_t,
    _handler: PhantomData<&'h Handler>,
}

impl<'h> StrategyResult<'h> {
    pub fn is_ok(&self) -> bool {
        unsafe { sys::mc_strategy_result_ok(self.raw) != 0 }
    }

    /// Why it failed; empty for a success.
    pub fn error(&self) -> std::borrow::Cow<'h, str> {
        unsafe { ffi::lossy(sys::mc_strategy_result_error(self.raw)) }
    }
}

impl std::fmt::Debug for StrategyResult<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StrategyResult").field("ok", &self.is_ok()).field("error", &self.error()).finish()
    }
}

impl Handler {
    fn raw(&self) -> *mut sys::mc_strategy_handler_t {
        self as *const Handler as *mut sys::mc_strategy_handler_t
    }

    fn result(&self, raw: *const sys::mc_strategy_result_t) -> Option<StrategyResult<'_>> {
        (!raw.is_null()).then_some(StrategyResult { raw, _handler: PhantomData })
    }

    /// A block that always yields a result; a NULL from it can only mean a
    /// broken handler, which becomes a miss rather than a panic.
    fn always<'h>(&'h self, raw: *const sys::mc_strategy_result_t, what: &str) -> StrategyResult<'h> {
        self.result(raw).unwrap_or_else(|| self.miss(&format!("{what} produced no result")))
    }

    pub fn url(&self) -> std::borrow::Cow<'_, str> {
        unsafe { ffi::lossy(sys::mc_handler_url(self.raw())) }
    }

    pub fn cache_key(&self) -> std::borrow::Cow<'_, str> {
        unsafe { ffi::lossy(sys::mc_handler_cache_key(self.raw())) }
    }

    /// The entry's freshness as it was before the strategy ran.
    pub fn freshness(&self) -> Freshness {
        match unsafe { sys::mc_handler_freshness(self.raw()) } as u32 {
            sys::MC_FRESHNESS_FRESH => Freshness::Fresh,
            sys::MC_FRESHNESS_STALE => Freshness::Stale,
            sys::MC_FRESHNESS_EXPIRED => Freshness::Expired,
            _ => Freshness::Missing,
        }
    }

    /// That entry's metadata, `None` when there is none.
    pub fn entry(&self) -> Option<PolicyEntry<'_>> {
        let mut raw = sys::mc_policy_entry_t::default();
        (unsafe { sys::mc_handler_entry(self.raw(), &mut raw) } == 1).then(|| PolicyEntry::from_raw(raw))
    }

    /// Serves from cache: fresh entries always; stale ones and unexpired
    /// must-revalidate ones only when asked. `None` on a miss.
    pub fn cache_match(&self, accept_stale: bool, accept_must_revalidate: bool) -> Option<StrategyResult<'_>> {
        self.result(unsafe {
            sys::mc_handler_cache_match(self.raw(), accept_stale as i32, accept_must_revalidate as i32)
        })
    }

    /// Fetches and stores - coalesced, retried, conditional. With a deadline
    /// it stops waiting after that long and fails with `DEADLINE_EXCEEDED`
    /// while the download goes on; calling it again waits for that same
    /// download.
    pub fn fetch_and_cache_put(&self, deadline: Option<Duration>) -> StrategyResult<'_> {
        let deadline_ms = deadline.map_or(-1, |d| d.as_millis().min(i64::MAX as u128) as i64);
        self.always(unsafe { sys::mc_handler_fetch_and_cache_put(self.raw(), deadline_ms) }, "fetch_and_cache_put")
    }

    /// Fetches without storing.
    pub fn fetch(&self) -> StrategyResult<'_> {
        self.always(unsafe { sys::mc_handler_fetch(self.raw()) }, "fetch")
    }

    /// The stale-if-error fallback after a failed fetch; `None` when the
    /// rules say no.
    pub fn serve_stale(&self) -> Option<StrategyResult<'_>> {
        self.result(unsafe { sys::mc_handler_serve_stale(self.raw()) })
    }

    /// Revalidates in the background; `false` when it could not even be
    /// started (logged as `revalidate.failed`).
    pub fn revalidate(&self) -> bool {
        unsafe { sys::mc_handler_revalidate(self.raw()) == 0 }
    }

    /// A cache-miss failure with `message` as its error.
    pub fn miss(&self, message: &str) -> StrategyResult<'_> {
        let message = ffi::message(message);
        let raw = unsafe { sys::mc_handler_miss(self.raw(), message.as_ptr()) };
        StrategyResult { raw, _handler: PhantomData }
    }
}

/// Which building blocks a whole-asset get runs, and in what order. A
/// strategy never touches bytes: every block moves them inside the core.
///
/// `handle` runs on the get's thread and may block, but answers before it
/// returns. One instance serves every request of a cache, from several
/// threads at once. It must not call the cache's get for the same key: that
/// would wait on the download this request is about to lead.
pub trait CacheStrategy: Send + Sync + 'static {
    /// What byte-range, streaming and member fetches do under this strategy.
    const STREAMING: Streaming = Streaming::CacheFirst;

    /// Runs once, before `handle`.
    fn attach(&mut self, _host: Host) {}

    /// Returns a result one of `handler`'s blocks produced. A panic becomes
    /// a miss.
    fn handle<'h>(&self, handler: &'h Handler) -> StrategyResult<'h>;
}

unsafe extern "C" fn attach<T: CacheStrategy>(p: *mut c_void, host: *const sys::mc_ext_host_t) {
    let this = &mut *(p as *mut T);
    ffi::guard((), || this.attach(Host::new(host)));
}

unsafe extern "C" fn handle<T: CacheStrategy>(
    p: *mut c_void,
    raw: *mut sys::mc_strategy_handler_t,
) -> *const sys::mc_strategy_result_t {
    let this = &*(p as *const T);
    let handler = &*(raw as *const Handler);
    match catch_unwind(AssertUnwindSafe(|| this.handle(handler).raw)) {
        Ok(result) => result,
        Err(payload) => handler.miss(&ffi::panic_message(payload.as_ref())).raw,
    }
}

fn vtable<T: CacheStrategy>() -> sys::mc_cache_strategy_vtable_t {
    sys::mc_cache_strategy_vtable_t {
        struct_size: std::mem::size_of::<sys::mc_cache_strategy_vtable_t>(),
        flags: 0,
        call_timeout_ms: 0,
        destroy: Some(ffi::destroy::<T>),
        attach: Some(attach::<T>),
        streaming: T::STREAMING.as_raw(),
        handle: Some(handle::<T>),
    }
}

/// Registers `type_name`, selected like a built-in by a cache's or a
/// request's strategy, or a `strategies_json` descriptor whose scalars reach
/// `factory`. Built-in names are refused: the type is persisted on the
/// entries it stores.
pub fn register_cache_strategy<T, F>(type_name: &str, factory: F) -> Result<(), Error>
where
    T: CacheStrategy,
    F: Fn(&str) -> Result<T, ExtError> + Send + Sync + 'static,
{
    ffi::register(sys::mc_register_cache_strategy, type_name, &vtable::<T>(), Box::new(factory))
}

/// Removes a registration; `true` if there was one.
pub fn unregister_cache_strategy(type_name: &str) -> bool {
    ffi::unregister(sys::mc_unregister_cache_strategy, type_name)
}

/// Whether `type_name` is a registered strategy, from any language.
pub fn has_cache_strategy(type_name: &str) -> bool {
    ffi::has_factory(sys::mc_has_cache_strategy_factory, type_name)
}
