#![allow(dead_code)]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use mediacache::{Exchange, Field, HttpRequest, HttpTransport, LogLevel};

/// A directory removed on drop.
pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(label: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "mediacache-rs-{label}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// What the fake origin answers for a URL.
#[derive(Clone)]
pub enum Reply {
    Ok(Vec<u8>),
    Status(u16),
    Broken,
}

/// Answers from a script, on a thread of its own as a real client would,
/// and counts the requests it saw.
#[derive(Clone, Default)]
pub struct FakeTransport {
    pub replies: Arc<Mutex<HashMap<String, Reply>>>,
    pub requests: Arc<Mutex<Vec<HttpRequest>>>,
}

impl FakeTransport {
    pub fn reply(&self, url: &str, reply: Reply) {
        self.replies.lock().unwrap().insert(url.to_owned(), reply);
    }

    pub fn request_count(&self, url: &str) -> usize {
        self.requests.lock().unwrap().iter().filter(|r| r.url == url).count()
    }
}

impl HttpTransport for FakeTransport {
    fn start(&self, request: HttpRequest, mut exchange: Exchange) {
        let reply = self.replies.lock().unwrap().get(&request.url).cloned().unwrap_or(Reply::Status(404));
        self.requests.lock().unwrap().push(request);
        std::thread::spawn(move || match reply {
            Reply::Ok(body) => {
                let length = body.len().to_string();
                exchange.headers(
                    200,
                    &[("Content-Length", &length), ("Content-Type", "image/jpeg"), ("Cache-Control", "max-age=3600")],
                );
                for chunk in body.chunks(7) {
                    if exchange.body(chunk).is_err() {
                        return exchange.fail("stopped");
                    }
                }
                exchange.finish();
            }
            Reply::Status(status) => {
                exchange.headers(status, &[("Content-Length", "0")]);
                exchange.finish();
            }
            Reply::Broken => exchange.fail("connection reset"),
        });
    }
}

/// One captured log record.
#[derive(Debug, Clone)]
pub struct Captured {
    pub level: LogLevel,
    pub event: String,
    pub fields: Vec<(String, String)>,
}

impl Captured {
    pub fn field(&self, key: &str) -> Option<&str> {
        self.fields.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }
}

/// A log sink that keeps every record, for asserting on later.
pub fn capture() -> (Arc<Mutex<Vec<Captured>>>, impl Fn(&mediacache::LogRecord<'_>) + Send + Sync + 'static) {
    let records = Arc::new(Mutex::new(Vec::new()));
    let sink = records.clone();
    (records, move |record: &mediacache::LogRecord<'_>| {
        let fields = record
            .fields()
            .map(|(k, v)| {
                let v = match v {
                    Field::Str(s) => s.to_owned(),
                    Field::I64(i) => i.to_string(),
                    Field::F64(d) => d.to_string(),
                    Field::Bool(b) => b.to_string(),
                };
                (k.to_owned(), v)
            })
            .collect();
        sink.lock().unwrap().push(Captured { level: record.level(), event: record.event().to_owned(), fields });
    })
}

pub fn events(records: &Mutex<Vec<Captured>>, event: &str) -> Vec<Captured> {
    records.lock().unwrap().iter().filter(|r| r.event == event).cloned().collect()
}
