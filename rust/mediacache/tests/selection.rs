mod common;

use common::TempDir;
use mediacache::{codes, has_cache_plugin, has_eviction_policy, Cache, Config, GetOptions};

/// Puts 20, 60 and 30 bytes into a 100-byte cache: the last put goes over,
/// and LRU takes the oldest.
fn fill(config: Config) -> Vec<(&'static str, bool)> {
    let cache = Cache::new(config.max_size_bytes(100)).unwrap();
    let keys: Vec<_> = [("first", 20), ("biggest", 60), ("last", 30)]
        .into_iter()
        .map(|(name, size)| {
            let key =
                cache.put(Some(&format!("https://cdn.example.com/{name}")), &vec![7u8; size], &GetOptions::new()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(5));
            (name, key)
        })
        .collect();
    keys.into_iter().map(|(name, key)| (name, cache.has(&key))).collect()
}

#[test]
fn a_built_in_policy_is_selected_by_name() {
    assert!(has_eviction_policy("lru"));
    let dir = TempDir::new("policy-lru");
    let kept = fill(Config::new(&dir.0).eviction_policy_type("lru", None));
    assert_eq!(kept, vec![("first", false), ("biggest", true), ("last", true)]);
}

#[test]
fn a_plugin_name_nothing_is_registered_under_fails_the_cache() {
    assert!(!has_cache_plugin("no-such-plugin"));
    let dir = TempDir::new("plugin-unknown");
    let error = Cache::new(Config::new(&dir.0).plugin("no-such-plugin", None)).err().expect("an unknown plugin fails");
    assert_eq!(error.code, codes::CONFIG_ERROR, "{error}");
    assert!(error.message.contains("no-such-plugin"), "{error}");
}
