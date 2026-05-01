// ignore_for_file: prefer_single_quotes, avoid_print
//
// Custom entry point for our local pub registry.
//
// This is a near-verbatim copy of `unpub-2.1.0/bin/unpub.dart` with
// one critical addition: we pass `overrideUploaderEmail` to the
// `unpub.App` constructor, which short-circuits unpub's default
// Google OAuth uploader-validation path.
//
// See `tools/unpub_local/pubspec.yaml` for the full rationale.
//
// Args
// ────
//   -h, --host             default 0.0.0.0
//   -p, --port             default 4000
//   -d, --database         default mongodb://localhost:27017/dart_pub
//   -o, --proxy-origin     default '' (no proxy)
//       --uploader-email   default local-dev@unpub-local
//       --packages-dir     default unpub-packages (relative to cwd)

import 'dart:io';

import 'package:args/args.dart';
import 'package:mongo_dart/mongo_dart.dart';
import 'package:path/path.dart' as path;
import 'package:unpub/unpub.dart' as unpub;

Future<void> main(List<String> args) async {
  final parser = ArgParser()
    ..addOption('host', abbr: 'h', defaultsTo: '0.0.0.0')
    ..addOption('port', abbr: 'p', defaultsTo: '4000')
    ..addOption(
      'database',
      abbr: 'd',
      defaultsTo: 'mongodb://localhost:27017/dart_pub',
    )
    ..addOption('proxy-origin', abbr: 'o', defaultsTo: '')
    ..addOption(
      'uploader-email',
      defaultsTo: 'local-dev@unpub-local',
      help: 'Bypass Google auth — every upload is attributed to this email.',
    )
    ..addOption(
      'packages-dir',
      defaultsTo: 'unpub-packages',
      help: 'Filesystem dir (relative to cwd) where tarballs are stored.',
    )
    ..addFlag('help', negatable: false, help: 'Print this help and exit.');

  final results = parser.parse(args);

  if (results['help'] as bool || results.rest.isNotEmpty) {
    if (results.rest.isNotEmpty) {
      stderr.writeln('Unexpected arguments: "${results.rest.join(' ')}"\n');
    }
    print('unpub_local — local-only Dart pub registry (no Google auth).\n');
    print('Usage: dart run unpub_local [options]\n');
    print(parser.usage);
    exit(results['help'] as bool ? 0 : 1);
  }

  final host = results['host'] as String;
  final port = int.parse(results['port'] as String);
  final dbUri = results['database'] as String;
  final proxyOriginRaw = (results['proxy-origin'] as String).trim();
  final uploaderEmail = results['uploader-email'] as String;
  final packagesDirArg = results['packages-dir'] as String;

  final db = Db(dbUri);
  await db.open();

  final baseDir = path.absolute(packagesDirArg);

  final app = unpub.App(
    metaStore: unpub.MongoStore(db),
    packageStore: unpub.FileStore(baseDir),
    proxy_origin: proxyOriginRaw.isEmpty ? null : Uri.parse(proxyOriginRaw),
    overrideUploaderEmail: uploaderEmail,
  );

  final server = await app.serve(host, port);
  print('Serving at http://${server.address.host}:${server.port}');
  print('Auth: bypassed — uploads attributed to "$uploaderEmail"');
  print('MongoDB: $dbUri');
  print('Packages dir: $baseDir');
}
