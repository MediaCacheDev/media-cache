class DemoConfig {
  static const videoUrl =
      'https://download.blender.org/peach/bigbuckbunny_movies/BigBuckBunny_320x180.mp4';

  static final imageUrls = List.generate(
    5,
    (i) => 'https://picsum.photos/id/${(i + 1) * 10}/400/300',
  );
}
