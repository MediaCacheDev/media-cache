// Copyright 2013 The Flutter Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache_video_player/video_player.dart';
import 'package:video_player_platform_interface/video_player_platform_interface.dart';

import 'video_player_test.dart' show FakeVideoPlayerPlatform;

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late FakeVideoPlayerPlatform fakeVideoPlayerPlatform;

  setUp(() {
    VideoPlayerPlatform.instance = fakeVideoPlayerPlatform =
        FakeVideoPlayerPlatform();
  });

  test('plugin initialized', () async {
    final controller = VideoPlayerController.networkUrl(
      Uri.parse('https://127.0.0.1'),
    );
    await controller.initialize();
    expect(fakeVideoPlayerPlatform.calls.first, 'init');
  });

  test('video view type is applied', () async {
    const VideoViewType expected = VideoViewType.platformView;

    final controller = VideoPlayerController.networkUrl(
      Uri.parse('https://127.0.0.1'),
      viewType: expected,
    );
    await controller.initialize();

    expect(
      () {
        fakeVideoPlayerPlatform.calls.singleWhere(
          (String call) => call == 'createWithOptions',
        );
      },
      returnsNormally,
      reason: 'createWithOptions must be called exactly once.',
    );
    expect(
      fakeVideoPlayerPlatform.viewTypes[controller.playerId],
      expected,
      reason: 'view type must be passed to the platform',
    );
  });
}
