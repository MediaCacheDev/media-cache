#![allow(dead_code)]

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use mediacache::{
    Exchange, ExtError, Field, Host, HttpRequest, HttpTransport, IndexAdapter, LogLevel, RecordSink, StorageAdapter,
};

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

/// Blobs in a map, shared with the test through an `Arc`.
#[derive(Clone, Default)]
pub struct MemoryStorage {
    pub blobs: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    pub host: Arc<Mutex<Option<Host>>>,
}

impl StorageAdapter for MemoryStorage {
    fn attach(&mut self, host: Host) {
        *self.host.lock().unwrap() = Some(host);
    }

    fn write_at(&self, key: &str, offset: u64, data: &[u8]) -> Result<(), ExtError> {
        let mut blobs = self.blobs.lock().unwrap();
        let blob = blobs.entry(key.to_owned()).or_default();
        let end = offset as usize + data.len();
        if blob.len() < end {
            blob.resize(end, 0);
        }
        blob[offset as usize..end].copy_from_slice(data);
        Ok(())
    }

    fn read_at(&self, key: &str, offset: u64, dst: &mut [u8]) -> Result<Option<usize>, ExtError> {
        let blobs = self.blobs.lock().unwrap();
        let Some(blob) = blobs.get(key) else { return Ok(None) };
        let offset = offset as usize;
        if offset > blob.len() {
            return Ok(None);
        }
        let n = dst.len().min(blob.len() - offset);
        dst[..n].copy_from_slice(&blob[offset..offset + n]);
        Ok(Some(n))
    }

    fn remove(&self, key: &str) -> Result<(), ExtError> {
        self.blobs.lock().unwrap().remove(key);
        Ok(())
    }

    fn size(&self, key: &str) -> Result<Option<u64>, ExtError> {
        Ok(self.blobs.lock().unwrap().get(key).map(|b| b.len() as u64))
    }

    fn total_bytes(&self) -> Result<u64, ExtError> {
        Ok(self.blobs.lock().unwrap().values().map(|b| b.len() as u64).sum())
    }
}

/// Records in a map, shared with the test through an `Arc`.
#[derive(Clone, Default)]
pub struct MemoryIndex {
    pub records: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
    pub meta: Arc<Mutex<Option<Vec<u8>>>>,
}

impl IndexAdapter for MemoryIndex {
    fn get_entry(&self, key: &str) -> Result<Option<Vec<u8>>, ExtError> {
        Ok(self.records.lock().unwrap().get(key).cloned())
    }

    fn put_entry(&self, key: &str, record: &[u8]) -> Result<(), ExtError> {
        self.records.lock().unwrap().insert(key.to_owned(), record.to_vec());
        Ok(())
    }

    fn remove_entry(&self, key: &str) -> Result<(), ExtError> {
        self.records.lock().unwrap().remove(key);
        Ok(())
    }

    fn iterate(&self, sink: &mut RecordSink<'_>) -> Result<(), ExtError> {
        for (key, record) in self.records.lock().unwrap().iter() {
            sink.push(key, record);
        }
        Ok(())
    }

    fn get_meta(&self) -> Result<Option<Vec<u8>>, ExtError> {
        Ok(self.meta.lock().unwrap().clone())
    }

    fn put_meta(&self, json: &[u8]) -> Result<(), ExtError> {
        *self.meta.lock().unwrap() = Some(json.to_vec());
        Ok(())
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
