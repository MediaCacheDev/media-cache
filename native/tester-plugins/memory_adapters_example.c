// See memory_adapters_example.h. Plain C99: everything here is reachable from
// any language with a C FFI, which is the point of the example.

#include "memory_adapters_example.h"

#include <stdlib.h>
#include <string.h>

/* ── A mutex, portably ─────────────────────────────────────────────────── */

#ifdef _WIN32
#include <windows.h>
typedef SRWLOCK lock_t;
#define LOCK_STATIC_INIT SRWLOCK_INIT
static void lock_init(lock_t* l) { InitializeSRWLock(l); }
static void lock_destroy(lock_t* l) { (void)l; }
static void lock_acquire(lock_t* l) { AcquireSRWLockExclusive(l); }
static void lock_release(lock_t* l) { ReleaseSRWLockExclusive(l); }
#else
#include <pthread.h>
typedef pthread_mutex_t lock_t;
#define LOCK_STATIC_INIT PTHREAD_MUTEX_INITIALIZER
static void lock_init(lock_t* l) { pthread_mutex_init(l, NULL); }
static void lock_destroy(lock_t* l) { pthread_mutex_destroy(l); }
static void lock_acquire(lock_t* l) { pthread_mutex_lock(l); }
static void lock_release(lock_t* l) { pthread_mutex_unlock(l); }
#endif

static lock_t g_live_lock = LOCK_STATIC_INIT;
static int g_live = 0;

static void count_live(int delta) {
    lock_acquire(&g_live_lock);
    g_live += delta;
    lock_release(&g_live_lock);
}

int mc_memory_example_live_instances(void) {
    lock_acquire(&g_live_lock);
    const int live = g_live;
    lock_release(&g_live_lock);
    return live;
}

/* ── Owned byte strings ────────────────────────────────────────────────── */

typedef struct {
    char* ptr;
    size_t len;
} owned_t;

/* Replaces `out` with a copy of `data`. -1 when out of memory, leaving `out`
 * as it was. */
static int owned_set(owned_t* out, const void* data, size_t len) {
    char* copy = (char*)malloc(len + 1);
    if (copy == NULL) return -1;
    if (len > 0) memcpy(copy, data, len);
    copy[len] = '\0';
    free(out->ptr);
    out->ptr = copy;
    out->len = len;
    return 0;
}

static void owned_free(owned_t* o) {
    free(o->ptr);
    o->ptr = NULL;
    o->len = 0;
}

static int owned_equals(const owned_t* o, mc_str_t s) {
    return o->len == s.len && (s.len == 0 || memcmp(o->ptr, s.ptr, s.len) == 0);
}

static mc_str_t view(const owned_t* o) {
    mc_str_t s;
    s.ptr = o->ptr;
    s.len = o->len;
    return s;
}

/* Makes room for one more item. -1 when out of memory. */
static int reserve_one(void** items, size_t* capacity, size_t count, size_t item_size) {
    if (count < *capacity) return 0;
    const size_t next = *capacity == 0 ? 8 : *capacity * 2;
    void* grown = realloc(*items, next * item_size);
    if (grown == NULL) return -1;
    *items = grown;
    *capacity = next;
    return 0;
}

static void fail_out_of_memory(const mc_ext_host_t* host, mc_call_t* call) {
    if (mc_ext_log_enabled(host, MC_LOG_ERROR)) {
        mc_log_field_t field;
        memset(&field, 0, sizeof field);
        field.key = "adapter";
        field.type = MC_FIELD_STR;
        field.s = "c-memory";
        mc_ext_log(host, MC_LOG_ERROR, "c_memory.out_of_memory", &field, 1);
    }
    mc_call_fail(call, MC_ERROR_STORAGE_ERROR, "c-memory: out of memory");
}

/* ── Storage ───────────────────────────────────────────────────────────── */

typedef struct {
    owned_t key;
    uint8_t* data;
    size_t size;
} object_t;

