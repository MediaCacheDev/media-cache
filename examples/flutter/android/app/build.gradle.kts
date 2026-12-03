plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android Gradle plugin.
    id("dev.flutter.flutter-gradle-plugin")
}

android {
    namespace = "dev.mediacache.demo.flutter.android"
    compileSdk = flutter.compileSdkVersion
    // Not flutter.ndkVersion: the libc++_shared.so this app's native build
    // packages comes from its NDK, and only r28's is 16 KB-aligned, which Google
    // Play requires for Android 15+.
    ndkVersion = "28.2.13676358"

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    // Consume the prefab module published by :media-cache-android so that
    // `find_package(media-cache CONFIG)` in our CMakeLists resolves.
    buildFeatures {
        prefab = true
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = "dev.mediacache.demo.flutter.android"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName

        externalNativeBuild {
            cmake {
                cppFlags += "-std=c++17"
                // Must match :media-cache-android's STL (shared) - the prefab
                // metadata rejects static libc++ consumers.
                arguments += "-DANDROID_STL=c++_shared"
            }
        }

        // Only the ABIs the AAR was built for, when CI narrows them to its
        // emulator's (`make ANDROID_ABIS=...`): this links against its .so.
        // Replaced, not added to: the Flutter plugin has already set its three.
        (project.findProperty("mediacacheAbis") as String?)?.let {
            ndk {
                abiFilters.clear()
                abiFilters += it.split(",")
            }
        }
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
            version = "3.22.1"
        }
    }

    packaging {
        jniLibs {
            // libc++_shared.so is shipped both by :media-cache-android (for its
            // own libmediacache_jni.so) and by our CMake build (for
            // libtester_plugins.so). They're bit-identical, but without this
            // AGP prints a warning and the behaviour is undefined long-term.
            pickFirsts += "**/libc++_shared.so"
        }
    }

    buildTypes {
        release {
            // TODO: Add your own signing config for the release build.
            // Signing with the debug keys for now, so `flutter run --release` works.
            signingConfig = signingConfigs.getByName("debug")
        }
    }
}

dependencies {
    // Consume the published AAR from mavenLocal - same coord downstream
    // Flutter apps will use. media_cache pulls in the same AAR
    // transitively; declaring it explicitly here ensures AGP extracts the
    // prefab module before externalNativeBuild configures.
    implementation("dev.mediacache:media-cache:1.0.0")
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}
