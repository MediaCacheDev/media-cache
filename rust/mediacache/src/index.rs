//! Index adapters: where a cache keeps its metadata.

use std::ffi::c_void;

use crate::ffi::{self, instance_handle, Call, Status};
use crate::{sys, Error, ExtError, Host};

/// The capability tiers an [`IndexAdapter`] declares. Each one requires its
/// methods.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IndexCaps(u32);

impl IndexCaps {
    pub const NONE: IndexCaps = IndexCaps(0);
    /// `put_chunk`, `remove_chunk`, `remove_chunks` and `iterate_chunks`: one
    /// row per chunk of a composite entry.
    pub const GRANULAR_CHUNKS: IndexCaps = IndexCaps(sys::MC_INDEX_CAP_GRANULAR_CHUNKS);
    /// `eviction_candidates`: ranking in the backend.
    pub const QUERY: IndexCaps = IndexCaps(sys::MC_INDEX_CAP_QUERY);
    /// Native atomic counters, for shared stats.
    pub const ATOMIC: IndexCaps = IndexCaps(sys::MC_INDEX_CAP_ATOMIC);

    pub const fn union(self, other: IndexCaps) -> IndexCaps {
        IndexCaps(self.0 | other.0)
    }

    pub const fn contains(self, other: IndexCaps) -> bool {
        self.0 & other.0 == other.0
    }

    pub const fn bits(self) -> u32 {
        self.0
    }
}

/// How an eviction policy ranks entries, for an adapter with
/// [`IndexCaps::QUERY`].
#[derive(Debug, Clone, Copy)]
pub struct IndexQuery<'a> {
    /// An entry field (`lastAccessedAt`, `accessCount`) or `decayRank`:
    /// `ln(score) + lambda * lastAccessedAt`, ascending, with rows whose
    /// score <= 0 first.
    pub order_by: &'a str,
    pub ascending: bool,
    /// The numbers a derived order needs, such as `{"lambda": ...}`.
    pub params_json: &'a str,
}

/// Filters every eviction query must honour.
#[derive(Debug, Clone, Copy)]
pub struct IndexFilters {
    pub exclude_pinned: bool,
    /// Size eviction keeps expired entries as candidates.
    pub not_expired: bool,
}

/// Where a list of keys goes, first to go first for eviction.
pub struct KeySink<'a> {
    call: &'a Call,
}

impl KeySink<'_> {
    pub fn push(&mut self, key: &str) {
        self.call.push_str(key.as_bytes());
    }
}

/// Where `iterate` sends every `(key, record)` pair.
pub struct RecordSink<'a> {
    call: &'a Call,
}

impl RecordSink<'_> {
    pub fn push(&mut self, key: &str, record: &[u8]) {
        self.call.push_pair(key.as_bytes(), record);
    }
}

/// Where `iterate_chunks` sends every `(parent, chunk_id, record)` triple.
pub struct ChunkSink<'a> {
    call: &'a Call,
}

impl ChunkSink<'_> {
    pub fn push(&mut self, parent: &str, chunk_id: &str, record: &[u8]) {
        self.call.push_triple(parent.as_bytes(), chunk_id.as_bytes(), record);
    }
}

/// Where a cache keeps its metadata. The core owns the in-memory index, the
/// flush cadence and all serialisation; the adapter stores opaque records
/// keyed by cache key and never parses them.
///
/// Called mostly from the cache's flush thread and while it loads. Never
/// call back into the cache from a method.
pub trait IndexAdapter: Send + Sync + 'static {
    /// The tiers implemented beyond the required methods.
    const CAPS: IndexCaps = IndexCaps::NONE;

    /// Runs once, before any other method.
    fn attach(&mut self, _host: Host) {}

    /// The record, `None` when absent.
    fn get_entry(&self, key: &str) -> Result<Option<Vec<u8>>, ExtError>;
    /// Inserts or replaces the record.
    fn put_entry(&self, key: &str, record: &[u8]) -> Result<(), ExtError>;
    /// Removes the record. Absent is not an error.
    fn remove_entry(&self, key: &str) -> Result<(), ExtError>;
    /// Every record.
    fn iterate(&self, sink: &mut RecordSink<'_>) -> Result<(), ExtError>;
    /// The index-wide meta document, `None` when none has been written.
    fn get_meta(&self) -> Result<Option<Vec<u8>>, ExtError>;
    fn put_meta(&self, json: &[u8]) -> Result<(), ExtError>;

    /// "These are all the records": store exactly these, dropping any
    /// others. `Unsupported` makes the core put each and remove the rest.
    fn replace_all(&self, _records: &[(&str, &[u8])]) -> Result<(), ExtError> {
        Err(ExtError::Unsupported)
    }

    /// Another process or cache may write the same store, so anything cached
    /// about its layout can go stale between calls.
    fn set_follows_external_writes(&self, _follows: bool) {}

    /// [`IndexCaps::GRANULAR_CHUNKS`].
    fn put_chunk(&self, _parent: &str, _chunk_id: &str, _record: &[u8]) -> Result<(), ExtError> {
        Err(ExtError::Unsupported)
    }
    fn remove_chunk(&self, _parent: &str, _chunk_id: &str) -> Result<(), ExtError> {
        Err(ExtError::Unsupported)
    }
    fn remove_chunks(&self, _parent: &str) -> Result<(), ExtError> {
        Err(ExtError::Unsupported)
    }
    fn iterate_chunks(&self, _sink: &mut ChunkSink<'_>) -> Result<(), ExtError> {
        Err(ExtError::Unsupported)
    }

    /// [`IndexCaps::QUERY`]: up to `count` keys in eviction order. Pushing
    /// none - for an `order_by` the adapter does not know - makes the core
    /// rank in memory.
    fn eviction_candidates(
        &self,
        _query: &IndexQuery<'_>,
        _count: usize,
        _filters: IndexFilters,
        _sink: &mut KeySink<'_>,
    ) -> Result<(), ExtError> {
        Err(ExtError::Unsupported)
    }
}

