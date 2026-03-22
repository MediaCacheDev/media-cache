class DemoConfig {
  static const videoUrl =
      'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4';

  static final imageUrls = List.generate(
    5,
    (i) => 'https://picsum.photos/id/${(i + 1) * 10}/400/300',
  );
}
