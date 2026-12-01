pluginManagement {
    val flutterSdkPath =
        run {
            val properties = java.util.Properties()
            file("local.properties").inputStream().use { properties.load(it) }
            val flutterSdkPath = properties.getProperty("flutter.sdk")
            require(flutterSdkPath != null) { "flutter.sdk not set in local.properties" }
            flutterSdkPath
        }

    includeBuild("$flutterSdkPath/packages/flutter_tools/gradle")

    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

plugins {
    id("dev.flutter.flutter-plugin-loader") version "1.0.0"
    id("com.android.application") version "9.1.1" apply false
    // Not applied by the app: with built-in Kotlin off, the Flutter Gradle
    // plugin applies it to the app and to every plugin.
    id("org.jetbrains.kotlin.android") version "2.4.20" apply false
}

include(":app")

// media-cache-android is consumed as a published AAR from mavenLocal (see
// `mavenLocal()` in build.gradle.kts's allprojects repositories). `make
// build-aar` stages `dev.mediacache:media-cache:1.0.0` in ~/.m2
// before every e2e-*-android run, matching how downstream Flutter apps
// will resolve the package once it's released.
