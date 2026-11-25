//! Which names implementations are registered under. Custom storage and
//! index adapters, eviction policies, plugins and strategies are written in
//! C++ and registered there; Rust selects them by name in [`Config`](crate::Config).

use crate::{ffi, sys};

/// Whether an eviction policy is registered as `type_name`, built-ins
/// included.
pub fn has_eviction_policy(type_name: &str) -> bool {
    ffi::has_factory(sys::mc_has_eviction_policy_factory, type_name)
}

pub fn has_cache_plugin(type_name: &str) -> bool {
    ffi::has_factory(sys::mc_has_cache_plugin_factory, type_name)
}

pub fn has_cache_strategy(type_name: &str) -> bool {
    ffi::has_factory(sys::mc_has_cache_strategy_factory, type_name)
}