typedef struct {
    lock_t lock;
    const mc_ext_host_t* host;
    object_t* objects;
    size_t count;
    size_t capacity;
} storage_t;

static object_t* find_object(storage_t* s, mc_str_t key) {
    for (size_t i = 0; i < s->count; ++i) {
        if (owned_equals(&s->objects[i].key, key)) return &s->objects[i];
    }
    return NULL;
}

static void storage_destroy(void* self) {
    storage_t* s = (storage_t*)self;
    for (size_t i = 0; i < s->count; ++i) {
        owned_free(&s->objects[i].key);
        free(s->objects[i].data);
    }
    free(s->objects);
    lock_destroy(&s->lock);
    free(s);
    count_live(-1);
}

static void storage_attach(void* self, const mc_ext_host_t* host) {
    ((storage_t*)self)->host = host;
}

static void storage_write_at(void* self, mc_str_t key, int64_t offset, const uint8_t* data,
                             size_t len, mc_call_t* call) {
    storage_t* s = (storage_t*)self;
    if (offset < 0) {
        mc_call_fail(call, MC_ERROR_STORAGE_ERROR, "c-memory: negative offset");
        return;
    }
    if (len == 0) {
        mc_call_complete(call, MC_CALL_OK);
        return;
    }
    lock_acquire(&s->lock);
    object_t* o = find_object(s, key);
    if (o == NULL) {
        if (reserve_one((void**)&s->objects, &s->capacity, s->count, sizeof(object_t)) != 0) {
            lock_release(&s->lock);
            fail_out_of_memory(s->host, call);
            return;
        }
        o = &s->objects[s->count];
        memset(o, 0, sizeof *o);
        if (owned_set(&o->key, key.ptr, key.len) != 0) {
            lock_release(&s->lock);
            fail_out_of_memory(s->host, call);
            return;
        }
        s->count++;
    }
    const size_t start = (size_t)offset;
    const size_t end = start + len;
    if (end > o->size) {
        uint8_t* grown = (uint8_t*)realloc(o->data, end);
        if (grown == NULL) {
            lock_release(&s->lock);
            fail_out_of_memory(s->host, call);
            return;
        }
        /* A write past the end leaves a gap, which reads back as zeros - the
         * same as a sparse file. */
        if (start > o->size) memset(grown + o->size, 0, start - o->size);
        o->data = grown;
        o->size = end;
    }
    memcpy(o->data + start, data, len);
    lock_release(&s->lock);
    mc_call_complete(call, MC_CALL_OK);
}

static void storage_read_at(void* self, mc_str_t key, int64_t offset, uint8_t* dst, size_t len,
                            mc_call_t* call) {
    storage_t* s = (storage_t*)self;
    lock_acquire(&s->lock);
    const object_t* o = find_object(s, key);
    if (o == NULL || offset < 0) {
        lock_release(&s->lock);
        mc_call_complete(call, MC_CALL_NOT_FOUND);
        return;
    }
    size_t n = 0;
    if ((size_t)offset < o->size) {
        n = o->size - (size_t)offset;
        if (n > len) n = len;
        memcpy(dst, o->data + offset, n);
    }
    lock_release(&s->lock);
    mc_call_set_int(call, (int64_t)n);
    mc_call_complete(call, MC_CALL_OK);
}

static void storage_remove(void* self, mc_str_t key, mc_call_t* call) {
    storage_t* s = (storage_t*)self;
    lock_acquire(&s->lock);
    object_t* o = find_object(s, key);
    if (o != NULL) {
        owned_free(&o->key);
        free(o->data);
        *o = s->objects[--s->count];
    }
    lock_release(&s->lock);
    mc_call_complete(call, MC_CALL_OK);
}

static void storage_size(void* self, mc_str_t key, mc_call_t* call) {
    storage_t* s = (storage_t*)self;
    lock_acquire(&s->lock);
    const object_t* o = find_object(s, key);
    const int64_t size = o != NULL ? (int64_t)o->size : -1;
    lock_release(&s->lock);
    if (size < 0) {
        mc_call_complete(call, MC_CALL_NOT_FOUND);
        return;
    }
    mc_call_set_int(call, size);
    mc_call_complete(call, MC_CALL_OK);
}

