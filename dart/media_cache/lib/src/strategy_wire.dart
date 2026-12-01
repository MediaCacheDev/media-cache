import 'dart:convert';

import 'types.dart';

/// [s]'s options as a JSON object; `null` when it has none.
String? strategyConfigJson(CacheStrategy s) =>
    s.config.isEmpty ? null : jsonEncode(_scalarConfig(s));

/// The `{"type": …, …options}` descriptor the core's config JSON takes.
Map<String, Object> strategyDescriptor(CacheStrategy s) => {
  ..._scalarConfig(s),
  'type': s.type,
};

/// The config JSON's `strategy` value: the bare type, or a descriptor when
/// [s] has options.
Object strategyConfigValue(CacheStrategy s) =>
    s.config.isEmpty ? s.type : strategyDescriptor(s);

/// [CacheConfig.strategies] as a JSON array of descriptors; `null` when empty.
String? strategiesJson(List<CacheStrategy> strategies) => strategies.isEmpty
    ? null
    : jsonEncode(strategies.map(strategyDescriptor).toList());

Map<String, Object> _scalarConfig(CacheStrategy s) {
  for (final MapEntry(:key, :value) in s.config.entries) {
    if (value is! num && value is! String && value is! bool) {
      throw ArgumentError.value(
        value,
        '${s.type} option "$key"',
        'Strategy options must be int, double, String or bool',
      );
    }
  }
  return s.config;
}
