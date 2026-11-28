plugins {
    // 8.5.1+ aligns uncompressed native libraries to 16 KB inside the APK.
    id("com.android.application") version "8.5.2" apply false
    id("org.jetbrains.kotlin.android") version "1.9.22" apply false
    id("com.android.library") version "8.5.2" apply false
}
