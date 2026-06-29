#pragma once

namespace mediacache {

/**
 * Register the bundled SQLite storage + index adapters under the type name
 * "sqlite" (idempotent — safe to call repeatedly).
 *
 * Called automatically from the `MediaCache` constructor when the core is built
 * with `MEDIACACHE_WITH_SQLITE` (the default). Hosts then opt in with one config
 * line — `storageAdapterType = "sqlite"` / `indexAdapterType = "sqlite"` (or the
 * C-ABI / hybrid equivalents) — without any app C++.
 *
 * This symbol is referenced from the constructor specifically so the SQLite
 * translation unit is never dead-stripped out of the static core library (the
 * same hazard custom plugins/eviction-policies face — see `tester-plugins/`).
 */
void ensureSqliteAdaptersRegistered();

}  // namespace mediacache
