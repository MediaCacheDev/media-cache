//! Eviction policies: which entries go first when a cache is over budget.

use std::ffi::c_void;
use std::marker::PhantomData;

use crate::ffi::{self, instance_handle, Status};
use crate::index::KeySink;
use crate::{sys, Error, ExtError, Host};

/// What a policy sees of an entry, borrowed for the method call.
#[repr(transparent)]
pub struct PolicyEntry<'a> {
    raw: sys::mc_policy_entry_t,
    _borrow: PhantomData<&'a ()>,
}

impl<'a> PolicyEntry<'a> {
    pub(crate) fn from_raw(raw: sys::mc_policy_entry_t) -> Self {
        PolicyEntry { raw, _borrow: PhantomData }
    }

    fn text(&self, s: sys::mc_str_t) -> &'a str {
        // SAFETY: strings are valid for the call that lent the entry.
        unsafe { ffi::text(s).unwrap_or("") }
    }

    /// The cache key; for a chunk of a chunk-evicted video, a key the core
    /// made up for it.
    pub fn key(&self) -> &'a str {
        self.text(self.raw.key)
    }

    /// Empty for a chunk.
    pub fn url(&self) -> &'a str {
        self.text(self.raw.url)
    }

    /// The video a chunk belongs to; `None` for a whole entry.
    pub fn parent_key(&self) -> Option<&'a str> {
        Some(self.text(self.raw.parent_key)).filter(|s| !s.is_empty())
    }

    pub fn tags(&self) -> impl Iterator<Item = &'a str> + '_ {
        let tags: &'a [sys::mc_str_t] = if self.raw.tags.is_null() || self.raw.tag_count == 0 {
            &[]
        } else {
            // SAFETY: tag_count strings, valid for the call.
            unsafe { std::slice::from_raw_parts(self.raw.tags, self.raw.tag_count) }
        };
        tags.iter().map(|t| self.text(*t))
    }

    /// `None` while unknown.
    pub fn total_size(&self) -> Option<u64> {
        (self.raw.total_size >= 0).then_some(self.raw.total_size as u64)
    }

    pub fn cached_bytes(&self) -> u64 {
        self.raw.cached_bytes.max(0) as u64
    }

    /// Epoch ms.
    pub fn created_at(&self) -> i64 {
        self.raw.created_at
    }

    /// Epoch ms.
    pub fn last_accessed_at(&self) -> i64 {
        self.raw.last_accessed_at
    }

    /// Epoch ms; `None` for no expiry.
    pub fn expires_at(&self) -> Option<i64> {
        (self.raw.expires_at != 0).then_some(self.raw.expires_at)
    }

    pub fn access_count(&self) -> i64 {
        self.raw.access_count
    }

    /// The decay score the bookkeeping maintains.
    pub fn score(&self) -> f64 {
        self.raw.score
    }

    pub fn pinned(&self) -> bool {
        self.raw.pinned != 0
    }

    pub fn complete(&self) -> bool {
        self.raw.complete != 0
    }

    pub fn stale(&self) -> bool {
        self.raw.stale != 0
    }
}

impl std::fmt::Debug for PolicyEntry<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PolicyEntry")
            .field("key", &self.key())
            .field("total_size", &self.total_size())
            .field("last_accessed_at", &self.last_accessed_at())
            .field("access_count", &self.access_count())
            .field("score", &self.score())
            .finish_non_exhaustive()
    }
}

/// The bookkeeping [`EvictionPolicy::on_access`] may change, set to the
/// entry's current values.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PolicyAccess {
    pub score: f64,
    pub access_count: i64,
    pub last_accessed_at: i64,
}

/// A ranking as one sort key, so an index adapter with
/// [`IndexCaps::QUERY`](crate::IndexCaps::QUERY) can rank in its backend.
#[derive(Debug, Clone, PartialEq)]
pub struct QueryDescriptor {
    pub order_by: String,
    pub ascending: bool,
    pub params: Vec<(String, f64)>,
}

impl QueryDescriptor {
    pub fn new(order_by: impl Into<String>, ascending: bool) -> Self {
        QueryDescriptor { order_by: order_by.into(), ascending, params: Vec::new() }
    }

    pub fn param(mut self, name: impl Into<String>, value: f64) -> Self {
        self.params.push((name.into(), value));
        self
    }

    fn to_json(&self) -> String {
        let mut out = String::from("{\"orderBy\":");
        ffi::json_string(&mut out, &self.order_by);
        out.push_str(if self.ascending { ",\"ascending\":true" } else { ",\"ascending\":false" });
        out.push_str(",\"params\":{");
        for (i, (name, value)) in self.params.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            ffi::json_string(&mut out, name);
            out.push(':');
            out.push_str(&if value.is_finite() { format!("{value}") } else { "0".to_owned() });
        }
        out.push_str("}}");
        out
    }
}