static void storage_total_bytes(void* self, mc_call_t* call) {
    storage_t* s = (storage_t*)self;
    int64_t total = 0;
    lock_acquire(&s->lock);
    for (size_t i = 0; i < s->count; ++i) total += (int64_t)s->objects[i].size;
    lock_release(&s->lock);
    mc_call_set_int(call, total);
    mc_call_complete(call, MC_CALL_OK);
}

/* No file_path or install_file: the bytes are not in files, so results have
 * no file and every read comes through read_at. */
static const mc_storage_adapter_vtable_t k_storage_vtable = {
    .struct_size = sizeof(mc_storage_adapter_vtable_t),
    .destroy = storage_destroy,
    .attach = storage_attach,
    .write_at = storage_write_at,
    .read_at = storage_read_at,
    .remove = storage_remove,
    .size = storage_size,
    .total_bytes = storage_total_bytes,
};

const mc_storage_adapter_vtable_t* mc_memory_example_storage_vtable(void) {
    return &k_storage_vtable;
}

void* mc_memory_example_storage_new(void) {
    storage_t* s = (storage_t*)calloc(1, sizeof(storage_t));
    if (s == NULL) return NULL;
    lock_init(&s->lock);
    count_live(1);
    return s;
}

/* ── Index ─────────────────────────────────────────────────────────────── */

typedef struct {
    owned_t key;
    owned_t record;
} entry_t;

typedef struct {
    owned_t parent;
    owned_t id;
    owned_t record;
} chunk_t;

typedef struct {
    lock_t lock;
    const mc_ext_host_t* host;
    entry_t* entries;
    size_t count;
    size_t capacity;
    chunk_t* chunks;
    size_t chunk_count;
    size_t chunk_capacity;
    owned_t meta;
    int has_meta;
} index_t;

static entry_t* find_entry(index_t* x, mc_str_t key) {
    for (size_t i = 0; i < x->count; ++i) {
        if (owned_equals(&x->entries[i].key, key)) return &x->entries[i];
    }
    return NULL;
}

static chunk_t* find_chunk(index_t* x, mc_str_t parent, mc_str_t id) {
    for (size_t i = 0; i < x->chunk_count; ++i) {
        chunk_t* c = &x->chunks[i];
        if (owned_equals(&c->parent, parent) && owned_equals(&c->id, id)) return c;
    }
    return NULL;
}

static void free_entry(entry_t* e) {
    owned_free(&e->key);
    owned_free(&e->record);
}

static void free_chunk(chunk_t* c) {
    owned_free(&c->parent);
    owned_free(&c->id);
    owned_free(&c->record);
}

/* Inserts or replaces. Caller holds the lock. -1 when out of memory. */
static int put_entry_locked(index_t* x, mc_str_t key, mc_str_t record) {
    entry_t* e = find_entry(x, key);
    if (e != NULL) return owned_set(&e->record, record.ptr, record.len);
    if (reserve_one((void**)&x->entries, &x->capacity, x->count, sizeof(entry_t)) != 0) return -1;
    e = &x->entries[x->count];
    memset(e, 0, sizeof *e);
    if (owned_set(&e->key, key.ptr, key.len) != 0 ||
        owned_set(&e->record, record.ptr, record.len) != 0) {
        free_entry(e);
        return -1;
    }
    x->count++;
    return 0;
}

static void index_destroy(void* self) {
    index_t* x = (index_t*)self;
    for (size_t i = 0; i < x->count; ++i) free_entry(&x->entries[i]);
    for (size_t i = 0; i < x->chunk_count; ++i) free_chunk(&x->chunks[i]);
    free(x->entries);
    free(x->chunks);
    owned_free(&x->meta);
    lock_destroy(&x->lock);
    free(x);
    count_live(-1);
}

