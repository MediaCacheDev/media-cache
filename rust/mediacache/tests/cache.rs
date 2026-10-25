mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{capture, events, FakeTransport, MemoryIndex, MemoryStorage, Reply, TempDir};
use mediacache::{
    codes, register_storage_adapter, unregister_storage_adapter, Cache, Config, ExtError, Field, GetOptions,
    IndexAdapterInstance, Invalidation, LogLevel, StorageAdapter, StorageAdapterInstance, Transport,
};

fn in_memory(dir: &TempDir, storage: &MemoryStorage, index: &MemoryIndex) -> Config {
    Config::new(&dir.0)
        .storage_adapter(StorageAdapterInstance::new(storage.clone()).unwrap())
        .index_adapter(IndexAdapterInstance::new(index.clone()).unwrap())
}

#[test]
fn the_linked_library_speaks_the_bindings_abi() {
    mediacache::check_abi().unwrap();
}

#[test]
fn a_put_lands_in_the_rust_adapters_and_reads_back() {
    let dir = TempDir::new("put");
    let (storage, index) = (MemoryStorage::default(), MemoryIndex::default());
    let cache = Cache::new(in_memory(&dir, &storage, &index)).unwrap();

    let key = cache.put(Some("https://cdn.example.com/a.jpg"), b"hello, adapters", &GetOptions::new().tag("avatars")).unwrap();

    assert!(cache.has(&key));
    assert_eq!(storage.blobs.lock().unwrap().get(&key).map(Vec::as_slice), Some(&b"hello, adapters"[..]));
    let mut buf = [0u8; 64];
    let n = cache.read(&key, 0..15, &mut buf).unwrap();
    assert_eq!(&buf[..n], b"hello, adapters");

    let entry = cache.entry(&key).unwrap();
    assert_eq!(entry.url, "https://cdn.example.com/a.jpg");
    assert_eq!(entry.cached_bytes, 15);
    assert_eq!(entry.tags, vec!["avatars"]);
    assert_eq!(cache.entries().len(), 1);

    cache.flush_index();
    assert!(index.records.lock().unwrap().contains_key(&key), "the flush writes through the index adapter");
}

#[test]
fn an_index_adapter_outlives_its_cache() {
    let dir = TempDir::new("reopen");
    let (storage, index) = (MemoryStorage::default(), MemoryIndex::default());
    let key = {
        let cache = Cache::new(in_memory(&dir, &storage, &index)).unwrap();
        cache.put(Some("https://cdn.example.com/b.jpg"), b"kept", &GetOptions::new()).unwrap()
    };

    let reopened = Cache::new(in_memory(&dir, &storage, &index)).unwrap();
    assert!(reopened.has(&key));
    assert_eq!(reopened.stats().entry_count, 1);
}

#[test]
fn a_hard_invalidate_removes_the_bytes_and_a_soft_one_keeps_them() {
    let dir = TempDir::new("invalidate");
    let (storage, index) = (MemoryStorage::default(), MemoryIndex::default());
    let cache = Cache::new(in_memory(&dir, &storage, &index)).unwrap();
    let soft = cache.put(Some("https://cdn.example.com/soft"), b"s", &GetOptions::new().tag("t")).unwrap();
    let hard = cache.put(Some("https://cdn.example.com/hard"), b"h", &GetOptions::new()).unwrap();

    assert_eq!(cache.invalidate_by_tag("t", Invalidation::Soft).unwrap(), 1);
    cache.invalidate(&hard, Invalidation::Hard);

    assert!(cache.has(&soft));
    assert!(!cache.has(&hard));
    assert!(!storage.blobs.lock().unwrap().contains_key(&hard));
}

/// Takes the base path from the config JSON the core hands the factory.
struct RootedStorage {
    inner: MemoryStorage,
}

impl StorageAdapter for RootedStorage {
    fn write_at(&self, key: &str, offset: u64, data: &[u8]) -> Result<(), ExtError> {
        self.inner.write_at(key, offset, data)
    }
    fn read_at(&self, key: &str, offset: u64, dst: &mut [u8]) -> Result<Option<usize>, ExtError> {
        self.inner.read_at(key, offset, dst)
    }
    fn remove(&self, key: &str) -> Result<(), ExtError> {
        self.inner.remove(key)
    }
}

