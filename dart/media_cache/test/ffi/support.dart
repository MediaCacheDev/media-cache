import 'dart:io';

/// Skip reason for tests that drive the real core over FFI: they need a
/// shared build of it, named by `MEDIACACHE_LIBRARY_PATH`. `make test-dart-ffi`
/// builds one and sets it.
final String? needsCore =
    (Platform.environment['MEDIACACHE_LIBRARY_PATH'] ?? '').isEmpty
    ? 'set MEDIACACHE_LIBRARY_PATH to a shared libmediacache (make test-dart-ffi)'
    : null;

/// A fresh directory, deleted when the test ends.
Directory tempCacheDir(void Function(void Function()) addTearDown) {
  final dir = Directory.systemTemp.createTempSync('media_cache_ffi_');
  addTearDown(() {
    if (dir.existsSync()) dir.deleteSync(recursive: true);
  });
  return dir;
}
