#ifndef DEMO_PLUGINS_H
#define DEMO_PLUGINS_H

/*
 * Module umbrella for the DemoPlugins SwiftPM target inside test-app-ios.
 *
 * The implementation lives in `demo_plugins.cpp` (a symlink into the
 * shared repo-root `tester-plugins/` source tree). The matching
 * `demo_plugins.h` sits next to it as a private (non-public) header so
 * the .cpp can `#include "demo_plugins.h"` at compile time. We re-declare
 * the same `extern "C"` counter-readback API here as the *public* header
 * of this SwiftPM target so Swift tests can `import DemoPlugins` and use
 * `mc_demo_get_counter(...)` directly.
 *
 * Keep these three declarations in sync with the shared
 * `tester-plugins/demo_plugins.h`.
 */

#ifdef __cplusplus
extern "C" {
#endif

int mc_demo_get_counter(const char* hookName);
void mc_demo_reset_counters(void);
int mc_demo_plugins_loaded(void);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_PLUGINS_H */