static void index_attach(void* self, const mc_ext_host_t* host) { ((index_t*)self)->host = host; }

static void index_get_entry(void* self, mc_str_t key, mc_call_t* call) {
    index_t* x = (index_t*)self;
    lock_acquire(&x->lock);
    const entry_t* e = find_entry(x, key);
    if (e != NULL) mc_call_set_bytes(call, e->record.ptr, e->record.len);
    lock_release(&x->lock);
    mc_call_complete(call, e != NULL ? MC_CALL_OK : MC_CALL_NOT_FOUND);
}

static void index_put_entry(void* self, mc_str_t key, mc_str_t record, mc_call_t* call) {
    index_t* x = (index_t*)self;
    lock_acquire(&x->lock);
    const int rc = put_entry_locked(x, key, record);
    lock_release(&x->lock);
    if (rc != 0) {
        fail_out_of_memory(x->host, call);
        return;
    }
    mc_call_complete(call, MC_CALL_OK);
}

static void index_remove_entry(void* self, mc_str_t key, mc_call_t* call) {
    index_t* x = (index_t*)self;
    lock_acquire(&x->lock);
    entry_t* e = find_entry(x, key);
    if (e != NULL) {
        free_entry(e);
        *e = x->entries[--x->count];
    }
    lock_release(&x->lock);
    mc_call_complete(call, MC_CALL_OK);
}

static void index_iterate(void* self, mc_call_t* call) {
    index_t* x = (index_t*)self;
    lock_acquire(&x->lock);
    for (size_t i = 0; i < x->count; ++i) {
        mc_call_push_pair(call, view(&x->entries[i].key), view(&x->entries[i].record));
    }
    lock_release(&x->lock);
    mc_call_complete(call, MC_CALL_OK);
}

static void index_get_meta(void* self, mc_call_t* call) {
    index_t* x = (index_t*)self;
    lock_acquire(&x->lock);
    const int has_meta = x->has_meta;
    if (has_meta) mc_call_set_bytes(call, x->meta.ptr, x->meta.len);
    lock_release(&x->lock);
    mc_call_complete(call, has_meta ? MC_CALL_OK : MC_CALL_NOT_FOUND);
}

static void index_put_meta(void* self, mc_str_t json, mc_call_t* call) {
    index_t* x = (index_t*)self;
    lock_acquire(&x->lock);
    const int rc = owned_set(&x->meta, json.ptr, json.len);
    if (rc == 0) x->has_meta = 1;
    lock_release(&x->lock);
    if (rc != 0) {
        fail_out_of_memory(x->host, call);
        return;
    }
    mc_call_complete(call, MC_CALL_OK);
}

/* Drops every entry, then stores exactly these. A real store would do this in
 * one transaction; here the lock is the transaction. */
static void index_replace_all(void* self, const mc_str_t* keys, const mc_str_t* records,
                              size_t count, mc_call_t* call) {
    index_t* x = (index_t*)self;
    lock_acquire(&x->lock);
    for (size_t i = 0; i < x->count; ++i) free_entry(&x->entries[i]);
    x->count = 0;
    int rc = 0;
    for (size_t i = 0; i < count && rc == 0; ++i) rc = put_entry_locked(x, keys[i], records[i]);
    lock_release(&x->lock);
    if (rc != 0) {
        fail_out_of_memory(x->host, call);
        return;
    }
    mc_call_complete(call, MC_CALL_OK);
}