/// Which entries go first when a cache is over budget. The core keeps the
/// budget, the pass, pins, in-flight downloads and plugin vetoes; the policy
/// ranks the candidates it is shown.
pub trait EvictionPolicy: Send + Sync + 'static {
    /// Whether [`on_access`](Self::on_access) replaces the built-in
    /// bookkeeping (score decays and gains 1, access count + 1, last access
    /// = now).
    const TRACKS_ACCESS: bool = false;

    /// Runs once, before any other method.
    fn attach(&mut self, _host: Host) {}

    /// Up to `count` keys in eviction order, first to go first. Pushing none
    /// ends the pass with nothing evicted.
    fn eviction_candidates(
        &self,
        entries: &[&PolicyEntry<'_>],
        count: usize,
        sink: &mut KeySink<'_>,
    ) -> Result<(), ExtError>;

    /// Runs on every cache hit, with the index locked: keep it quick. Only
    /// called when [`TRACKS_ACCESS`](Self::TRACKS_ACCESS) is set.
    fn on_access(&self, _entry: &PolicyEntry<'_>, _access: &mut PolicyAccess, _now_ms: i64) {}

    /// The ranking as one sort key; `None` when it cannot be put that way.
    fn query_descriptor(&self) -> Option<QueryDescriptor> {
        None
    }
}

unsafe fn this<'a, T>(p: *mut c_void) -> &'a T {
    &*(p as *const T)
}

unsafe extern "C" fn attach<T: EvictionPolicy>(p: *mut c_void, host: *const sys::mc_ext_host_t) {
    let this = &mut *(p as *mut T);
    ffi::guard((), || this.attach(Host::new(host)));
}

unsafe extern "C" fn eviction_candidates<T: EvictionPolicy>(
    p: *mut c_void,
    entries: *const *const sys::mc_policy_entry_t,
    entry_count: usize,
    count: i32,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |c| {
        let entries: &[&PolicyEntry<'_>] = if entries.is_null() || entry_count == 0 {
            &[]
        } else {
            // SAFETY: entry_count non-null pointers, and PolicyEntry is a
            // transparent wrapper, so the array reads as references to it.
            std::slice::from_raw_parts(entries.cast(), entry_count)
        };
        this::<T>(p).eviction_candidates(entries, count.max(0) as usize, &mut KeySink::new(c)).map(|()| Status::Ok)
    })
}

unsafe extern "C" fn on_access<T: EvictionPolicy>(
    p: *mut c_void,
    entry: *const sys::mc_policy_entry_t,
    access: *mut sys::mc_policy_access_t,
    now_ms: i64,
) {
    let entry = &*(entry as *const PolicyEntry<'_>);
    let raw = &mut *access;
    let mut values = PolicyAccess { score: raw.score, access_count: raw.access_count, last_accessed_at: raw.last_accessed_at };
    let changed = ffi::guard(false, || {
        this::<T>(p).on_access(entry, &mut values, now_ms);
        true
    });
    if changed {
        raw.score = values.score;
        raw.access_count = values.access_count;
        raw.last_accessed_at = values.last_accessed_at;
    }
}

unsafe extern "C" fn query_descriptor<T: EvictionPolicy>(p: *mut c_void, call: *mut sys::mc_call_t) {
    ffi::run(call, |c| match this::<T>(p).query_descriptor() {
        Some(descriptor) => {
            c.set_bytes(descriptor.to_json().as_bytes());
            Ok(Status::Ok)
        }
        None => Ok(Status::NotFound),
    })
}

fn vtable<T: EvictionPolicy>() -> sys::mc_eviction_policy_vtable_t {
    sys::mc_eviction_policy_vtable_t {
        struct_size: std::mem::size_of::<sys::mc_eviction_policy_vtable_t>(),
        flags: 0,
        call_timeout_ms: 0,
        destroy: Some(ffi::destroy::<T>),
        attach: Some(attach::<T>),
        eviction_candidates: Some(eviction_candidates::<T>),
        on_access: if T::TRACKS_ACCESS { Some(on_access::<T>) } else { None },
        query_descriptor: Some(query_descriptor::<T>),
    }
}

/// Registers `type_name`, selected by name like the built-in `"lru"`,
/// `"lfu"` and `"decay"`. Registering over a built-in replaces it.
pub fn register_eviction_policy<T, F>(type_name: &str, factory: F) -> Result<(), Error>
where
    T: EvictionPolicy,
    F: Fn(&str) -> Result<T, ExtError> + Send + Sync + 'static,
{
    ffi::register(sys::mc_register_eviction_policy, type_name, &vtable::<T>(), Box::new(factory))
}

/// Removes a registration; `true` if there was one. Removing an override of
/// a built-in brings the built-in back.
pub fn unregister_eviction_policy(type_name: &str) -> bool {
    ffi::unregister(sys::mc_unregister_eviction_policy, type_name)
}

/// Whether `type_name` is a built-in or registered policy, from any language.
pub fn has_eviction_policy(type_name: &str) -> bool {
    ffi::has_factory(sys::mc_has_eviction_policy_factory, type_name)
}

instance_handle!(
    /// One policy for one cache, passed to
    /// [`Config::eviction_policy`](crate::Config::eviction_policy).
    EvictionPolicyInstance,
    sys::mc_eviction_policy,
    sys::mc_eviction_policy_release
);

impl EvictionPolicyInstance {
    pub fn new<T: EvictionPolicy>(policy: T) -> Result<Self, Error> {
        ffi::wrap(sys::mc_eviction_policy_wrap, &vtable::<T>(), policy).map(EvictionPolicyInstance)
    }

    /// Builds the policy registered as `type_name` - a built-in, or a
    /// registration from any language - from a JSON object of scalars.
    pub fn create(type_name: &str, config_json: Option<&str>) -> Result<Self, Error> {
        let name = ffi::cstring(type_name)?;
        let config = config_json.map(ffi::cstring).transpose()?;
        let raw = unsafe {
            sys::mc_eviction_policy_create(name.as_ptr(), config.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()))
        };
        if raw.is_null() {
            Err(Error::last_with_factory_error())
        } else {
            Ok(EvictionPolicyInstance(raw))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_query_descriptor_is_the_json_the_c_api_documents() {
        let json = QueryDescriptor::new("decayRank", true).param("lambda", 0.5).to_json();
        assert_eq!(json, r#"{"orderBy":"decayRank","ascending":true,"params":{"lambda":0.5}}"#);
    }
}