unsafe fn this<'a, T>(p: *mut c_void) -> &'a T {
    &*(p as *const T)
}

fn record(c: &Call, value: Option<Vec<u8>>) -> Status {
    match value {
        Some(bytes) => {
            c.set_bytes(&bytes);
            Status::Ok
        }
        None => Status::NotFound,
    }
}

unsafe extern "C" fn attach<T: IndexAdapter>(p: *mut c_void, host: *const sys::mc_ext_host_t) {
    let this = &mut *(p as *mut T);
    ffi::guard((), || this.attach(Host::new(host)));
}

unsafe extern "C" fn get_entry<T: IndexAdapter>(p: *mut c_void, key: sys::mc_str_t, call: *mut sys::mc_call_t) {
    ffi::run(call, |c| Ok(record(c, this::<T>(p).get_entry(ffi::text(key)?)?)))
}

unsafe extern "C" fn put_entry<T: IndexAdapter>(
    p: *mut c_void,
    key: sys::mc_str_t,
    rec: sys::mc_str_t,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |_| this::<T>(p).put_entry(ffi::text(key)?, ffi::bytes(rec)).map(|()| Status::Ok))
}

unsafe extern "C" fn remove_entry<T: IndexAdapter>(p: *mut c_void, key: sys::mc_str_t, call: *mut sys::mc_call_t) {
    ffi::run(call, |_| this::<T>(p).remove_entry(ffi::text(key)?).map(|()| Status::Ok))
}

unsafe extern "C" fn iterate<T: IndexAdapter>(p: *mut c_void, call: *mut sys::mc_call_t) {
    ffi::run(call, |c| this::<T>(p).iterate(&mut RecordSink { call: c }).map(|()| Status::Ok))
}

unsafe extern "C" fn get_meta<T: IndexAdapter>(p: *mut c_void, call: *mut sys::mc_call_t) {
    ffi::run(call, |c| Ok(record(c, this::<T>(p).get_meta()?)))
}

unsafe extern "C" fn put_meta<T: IndexAdapter>(p: *mut c_void, json: sys::mc_str_t, call: *mut sys::mc_call_t) {
    ffi::run(call, |_| this::<T>(p).put_meta(ffi::bytes(json)).map(|()| Status::Ok))
}

unsafe extern "C" fn replace_all<T: IndexAdapter>(
    p: *mut c_void,
    keys: *const sys::mc_str_t,
    records: *const sys::mc_str_t,
    count: usize,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |_| {
        let mut rows = Vec::with_capacity(count);
        for i in 0..count {
            rows.push((ffi::text(*keys.add(i))?, ffi::bytes(*records.add(i))));
        }
        this::<T>(p).replace_all(&rows).map(|()| Status::Ok)
    })
}

unsafe extern "C" fn set_follows_external_writes<T: IndexAdapter>(p: *mut c_void, follows: i32) {
    ffi::guard((), || this::<T>(p).set_follows_external_writes(follows != 0));
}

unsafe extern "C" fn put_chunk<T: IndexAdapter>(
    p: *mut c_void,
    parent: sys::mc_str_t,
    chunk_id: sys::mc_str_t,
    rec: sys::mc_str_t,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |_| {
        this::<T>(p).put_chunk(ffi::text(parent)?, ffi::text(chunk_id)?, ffi::bytes(rec)).map(|()| Status::Ok)
    })
}