#[test]
fn a_registered_adapter_is_selected_by_name_with_its_config() {
    let dir = TempDir::new("named");
    let shared = MemoryStorage::default();
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    {
        let (shared, seen) = (shared.clone(), seen.clone());
        register_storage_adapter("rust-memory", move |config| {
            seen.lock().unwrap().push(config.to_owned());
            Ok(RootedStorage { inner: shared.clone() })
        })
        .unwrap();
    }

    let cache = Cache::new(Config::new(&dir.0).storage_adapter_type("rust-memory", Some(r#"{"bucket":"x"}"#.into())))
        .unwrap();
    let key = cache.put(Some("https://cdn.example.com/c"), b"named", &GetOptions::new()).unwrap();

    assert!(shared.blobs.lock().unwrap().contains_key(&key));
    let config = seen.lock().unwrap()[0].clone();
    assert!(config.contains(r#""bucket":"x""#), "{config}");
    assert!(config.contains("basePath"), "{config}");
    drop(cache);
    assert!(unregister_storage_adapter("rust-memory"));
    assert!(!unregister_storage_adapter("rust-memory"));
}

#[test]
fn a_failing_factory_fails_create_and_says_why() {
    let dir = TempDir::new("factory");
    register_storage_adapter::<RootedStorage, _>("rust-refuses", |_| Err(ExtError::failed("no bucket configured"))).unwrap();

    let error = Cache::new(Config::new(&dir.0).storage_adapter_type("rust-refuses", None)).err().unwrap();

    assert_eq!(error.code, codes::EXTENSION_FAILED);
    assert!(error.message.contains("no bucket configured"), "{error}");
    unregister_storage_adapter("rust-refuses");
}

#[test]
fn an_unknown_adapter_type_fails_create() {
    let dir = TempDir::new("unknown");
    let error = Cache::new(Config::new(&dir.0).storage_adapter_type("not-registered-anywhere", None)).err().unwrap();
    assert!(error.message.contains("not-registered-anywhere"), "{error}");
}

/// Panics on every write, to show a panic stops at the boundary.
struct Panicky;

impl StorageAdapter for Panicky {
    fn write_at(&self, _: &str, _: u64, _: &[u8]) -> Result<(), ExtError> {
        panic!("disk on fire")
    }
    fn read_at(&self, _: &str, _: u64, _: &mut [u8]) -> Result<Option<usize>, ExtError> {
        Ok(None)
    }
    fn remove(&self, _: &str) -> Result<(), ExtError> {
        Ok(())
    }
}

#[test]
fn a_panicking_adapter_fails_the_put_instead_of_aborting() {
    let dir = TempDir::new("panic");
    let cache = Cache::new(Config::new(&dir.0).storage_adapter(StorageAdapterInstance::new(Panicky).unwrap())).unwrap();

    let error = cache.put(Some("https://cdn.example.com/p"), b"x", &GetOptions::new()).unwrap_err();

    assert_eq!(error.code, codes::EXTENSION_FAILED);
    assert!(error.message.contains("panicked: disk on fire"), "{error}");
    assert!(cache.put(Some("https://cdn.example.com/q"), b"y", &GetOptions::new()).is_err(), "still usable");
}

#[test]
fn a_rust_transport_fetches_and_the_second_get_is_a_hit() {
    let dir = TempDir::new("fetch");
    let fake = FakeTransport::default();
    let url = "https://cdn.example.com/photo.jpg";
    fake.reply(url, Reply::Ok(b"0123456789abcdefghij".to_vec()));
    let transport = Transport::new(fake.clone()).unwrap();
    let cache = Cache::new(Config::new(&dir.0).http(&transport)).unwrap();

    let first = cache.get(url).unwrap();
    let second = cache.get(url).unwrap();

    assert!(!first.from_cache);
    assert!(second.from_cache);
    assert_eq!(std::fs::read(first.path.unwrap()).unwrap(), b"0123456789abcdefghij");
    assert_eq!(fake.request_count(url), 1);
    assert_eq!(fake.requests.lock().unwrap()[0].method, "GET");
}

#[cfg(feature = "curl")]
#[test]
fn the_bundled_curl_transport_can_back_a_cache() {
    let dir = TempDir::new("curl");
    let transport = Transport::curl().unwrap();
    assert!(Cache::new(Config::new(&dir.0).http(&transport)).is_ok());
}

#[test]
fn one_transport_serves_several_caches() {
    let fake = FakeTransport::default();
    fake.reply("https://cdn.example.com/shared", Reply::Ok(b"shared".to_vec()));
    let transport = Transport::new(fake.clone()).unwrap();
    let (a, b) = (TempDir::new("shared-a"), TempDir::new("shared-b"));
    let first = Cache::new(Config::new(&a.0).http(&transport)).unwrap();
    let second = Cache::new(Config::new(&b.0).http(&transport)).unwrap();
    drop(transport);

    assert!(first.get("https://cdn.example.com/shared").is_ok());
    assert!(second.get("https://cdn.example.com/shared").is_ok());
    assert_eq!(fake.request_count("https://cdn.example.com/shared"), 2);
}

#[test]
fn an_http_error_is_a_typed_failure() {
    let dir = TempDir::new("http-error");
    let fake = FakeTransport::default();
    fake.reply("https://cdn.example.com/gone", Reply::Status(404));
    let transport = Transport::new(fake).unwrap();
    let cache = Cache::new(Config::new(&dir.0).http(&transport)).unwrap();

    let error = cache.get("https://cdn.example.com/gone").unwrap_err();

    assert!(error.message.contains("404"), "{error}");
}

#[test]
fn network_only_bytes_come_back_in_memory() {
    let dir = TempDir::new("network-only");
    let fake = FakeTransport::default();
    fake.reply("https://cdn.example.com/live", Reply::Ok(b"not stored".to_vec()));
    let transport = Transport::new(fake).unwrap();
    let cache = Cache::new(Config::new(&dir.0).http(&transport)).unwrap();

    let result = cache.get_with("https://cdn.example.com/live", &GetOptions::new().strategy("network-only")).unwrap();

    assert!(result.path.is_none());
    assert_eq!(result.body.as_deref(), Some(&b"not stored"[..]));
    assert!(!cache.has(&result.cache_key));
}

#[test]
fn a_signer_rewrites_the_fetch_url() {
    let dir = TempDir::new("sign");
    let fake = FakeTransport::default();
    fake.reply("https://cdn.example.com/private?sig=abc", Reply::Ok(b"secret".to_vec()));
    let transport = Transport::new(fake.clone()).unwrap();
    let cache = Cache::new(Config::new(&dir.0).http(&transport).sign_url(|key| {
        Ok(Some(mediacache::SignedUrl { url: format!("{key}?sig=abc"), expires_at_ms: None }))
    }))
    .unwrap();

    let result = cache.get("https://cdn.example.com/private").unwrap();

    assert_eq!(result.cache_key, "https://cdn.example.com/private");
    assert_eq!(fake.request_count("https://cdn.example.com/private?sig=abc"), 1);
}

#[test]
fn records_reach_the_cache_sink_with_its_name() {
    let dir = TempDir::new("log");
    let (records, sink) = capture();
    let storage = MemoryStorage::default();
    let cache = Cache::new(
        Config::new(&dir.0)
            .name("rusty")
            .log_level(LogLevel::Debug)
            .log(sink)
            .storage_adapter(StorageAdapterInstance::new(storage.clone()).unwrap()),
    )
    .unwrap();

    let host = storage.host.lock().unwrap().expect("attach ran");
    host.log(LogLevel::Info, "rust_memory.hello", &[("answer", Field::I64(42)), ("who", Field::Str("adapter"))]);

    let hello = events(&records, "rust_memory.hello");
    assert_eq!(hello.len(), 1, "{:?}", records.lock().unwrap());
    assert_eq!(hello[0].field("answer"), Some("42"));
    assert!(hello[0].field("cacheId").is_some_and(|id| id.contains("rusty")), "{:?}", hello[0]);
    assert!(!events(&records, "lifecycle.created").is_empty());
    drop(cache);
}

#[test]
fn a_cache_is_shared_across_threads() {
    let dir = TempDir::new("threads");
    let fake = FakeTransport::default();
    for i in 0..8 {
        fake.reply(&format!("https://cdn.example.com/{i}"), Reply::Ok(vec![i as u8; 100]));
    }
    let transport = Transport::new(fake).unwrap();
    let cache = Arc::new(Cache::new(Config::new(&dir.0).http(&transport).ttl(Duration::from_secs(60))).unwrap());

    let workers: Vec<_> = (0..8)
        .map(|i| {
            let cache = cache.clone();
            std::thread::spawn(move || cache.get(&format!("https://cdn.example.com/{i}")).unwrap().size_bytes)
        })
        .collect();

    for worker in workers {
        assert_eq!(worker.join().unwrap(), 100);
    }
    assert_eq!(cache.entry_count(), 8);
}
