// SwiftPM requires a public header directory for a C-family target. Nothing
// is exported through it: the factories register themselves at load, and the
// DemoPlugins Swift target reaches the counters by symbol name.
#pragma once
