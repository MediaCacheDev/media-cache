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
        "cd android && ./gradlew :app:assembleDebug :app:assembleAndroidTest -DtestBuildType=debug",
      reversePorts: [8081],
    },
    "android.release": {
      type: "android.apk",
      binaryPath: "android/app/build/outputs/apk/release/app-release.apk",
      build:
        "cd android && ./gradlew :app:assembleRelease :app:assembleAndroidTest -DtestBuildType=release",
    },
    "ios.debug": {
      type: "ios.app",
      binaryPath:
        "ios/build/Build/Products/Debug-iphonesimulator/MediaCacheDemo.app",
      build:
        "xcodebuild -workspace ios/MediaCacheDemo.xcworkspace -scheme MediaCacheDemo -configuration Debug -sdk iphonesimulator -derivedDataPath ios/build",
    },
    "ios.release": {
      type: "ios.app",
      binaryPath:
        "ios/build/Build/Products/Release-iphonesimulator/MediaCacheDemo.app",
      build:
        "xcodebuild -workspace ios/MediaCacheDemo.xcworkspace -scheme MediaCacheDemo -configuration Release -sdk iphonesimulator -derivedDataPath ios/build",
    },
  },

  // Device names default to what a dev machine has installed, but read the
  // same environment variables the Makefile uses (`AVD_NAME`,
  // `IOS_SIMULATOR`). Detox picks its device from this file rather than from
  // the make invocation, so without this a CI runner overriding those — its
  // AVD and simulator names differ from a local machine's — would still send
  // Detox looking for a Pixel_9_Pro that does not exist there.
  devices: {
    simulator: {
      type: "ios.simulator",
      device: { type: process.env.IOS_SIMULATOR || "iPhone 16 Pro" },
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