unsafe extern "C" fn remove_chunk<T: IndexAdapter>(
    p: *mut c_void,
    parent: sys::mc_str_t,
    chunk_id: sys::mc_str_t,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |_| this::<T>(p).remove_chunk(ffi::text(parent)?, ffi::text(chunk_id)?).map(|()| Status::Ok))
}

unsafe extern "C" fn remove_chunks<T: IndexAdapter>(p: *mut c_void, parent: sys::mc_str_t, call: *mut sys::mc_call_t) {
    ffi::run(call, |_| this::<T>(p).remove_chunks(ffi::text(parent)?).map(|()| Status::Ok))
}

unsafe extern "C" fn iterate_chunks<T: IndexAdapter>(p: *mut c_void, call: *mut sys::mc_call_t) {
    ffi::run(call, |c| this::<T>(p).iterate_chunks(&mut ChunkSink { call: c }).map(|()| Status::Ok))
}

unsafe extern "C" fn eviction_candidates<T: IndexAdapter>(
    p: *mut c_void,
    query: sys::mc_index_query_t,
    count: i32,
    filters: sys::mc_index_filters_t,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |c| {
        let query = IndexQuery {
            order_by: ffi::text(query.order_by)?,
            ascending: query.ascending != 0,
            params_json: ffi::text(query.params_json)?,
        };
        let filters = IndexFilters { exclude_pinned: filters.exclude_pinned != 0, not_expired: filters.not_expired != 0 };
        this::<T>(p)
            .eviction_candidates(&query, count.max(0) as usize, filters, &mut KeySink { call: c })
            .map(|()| Status::Ok)
    })
}

fn vtable<T: IndexAdapter>() -> sys::mc_index_adapter_vtable_t {
    let chunks = T::CAPS.contains(IndexCaps::GRANULAR_CHUNKS);
    let query = T::CAPS.contains(IndexCaps::QUERY);
    sys::mc_index_adapter_vtable_t {
        struct_size: std::mem::size_of::<sys::mc_index_adapter_vtable_t>(),
        flags: 0,
        call_timeout_ms: 0,
        destroy: Some(ffi::destroy::<T>),
        attach: Some(attach::<T>),
        caps: T::CAPS.bits(),
        get_entry: Some(get_entry::<T>),
        put_entry: Some(put_entry::<T>),
        remove_entry: Some(remove_entry::<T>),
        iterate: Some(iterate::<T>),
        get_meta: Some(get_meta::<T>),
        put_meta: Some(put_meta::<T>),
        replace_all: Some(replace_all::<T>),
        set_follows_external_writes: Some(set_follows_external_writes::<T>),
        put_chunk: if chunks { Some(put_chunk::<T>) } else { None },
        remove_chunk: if chunks { Some(remove_chunk::<T>) } else { None },
        remove_chunks: if chunks { Some(remove_chunks::<T>) } else { None },
        iterate_chunks: if chunks { Some(iterate_chunks::<T>) } else { None },
        eviction_candidates: if query { Some(eviction_candidates::<T>) } else { None },
    }
}

/// Registers `type_name`, selected by name (`index_adapter_type`). `factory`
/// builds one instance per cache from the cache's JSON object of scalars,
/// with `basePath` added.
pub fn register_index_adapter<T, F>(type_name: &str, factory: F) -> Result<(), Error>
where
    T: IndexAdapter,
    F: Fn(&str) -> Result<T, ExtError> + Send + Sync + 'static,
{
    ffi::register(sys::mc_register_index_adapter, type_name, &vtable::<T>(), Box::new(factory))
}

/// Removes a registration; `true` if there was one.
pub fn unregister_index_adapter(type_name: &str) -> bool {
    ffi::unregister(sys::mc_unregister_index_adapter, type_name)
}

instance_handle!(
    /// One index adapter for one cache, passed to
    /// [`Config::index_adapter`](crate::Config::index_adapter).
    IndexAdapterInstance,
    sys::mc_index_adapter,
    sys::mc_index_adapter_release
);

impl IndexAdapterInstance {
    pub fn new<T: IndexAdapter>(adapter: T) -> Result<Self, Error> {
        ffi::wrap(sys::mc_index_adapter_wrap, &vtable::<T>(), adapter).map(IndexAdapterInstance)
    }
}

impl<'a> KeySink<'a> {
    pub(crate) fn new(call: &'a Call) -> Self {
        KeySink { call }
    }
}
