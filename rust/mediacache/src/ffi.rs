//! Plumbing shared by the callbacks the core calls: borrowed strings, C
//! strings, the call object the signer reports through, and containing
//! panics.

use std::any::Any;
use std::ffi::{c_char, CStr, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};

use crate::error::ExtError;
use crate::sys;

/// The bytes of a borrowed `mc_str_t`.
///
/// # Safety
/// `s` must point at `s.len` readable bytes for `'a`, or have `len == 0`.
pub(crate) unsafe fn bytes<'a>(s: sys::mc_str_t) -> &'a [u8] {
    if s.ptr.is_null() || s.len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(s.ptr.cast(), s.len)
    }
}

/// A borrowed `mc_str_t` as text. Keys are never munged into something else:
/// one that is not UTF-8 fails the call instead.
///
/// # Safety
/// As for [`bytes`].
pub(crate) unsafe fn text<'a>(s: sys::mc_str_t) -> Result<&'a str, ExtError> {
    std::str::from_utf8(bytes(s)).map_err(|_| ExtError::failed("string is not UTF-8"))
}

/// A borrowed `mc_str_t` as text, replacing anything that is not UTF-8.
///
/// # Safety
/// As for [`bytes`].
pub(crate) unsafe fn lossy<'a>(s: sys::mc_str_t) -> std::borrow::Cow<'a, str> {
    String::from_utf8_lossy(bytes(s))
}

pub(crate) fn view(b: &[u8]) -> sys::mc_str_t {
    sys::mc_str_t { ptr: b.as_ptr().cast(), len: b.len() }
}

/// A C string for a message: an interior NUL would cut it short, so it
/// becomes a space.
pub(crate) fn message(s: &str) -> CString {
    CString::new(s.replace('\0', " ")).expect("NULs were replaced")
}

/// A C string for a name or key, where an interior NUL is a caller error.
pub(crate) fn cstring(s: &str) -> Result<CString, crate::Error> {
    CString::new(s).map_err(|_| crate::Error::new(crate::codes::CONFIG_ERROR, format!("{s:?} contains a NUL")))
}

pub(crate) fn path_cstring(path: &Path) -> Result<CString, crate::Error> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        CString::new(path.as_os_str().as_bytes())
            .map_err(|_| crate::Error::new(crate::codes::CONFIG_ERROR, format!("{path:?} contains a NUL")))
    }
    #[cfg(not(unix))]
    {
        cstring(&path.to_string_lossy())
    }
}

/// An owned copy of a NUL-terminated C string; `None` for NULL.
///
/// # Safety
/// `p` must be NULL or a valid NUL-terminated string.
pub(crate) unsafe fn owned(p: *const c_char) -> Option<String> {
    (!p.is_null()).then(|| CStr::from_ptr(p).to_string_lossy().into_owned())
}

pub(crate) unsafe fn owned_path(p: *const c_char) -> Option<PathBuf> {
    owned(p).filter(|s| !s.is_empty()).map(PathBuf::from)
}

pub(crate) fn panic_message(payload: &(dyn Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        format!("panicked: {s}")
    } else if let Some(s) = payload.downcast_ref::<String>() {
        format!("panicked: {s}")
    } else {
        "panicked".to_owned()
    }
}

/// How a method finished, when it did not fail.
pub(crate) enum Status {
    Ok,
    NotFound,
}

/// The `mc_call_t` a method reports through. Only lives inside [`run`], so
/// it can never be touched after completion.
pub(crate) struct Call(*mut sys::mc_call_t);

impl Call {
    pub(crate) fn set_int(&self, value: i64) {
        unsafe { sys::mc_call_set_int(self.0, value) }
    }

    pub(crate) fn set_bytes(&self, data: &[u8]) {
        unsafe { sys::mc_call_set_bytes(self.0, data.as_ptr().cast(), data.len()) }
    }
}

/// Runs one method body and completes its call exactly once, whatever the
/// body does - including panicking, which must not unwind into the core.
///
/// # Safety
/// `call` must be the live call the core passed to the method.
pub(crate) unsafe fn run(call: *mut sys::mc_call_t, body: impl FnOnce(&Call) -> Result<Status, ExtError>) {
    let handle = Call(call);
    let outcome = catch_unwind(AssertUnwindSafe(|| body(&handle)));
    match outcome {
        Ok(Ok(Status::Ok)) => sys::mc_call_complete(call, sys::MC_CALL_OK as i32),
        Ok(Ok(Status::NotFound)) => sys::mc_call_complete(call, sys::MC_CALL_NOT_FOUND as i32),
        Ok(Err(ExtError::Unsupported)) => sys::mc_call_complete(call, sys::MC_CALL_UNSUPPORTED as i32),
        Ok(Err(ExtError::Failed { code, message: text })) => fail(call, code, &text),
        Err(payload) => fail(call, None, &panic_message(payload.as_ref())),
    }
}

