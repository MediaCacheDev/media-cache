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
        // media-cache-android AAR is published to ~/.m2 by `make build-aar`,
        // which runs as a prereq of every e2e-*-android target. Consumers
        // resolve it via the `dev.mediacache:media-cache:1.0.0`
        // coordinate in app/build.gradle.kts.
        mavenLocal()
    }
}
rootProject.name = "MediaCacheDemo"
include(":app")
