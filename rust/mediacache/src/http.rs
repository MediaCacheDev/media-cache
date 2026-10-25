//! HTTP transports: the client a cache fetches with.

use std::ffi::c_void;
use std::sync::Arc;
use std::time::Duration;

use crate::ffi;
use crate::{sys, Error, Host};

/// One request, copied out of the core so it can move to another thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpRequest {
    pub url: String,
    /// `GET`, `HEAD`, ...
    pub method: String,
    pub headers: Vec<(String, String)>,
    /// TCP + TLS handshake; `None` for the transport's default.
    pub connect_timeout: Option<Duration>,
    /// No bytes received for this long; `None` for the transport's default.
    pub stall_timeout: Option<Duration>,
}

/// The body sink said stop: the request was cancelled or abandoned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stopped;

/// One request's response channel: headers once, body chunks in order, then
/// exactly one completion. May be used from any thread. Dropping it without
/// completing ends the exchange with an error.
pub struct Exchange {
    raw: *mut sys::mc_http_exchange_t,
    completed: bool,
}

// SAFETY: the exchange functions may be called from any thread, and the
// exchange is used by one owner at a time.
unsafe impl Send for Exchange {}

impl Exchange {
    /// The response status and headers, once, before any body.
    pub fn headers(&mut self, status: u16, headers: &[(&str, &str)]) {
        let raw: Vec<sys::mc_header_t> = headers
            .iter()
            .map(|(name, value)| sys::mc_header_t { name: ffi::view(name.as_bytes()), value: ffi::view(value.as_bytes()) })
            .collect();
        unsafe { sys::mc_http_headers(self.raw, status as i32, raw.as_ptr(), raw.len()) }
    }

    /// The next bytes of body. `Err(Stopped)` means complete now - any error
    /// will do - and send nothing more.
    pub fn body(&mut self, data: &[u8]) -> Result<(), Stopped> {
        match unsafe { sys::mc_http_body(self.raw, data.as_ptr(), data.len()) } {
            0 => Ok(()),
            _ => Err(Stopped),
        }
    }

    /// The response arrived whole, whatever its status.
    pub fn finish(mut self) {
        self.complete(None);
    }

    /// The transfer failed; the core retries it as a transport error.
    pub fn fail(mut self, error: &str) {
        self.complete(Some(error));
    }

    fn complete(&mut self, error: Option<&str>) {
        if self.completed {
            return;
        }
        self.completed = true;
        let error = error.map(ffi::message);
        unsafe { sys::mc_http_complete(self.raw, error.as_ref().map_or(std::ptr::null(), |e| e.as_ptr())) }
    }
}

impl Drop for Exchange {
    fn drop(&mut self) {
        self.complete(Some("the transport dropped the exchange without completing it"));
    }
}

/// The client a cache fetches with. `start` may finish the exchange later,
/// from any thread, but must not wait on a cache call to do it.
pub trait HttpTransport: Send + Sync + 'static {
    /// Whether [`cancel`](Self::cancel) is implemented. Without it,
    /// cancellation reaches a request only through [`Exchange::body`].
    const CANCELS: bool = false;

    /// Runs once, when the transport is created.
    fn attach(&mut self, _host: Host) {}

    /// Begins the request.
    fn start(&self, request: HttpRequest, exchange: Exchange);

    /// Stops every request in flight for `url`: complete them with an error.
    fn cancel(&self, _url: &str) {}
}

unsafe extern "C" fn attach<T: HttpTransport>(p: *mut c_void, host: *const sys::mc_ext_host_t) {
    let this = &mut *(p as *mut T);
    ffi::guard((), || this.attach(Host::new(host)));
}

fn timeout(ms: i64) -> Option<Duration> {
    (ms > 0).then(|| Duration::from_millis(ms as u64))
}

unsafe extern "C" fn start<T: HttpTransport>(
    p: *mut c_void,
    request: *const sys::mc_http_request_t,
    raw: *mut sys::mc_http_exchange_t,
) {
    let exchange = Exchange { raw, completed: false };
    let request = &*request;
    let headers: &[sys::mc_header_t] = if request.headers.is_null() || request.header_count == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(request.headers, request.header_count)
    };
    let owned = HttpRequest {
        url: ffi::lossy(request.url).into_owned(),
        method: ffi::lossy(request.method).into_owned(),
        headers: headers.iter().map(|h| (ffi::lossy(h.name).into_owned(), ffi::lossy(h.value).into_owned())).collect(),
        connect_timeout: timeout(request.connect_timeout_ms),
        stall_timeout: timeout(request.stall_timeout_ms),
    };
    // A panic drops the exchange on the way out, which completes it.
    ffi::guard((), move || (*(p as *const T)).start(owned, exchange));
}

unsafe extern "C" fn cancel<T: HttpTransport>(p: *mut c_void, url: sys::mc_str_t) {
    let url = ffi::lossy(url);
    ffi::guard((), || (*(p as *const T)).cancel(&url));
}

fn vtable<T: HttpTransport>() -> sys::mc_http_transport_vtable_t {
    sys::mc_http_transport_vtable_t {
        struct_size: std::mem::size_of::<sys::mc_http_transport_vtable_t>(),
        flags: 0,
        call_timeout_ms: 0,
        destroy: Some(ffi::destroy::<T>),
        attach: Some(attach::<T>),
        start: Some(start::<T>),
        cancel: if T::CANCELS { Some(cancel::<T>) } else { None },
    }
}

struct TransportHandle(sys::mc_http_transport_t);

// SAFETY: a transport handle is a shared, thread-safe reference.
unsafe impl Send for TransportHandle {}
unsafe impl Sync for TransportHandle {}

impl Drop for TransportHandle {
    fn drop(&mut self) {
        unsafe { sys::mc_http_transport_release(self.0) }
    }
}

/// A transport for [`Config::http`](crate::Config::http). Shared: every
/// cache created with it keeps its own reference, so one transport - one
/// connection pool - can serve many caches.
#[derive(Clone)]
pub struct Transport(Arc<TransportHandle>);

impl Transport {
    pub fn new<T: HttpTransport>(transport: T) -> Result<Self, Error> {
        ffi::wrap(sys::mc_http_transport_wrap, &vtable::<T>(), transport).map(|raw| Transport(Arc::new(TransportHandle(raw))))
    }

    /// The bundled libcurl transport.
    #[cfg(feature = "curl")]
    pub fn curl() -> Result<Self, Error> {
        let raw = unsafe { sys::mc_http_transport_curl() };
        if raw.is_null() {
            Err(Error::last())
        } else {
            Ok(Transport(Arc::new(TransportHandle(raw))))
        }
    }

    pub fn as_raw(&self) -> sys::mc_http_transport_t {
        self.0 .0
    }
}

impl std::fmt::Debug for Transport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("Transport").field(&self.0 .0).finish()
    }
}