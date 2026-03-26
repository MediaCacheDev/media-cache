import 'package:flutter/material.dart';
import 'cached_video_player_controller.dart';

class CachedVideoPlayer extends StatelessWidget {
  final CachedVideoPlayerController controller;

  const CachedVideoPlayer({super.key, required this.controller});

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) {
        final textureId = controller.textureId;
        if (textureId == null) {
          return const SizedBox.shrink();
        }
        return AspectRatio(
          aspectRatio: controller.value.aspectRatio,
          child: Texture(textureId: textureId),
        );
      },
    );
  }
}
