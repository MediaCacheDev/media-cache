#ifndef MCPATHS_H
#define MCPATHS_H

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/**
 * Where on the device a cache keeps its bytes, resolved from a name.
 *
 * The one implementation of the mapping for Apple platforms. MediaCacheKit's
 * Swift `CacheLocation` wraps it, and the React Native and Flutter plugins -
 * both Objective-C++ - call it directly. Before it existed each of the three
 * bindings had its own copy, and they had already diverged: React Native
 * resolved `"files"` to `Library/Files`, which is not a directory iOS has and
 * worked only because creating it succeeded, while Capacitor and Flutter had no
 * notion of a location at all.
 *
 * Deliberately in the C-family target rather than in Swift, so that a plugin
 * written in Objective-C++ can reach it without importing a generated Swift
 * header - which is the one thing standing between the Flutter plugin and a
 * Swift Package Manager manifest.
 *
 * | name | Android counterpart | here |
 * | --- | --- | --- |
 * | `cache` | `cacheDir` | `Library/Caches` |
 * | `files` | `noBackupFilesDir` | `Library/Application Support` |
 * | `documents` | app-specific external Documents | `Documents` |
 */
@interface MCPaths : NSObject

/**
 * Resolve @c location + @c name to an absolute path, creating the directory.
 *
 * @param location One of @c "cache", @c "files" or @c "documents". Anything
 *        else resolves as @c "cache", matching how the Kotlin and Dart sides
 *        treat an unrecognised wire value - a mismatch should degrade to the
 *        safe location identically at both ends, not throw.
 * @param name Directory name below the resolved location.
 *
 * The two persistent locations are marked excluded from backup. Cached media is
 * re-downloadable by definition, so backing it up spends the user's iCloud
 * quota to preserve what the app can fetch again, and Apple asks explicitly
 * that it not be. The flag lives on the directory's inode rather than on each
 * file, and is re-applied on every resolve because it does not survive the
 * directory being deleted and recreated underneath us.
 *
 * Note this is backup, not sync: nothing here reaches iCloud Drive, which needs
 * a ubiquity container the app would have to declare.
 */
+ (NSString *)resolveBasePathWithLocation:(NSString *)location name:(NSString *)name;

@end

NS_ASSUME_NONNULL_END

#endif /* MCPATHS_H */
