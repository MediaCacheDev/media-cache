require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name         = 'CapacitorMediaCache'
  s.version      = package['version']
  s.summary      = package['description']
  s.license      = package['license']
  s.homepage     = package['repository']['url']
  # package.json's author is an npm-style { name, email } object; CocoaPods
  # expects a { name => email } hash, so translate it. Falls back to a
  # plain string for older package.json shapes.
  s.author       = package['author'].is_a?(Hash) \
                     ? { package['author']['name'] => package['author']['email'] } \
                     : package['author']
  s.source       = { :git => package['repository']['url'], :tag => s.version.to_s }
  s.source_files = 'ios/Plugin/**/*.{swift,h,m,mm}'

  s.ios.deployment_target = '15.0'

  s.dependency 'Capacitor'
  s.dependency 'MediaCacheKit'
  s.swift_version = '5.9'

  # MediaCacheKit + CMediaCache ship as static xcframeworks. Any pod
  # that transitively depends on them needs static_framework = true so
  # CocoaPods allows the chain under `use_frameworks!` (which Capacitor
  # apps always enable). Without this, `pod install` errors out with
  # "transitive dependencies that include statically linked binaries".
  s.static_framework = true
end
