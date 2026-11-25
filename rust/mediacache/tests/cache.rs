mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{capture, events, FakeTransport, Reply, TempDir};
use mediacache::{Cache, Config, GetOptions, Invalidation, LogLevel, Transport};

#[test]
fn the_linked_library_speaks_the_bindings_abi() {
    mediacache::check_abi().unwrap();
}

#[test]
fn a_put_reads_back() {
    let dir = TempDir::new("put");
    let cache = Cache::new(Config::new(&dir.0)).unwrap();

    let key = cache.put(Some("https://cdn.example.com/a.jpg"), b"hello, rust", &GetOptions::new().tag("avatars")).unwrap();

    assert!(cache.has(&key));
    let mut buf = [0u8; 64];
    let n = cache.read(&key, 0..11, &mut buf).unwrap();
    assert_eq!(&buf[..n], b"hello, rust");

    let entry = cache.entry(&key).unwrap();
    assert_eq!(entry.url, "https://cdn.example.com/a.jpg");
    assert_eq!(entry.cached_bytes, 11);
    assert_eq!(entry.tags, vec!["avatars"]);
    assert_eq!(cache.entries().len(), 1);
}

#[test]
fn a_put_outlives_its_cache() {
    let dir = TempDir::new("reopen");
    let key = {
        let cache = Cache::new(Config::new(&dir.0)).unwrap();
        cache.put(Some("https://cdn.example.com/b.jpg"), b"kept", &GetOptions::new()).unwrap()
    };

    let reopened = Cache::new(Config::new(&dir.0)).unwrap();
    assert!(reopened.has(&key));
    assert_eq!(reopened.stats().entry_count, 1);
}

#[test]
fn a_hard_invalidate_removes_the_entry_and_a_soft_one_keeps_it() {
    let dir = TempDir::new("invalidate");
    let cache = Cache::new(Config::new(&dir.0)).unwrap();
    let soft = cache.put(Some("https://cdn.example.com/soft"), b"s", &GetOptions::new().tag("t")).unwrap();
    let hard = cache.put(Some("https://cdn.example.com/hard"), b"h", &GetOptions::new()).unwrap();

    assert_eq!(cache.invalidate_by_tag("t", Invalidation::Soft).unwrap(), 1);
    cache.invalidate(&hard, Invalidation::Hard);

    assert!(cache.has(&soft));
    assert!(!cache.has(&hard));
}

#[test]
fn an_unknown_adapter_type_fails_create() {
    let dir = TempDir::new("unknown");
    let error = Cache::new(Config::new(&dir.0).storage_adapter_type("not-registered-anywhere", None)).err().unwrap();
    assert_eq!(error.code, mediacache::codes::CONFIG_ERROR, "{error}");
    assert!(error.message.contains("not-registered-anywhere"), "{error}");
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
    let cache = Cache::new(Config::new(&dir.0).name("rusty").log_level(LogLevel::Debug).log(sink)).unwrap();

    let created = events(&records, "lifecycle.created");
    assert!(!created.is_empty(), "{:?}", records.lock().unwrap());
    assert!(created[0].field("cacheId").is_some_and(|id| id.contains("rusty")), "{:?}", created[0]);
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
