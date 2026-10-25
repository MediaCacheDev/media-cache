mod common;

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use common::{capture, events, FakeTransport, Reply, TempDir};
use mediacache::{
    codes, has_cache_plugin, has_cache_strategy, has_eviction_policy, register_cache_plugin,
    register_cache_strategy, register_eviction_policy, unregister_cache_strategy, unregister_eviction_policy,
    Cache, CachePlugin, CachePluginInstance, CacheStrategy, Config, EvictionPolicy, EvictionPolicyInstance,
    ExtError, Freshness, GetOptions, Handler, KeySink, PluginContext, PolicyEntry, QueryDescriptor,
    StrategyResult, Streaming, Transport,
};

// ── Eviction policies ───────────────────────────────────────────────────

/// Evicts the largest entry first, counting how often it was asked.
#[derive(Clone, Default)]
struct LargestFirst {
    passes: Arc<AtomicUsize>,
}

impl EvictionPolicy for LargestFirst {
    fn eviction_candidates(
        &self,
        entries: &[&PolicyEntry<'_>],
        count: usize,
        sink: &mut KeySink<'_>,
    ) -> Result<(), ExtError> {
        self.passes.fetch_add(1, Ordering::Relaxed);
        let mut ranked: Vec<_> = entries.iter().collect();
        ranked.sort_by_key(|e| std::cmp::Reverse(e.cached_bytes()));
        for entry in ranked.into_iter().take(count) {
            sink.push(entry.key());
        }
        Ok(())
    }

    fn query_descriptor(&self) -> Option<QueryDescriptor> {
        Some(QueryDescriptor::new("cachedBytes", false))
    }
}

/// Puts 20, 60 and 30 bytes into a 100-byte cache: the last put goes over,
/// and LRU would take "first" where largest-first takes "biggest".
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
fn a_policy_instance_chooses_what_goes() {
    let dir = TempDir::new("policy");
    let policy = LargestFirst::default();

    let kept = fill(Config::new(&dir.0).eviction_policy(EvictionPolicyInstance::new(policy.clone()).unwrap()));

    assert_eq!(kept, vec![("first", true), ("biggest", false), ("last", true)]);
    assert!(policy.passes.load(Ordering::Relaxed) >= 1);
}

#[test]
fn a_registered_policy_is_selected_by_name_and_visible_to_every_language() {
    let dir = TempDir::new("policy-named");
    register_eviction_policy("rust-largest-first", |_| Ok(LargestFirst::default())).unwrap();
    assert!(has_eviction_policy("rust-largest-first"));

    let kept = fill(Config::new(&dir.0).eviction_policy_type("rust-largest-first", None));
    assert!(!kept[1].1, "{kept:?}");

    assert!(EvictionPolicyInstance::create("rust-largest-first", None).is_ok());
    assert!(unregister_eviction_policy("rust-largest-first"));
    assert!(!has_eviction_policy("rust-largest-first"));
}

#[test]
fn the_built_in_policies_are_names_too() {
    assert!(has_eviction_policy("lru"));
    let dir = TempDir::new("policy-lru");
    let kept = fill(Config::new(&dir.0).eviction_policy(EvictionPolicyInstance::create("lru", None).unwrap()));
    assert!(!kept[0].1, "{kept:?}");
}

/// Counts hits in place of the built-in bookkeeping.
#[derive(Clone, Default)]
struct CountsHits {
    hits: Arc<AtomicUsize>,
}

impl EvictionPolicy for CountsHits {
    const TRACKS_ACCESS: bool = true;

    fn eviction_candidates(&self, _: &[&PolicyEntry<'_>], _: usize, _: &mut KeySink<'_>) -> Result<(), ExtError> {
        Ok(())
    }

    fn on_access(&self, _entry: &PolicyEntry<'_>, access: &mut mediacache::PolicyAccess, now_ms: i64) {
        self.hits.fetch_add(1, Ordering::Relaxed);
        access.access_count += 10;
        access.last_accessed_at = now_ms;
    }
}

#[test]
fn on_access_replaces_the_bookkeeping() {
    let dir = TempDir::new("on-access");
    let policy = CountsHits::default();
    let fake = FakeTransport::default();
    fake.reply("https://cdn.example.com/hit", Reply::Ok(b"hit me".to_vec()));
    let transport = Transport::new(fake).unwrap();
    let cache = Cache::new(
        Config::new(&dir.0).http(&transport).eviction_policy(EvictionPolicyInstance::new(policy.clone()).unwrap()),
    )
    .unwrap();

    cache.get("https://cdn.example.com/hit").unwrap();
    let hit = cache.get("https://cdn.example.com/hit").unwrap();

    assert!(hit.from_cache);
    assert!(policy.hits.load(Ordering::Relaxed) >= 1);
}

// ── Plugins ─────────────────────────────────────────────────────────────

/// Refuses one host, strips a query parameter from keys, and answers
/// failures with a placeholder.
struct Gatekeeper {
    placeholder: String,
    reads: Arc<AtomicUsize>,
}

impl CachePlugin for Gatekeeper {
    fn request_will_start(&self, ctx: &PluginContext<'_>) -> Result<(), ExtError> {
        if ctx.url().contains("blocked.example.com") {
            return Err(ExtError::with_code(codes::PLUGIN_ERROR, "blocked host"));
        }
        Ok(())
    }

