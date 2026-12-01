require 'json'

# `encoding:` is load-bearing, not decoration. `File.read` otherwise uses the
# default external encoding, which follows the environment's locale, and the
# description in package.json contains an em dash. With `LANG` unset - routine
# in CI containers - that raises `"\xE2" on US-ASCII` and `pod install` fails
# for the consuming app with a podspec error that names our file and explains
# nothing. CocoaPods warns about terminal encoding for this reason; naming the
# encoding here means we do not depend on anyone heeding it.
package = JSON.parse(File.read(File.join(__dir__, 'package.json'), encoding: 'UTF-8'))

Pod::Spec.new do |s|
  s.name         = 'MediaCacheCapacitor'
  s.version      = package['version']
  s.summary      = package['description']
  s.license      = package['license']
  # `homepage` is the browsable page, so it reads package.json's `homepage`
  # rather than `repository.url` - the latter is npm-flavoured
  # (`git+https://….git`), which is neither browsable nor cloneable as-is.
  s.homepage     = package['homepage']
  # package.json's author is an npm-style { name, email } object; CocoaPods
  # expects a { name => email } hash, so translate it. Falls back to a
  # plain string for older package.json shapes.
  s.author       = package['author'].is_a?(Hash) \
                     ? { package['author']['name'] => package['author']['email'] } \
                     : package['author']
  # `v` prefix matches every git release tag in the repo (see
  # scripts/publish_release.sh) and the SwiftPM / GitHub Release URLs.
  #
  # The `git+` prefix has to come off: npm requires it on `repository.url`,
  # git cannot clone a URL carrying it, and nothing in the normal Capacitor
  # flow would tell us - the pod resolves by path from `node_modules`, so this
  # line is only exercised by `pod trunk push` and by anyone depending on the
  # pod by name.
  s.source       = {
    :git => package['repository']['url'].sub(/\Agit\+/, ''),
    :tag => "v#{s.version}",
  }
  s.source_files = 'ios/Plugin/**/*.{swift,h,m,mm}'

  s.ios.deployment_target = '15.0'

  s.dependency 'Capacitor'
  s.dependency 'MediaCacheKit', '>= 1.0.0', '< 2.0'
  s.swift_version = '5.9'

  # MediaCacheKit + CMediaCache ship as static xcframeworks. Any pod
  # that transitively depends on them needs static_framework = true so
  # CocoaPods allows the chain under `use_frameworks!` (which Capacitor
  # apps always enable). Without this, `pod install` errors out with
  # "transitive dependencies that include statically linked binaries".
  s.static_framework = true
end
