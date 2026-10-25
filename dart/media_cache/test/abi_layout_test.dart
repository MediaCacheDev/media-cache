import 'dart:ffi';

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/src/bindings.dart';
import 'package:media_cache/src/extensions_io.dart';

/// The structs in `bindings.dart` are hand-written mirrors of the C ones in
/// `native/libmediacache/include/mediacache/mediacache.h`, and nothing in the
/// build compares them: a field added to the C header is a silent layout shift
/// on this side, and the compiler has nothing to complain about.
///
/// Two of these are passed or returned **by value**, so the mirror is not only
/// how Dart reads the struct, it is how much room the callee is given to write
/// into. A short `McMetrics` means `mc_get_metrics` writes past the end of the
/// buffer Dart allocated for its return.
///
/// Regenerate the expected sizes with:
/// ```
/// printf '#include <stdio.h>\n#include "mediacache/mediacache.h"\nint main(void){printf("%%zu\\n", sizeof(mc_metrics_t));}\n' \
///   | cc -I native/libmediacache/include -x c - -o /tmp/sz && /tmp/sz
/// ```
void main() {
  group('C struct mirrors', () {
    test('mc_config_t', () => expect(sizeOf<McConfig>(), 536));
    test('mc_get_options_t', () => expect(sizeOf<McGetOptions>(), 280));
    test('mc_entry_t', () => expect(sizeOf<McEntry>(), 176));
    test('mc_video_member_config_t',
        () => expect(sizeOf<McVideoMemberConfig>(), 184));
    test('mc_get_result_t', () => expect(sizeOf<McGetResult>(), 64));
    test('mc_metrics_t', () => expect(sizeOf<McMetrics>(), 136));
    test('mc_event_t', () => expect(sizeOf<McEvent>(), 96));
    test('mc_revalidate_result_t',
        () => expect(sizeOf<McRevalidateResult>(), 48));
  });

  // From `mediacache/mediacache_ext.h`. The vtables are copied by the core up
  // to `struct_size`, so a short mirror silently drops the last methods.
  group('C extension struct mirrors', () {
    test('mc_storage_adapter_vtable_t', () => expect(sizeOf<McStorageAdapterVtable>(), 96));
    test('mc_index_adapter_vtable_t', () => expect(sizeOf<McIndexAdapterVtable>(), 152));
    test('mc_eviction_policy_vtable_t', () => expect(sizeOf<McEvictionPolicyVtable>(), 64));
    test('mc_cache_plugin_vtable_t', () => expect(sizeOf<McCachePluginVtable>(), 88));
    test('mc_http_transport_vtable_t', () => expect(sizeOf<McHttpTransportVtable>(), 56));
    test('mc_index_query_t', () => expect(sizeOf<McIndexQuery>(), 40));
    test('mc_index_filters_t', () => expect(sizeOf<McIndexFilters>(), 8));
    test('mc_policy_entry_t', () => expect(sizeOf<McPolicyEntry>(), 136));
    test('mc_header_t', () => expect(sizeOf<McHeader>(), 32));
    test('mc_http_request_t', () => expect(sizeOf<McHttpRequest>(), 64));
  });
}
