# Example

`media_cache_video_player_avfoundation` is the endorsed iOS implementation of
[`media_cache_video_player`](https://pub.dev/packages/media_cache_video_player),
so apps don't depend on it directly. Add `media_cache_video_player` and use its
API:

```dart
import 'package:media_cache/media_cache.dart';
import 'package:media_cache_video_player/media_cache_video_player.dart';

final cache = await MediaCache.create();
final controller = VideoPlayerController.cached(
  cache,
  Uri.parse('https://cdn.example.com/movie.mp4'),
);
await controller.initialize();
await controller.play();
```

See the
[`media_cache_video_player` example](https://pub.dev/packages/media_cache_video_player/example)
for a complete app.
