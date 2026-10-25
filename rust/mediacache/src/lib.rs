//! Safe Rust bindings to media-cache.
//!
//! Two halves, both over the C API in `mediacache.h`:
//!
//! - [`Cache`] and [`Config`]: create a cache, get and put through it, read
//!   its entries.
//! - Extensions written in Rust: a [`StorageAdapter`], [`IndexAdapter`],
//!   [`EvictionPolicy`], [`CachePlugin`], [`CacheStrategy`] or
//!   [`HttpTransport`]. Each is either registered under a type name - which
//!   every host language, in the same process, then selects by name - or
//!   wrapped as a one-off instance for one cache.
//!
//! Extension methods run on the cache's own threads, so the traits require
//! `Send + Sync`. They must never call back into the cache that called them.
//! A panic inside one is caught at the boundary and reported as the
//! method's failure.
//!
//! Every method answers before it returns: the C API's deferred completion
//! (`MC_EXT_DEFERS`), for runtimes that cannot answer on a foreign thread,
//! is not needed from Rust and not exposed.
//!
//! ```no_run
//! use mediacache::{Cache, Config};
//!
//! let cache = Cache::new(Config::new("/tmp/media").name("thumbs"))?;
//! let result = cache.get("https://example.com/a.jpg")?;
//! println!("{:?} from cache: {}", result.path, result.from_cache);
//! # Ok::<(), mediacache::Error>(())
//! ```

pub use mediacache_sys as sys;

mod cache;
mod error;
mod eviction;
mod ffi;
mod http;
mod index;
mod log;
mod plugin;
mod storage;
mod strategy;

pub use cache::{
    Body, Cache, Config, Connectivity, Entry, GetOptions, GetResult, Invalidation, Priority, SignedUrl,
    StaleIfError, Stats, SyncResult,
};
pub use error::{codes, Error, ExtError};
pub use eviction::{
    has_eviction_policy, register_eviction_policy, unregister_eviction_policy, EvictionPolicy,
    EvictionPolicyInstance, PolicyAccess, PolicyEntry, QueryDescriptor,
};
pub use http::{Exchange, HttpRequest, HttpTransport, Stopped, Transport};
pub use index::{
    register_index_adapter, unregister_index_adapter, ChunkSink, IndexAdapter, IndexAdapterInstance, IndexCaps,
    IndexFilters, IndexQuery, KeySink, RecordSink,
};
pub use log::{set_log_callback, set_log_level, Field, Host, LogLevel, LogRecord};
pub use plugin::{
    has_cache_plugin, register_cache_plugin, unregister_cache_plugin, CachePlugin, CachePluginInstance,
    PluginContext,
};
pub use storage::{register_storage_adapter, unregister_storage_adapter, StorageAdapter, StorageAdapterInstance};
pub use strategy::{
    has_cache_strategy, register_cache_strategy, unregister_cache_strategy, CacheStrategy, Freshness, Handler,
    Streaming, StrategyResult,
};

/// Fails when the linked library speaks a different extension ABI than the
/// headers these bindings were generated from.
pub fn check_abi() -> Result<(), Error> {
    let linked = unsafe { sys::mc_ext_abi_version() };
    if linked == sys::MC_EXT_ABI_VERSION as i32 {
        Ok(())
    } else {
        Err(Error::new(
            codes::CONFIG_ERROR,
            format!("libmediacache speaks extension ABI {linked}; these bindings expect {}", sys::MC_EXT_ABI_VERSION),
        ))
    }
}
