/// M2 (D-100): the app's Management calls. A manager who signed in with their password manages
/// with the device token and that session; there is no second token and no unlock.
library;

import 'dart:convert';

import 'package:cafe_tablet/api/api_client.dart';
import 'package:cafe_tablet/auth/auth_controller.dart';
import 'package:cafe_tablet/auth/credentials.dart';
import 'package:cafe_tablet/management/management_controller.dart';
import 'package:cafe_tablet/providers.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'fakes.dart';

typedef Call = ({String route, Map<String, String> headers, Map<String, dynamic> body});

const meron = {'id': 'meron', 'name': 'Meron', 'role': 'manager'};

/// A signed-in manager's tablet; `routes` answers "METHOD /path" with (status, body).
Future<(ProviderContainer, List<Call>)> manager(Map<String, (int, Object)> routes) async {
  final store = MemoryCredentialStore();
  await store.saveDevice(PairedDevice.fromJson('dev', {'id': 'd1', 'name': 'Tab', 'kind': 'waiter', 'stationId': null}));
  await store.saveSession(SignedInUser.fromJson({'sessionToken': 'sess', 'user': meron}));
  final calls = <Call>[];
  final api = ApiClient(
    MockClient((r) async {
      final route = '${r.method} ${r.url.path}';
      calls.add((route: route, headers: r.headers, body: r.body.isEmpty ? {} : jsonDecode(r.body) as Map<String, dynamic>));
      final reply = routes[route];
      if (reply == null) return http.Response('{"error":"NOT_FOUND"}', 404);
      return http.Response(jsonEncode(reply.$2), reply.$1, headers: {'content-type': 'application/json'});
    }),
    Uri.parse('http://server'),
  );
  final db = memoryDb();
  addTearDown(db.close);
  final c = ProviderContainer(overrides: [
    apiClientProvider.overrideWithValue(api),
    credentialStoreProvider.overrideWithValue(store),
    databaseProvider.overrideWithValue(db),
  ]);
  addTearDown(c.dispose);
  await c.read(authControllerProvider.future);
  return (c, calls);
}

const staffList = {
  'staff': [
    {'id': 'meron', 'name': 'Meron', 'role': 'manager', 'email': null, 'active': true, 'language': null},
    {'id': 'hana', 'name': 'Hana', 'role': 'waiter', 'email': null, 'active': true, 'language': 'am'},
  ],
};

void main() {
  test('the staff list is read with the device token and the session only (no management token)', () async {
    final (c, calls) = await manager({'GET /app/admin/staff': (200, staffList)});

    final (staff, error) = await c.read(managementProvider).staff();

    expect(error, isNull);
    expect(staff!.map((s) => (s.name, s.role, s.language)), [('Meron', 'manager', null), ('Hana', 'waiter', 'am')]);
    final get = calls.single;
    expect((get.headers['Authorization'], get.headers['X-Staff-Session']), ('Bearer dev', 'sess'));
    expect(get.headers.containsKey('X-Management-Token'), isFalse);
  });

  test('add, reset and deactivate send what the server expects', () async {
    final (c, calls) = await manager({
      'POST /app/admin/staff': (201, {'staff': {'id': 'selam'}}),
      'POST /app/admin/staff/hana/pin': (200, <String, Object>{}),
      'POST /app/admin/staff/hana/deactivate': (200, <String, Object>{}),
    });
    final m = c.read(managementProvider);

    expect(await m.addWaiter('Selam', '4321'), isNull);
    expect(calls.last.body, {'name': 'Selam', 'role': 'waiter', 'pin': '4321'});
    expect(await m.resetPin('hana', '5555'), isNull);
    expect(calls.last.body, {'pin': '5555'});
    expect(await m.deactivate('hana'), isNull);
    expect(calls.last.route, 'POST /app/admin/staff/hana/deactivate');
  });

  test("the server's refusals come back as codes", () async {
    final (c, _) = await manager({
      'GET /app/admin/staff': (401, {'error': 'MANAGEMENT_LOCKED'}),
      'POST /app/admin/staff/meron/pin': (403, {'error': 'FORBIDDEN'}),
    });

    final (staff, error) = await c.read(managementProvider).staff();
    expect((staff, error), (null, 'MANAGEMENT_LOCKED'));
    expect(await c.read(managementProvider).resetPin('meron', '111111'), 'FORBIDDEN');
  });

  test('signed out: SESSION_ENDED without a call', () async {
    final (c, calls) = await manager({'POST /auth/sign-out': (204, <String, Object>{})});
    await c.read(authControllerProvider.notifier).signOut();
    calls.clear();

    final (_, error) = await c.read(managementProvider).staff();

    expect(error, 'SESSION_ENDED');
    expect(calls, isEmpty);
  });

  test('offline: says it needs a connection', () async {
    final store = MemoryCredentialStore();
    await store.saveDevice(PairedDevice.fromJson('dev', {'id': 'd1', 'name': 'Tab', 'kind': 'waiter', 'stationId': null}));
    await store.saveSession(SignedInUser.fromJson({'sessionToken': 'sess', 'user': meron}));
    final db = memoryDb();
    addTearDown(db.close);
    final c = ProviderContainer(overrides: [
      apiClientProvider.overrideWithValue(ApiClient(MockClient((_) async => throw http.ClientException('offline')), Uri.parse('http://server'))),
      credentialStoreProvider.overrideWithValue(store),
      databaseProvider.overrideWithValue(db),
    ]);
    addTearDown(c.dispose);
    await c.read(authControllerProvider.future);

    expect(await c.read(managementProvider).deactivate('hana'), 'NEEDS_CONNECTION');
  });
}