static void index_put_chunk(void* self, mc_str_t parent, mc_str_t id, mc_str_t record,
                            mc_call_t* call) {
    index_t* x = (index_t*)self;
    int rc = 0;
    lock_acquire(&x->lock);
    chunk_t* c = find_chunk(x, parent, id);
    if (c != NULL) {
        rc = owned_set(&c->record, record.ptr, record.len);
    } else if (reserve_one((void**)&x->chunks, &x->chunk_capacity, x->chunk_count,
                           sizeof(chunk_t)) != 0) {
        rc = -1;
    } else {
        c = &x->chunks[x->chunk_count];
        memset(c, 0, sizeof *c);
        if (owned_set(&c->parent, parent.ptr, parent.len) != 0 ||
            owned_set(&c->id, id.ptr, id.len) != 0 ||
            owned_set(&c->record, record.ptr, record.len) != 0) {
            free_chunk(c);
            rc = -1;
        } else {
            x->chunk_count++;
        }
    }
    lock_release(&x->lock);
    if (rc != 0) {
        fail_out_of_memory(x->host, call);
        return;
    }
    mc_call_complete(call, MC_CALL_OK);
}

static void index_remove_chunk(void* self, mc_str_t parent, mc_str_t id, mc_call_t* call) {
    index_t* x = (index_t*)self;
    lock_acquire(&x->lock);
    chunk_t* c = find_chunk(x, parent, id);
    if (c != NULL) {
        free_chunk(c);
        *c = x->chunks[--x->chunk_count];
    }
    lock_release(&x->lock);
    mc_call_complete(call, MC_CALL_OK);
}

static void index_remove_chunks(void* self, mc_str_t parent, mc_call_t* call) {
    index_t* x = (index_t*)self;
    lock_acquire(&x->lock);
    size_t i = 0;
    while (i < x->chunk_count) {
        if (owned_equals(&x->chunks[i].parent, parent)) {
            free_chunk(&x->chunks[i]);
            x->chunks[i] = x->chunks[--x->chunk_count];
        } else {
            ++i;
        }
    }
    lock_release(&x->lock);
    mc_call_complete(call, MC_CALL_OK);
}

static void index_iterate_chunks(void* self, mc_call_t* call) {
    index_t* x = (index_t*)self;
    lock_acquire(&x->lock);
    for (size_t i = 0; i < x->chunk_count; ++i) {
        const chunk_t* c = &x->chunks[i];
        mc_call_push_triple(call, view(&c->parent), view(&c->id), view(&c->record));
    }
    lock_release(&x->lock);
    mc_call_complete(call, MC_CALL_OK);
}

static const mc_index_adapter_vtable_t k_index_vtable = {
    .struct_size = sizeof(mc_index_adapter_vtable_t),
    .destroy = index_destroy,
    .attach = index_attach,
    .caps = MC_INDEX_CAP_GRANULAR_CHUNKS,
    .get_entry = index_get_entry,
    .put_entry = index_put_entry,
    .remove_entry = index_remove_entry,
    .iterate = index_iterate,
    .get_meta = index_get_meta,
    .put_meta = index_put_meta,
    .replace_all = index_replace_all,
    .put_chunk = index_put_chunk,
    .remove_chunk = index_remove_chunk,
    .remove_chunks = index_remove_chunks,
    .iterate_chunks = index_iterate_chunks,
};

const mc_index_adapter_vtable_t* mc_memory_example_index_vtable(void) { return &k_index_vtable; }

void* mc_memory_example_index_new(void) {
    index_t* x = (index_t*)calloc(1, sizeof(index_t));
    if (x == NULL) return NULL;
    lock_init(&x->lock);
    count_live(1);
    return x;
}

/* ── Registration ──────────────────────────────────────────────────────── */

static int create_storage(void* factory_data, const char* config_json, void** out_self) {
    (void)factory_data;
    (void)config_json;
    *out_self = mc_memory_example_storage_new();
    return *out_self != NULL ? 0 : 1;
}

static int create_index(void* factory_data, const char* config_json, void** out_self) {
    (void)factory_data;
    (void)config_json;
    *out_self = mc_memory_example_index_new();
    return *out_self != NULL ? 0 : 1;
}

int mc_memory_example_register(void) {
    if (mc_register_storage_adapter("c-memory", &k_storage_vtable, create_storage, NULL, NULL) != 0) {
        return -1;
    }
    return mc_register_index_adapter("c-memory", &k_index_vtable, create_index, NULL, NULL);
}
