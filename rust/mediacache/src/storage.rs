//! Storage adapters: where a cache keeps its bytes.

use std::ffi::c_void;
use std::path::{Path, PathBuf};

use crate::ffi::{self, instance_handle, Status};
use crate::{sys, Error, ExtError, Host};

/// Where a cache keeps its bytes. The core keeps every piece of range logic
/// and hands the adapter physical keys - `<cacheKey>`, or `<cacheKey>#seg<N>`
/// for segmented video - to store as random-access blobs.
///
/// Every method runs with the cache's store lock held, on core threads:
/// keep them quick, and never call back into the cache.
pub trait StorageAdapter: Send + Sync + 'static {
    /// Whether [`file_path`](Self::file_path) is implemented, which lets
    /// results carry a file the core can mmap.
    const FILE_PATHS: bool = false;
    /// Whether [`install_file`](Self::install_file) is implemented.
    const INSTALL_FILE: bool = false;

    /// Runs once, before any other method.
    fn attach(&mut self, _host: Host) {}

    /// Writes `data` at `offset`, growing the object as needed.
    fn write_at(&self, key: &str, offset: u64, data: &[u8]) -> Result<(), ExtError>;

    /// Reads up to `dst.len()` bytes at `offset`: the count read, or `None`
    /// for no such object or offset. [`ExtError::Unsupported`] is for a
    /// backend whose bytes cannot be read back.
    fn read_at(&self, key: &str, offset: u64, dst: &mut [u8]) -> Result<Option<usize>, ExtError>;

    /// Removes the object. Absent is not an error.
    fn remove(&self, key: &str) -> Result<(), ExtError>;

    /// The object's size, `None` when absent.
    fn size(&self, _key: &str) -> Result<Option<u64>, ExtError> {
        Err(ExtError::Unsupported)
    }

    /// The bytes held across every object.
    fn total_bytes(&self) -> Result<u64, ExtError> {
        Err(ExtError::Unsupported)
    }

    /// A file holding exactly the object's bytes, or `None` when this object
    /// has none. Only called when [`FILE_PATHS`](Self::FILE_PATHS) is set.
    fn file_path(&self, _key: &str) -> Result<Option<PathBuf>, ExtError> {
        Err(ExtError::Unsupported)
    }

    /// Adopts the file at `src` as the object, moving it when `move_file`:
    /// its size. Only called when [`INSTALL_FILE`](Self::INSTALL_FILE) is
    /// set; `Unsupported` makes the core write the bytes through
    /// [`write_at`](Self::write_at) instead.
    fn install_file(&self, _key: &str, _src: &Path, _move_file: bool) -> Result<u64, ExtError> {
        Err(ExtError::Unsupported)
    }
}

unsafe fn this<'a, T>(p: *mut c_void) -> &'a T {
    &*(p as *const T)
}

unsafe extern "C" fn attach<T: StorageAdapter>(p: *mut c_void, host: *const sys::mc_ext_host_t) {
    let this = &mut *(p as *mut T);
    ffi::guard((), || this.attach(Host::new(host)));
}

unsafe extern "C" fn write_at<T: StorageAdapter>(
    p: *mut c_void,
    key: sys::mc_str_t,
    offset: i64,
    data: *const u8,
    len: usize,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |_| {
        let data = if len == 0 { &[][..] } else { std::slice::from_raw_parts(data, len) };
        this::<T>(p).write_at(ffi::text(key)?, offset as u64, data).map(|()| Status::Ok)
    })
}

unsafe extern "C" fn read_at<T: StorageAdapter>(
    p: *mut c_void,
    key: sys::mc_str_t,
    offset: i64,
    dst: *mut u8,
    len: usize,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |c| {
        let dst = if len == 0 { &mut [][..] } else { std::slice::from_raw_parts_mut(dst, len) };
        match this::<T>(p).read_at(ffi::text(key)?, offset as u64, dst)? {
            Some(n) => {
                c.set_int(n.min(len) as i64);
                Ok(Status::Ok)
            }
            None => Ok(Status::NotFound),
        }
    })
}