    fn cache_key_will_resolve(&self, _ctx: &PluginContext<'_>, key: &str) -> Result<Option<String>, ExtError> {
        Ok(key.split_once("?token=").map(|(base, _)| base.to_owned()))
    }

    fn cache_will_read(&self, ctx: &PluginContext<'_>, _file: Option<&Path>) -> Result<(), ExtError> {
        let mut head = [0u8; 4];
        if ctx.read_range(0, &mut head).is_some() {
            self.reads.fetch_add(1, Ordering::Relaxed);
        }
        Ok(())
    }

    fn handler_did_error(&self, _ctx: &PluginContext<'_>, error: &str) -> Result<Option<String>, ExtError> {
        // Every failed get is offered here, this plugin's own refusals too.
        Ok((!error.contains("blocked host")).then(|| self.placeholder.clone()))
    }
}

#[test]
fn plugin_hooks_refuse_rekey_inspect_and_fall_back() {
    let dir = TempDir::new("plugin");
    let fake = FakeTransport::default();
    fake.reply("https://cdn.example.com/a.jpg?token=1", Reply::Ok(b"aaaa".to_vec()));
    fake.reply("https://cdn.example.com/broken.jpg", Reply::Broken);
    let transport = Transport::new(fake.clone()).unwrap();
    let reads = Arc::new(AtomicUsize::new(0));
    let plugin = Gatekeeper { placeholder: "placeholder".into(), reads: reads.clone() };
    let cache = Cache::new(
        Config::new(&dir.0)
            .http(&transport)
            .retry_config_json(r#"{"transport":{"enabled":false}}"#)
            .plugin(CachePluginInstance::new(plugin).unwrap()),
    )
    .unwrap();
    cache.put(None, b"fallback bytes", &GetOptions::new().cache_key("placeholder")).unwrap();

    let refused = cache.get("https://blocked.example.com/x.jpg").unwrap_err();
    let fetched = cache.get("https://cdn.example.com/a.jpg?token=1").unwrap();
    let again = cache.get("https://cdn.example.com/a.jpg?token=1").unwrap();
    let fallback = cache.get("https://cdn.example.com/broken.jpg").unwrap();

    assert!(refused.message.contains("blocked host"), "{refused}");
    assert_eq!(fetched.cache_key, "https://cdn.example.com/a.jpg");
    assert!(again.from_cache);
    assert!(reads.load(Ordering::Relaxed) >= 1, "cache_will_read could read the stored bytes");
    assert!(fallback.from_fallback);
    assert_eq!(fallback.cache_key, "placeholder");
}

/// Implements nothing: every hook behaves as if absent.
struct Inert;
impl CachePlugin for Inert {}

#[test]
fn a_plugin_with_no_hooks_changes_nothing() {
    let dir = TempDir::new("plugin-inert");
    register_cache_plugin("rust-inert", |_| Ok(Inert)).unwrap();
    assert!(has_cache_plugin("rust-inert"));
    let cache =
        Cache::new(Config::new(&dir.0).plugin(CachePluginInstance::create("rust-inert", None).unwrap())).unwrap();

    let key = cache.put(Some("https://cdn.example.com/i"), b"i", &GetOptions::new()).unwrap();

    assert_eq!(key, "https://cdn.example.com/i");
    assert!(cache.has(&key));
}

// ── Strategies ──────────────────────────────────────────────────────────

/// Serves any cached copy, however stale; otherwise fetches.
struct StaleFirst {
    handled: Arc<AtomicUsize>,
}

impl CacheStrategy for StaleFirst {
    const STREAMING: Streaming = Streaming::CacheFirst;

    fn handle<'h>(&self, handler: &'h Handler) -> StrategyResult<'h> {
        self.handled.fetch_add(1, Ordering::Relaxed);
        if handler.freshness() != Freshness::Missing {
            if let Some(hit) = handler.cache_match(true, true) {
                return hit;
            }
        }
        let fetched = handler.fetch_and_cache_put(None);
        if fetched.is_ok() {
            return fetched;
        }
        handler.serve_stale().unwrap_or(fetched)
    }
}

#[test]
fn a_rust_strategy_is_selected_by_type_and_serves_its_cached_copy() {
    let dir = TempDir::new("strategy");
    let handled = Arc::new(AtomicUsize::new(0));
    {
        let handled = handled.clone();
        register_cache_strategy("rust-stale-first", move |_| Ok(StaleFirst { handled: handled.clone() })).unwrap();
    }
    assert!(has_cache_strategy("rust-stale-first"));
    let fake = FakeTransport::default();
    let url = "https://cdn.example.com/s.jpg";
    fake.reply(url, Reply::Ok(b"first".to_vec()));
    let transport = Transport::new(fake.clone()).unwrap();
    let cache = Cache::new(Config::new(&dir.0).http(&transport)).unwrap();

    let first = cache.get_with(url, &GetOptions::new().strategy("rust-stale-first")).unwrap();
    assert_eq!(cache.entry(&first.cache_key).unwrap().strategy.as_deref(), Some("rust-stale-first"));
    cache.invalidate(&first.cache_key, mediacache::Invalidation::Soft);
    fake.reply(url, Reply::Broken);
    // No strategy named: the entry's stored type decides.
    let second = cache.get(url).unwrap();

    assert!(!first.from_cache);
    assert!(second.from_cache, "the stale copy is served without asking the network");
    assert_eq!(fake.request_count(url), 1);
    assert_eq!(handled.load(Ordering::Relaxed), 2);
    drop(cache);
    assert!(unregister_cache_strategy("rust-stale-first"));
}

/// Panics, to show a panic in `handle` becomes a miss.
struct Panics;

impl CacheStrategy for Panics {
    fn handle<'h>(&self, _handler: &'h Handler) -> StrategyResult<'h> {
        panic!("strategy exploded")
    }
}

