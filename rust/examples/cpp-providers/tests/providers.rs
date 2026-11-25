use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use mediacache::{codes, has_cache_plugin, Cache, Config, Exchange, HttpRequest, HttpTransport, Transport};

/// Answers every request with a small body.
struct Origin;

impl HttpTransport for Origin {
    fn start(&self, _request: HttpRequest, mut exchange: Exchange) {
        exchange.headers(200, &[("Content-Length", "5"), ("Cache-Control", "max-age=3600")]);
        let _ = exchange.body(b"hello");
        exchange.finish();
    }
}

fn temp_dir(label: &str) -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!(
        "mediacache-cpp-{label}-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn a_cpp_plugin_registered_by_the_app_is_selected_by_name() {
    mediacache_cpp_providers_example::register();
    assert!(has_cache_plugin("example-refuse-host"));

    let dir = temp_dir("plugin");
    let transport = Transport::new(Origin).unwrap();
    let cache = Cache::new(
        Config::new(&dir)
            .http(&transport)
            .plugin("example-refuse-host", Some(r#"{"host":"ads.example.com"}"#.into())),
    )
    .unwrap();

    assert_eq!(cache.get("https://cdn.example.com/a.txt").unwrap().size_bytes, 5);
    let refused = cache.get("https://ads.example.com/b.txt").unwrap_err();
    assert_eq!(refused.code, codes::PLUGIN_ERROR, "{refused}");
    assert!(refused.message.contains("ads.example.com is refused"), "{refused}");

    drop(cache);
    let _ = std::fs::remove_dir_all(&dir);
}
