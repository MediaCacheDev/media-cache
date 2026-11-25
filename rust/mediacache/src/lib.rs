//! Safe Rust bindings to media-cache, over the C API in `mediacache.h`.
//!
//! - [`Cache`] and [`Config`]: create a cache, get and put through it, read
//!   its entries.
//! - Custom storage and index adapters, eviction policies, plugins and
//!   strategies are written in C++ and registered there; [`Config`] selects
//!   them by name, and [`has_eviction_policy`] and friends check what is
//!   registered. `rust/examples/cpp-providers` builds and registers its own.
//! - Platform services written in Rust: an [`HttpTransport`], a URL signer
//!   ([`Config::sign_url`]), a free-space probe and a log sink. They run on
//!   the cache's own threads, so they require `Send + Sync`, and must never
//!   call back into the cache. A panic inside one is caught at the boundary.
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
mod ffi;
mod http;
mod log;
mod registry;

pub use cache::{
    Body, Cache, Config, Connectivity, Entry, GetOptions, GetResult, Invalidation, Priority, SignedUrl,
    StaleIfError, Stats, SyncResult,
};
pub use error::{codes, Error, ExtError};
pub use http::{Exchange, HttpRequest, HttpTransport, Stopped, Transport};
pub use log::{set_log_callback, set_log_level, Field, Host, LogLevel, LogRecord};
pub use registry::{has_cache_plugin, has_cache_strategy, has_eviction_policy};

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
