// An example eviction policy written in plain C against the extension API in
// <mediacache/mediacache_ext.h>.
//
//   Type name         | Ranking
//   ------------------+----------------------------------------------------
//   "c-largest-first" | most cached bytes first; ties go to the least
//                     | recently used
//
// It frees the most space per eviction, at the cost of the large entries a
// recency policy would keep. It leaves `on_access` NULL, so the built-in
// bookkeeping runs, and offers a `query_descriptor` that an index which does
// not know "cachedBytes" declines - which is how the core falls back to
// ranking in memory.

#ifndef MEDIACACHE_EVICTION_POLICY_EXAMPLE_H
#define MEDIACACHE_EVICTION_POLICY_EXAMPLE_H

#include <mediacache/mediacache_ext.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Registers "c-largest-first". 0 on success. */
int mc_largest_first_example_register(void);

/* The vtable, for wrapping a one-off instance with mc_eviction_policy_wrap.
 * The policy keeps no state, so any `self` - NULL included - will do. */
const mc_eviction_policy_vtable_t* mc_largest_first_example_vtable(void);

#ifdef __cplusplus
}
#endif

#endif /* MEDIACACHE_EVICTION_POLICY_EXAMPLE_H */
