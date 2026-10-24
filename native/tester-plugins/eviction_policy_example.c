#include "eviction_policy_example.h"

#include <stdlib.h>
#include <string.h>

static int compare_largest_first(const void* a, const void* b) {
    const mc_policy_entry_t* x = *(const mc_policy_entry_t* const*)a;
    const mc_policy_entry_t* y = *(const mc_policy_entry_t* const*)b;
    if (x->cached_bytes != y->cached_bytes) return x->cached_bytes > y->cached_bytes ? -1 : 1;
    if (x->last_accessed_at != y->last_accessed_at) {
        return x->last_accessed_at < y->last_accessed_at ? -1 : 1;
    }
    return 0;
}

static void eviction_candidates(void* self, const mc_policy_entry_t* const* entries,
                                size_t entry_count, int count, mc_call_t* call) {
    const mc_policy_entry_t** sorted;
    size_t i;
    size_t n;
    (void)self;
    if (entry_count == 0) {
        mc_call_complete(call, MC_CALL_OK);
        return;
    }
    /* The array is the core's: sort a copy. */
    sorted = (const mc_policy_entry_t**)malloc(entry_count * sizeof *sorted);
    if (sorted == NULL) {
        mc_call_fail(call, NULL, "out of memory");
        return;
    }
    memcpy(sorted, entries, entry_count * sizeof *sorted);
    qsort(sorted, entry_count, sizeof *sorted, compare_largest_first);
    n = (size_t)count < entry_count ? (size_t)count : entry_count;
    for (i = 0; i < n; ++i) mc_call_push_str(call, sorted[i]->key);
    free(sorted);
    mc_call_complete(call, MC_CALL_OK);
}

static void query_descriptor(void* self, mc_call_t* call) {
    static const char descriptor[] = "{\"orderBy\":\"cachedBytes\",\"ascending\":false}";
    (void)self;
    mc_call_set_bytes(call, descriptor, sizeof descriptor - 1);
    mc_call_complete(call, MC_CALL_OK);
}

static const mc_eviction_policy_vtable_t kVtable = {
    sizeof(mc_eviction_policy_vtable_t),
    0,    /* flags */
    0,    /* call_timeout_ms */
    NULL, /* destroy: no state */
    NULL, /* attach */
    eviction_candidates,
    NULL, /* on_access: the built-in bookkeeping */
    query_descriptor,
};

static int create(void* factory_data, const char* config_json, void** out_self) {
    (void)factory_data;
    (void)config_json;
    *out_self = NULL;
    return 0;
}

const mc_eviction_policy_vtable_t* mc_largest_first_example_vtable(void) { return &kVtable; }

int mc_largest_first_example_register(void) {
    return mc_register_eviction_policy("c-largest-first", &kVtable, create, NULL, NULL);
}
