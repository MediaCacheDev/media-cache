//! Cache plugins: hooks around every get.

use std::ffi::c_void;
use std::marker::PhantomData;
use std::path::Path;

use crate::ffi::{self, instance_handle, Status};
use crate::{sys, Error, ExtError, Host};

/// The request a hook is called for, valid for the hook's call.
pub struct PluginContext<'a> {
    raw: *const sys::mc_plugin_ctx_t,
    _borrow: PhantomData<&'a ()>,
}

impl<'a> PluginContext<'a> {
    pub fn url(&self) -> std::borrow::Cow<'a, str> {
        unsafe { ffi::lossy(sys::mc_plugin_ctx_url(self.raw)) }
    }

    pub fn cache_key(&self) -> std::borrow::Cow<'a, str> {
        unsafe { ffi::lossy(sys::mc_plugin_ctx_cache_key(self.raw)) }
    }

    /// The stored body's size in `cache_will_read` and `cache_will_write`;
    /// `None` in the other hooks.
    pub fn size(&self) -> Option<u64> {
        let size = unsafe { sys::mc_plugin_ctx_size(self.raw) };
        (size >= 0).then_some(size as u64)
    }

    /// Copies the stored body from `offset` into `dst`, through the storage
    /// adapter - so it works when there is no file. The count copied (short
    /// at the end), or `None` when the range is not stored or this hook has
    /// no body.
    pub fn read_range(&self, offset: u64, dst: &mut [u8]) -> Option<usize> {
        let to = offset.checked_add(dst.len() as u64)?;
        let n = unsafe { sys::mc_plugin_ctx_read_range(self.raw, offset as i64, to as i64, dst.as_mut_ptr()) };
        (n >= 0).then_some(n as usize)
    }
}

/// Hooks around every get, run in the order the cache's config lists them.
/// Every hook is optional; the defaults behave as if it were absent.
///
/// A hook that fails does what a throwing C++ hook does:
/// `request_will_start`, `cache_key_will_resolve` and `cache_will_read` fail
/// the get, `cache_will_write` discards the download, and `cache_will_evict`
/// keeps the entry. A failed get is then offered to `handler_did_error`.
pub trait CachePlugin: Send + Sync + 'static {
    /// Runs once, before any hook.
    fn attach(&mut self, _host: Host) {}

    /// Once per get, before the cache or the network is consulted. Fail it
    /// to refuse the request.
    fn request_will_start(&self, _ctx: &PluginContext<'_>) -> Result<(), ExtError> {
        Err(ExtError::Unsupported)
    }

    /// The key to use instead of `key` (the previous plugin's answer), or
    /// `None` to keep it.
    fn cache_key_will_resolve(&self, _ctx: &PluginContext<'_>, _key: &str) -> Result<Option<String>, ExtError> {
        Err(ExtError::Unsupported)
    }

    /// A whole-file hit, before it is returned. `file` is `None` when the
    /// storage adapter keeps no files: read through
    /// [`PluginContext::read_range`] instead.
    fn cache_will_read(&self, _ctx: &PluginContext<'_>, _file: Option<&Path>) -> Result<(), ExtError> {
        Err(ExtError::Unsupported)
    }

    /// A whole-file download, stored but not yet indexed.
    fn cache_will_write(&self, _ctx: &PluginContext<'_>, _file: Option<&Path>) -> Result<(), ExtError> {
        Err(ExtError::Unsupported)
    }

    /// Before `key` is evicted: `false` keeps it, and the pass moves on.
    fn cache_will_evict(&self, _ctx: &PluginContext<'_>, _key: &str) -> Result<bool, ExtError> {
        Err(ExtError::Unsupported)
    }

    /// A get failed with `error`. The key of a stored entry - a placeholder,
    /// an offline page - answers it with that entry, whatever its freshness;
    /// `None` lets the next plugin try.
    fn handler_did_error(&self, _ctx: &PluginContext<'_>, _error: &str) -> Result<Option<String>, ExtError> {
        Err(ExtError::Unsupported)
    }
}

unsafe fn this<'a, T>(p: *mut c_void) -> &'a T {
    &*(p as *const T)
}

fn ctx<'a>(raw: *const sys::mc_plugin_ctx_t) -> PluginContext<'a> {
    PluginContext { raw, _borrow: PhantomData }
}

unsafe extern "C" fn attach<T: CachePlugin>(p: *mut c_void, host: *const sys::mc_ext_host_t) {
    let this = &mut *(p as *mut T);
    ffi::guard((), || this.attach(Host::new(host)));
}

unsafe extern "C" fn request_will_start<T: CachePlugin>(
    p: *mut c_void,
    c: *const sys::mc_plugin_ctx_t,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |_| this::<T>(p).request_will_start(&ctx(c)).map(|()| Status::Ok))
}

