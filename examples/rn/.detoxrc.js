// Restrict the native build to one ABI when the caller names one.
//
// `gradle.properties` asks for all four (armeabi-v7a, arm64-v8a, x86, x86_64),
// which is right for a shareable APK and wasteful for a test run: hermes,
// reanimated and screens each get compiled four times, three of them for ABIs
// the target device cannot load. On CI that was ~25 minutes of the build, on a
// runner also hosting an emulator and a Gradle daemon.
//
// Passed as `-P` rather than `ORG_GRADLE_PROJECT_reactNativeArchitectures`
// because Gradle's own docs disagree with themselves about whether that
// environment variable outranks a project `gradle.properties` (gradle#32795),
// and a silently ignored override is worse than none. `-P` wins everywhere.
const abi = process.env.RN_ANDROID_ABI;
const abiArg = abi ? ` -PreactNativeArchitectures=${abi}` : "";

// `RN_ARCH=old` and `RN_JS_ENGINE=jsc` build the old-arch (Paper) and
// JavaScriptCore variants, which the binding claims to support and the
// default build never runs. `-P` for the reason above. iOS reads the same two
// variables in its Podfile, so they have to be set for `pod install` as well
// as here. The `tier3-jsi-index` spec checks the runtime it lands on against
// them, so a variant that silently built as the default fails instead of
// passing as proof.
const arch = process.env.RN_ARCH;
const engine = process.env.RN_JS_ENGINE;
const variantArgs =
  (arch ? ` -PnewArchEnabled=${arch !== "old"}` : "") +
  (engine ? ` -PhermesEnabled=${engine !== "jsc"}` : "");
const gradleArgs = abiArg + variantArgs;

// The iOS counterpart of the ABI restriction above. Without a destination,
// xcodebuild has no active architecture, so Debug's ONLY_ACTIVE_ARCH does
// nothing: every pod is compiled for arm64 and x86_64 and then lipo'd, which
// doubles the build's disk use (enough to fill a CI Mac's disk).
const simulator = process.env.IOS_SIMULATOR || "iPhone 16 Pro";
const iosDestination = ` -destination 'platform=iOS Simulator,name=${simulator}'`;

/** @type {import('detox').DetoxConfig} */
module.exports = {
  testRunner: {
    args: {
      $0: "jest",
      config: "e2e/jest.config.js",
    },
    jest: {
      setupTimeout: 120000,
    },
  },

  apps: {
    "android.debug": {
      type: "android.apk",
      binaryPath: "android/app/build/outputs/apk/debug/app-debug.apk",
      build:
        `cd android && ./gradlew :app:assembleDebug :app:assembleAndroidTest -DtestBuildType=debug${gradleArgs}`,
      reversePorts: [8081],
    },
    "android.release": {
      type: "android.apk",
      binaryPath: "android/app/build/outputs/apk/release/app-release.apk",
      build:
        `cd android && ./gradlew :app:assembleRelease :app:assembleAndroidTest -DtestBuildType=release${gradleArgs}`,
    },
    "ios.debug": {
      type: "ios.app",
      binaryPath:
        "ios/build/Build/Products/Debug-iphonesimulator/MediaCacheDemo.app",
      build:
        `xcodebuild -workspace ios/MediaCacheDemo.xcworkspace -scheme MediaCacheDemo -configuration Debug -sdk iphonesimulator -derivedDataPath ios/build${iosDestination}`,
    },
    "ios.release": {
      type: "ios.app",
      binaryPath:
        "ios/build/Build/Products/Release-iphonesimulator/MediaCacheDemo.app",
      build:
        `xcodebuild -workspace ios/MediaCacheDemo.xcworkspace -scheme MediaCacheDemo -configuration Release -sdk iphonesimulator -derivedDataPath ios/build${iosDestination}`,
    },
  },

  // Device names default to what a dev machine has installed, but read the
  // same environment variables the Makefile uses (`AVD_NAME`,
  // `IOS_SIMULATOR`). Detox picks its device from this file rather than from
  // the make invocation, so without this a CI runner overriding those - its
  // AVD and simulator names differ from a local machine's - would still send
  // Detox looking for a Pixel_9_Pro that does not exist there.
  devices: {
    simulator: {
      type: "ios.simulator",
      device: { type: simulator },
    },
    emulator: {
      type: "android.emulator",
      device: { avdName: process.env.AVD_NAME || "Pixel_9_Pro" },
    },
    attached: {
      type: "android.attached",
      device: { adbName: ".*" },
    },
  },

  configurations: {
    "android.emu.debug": {
      device: "emulator",
      app: "android.debug",
    },
    "android.emu.release": {
      device: "emulator",
      app: "android.release",
    },
    "android.att.debug": {
      device: "attached",
      app: "android.debug",
    },
    "ios.sim.debug": {
      device: "simulator",
      app: "ios.debug",
    },
    "ios.sim.release": {
      device: "simulator",
      app: "ios.release",
    },
  },
};
