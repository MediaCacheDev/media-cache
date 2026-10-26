package dev.mediacache.demo.android.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import dev.mediacache.MediaCache
import dev.mediacache.alphavideo.AlphaVideoView
import dev.mediacache.alphavideo.gpu.AlphaVideoGpuView

/** The alpha-video demo's clips. */
private const val MEDIA = "https://github.com/MediaCacheDev/alpha-video-test/releases/download/media-v1"
private const val WEBM_URL = "$MEDIA/manta_1080p_yuva.webm"
private const val KTX2_URL = "$MEDIA/test_stream.ktx2"

/**
 * Transparent video streamed through the cache: alpha-video plays a VP9-alpha WebM and
 * alpha-video-gpu a KTX2 of ASTC textures, both reading their bytes from MediaCache under
 * the name `registerRangeDataSource` gives it.
 */
@Composable
fun AlphaVideoScreen(cache: MediaCache) {
    remember { cache.registerRangeDataSource() }
    var generation by remember { mutableIntStateOf(0) }
    var webmStatus by remember { mutableStateOf("loading") }
    var ktx2Status by remember { mutableStateOf("loading") }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("Transparent video", style = MaterialTheme.typography.titleLarge)
        Text(
            "Both players read through the cache: the first play fetches each file once, " +
                "later plays and offline plays read it from the cache.",
            style = MaterialTheme.typography.bodySmall,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = { generation++ }) { Text("Reload") }
            Button(onClick = { cache.clear(); generation++ }) { Text("Clear and reload") }
        }

        Text("alpha-video: WebM, VP9 with alpha ($webmStatus)")
        key(generation) {
            AndroidView(
                modifier = Modifier.fillMaxWidth().height(200.dp).background(Color.DarkGray),
                factory = { context ->
                    AlphaVideoView(context).apply {
                        setCallback(object : AlphaVideoView.PlayerCallback {
                            override fun onLoad(totalFrames: Int, width: Int, height: Int, decoder: String) {
                                webmStatus = "$totalFrames frames, $decoder"
                            }
                            override fun onError(error: String, code: String?) { webmStatus = error }
                            override fun onEnd() {}
                            override fun onPreloadComplete(frames: Int, timeMs: Double) {}
                        })
                        setLoop(true)
                        setDataSource(MediaCache.RANGE_DATA_SOURCE_NAME)
                        setSource(WEBM_URL)
                    }
                },
                onRelease = { it.release() },
            )
        }

        Text("alpha-video-gpu: KTX2, ASTC textures ($ktx2Status)")
        key(generation) {
            AndroidView(
                modifier = Modifier.fillMaxWidth().height(200.dp).background(Color.DarkGray),
                factory = { context ->
                    AlphaVideoGpuView(context).apply {
                        setPlayerCallback(object : AlphaVideoGpuView.PlayerCallback {
                            override fun onLoad(width: Int, height: Int, frameCount: Int, frameRate: Double) {
                                ktx2Status = "$frameCount frames"
                            }
                            override fun onError(error: String, code: String?) { ktx2Status = error }
                        })
                        setLoop(true)
                        setDataSource(MediaCache.RANGE_DATA_SOURCE_NAME)
                        setSource(KTX2_URL)
                    }
                },
            )
        }
    }
}