unsafe extern "C" fn cache_key_will_resolve<T: CachePlugin>(
    p: *mut c_void,
    c: *const sys::mc_plugin_ctx_t,
    key: sys::mc_str_t,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |out| {
        if let Some(replacement) = this::<T>(p).cache_key_will_resolve(&ctx(c), ffi::text(key)?)? {
            out.set_bytes(replacement.as_bytes());
        }
        Ok(Status::Ok)
    })
}

unsafe extern "C" fn cache_will_read<T: CachePlugin>(
    p: *mut c_void,
    c: *const sys::mc_plugin_ctx_t,
    file: sys::mc_str_t,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |_| this::<T>(p).cache_will_read(&ctx(c), ffi::path(file)).map(|()| Status::Ok))
}

unsafe extern "C" fn cache_will_write<T: CachePlugin>(
    p: *mut c_void,
    c: *const sys::mc_plugin_ctx_t,
    file: sys::mc_str_t,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |_| this::<T>(p).cache_will_write(&ctx(c), ffi::path(file)).map(|()| Status::Ok))
}

unsafe extern "C" fn cache_will_evict<T: CachePlugin>(
    p: *mut c_void,
    c: *const sys::mc_plugin_ctx_t,
    key: sys::mc_str_t,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |out| {
        if !this::<T>(p).cache_will_evict(&ctx(c), ffi::text(key)?)? {
            out.set_int(0);
        }
        Ok(Status::Ok)
    })
}

unsafe extern "C" fn handler_did_error<T: CachePlugin>(
    p: *mut c_void,
    c: *const sys::mc_plugin_ctx_t,
    error: sys::mc_str_t,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |out| match this::<T>(p).handler_did_error(&ctx(c), &ffi::lossy(error))? {
        Some(key) => {
            out.set_bytes(key.as_bytes());
            Ok(Status::Ok)
        }
        None => Ok(Status::NotFound),
    })
}

fn vtable<T: CachePlugin>() -> sys::mc_cache_plugin_vtable_t {
    sys::mc_cache_plugin_vtable_t {
        struct_size: std::mem::size_of::<sys::mc_cache_plugin_vtable_t>(),
        flags: 0,
        call_timeout_ms: 0,
        destroy: Some(ffi::destroy::<T>),
        attach: Some(attach::<T>),
        request_will_start: Some(request_will_start::<T>),
        cache_key_will_resolve: Some(cache_key_will_resolve::<T>),
        cache_will_read: Some(cache_will_read::<T>),
        cache_will_write: Some(cache_will_write::<T>),
        cache_will_evict: Some(cache_will_evict::<T>),
        handler_did_error: Some(handler_did_error::<T>),
    }
}

/// Registers `type_name`, which any language can then build with
/// [`CachePluginInstance::create`] or its own equivalent.
pub fn register_cache_plugin<T, F>(type_name: &str, factory: F) -> Result<(), Error>
where
    T: CachePlugin,
    F: Fn(&str) -> Result<T, ExtError> + Send + Sync + 'static,
{
    ffi::register(sys::mc_register_cache_plugin, type_name, &vtable::<T>(), Box::new(factory))
}

/// Removes a registration; `true` if there was one.
pub fn unregister_cache_plugin(type_name: &str) -> bool {
    ffi::unregister(sys::mc_unregister_cache_plugin, type_name)
}

/// Whether `type_name` is a registered plugin, from any language.
pub fn has_cache_plugin(type_name: &str) -> bool {
    ffi::has_factory(sys::mc_has_cache_plugin_factory, type_name)
}

instance_handle!(
    /// One plugin for one cache, passed to [`Config::plugin`](crate::Config::plugin).
    CachePluginInstance,
    sys::mc_cache_plugin,
    sys::mc_cache_plugin_release
);

impl CachePluginInstance {
    pub fn new<T: CachePlugin>(plugin: T) -> Result<Self, Error> {
        ffi::wrap(sys::mc_cache_plugin_wrap, &vtable::<T>(), plugin).map(CachePluginInstance)
    }

    /// Builds the plugin registered as `type_name`, from any language, from
    /// a JSON object of scalars.
    pub fn create(type_name: &str, config_json: Option<&str>) -> Result<Self, Error> {
        let name = ffi::cstring(type_name)?;
        let config = config_json.map(ffi::cstring).transpose()?;
        let raw = unsafe {
            sys::mc_cache_plugin_create(name.as_ptr(), config.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()))
        };
        if raw.is_null() {
            Err(Error::last_with_factory_error())
        } else {
            Ok(CachePluginInstance(raw))
        }
    }
}
