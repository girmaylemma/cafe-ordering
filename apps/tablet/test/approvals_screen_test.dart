/// D-101: a manager's Approvals screen. Every waiting void request, with Approve and Decline.
library;

import 'package:cafe_tablet/api/api_client.dart';
import 'package:cafe_tablet/providers.dart';
import 'package:cafe_tablet/session/providers.dart';
import 'package:cafe_tablet/session/work_session.dart';
import 'package:cafe_tablet/ui/approvals_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fakes.dart';
import 'table_actions_test.dart' as table;

Map<String, dynamic> request(String id, {String waiter = 'Hana'}) => {
      'id': id, 'itemId': 'i-$id', 'tableId': 't7', 'tableName': 'Table 7', 'waiterId': 'hana', 'waiterName': waiter,
      'nameEn': 'Tibs', 'nameAm': null, 'qty': 2, 'priceSantim': 32000, 'reason': 'customer changed mind', 'status': 'waiting',
      'decidedBy': null, 'decidedByName': null,
    };

Future<FakeSocket> pumpApprovals(WidgetTester tester, List<Map<String, dynamic>> waiting) async {
  final db = memoryDb();
  final socket = FakeSocket();
  final session = WorkSession(
    api: table.api(),
    db: db,
    device: const DeviceInfo(id: 'd1', name: 'Tab', kind: DeviceKind.waiter, stationId: null),
    deviceToken: 't',
    connect: FakeServer([socket]).connect,
    delay: (_) async {},
  );
  await tester.runAsync(() async {
    await session.start();
    await settle();
    if (waiting.isNotEmpty) socket.receive({'type': 'void.requests', 'requests': waiting});
    await settle();
  });
  addTearDown(() async {
    await session.stop();
    await db.close();
  });
  await tester.pumpWidget(ProviderScope(
    overrides: [
      databaseProvider.overrideWithValue(db),
      workSessionProvider.overrideWith((ref) async => session),
      currentUserProvider.overrideWithValue(table.meron),
    ],
    child: localizedApp(home: const ApprovalsScreen()),
  ));
  await table.settled(tester);
  return socket;
}

void main() {
  testWidgets('lists each request: table, waiter, item, price and reason', (tester) async {
    await pumpApprovals(tester, [request('vr1'), request('vr2', waiter: 'Abel')]);

    expect(find.text('Table 7 · Hana · 2× Tibs'), findsOneWidget);
    expect(find.text('Table 7 · Abel · 2× Tibs'), findsOneWidget);
    expect(find.text('Reason: customer changed mind'), findsNWidgets(2));
    expect(find.text('640.00'), findsNWidgets(2)); // the line: 2 × 320.00
    await unmountAndFlush(tester);
  });

  testWidgets('Approve and Decline send void.decide', (tester) async {
    final socket = await pumpApprovals(tester, [request('vr1'), request('vr2')]);

    await tester.tap(find.byKey(const Key('approve-vr1')));
    await table.settled(tester);
    expect((table.lastCommand(socket)['type'], table.lastCommand(socket)['requestId'], table.lastCommand(socket)['approve']), ('void.decide', 'vr1', true));
    await table.answer(tester, socket);

    await tester.tap(find.byKey(const Key('decline-vr2')));
    await table.settled(tester);
    expect((table.lastCommand(socket)['requestId'], table.lastCommand(socket)['approve']), ('vr2', false));
    await table.answer(tester, socket);
    await unmountAndFlush(tester);
  });

  testWidgets('answered by another manager first: says so', (tester) async {
    final socket = await pumpApprovals(tester, [request('vr1')]);
    await tester.tap(find.byKey(const Key('approve-vr1')));
    await table.settled(tester);

    socket.ackLast({'ok': false, 'error': 'REQUEST_DECIDED'});
    await table.settled(tester);

    expect(find.text('Another manager already answered this.'), findsOneWidget);
    await unmountAndFlush(tester);
  });

  testWidgets('nothing waiting: says so', (tester) async {
    await pumpApprovals(tester, []);
    expect(find.text('Nothing waiting for approval.'), findsOneWidget);
    await unmountAndFlush(tester);
  });
}
