plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.mediacache.demo.android"
    compileSdk = 34
    // The libc++_shared.so this app's native build packages comes from its NDK,
    // and only r28's is 16 KB-aligned, which Google Play requires for Android 15+.
    ndkVersion = "28.2.13676358"

    defaultConfig {
        applicationId = "dev.mediacache.demo.android"
        minSdk = 24
        targetSdk = 34
        versionCode = 1
        versionName = "1.0"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        externalNativeBuild {
            cmake {
                cppFlags("-std=c++17")
                arguments("-DANDROID_STL=c++_shared")
            }
        }

        // Only the ABIs the AAR was built for, when CI narrows them to its
        // emulator's (`make ANDROID_ABIS=...`): this links against its .so.
        (project.findProperty("mediacacheAbis") as String?)?.let { ndk { abiFilters += it.split(",") } }
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
            version = "3.18.1+"
        }
    }

    buildFeatures {
        compose = true
        prefab = true
    }

    composeOptions {
        kotlinCompilerExtensionVersion = "1.5.8"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    // Consume the published media-cache-android AAR from mavenLocal - the
    // exact same coord/install path downstream users will go through. The
    // AAR ships libmediacache_jni.so and the prefab module, so the app's
    // CMake (src/main/cpp/CMakeLists.txt) can call
    // `find_package(media-cache-android CONFIG)` with zero source deps.
    implementation("dev.mediacache:media-cache:1.0.0")
    // Transparent video, streamed through the cache (AlphaVideoScreen)
    implementation("dev.mediacache:alpha-video:1.0.0")
    implementation("dev.mediacache:alpha-video-gpu:1.0.0")

    val composeBom = platform("androidx.compose:compose-bom:2024.01.00")
    implementation(composeBom)
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.navigation:navigation-compose:2.7.6")
    implementation("androidx.activity:activity-compose:1.8.2")

    implementation("androidx.media3:media3-exoplayer:1.2.1")
    implementation("androidx.media3:media3-ui:1.2.1")
    // Adaptive-stream playback for VideoPlaybackE2ETest (HLS V3.x / DASH V4.x)
    implementation("androidx.media3:media3-exoplayer-hls:1.2.1")
    implementation("androidx.media3:media3-exoplayer-dash:1.2.1")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.3")
    implementation("io.coil-kt:coil-compose:2.5.0")

    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.7.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.7.0")

    debugImplementation("androidx.compose.ui:ui-tooling")

    androidTestImplementation("androidx.test.ext:junit:1.1.5")
    androidTestImplementation("androidx.test:runner:1.5.2")
    androidTestImplementation("androidx.test:core:1.5.0")
    androidTestImplementation("androidx.test:rules:1.5.0")
    androidTestImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.7.3")
    androidTestImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
}
