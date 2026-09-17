/// Media shown by the demo screens (Basic Cache, Strategies, Events, Downloads).
///
/// Served by the local test-server through the same catalog the automated ops
/// use (`make fixtures`), so the demo works offline and depends on no third party.
library;

import 'video_source_catalog.dart';

class DemoConfig {
  /// ~30 s, ~5 MB: long enough that download progress is watchable.
  static final videoUrl = mediaUrl('testvideo-long.mp4');

  /// Five visibly different frames - the galleries show them side by side.
  static final imageUrls = List.generate(
    5,
    (i) => mediaUrl('images/photo_0${i + 1}.jpg'),
  );
}
