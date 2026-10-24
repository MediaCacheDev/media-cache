// An example cache strategy written in plain C against the extension API in
// <mediacache/mediacache_ext.h>.
//
//   Type name          | Semantics                                | Config
//   -------------------+------------------------------------------+------------------
//   "c-stale-fallback" | a fresh copy if there is one; otherwise  | deadlineMs: int
//                      | fetches, and when that fails or outlasts | (default: the
//                      | the deadline, serves whatever copy the   | registration's)
//                      | cache still has. With none, waits the    |
//                      | download out after all                   |
//
// It only sequences the handler's building blocks, so coalescing, plugins,
// events and stale-if-error rules all apply as they do for a built-in.

#ifndef MEDIACACHE_STRATEGY_EXAMPLE_H
#define MEDIACACHE_STRATEGY_EXAMPLE_H

#include <mediacache/mediacache_ext.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Registers "c-stale-fallback". `default_deadline_ms` < 0 means no deadline;
 * a descriptor's deadlineMs overrides it. 0 on success. */
int mc_stale_fallback_example_register(int64_t default_deadline_ms);

#ifdef __cplusplus
}
#endif

#endif /* MEDIACACHE_STRATEGY_EXAMPLE_H */
