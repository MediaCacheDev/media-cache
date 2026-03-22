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
    }
}
rootProject.name = "MediaCacheDemo"
include(":app")
include(":mediacache-android")
project(":mediacache-android").projectDir = file("../mediacache-android")
