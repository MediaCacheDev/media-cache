/**
 * Transparent video streamed through the cache: alpha-video (a WebM with alpha)
 * and alpha-video-gpu (ASTC frames in a KTX2) read their files through
 * MediaCache, registered as the range-source data source `'mediacache'`. The
 * same `source={{ uri, dataSource }}` plays on Android, iOS and the web, and a
 * reload plays from the cache, offline too.
 *
 * The clips come from the test server (`make fixtures` downloads them once).
 */
import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { AlphaVideoView } from 'react-native-alpha-video';
import { AlphaVideoGpuView } from 'react-native-alpha-video-gpu';
import { useCacheBackend } from 'media-cache/react-native';
import { mediaUrl } from '../video-source-catalog';

const WEBM = mediaUrl('alpha/manta_1080p_yuva.webm');
const KTX2 = mediaUrl('alpha/test_stream.ktx2');

export function AlphaVideoScreen() {
  const cache = useCacheBackend();
  const [registered, setRegistered] = useState<boolean | null>(null);
  const [generation, setGeneration] = useState(0);
  const [webmStatus, setWebmStatus] = useState('Loading…');
  const [ktx2Status, setKtx2Status] = useState('Loading…');

  useEffect(() => {
    let active = true;
    cache.registerRangeDataSource().then((ok) => active && setRegistered(ok));
    return () => {
      active = false;
      void cache.unregisterRangeDataSource();
    };
  }, [cache]);

  // alpha-video-gpu reads its whole file while it plays, so a test can wait for
  // the cache to hold all of it before reloading, rather than guess from a pause
  // in requests. (alpha-video reads only ahead of playback.) Polling stops when
  // it's there or after a minute: a running timer keeps Detox from seeing the
  // app idle.
  const [ktx2Cached, setKtx2Cached] = useState(false);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checks = 0;
    const check = () => {
      if (!active) return;
      const complete = cache.getMetadataSync(KTX2)?.complete === true;
      setKtx2Cached(complete);
      if (!complete && ++checks < 120) timer = setTimeout(check, 500);
    };
    check();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [cache, generation]);

  const reload = () => {
    setWebmStatus('Loading…');
    setKtx2Status('Loading…');
    setGeneration((g) => g + 1);
  };
  const clearAndReload = async () => {
    await Promise.all([cache.invalidate(WEBM), cache.invalidate(KTX2)]);
    reload();
  };

  if (registered === null) return <Text style={styles.status}>Registering the cache…</Text>;
  if (!registered) {
    return <Text style={styles.status}>range-source isn't in this app, so the players can't read through the cache.</Text>;
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.heading}>alpha-video (WebM with alpha)</Text>
      <View style={styles.stage}>
        <AlphaVideoView
          key={`webm-${generation}`}
          testID="alpha-webm"
          style={styles.video}
          source={{ uri: WEBM, dataSource: 'mediacache' }}
          onLoad={(e) => setWebmStatus(`Load ${generation + 1}: ${e.width}x${e.height}, ${e.totalFrames} frames, ${e.decoder}`)}
          onError={(e) => setWebmStatus(`Error: ${e.error}`)}
        />
      </View>
      <Text testID="alpha-webm-status" style={styles.status}>{webmStatus}</Text>

      <Text style={styles.heading}>alpha-video-gpu (ASTC KTX2)</Text>
      <View style={styles.stage}>
        <AlphaVideoGpuView
          key={`ktx2-${generation}`}
          testID="alpha-ktx2"
          style={styles.video}
          source={{ uri: KTX2, dataSource: 'mediacache' }}
          onLoad={(e) => setKtx2Status(`Load ${generation + 1}: ${e.nativeEvent.width}x${e.nativeEvent.height}, ${e.nativeEvent.frameCount} frames`)}
          onError={(e) => setKtx2Status(`Error: ${e.nativeEvent.error}`)}
        />
      </View>
      <Text testID="alpha-ktx2-status" style={styles.status}>{ktx2Status}</Text>

      <Text testID="alpha-ktx2-cached" style={styles.status}>KTX2 cached in full: {ktx2Cached ? 'yes' : 'no'}</Text>

      <View style={styles.buttons}>
        <Pressable testID="alpha-reload" style={styles.button} onPress={reload}>
          <Text style={styles.buttonText}>Reload</Text>
        </Pressable>
        <Pressable testID="alpha-clear-reload" style={styles.button} onPress={clearAndReload}>
          <Text style={styles.buttonText}>Clear and reload</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#1a1a2e' },
  content: { padding: 16, gap: 8 },
  heading: { color: '#fff', fontSize: 16, fontWeight: '600', marginTop: 8 },
  // A pattern behind the players, so the transparency shows
  stage: { height: 220, borderRadius: 8, overflow: 'hidden', backgroundColor: '#e94560', borderWidth: 24, borderColor: '#0f3460' },
  video: { width: '100%', height: '100%' },
  status: { color: '#aaa', fontSize: 13, padding: 4 },
  buttons: { flexDirection: 'row', gap: 12, marginTop: 12 },
  button: { backgroundColor: '#0f3460', paddingVertical: 10, paddingHorizontal: 16, borderRadius: 6 },
  buttonText: { color: '#fff', fontWeight: '600' },
});