unsafe fn fail(call: *mut sys::mc_call_t, code: Option<&str>, text: &str) {
    let code = code.map(message);
    let text = message(text);
    sys::mc_call_fail(call, code.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()), text.as_ptr());
}

/// Runs a body whose failure has nowhere to go but a default.
pub(crate) fn guard<R>(fallback: R, body: impl FnOnce() -> R) -> R {
    catch_unwind(AssertUnwindSafe(body)).unwrap_or(fallback)
}

pub(crate) unsafe extern "C" fn destroy<T: Send + Sync + 'static>(this: *mut std::ffi::c_void) {
    if this.is_null() {
        return;
    }
    let instance = Box::from_raw(this as *mut T);
    guard((), move || drop(instance));
}

pub(crate) fn has_factory(raw_has: unsafe extern "C" fn(*const c_char) -> i32, type_name: &str) -> bool {
    match cstring(type_name) {
        Ok(name) => unsafe { raw_has(name.as_ptr()) == 1 },
        Err(_) => false,
    }
}

/// Wraps one instance with `mc_*_wrap`. On rejection the instance is still
/// ours, so it is dropped here.
pub(crate) fn wrap<T: Send + Sync + 'static, V, H>(
    raw_wrap: unsafe extern "C" fn(*const V, *mut std::ffi::c_void) -> *mut H,
    vtable: &V,
    instance: T,
) -> Result<*mut H, crate::Error> {
    let this = Box::into_raw(Box::new(instance));
    let handle = unsafe { raw_wrap(vtable, this.cast()) };
    if handle.is_null() {
        let error = crate::Error::last();
        drop(unsafe { Box::from_raw(this) });
        Err(error)
    } else {
        Ok(handle)
    }
}

// ── JSON ─────────────────────────────────────────────────────────────────
// Just enough for the few JSON documents the C API hands back: string
// arrays and string maps.

struct JsonReader<'a> {
    rest: std::str::Chars<'a>,
}

impl JsonReader<'_> {
    fn skip_ws(&mut self) {
        while self.rest.clone().next().is_some_and(char::is_whitespace) {
            self.rest.next();
        }
    }

    fn eat(&mut self, expected: char) -> Option<()> {
        self.skip_ws();
        (self.rest.next()? == expected).then_some(())
    }

    fn peek(&mut self) -> Option<char> {
        self.skip_ws();
        self.rest.clone().next()
    }

    fn string(&mut self) -> Option<String> {
        self.eat('"')?;
        let mut out = String::new();
        loop {
            match self.rest.next()? {
                '"' => return Some(out),
                '\\' => match self.rest.next()? {
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'b' => out.push('\u{8}'),
                    'f' => out.push('\u{c}'),
                    'u' => {
                        let hex: String = (0..4).filter_map(|_| self.rest.next()).collect();
                        let unit = u32::from_str_radix(&hex, 16).ok()?;
                        out.push(char::from_u32(unit).unwrap_or('\u{fffd}'));
                    }
                    other => out.push(other),
                },
                c => out.push(c),
            }
        }
    }
}

/// `["a", "b"]` as strings; `None` for anything else.
pub(crate) fn parse_string_array(json: &str) -> Option<Vec<String>> {
    let mut r = JsonReader { rest: json.chars() };
    r.eat('[')?;
    let mut out = Vec::new();
    if r.peek()? == ']' {
        return Some(out);
    }
    loop {
        out.push(r.string()?);
        match r.peek()? {
            ',' => r.eat(',')?,
            ']' => return Some(out),
            _ => return None,
        }
    }
}

/// `{"k": "v"}` as pairs; `None` for anything else.
pub(crate) fn parse_string_map(json: &str) -> Option<Vec<(String, String)>> {
    let mut r = JsonReader { rest: json.chars() };
    r.eat('{')?;
    let mut out = Vec::new();
    if r.peek()? == '}' {
        return Some(out);
    }
    loop {
        let key = r.string()?;
        r.eat(':')?;
        out.push((key, r.string()?));
        match r.peek()? {
            ',' => r.eat(',')?,
            '}' => return Some(out),
            _ => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn string_arrays_and_maps_read_escapes() {
        assert_eq!(parse_string_array(r#"["a\"b\\c\n", "d"]"#).unwrap(), vec!["a\"b\\c\n", "d"]);
        assert_eq!(parse_string_array("[]").unwrap(), Vec::<String>::new());
        assert_eq!(
            parse_string_map(r#"{"Accept": "*/*", "X": "\u0041"}"#).unwrap(),
            vec![("Accept".to_owned(), "*/*".to_owned()), ("X".to_owned(), "A".to_owned())]
        );
        assert!(parse_string_array("[1]").is_none());
    }
}