#[test]
fn a_panicking_strategy_fails_the_get_with_a_miss() {
    let dir = TempDir::new("strategy-panic");
    register_cache_strategy("rust-panics", |_| Ok(Panics)).unwrap();
    let cache = Cache::new(Config::new(&dir.0)).unwrap();

    let error = cache.get_with("https://cdn.example.com/p", &GetOptions::new().strategy("rust-panics")).unwrap_err();

    assert!(error.message.contains("strategy exploded"), "{error}");
    unregister_cache_strategy("rust-panics");
}

#[test]
fn built_in_strategy_names_cannot_be_registered() {
    let (records, sink) = capture();
    mediacache::set_log_callback(Some(Box::new(sink)));

    let error = register_cache_strategy("cache-first", |_| Ok(Panics)).unwrap_err();

    mediacache::set_log_callback(None);
    assert!(error.message.contains("cache-first"), "{error}");
    let rejected = events(&records, "extension.registration_rejected");
    assert!(rejected.iter().any(|r| r.field("reason") == Some("builtin-type")), "{rejected:?}");
}

#[test]
fn a_strategy_reads_the_entry_it_is_deciding_about() {
    struct Inspects;
    impl CacheStrategy for Inspects {
        fn handle<'h>(&self, handler: &'h Handler) -> StrategyResult<'h> {
            match handler.entry() {
                Some(entry) if entry.tags().any(|t| t == "keep") => {
                    handler.cache_match(true, true).unwrap_or_else(|| handler.miss("tagged but not servable"))
                }
                _ => handler.miss("only tagged entries"),
            }
        }
    }
    let dir = TempDir::new("strategy-entry");
    register_cache_strategy("rust-inspects", |_| Ok(Inspects)).unwrap();
    let cache = Cache::new(Config::new(&dir.0)).unwrap();
    cache.put(Some("https://cdn.example.com/kept"), b"k", &GetOptions::new().tag("keep")).unwrap();
    cache.put(Some("https://cdn.example.com/other"), b"o", &GetOptions::new()).unwrap();

    let opts = GetOptions::new().strategy("rust-inspects");
    assert!(cache.get_with("https://cdn.example.com/kept", &opts).unwrap().from_cache);
    let miss = cache.get_with("https://cdn.example.com/other", &opts).unwrap_err();
    assert!(miss.message.contains("only tagged entries"), "{miss}");
    unregister_cache_strategy("rust-inspects");
}
