pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    @Suppress("UnstableApiUsage")
    repositories {
        google()
        mavenCentral()
        // mediacache-android AAR is published to ~/.m2 by `make build-aar`,
        // which runs as a prereq of every e2e-*-android target. Consumers
        // resolve it via the `com.mediacache:mediacache-android:1.0.0`
        // coordinate in app/build.gradle.kts.
        mavenLocal()
    }
}
rootProject.name = "MediaCacheDemo"
include(":app")
