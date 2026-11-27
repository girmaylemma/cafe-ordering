/// M2: the app's Management state. The token lives in memory only, is sent with every management
/// call, and is dropped when the server says MANAGEMENT_LOCKED, when it expires, or at sign-out.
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
final later = DateTime.now().add(const Duration(hours: 10)).millisecondsSinceEpoch;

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
  test('starts locked; unlocking sends the password with the device and the PIN session', () async {
    final (c, calls) = await manager({'POST /app/admin/unlock': (200, {'managementToken': 'mt', 'expiresAt': later})});
    expect(c.read(managementProvider), isA<Locked>());

    final error = await c.read(managementProvider.notifier).unlock('first-password-1');

    expect(error, isNull);
    expect(c.read(managementProvider), isA<Unlocked>());
    expect(calls.single.body, {'password': 'first-password-1'});
    expect(calls.single.headers['Authorization'], 'Bearer dev');
    expect(calls.single.headers['X-Staff-Session'], 'sess');
  });

  test('a wrong password stays locked and says why; a lock carries how long to wait', () async {
    final (c, _) = await manager({'POST /app/admin/unlock': (401, {'error': 'INVALID_CREDENTIALS'})});
    expect(await c.read(managementProvider.notifier).unlock('wrong'), 'INVALID_CREDENTIALS');
    expect((c.read(managementProvider) as Locked).error, 'INVALID_CREDENTIALS');

    final (c2, _) = await manager({'POST /app/admin/unlock': (423, {'error': 'LOCKED', 'retryAfterMs': 300000})});
    await c2.read(managementProvider.notifier).unlock('wrong');
    expect((c2.read(managementProvider) as Locked).retryAfter, const Duration(minutes: 5));
  });

  test('management calls carry the three keys; the staff list is read', () async {
    final (c, calls) = await manager({
      'POST /app/admin/unlock': (200, {'managementToken': 'mt', 'expiresAt': later}),
      'GET /app/admin/staff': (200, staffList),
    });
    await c.read(managementProvider.notifier).unlock('first-password-1');

    final (staff, error) = await c.read(managementProvider.notifier).staff();

    expect(error, isNull);
    expect(staff!.map((s) => (s.name, s.role, s.language)), [('Meron', 'manager', null), ('Hana', 'waiter', 'am')]);
    final get = calls.last;
    expect((get.headers['Authorization'], get.headers['X-Staff-Session'], get.headers['X-Management-Token']), ('Bearer dev', 'sess', 'mt'));
  });

  test('add, reset and deactivate send what the server expects', () async {
    final (c, calls) = await manager({
      'POST /app/admin/unlock': (200, {'managementToken': 'mt', 'expiresAt': later}),
      'POST /app/admin/staff': (201, {'staff': {'id': 'selam'}}),
      'POST /app/admin/staff/hana/pin': (200, <String, Object>{}),
      'POST /app/admin/staff/hana/deactivate': (200, <String, Object>{}),
    });
    final m = c.read(managementProvider.notifier);
    await m.unlock('first-password-1');

    expect(await m.addWaiter('Selam', '4321'), isNull);
    expect(calls.last.body, {'name': 'Selam', 'role': 'waiter', 'pin': '4321'});
    expect(await m.resetPin('hana', '5555'), isNull);
    expect(calls.last.body, {'pin': '5555'});
    expect(await m.deactivate('hana'), isNull);
    expect(calls.last.route, 'POST /app/admin/staff/hana/deactivate');
  });

  test('MANAGEMENT_LOCKED from the server locks the app side too', () async {
    final (c, _) = await manager({
      'POST /app/admin/unlock': (200, {'managementToken': 'mt', 'expiresAt': later}),
      'GET /app/admin/staff': (401, {'error': 'MANAGEMENT_LOCKED'}),
    });
    await c.read(managementProvider.notifier).unlock('first-password-1');

    final (_, error) = await c.read(managementProvider.notifier).staff();

    expect(error, 'MANAGEMENT_LOCKED');
    expect(c.read(managementProvider), isA<Locked>());
  });

  test('a token past its expiry is not even sent: locked at once', () async {
    final past = DateTime.now().subtract(const Duration(minutes: 1)).millisecondsSinceEpoch;
    final (c, calls) = await manager({'POST /app/admin/unlock': (200, {'managementToken': 'mt', 'expiresAt': past})});
    await c.read(managementProvider.notifier).unlock('first-password-1');

    final (_, error) = await c.read(managementProvider.notifier).staff();

    expect(error, 'MANAGEMENT_LOCKED');
    expect(calls.where((x) => x.route.startsWith('GET')), isEmpty);
    expect(c.read(managementProvider), isA<Locked>());
  });

  test('signing out locks Management (the token is forgotten)', () async {
    final (c, _) = await manager({
      'POST /app/admin/unlock': (200, {'managementToken': 'mt', 'expiresAt': later}),
      'POST /auth/sign-out': (204, <String, Object>{}),
    });
    await c.read(managementProvider.notifier).unlock('first-password-1');
    expect(c.read(managementProvider), isA<Unlocked>());

    await c.read(authControllerProvider.notifier).signOut();

    expect(c.read(managementProvider), isA<Locked>());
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

    expect(await c.read(managementProvider.notifier).unlock('first-password-1'), 'NEEDS_CONNECTION');
  });
}
