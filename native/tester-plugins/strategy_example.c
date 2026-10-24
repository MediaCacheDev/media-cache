#include "strategy_example.h"

#include <stdlib.h>
#include <string.h>

typedef struct {
    int64_t deadline_ms;
    const mc_ext_host_t* host;
} stale_fallback_t;

static void stale_fallback_free(void* self) { free(self); }

static void stale_fallback_attach(void* self, const mc_ext_host_t* host) {
    ((stale_fallback_t*)self)->host = host;
}

static void log_fallback(const stale_fallback_t* s, const mc_strategy_result_t* failed) {
    mc_str_t error;
    char text[256];
    size_t n;
    mc_log_field_t field;
    if (!mc_ext_log_enabled(s->host, MC_LOG_INFO)) return;
    /* mc_str_t is not NUL-terminated; log fields are. */
    error = mc_strategy_result_error(failed);
    n = error.len < sizeof text - 1 ? error.len : sizeof text - 1;
    memcpy(text, error.ptr, n);
    text[n] = '\0';
    memset(&field, 0, sizeof field);
    field.key = MC_LOG_FIELD_ERROR;
    field.type = MC_FIELD_STR;
    field.s = text;
    mc_ext_log(s->host, MC_LOG_INFO, "c_stale_fallback.served_cached_copy", &field, 1);
}

static const mc_strategy_result_t* handle(void* self, mc_strategy_handler_t* h) {
    const stale_fallback_t* s = (const stale_fallback_t*)self;
    const mc_strategy_result_t* fetched;
    const mc_strategy_result_t* fallback;

    const mc_strategy_result_t* hit = mc_handler_cache_match(h, 0, 0);
    if (hit != NULL) return hit;

    fetched = mc_handler_fetch_and_cache_put(h, s->deadline_ms);
    if (mc_strategy_result_ok(fetched)) return fetched;

    /* Any copy the cache would still serve: stale-but-servable or flagged
     * must-revalidate, then whatever the stale-if-error rules allow. */
    fallback = mc_handler_cache_match(h, 1, 1);
    if (fallback == NULL) fallback = mc_handler_serve_stale(h);
    if (fallback != NULL) {
        log_fallback(s, fetched);
        return fallback;
    }
    /* Nothing to fall back on. A deadline only stopped the waiting, so wait
     * for that same download rather than fail a request it may yet answer. */
    if (s->deadline_ms >= 0) return mc_handler_fetch_and_cache_put(h, -1);
    return fetched;
}

static const mc_cache_strategy_vtable_t kVtable = {
    sizeof(mc_cache_strategy_vtable_t),
    0,  /* flags */
    0,  /* call_timeout_ms */
    stale_fallback_free,
    stale_fallback_attach,
    MC_STREAMING_CACHE_FIRST,
    handle,
};

/* config_json is a flat object of scalars. A minimal scan for one integer
 * stands in for a JSON parser here. */
static int config_int(const char* config_json, const char* key, int64_t* out) {
    const char* p;
    char* end;
    long long value;
    size_t key_len = strlen(key);
    if (config_json == NULL) return 0;
    for (p = strstr(config_json, key); p != NULL; p = strstr(p + 1, key)) {
        if (p == config_json || p[-1] != '"' || p[key_len] != '"') continue;
        p = strchr(p + key_len + 1, ':');
        if (p == NULL) return 0;
        value = strtoll(p + 1, &end, 10);
        if (end == p + 1) return 0;
        *out = (int64_t)value;
        return 1;
    }
    return 0;
}

/* factory_data is the registration's default deadline. */
static int create(void* factory_data, const char* config_json, void** out_self) {
    stale_fallback_t* s = (stale_fallback_t*)calloc(1, sizeof *s);
    if (s == NULL) return 1;
    s->deadline_ms = *(const int64_t*)factory_data;
    config_int(config_json, "deadlineMs", &s->deadline_ms);
    *out_self = s;
    return 0;
}

int mc_stale_fallback_example_register(int64_t default_deadline_ms) {
    int64_t* data = (int64_t*)malloc(sizeof *data);
    if (data == NULL) return -1;
    *data = default_deadline_ms;
    /* On failure the registration never took `data`, so it is still ours. */
    if (mc_register_cache_strategy("c-stale-fallback", &kVtable, create, data, free) != 0) {
        free(data);
        return -1;
    }
    return 0;
}
