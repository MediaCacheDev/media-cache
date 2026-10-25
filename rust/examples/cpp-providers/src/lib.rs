//! A Rust app's own C++ extensions: `native/providers.cpp` is compiled by
//! `build.rs` against the core `mediacache-sys` links, registers a plugin
//! under a name, and Rust selects it by that name.
//!
//! ```no_run
//! use mediacache::{Cache, Config};
//!
//! mediacache_cpp_providers_example::register();
//! let cache = Cache::new(
//!     Config::new("/tmp/media").plugin("example-refuse-host", Some(r#"{"host":"ads.example.com"}"#.into())),
//! )?;
//! # Ok::<(), mediacache::Error>(())
//! ```

extern "C" {
    fn example_register_providers();
}

/// Registers this crate's C++ extensions. Call it before creating a cache
/// that names them; calling it again replaces them.
pub fn register() {
    // SAFETY: takes no arguments and only touches the core's registries,
    // which are thread-safe.
    unsafe { example_register_providers() }
}
