// The automatic half of Flutter cookie sharing. Only meaningful where
// `dart:io` exists - on web the browser owns cookies and sends them itself.
export 'http_overrides_stub.dart'
    if (dart.library.io) 'http_overrides_io.dart';