unsafe extern "C" fn remove<T: StorageAdapter>(p: *mut c_void, key: sys::mc_str_t, call: *mut sys::mc_call_t) {
    ffi::run(call, |_| this::<T>(p).remove(ffi::text(key)?).map(|()| Status::Ok))
}

unsafe extern "C" fn size<T: StorageAdapter>(p: *mut c_void, key: sys::mc_str_t, call: *mut sys::mc_call_t) {
    ffi::run(call, |c| match this::<T>(p).size(ffi::text(key)?)? {
        Some(n) => {
            c.set_int(n as i64);
            Ok(Status::Ok)
        }
        None => Ok(Status::NotFound),
    })
}

unsafe extern "C" fn total_bytes<T: StorageAdapter>(p: *mut c_void, call: *mut sys::mc_call_t) {
    ffi::run(call, |c| {
        c.set_int(this::<T>(p).total_bytes()? as i64);
        Ok(Status::Ok)
    })
}

unsafe extern "C" fn file_path<T: StorageAdapter>(p: *mut c_void, key: sys::mc_str_t, call: *mut sys::mc_call_t) {
    ffi::run(call, |c| match this::<T>(p).file_path(ffi::text(key)?)? {
        Some(path) => {
            c.set_bytes(&ffi::path_bytes(&path));
            Ok(Status::Ok)
        }
        None => Ok(Status::NotFound),
    })
}

unsafe extern "C" fn install_file<T: StorageAdapter>(
    p: *mut c_void,
    key: sys::mc_str_t,
    src: sys::mc_str_t,
    move_file: i32,
    call: *mut sys::mc_call_t,
) {
    ffi::run(call, |c| {
        let src = ffi::path(src).ok_or_else(|| ExtError::failed("empty source path"))?;
        c.set_int(this::<T>(p).install_file(ffi::text(key)?, src, move_file != 0)? as i64);
        Ok(Status::Ok)
    })
}

fn vtable<T: StorageAdapter>() -> sys::mc_storage_adapter_vtable_t {
    sys::mc_storage_adapter_vtable_t {
        struct_size: std::mem::size_of::<sys::mc_storage_adapter_vtable_t>(),
        flags: 0,
        call_timeout_ms: 0,
        destroy: Some(ffi::destroy::<T>),
        attach: Some(attach::<T>),
        write_at: Some(write_at::<T>),
        read_at: Some(read_at::<T>),
        remove: Some(remove::<T>),
        size: Some(size::<T>),
        total_bytes: Some(total_bytes::<T>),
        file_path: if T::FILE_PATHS { Some(file_path::<T>) } else { None },
        install_file: if T::INSTALL_FILE { Some(install_file::<T>) } else { None },
    }
}

/// Registers `type_name`, which any host language then selects by name
/// (`storage_adapter_type`). `factory` builds one instance per cache from the
/// cache's JSON object of scalars, with `basePath` added. Registering a name
/// again replaces it; replacing `"filesystem"` overrides the built-in.
pub fn register_storage_adapter<T, F>(type_name: &str, factory: F) -> Result<(), Error>
where
    T: StorageAdapter,
    F: Fn(&str) -> Result<T, ExtError> + Send + Sync + 'static,
{
    ffi::register(sys::mc_register_storage_adapter, type_name, &vtable::<T>(), Box::new(factory))
}

/// Removes a registration; `true` if there was one. Caches already created
/// keep theirs.
pub fn unregister_storage_adapter(type_name: &str) -> bool {
    ffi::unregister(sys::mc_unregister_storage_adapter, type_name)
}

instance_handle!(
    /// One storage adapter for one cache, passed to
    /// [`Config::storage_adapter`](crate::Config::storage_adapter).
    StorageAdapterInstance,
    sys::mc_storage_adapter,
    sys::mc_storage_adapter_release
);

impl StorageAdapterInstance {
    pub fn new<T: StorageAdapter>(adapter: T) -> Result<Self, Error> {
        ffi::wrap(sys::mc_storage_adapter_wrap, &vtable::<T>(), adapter).map(StorageAdapterInstance)
    }
}
