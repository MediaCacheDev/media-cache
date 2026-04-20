// flutter_media_cache ships on platforms that expose `dart:io`:
//   - Android / iOS                  (via MethodChannel → libmediacache)
//   - macOS / Linux / Windows        (via FFI → libmediacache)
//
// Flutter Web is not supported. On web, every `MediaCache.*` call throws
// a descriptive `UnsupportedError` from the stub.
export 'media_cache_stub.dart' if (dart.library.io) 'media_cache_io.dart';
