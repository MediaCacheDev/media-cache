#include "cache_plugin_example.h"

#include <stdlib.h>
#include <string.h>

typedef struct {
    char* blocked_host;
    char* key_prefix;
    char* magic;
    char* keep_prefix;
    char* fallback_key;
} gatekeeper_t;

static char* copy_string(const char* s) {
    char* out;
    size_t len;
    if (s == NULL) return NULL;
    len = strlen(s);
    out = (char*)malloc(len + 1);
    if (out != NULL) memcpy(out, s, len + 1);
    return out;
}

static void gatekeeper_free(void* self) {
    gatekeeper_t* g = (gatekeeper_t*)self;
    if (g == NULL) return;
    free(g->blocked_host);
    free(g->key_prefix);
    free(g->magic);
    free(g->keep_prefix);
    free(g->fallback_key);
    free(g);
}

void* mc_gatekeeper_example_new(const mc_gatekeeper_example_settings_t* settings) {
    gatekeeper_t* g = (gatekeeper_t*)calloc(1, sizeof *g);
    if (g == NULL) return NULL;
    if (settings != NULL) {
        g->blocked_host = copy_string(settings->blocked_host);
        g->key_prefix = copy_string(settings->key_prefix);
        g->magic = copy_string(settings->magic);
        g->keep_prefix = copy_string(settings->keep_prefix);
        g->fallback_key = copy_string(settings->fallback_key);
    }
    return g;
}

/* mc_str_t is not NUL-terminated, so compare by length. */
static int starts_with(mc_str_t s, const char* prefix) {
    size_t n = strlen(prefix);
    return s.len >= n && memcmp(s.ptr, prefix, n) == 0;
}

static int contains(mc_str_t s, const char* needle) {
    size_t n = strlen(needle);
    size_t i;
    if (n == 0) return 1;
    for (i = 0; i + n <= s.len; ++i) {
        if (memcmp(s.ptr + i, needle, n) == 0) return 1;
    }
    return 0;
}

static void request_will_start(void* self, const mc_plugin_ctx_t* ctx, mc_call_t* call) {
    const gatekeeper_t* g = (const gatekeeper_t*)self;
    if (g->blocked_host != NULL && contains(mc_plugin_ctx_url(ctx), g->blocked_host)) {
        mc_call_fail(call, NULL, "c-gatekeeper: host is blocked");
        return;
    }
    mc_call_complete(call, MC_CALL_OK);
}

static void cache_key_will_resolve(void* self, const mc_plugin_ctx_t* ctx, mc_str_t key,
                                   mc_call_t* call) {
    const gatekeeper_t* g = (const gatekeeper_t*)self;
    size_t prefix_len;
    char* resolved;
    (void)ctx;
    if (g->key_prefix == NULL || starts_with(key, g->key_prefix)) {
        mc_call_complete(call, MC_CALL_OK);  /* no bytes set: keep the key */
        return;
    }
    prefix_len = strlen(g->key_prefix);
    resolved = (char*)malloc(prefix_len + key.len);
    if (resolved == NULL) {
        mc_call_fail(call, NULL, "out of memory");
        return;
    }
    memcpy(resolved, g->key_prefix, prefix_len);
    memcpy(resolved + prefix_len, key.ptr, key.len);
    mc_call_set_bytes(call, resolved, prefix_len + key.len);  /* copied */
    free(resolved);
    mc_call_complete(call, MC_CALL_OK);
}

/* The body check for both directions, through the storage adapter. */
static void check_magic(const gatekeeper_t* g, const mc_plugin_ctx_t* ctx, mc_call_t* call) {
    size_t n;
    uint8_t* head;
    int64_t got;
    if (g->magic == NULL) {
        mc_call_complete(call, MC_CALL_OK);
        return;
    }
    n = strlen(g->magic);
    head = (uint8_t*)malloc(n > 0 ? n : 1);
    if (head == NULL) {
        mc_call_fail(call, NULL, "out of memory");
        return;
    }
    got = mc_plugin_ctx_read_range(ctx, 0, (int64_t)n, head);
    if (got != (int64_t)n || memcmp(head, g->magic, n) != 0) {
        free(head);
        mc_call_fail(call, NULL, "c-gatekeeper: body does not start with the magic prefix");
        return;
    }
    free(head);
    mc_call_complete(call, MC_CALL_OK);
}

static void cache_will_read(void* self, const mc_plugin_ctx_t* ctx, mc_str_t file_path,
                            mc_call_t* call) {
    (void)file_path;
    check_magic((const gatekeeper_t*)self, ctx, call);
}

static void cache_will_write(void* self, const mc_plugin_ctx_t* ctx, mc_str_t file_path,
                             mc_call_t* call) {
    (void)file_path;
    check_magic((const gatekeeper_t*)self, ctx, call);
}

static void cache_will_evict(void* self, const mc_plugin_ctx_t* ctx, mc_str_t key, mc_call_t* call) {
    const gatekeeper_t* g = (const gatekeeper_t*)self;
    (void)ctx;
    mc_call_set_int(call, g->keep_prefix != NULL && starts_with(key, g->keep_prefix) ? 0 : 1);
    mc_call_complete(call, MC_CALL_OK);
}

static void handler_did_error(void* self, const mc_plugin_ctx_t* ctx, mc_str_t error,
                              mc_call_t* call) {
    const gatekeeper_t* g = (const gatekeeper_t*)self;
    (void)ctx;
    (void)error;
    if (g->fallback_key == NULL) {
        mc_call_complete(call, MC_CALL_NOT_FOUND);  /* let the next plugin try */
        return;
    }
    mc_call_set_bytes(call, g->fallback_key, strlen(g->fallback_key));
    mc_call_complete(call, MC_CALL_OK);
}

static const mc_cache_plugin_vtable_t kVtable = {
    sizeof(mc_cache_plugin_vtable_t),
    0,    /* flags */
    0,    /* call_timeout_ms */
    gatekeeper_free,
    NULL, /* attach */
    request_will_start,
    cache_key_will_resolve,
    cache_will_read,
    cache_will_write,
    cache_will_evict,
    handler_did_error,
};

const mc_cache_plugin_vtable_t* mc_gatekeeper_example_vtable(void) { return &kVtable; }

/* factory_data is the registration's settings; each cache gets its own copy. */
static int create(void* factory_data, const char* config_json, void** out_self) {
    const gatekeeper_t* g = (const gatekeeper_t*)factory_data;
    mc_gatekeeper_example_settings_t settings;
    (void)config_json;
    settings.blocked_host = g->blocked_host;
    settings.key_prefix = g->key_prefix;
    settings.magic = g->magic;
    settings.keep_prefix = g->keep_prefix;
    settings.fallback_key = g->fallback_key;
    *out_self = mc_gatekeeper_example_new(&settings);
    return *out_self != NULL ? 0 : 1;
}

int mc_gatekeeper_example_register(const mc_gatekeeper_example_settings_t* settings) {
    void* data = mc_gatekeeper_example_new(settings);
    if (data == NULL) return -1;
    /* On failure the registration never took `data`, so it is still ours. */
    if (mc_register_cache_plugin("c-gatekeeper", &kVtable, create, data, gatekeeper_free) != 0) {
        gatekeeper_free(data);
        return -1;
    }
    return 0;
}
