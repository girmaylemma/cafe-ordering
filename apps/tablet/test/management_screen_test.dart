/// M2: Management in the app. A manager opens it from the floor map menu, types their password once
/// per sign-in, and manages staff on the Staff screen. Waiters never see it.
library;

import 'package:cafe_tablet/auth/credentials.dart';
import 'package:cafe_tablet/l10n/l10n.dart';
import 'package:cafe_tablet/ui/staff_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fakes.dart';
import 'screens_test.dart' as app;

final en = lookupAppLocalizations(const Locale('en'));
final later = DateTime.now().add(const Duration(hours: 10)).millisecondsSinceEpoch;

const team = {
  'staff': [
    {'id': 'meron', 'name': 'Meron', 'role': 'manager', 'email': null, 'active': true, 'language': null},
    {'id': 'hana', 'name': 'Hana', 'role': 'waiter', 'email': null, 'active': true, 'language': 'am'},
    {'id': 'dawit', 'name': 'Dawit', 'role': 'waiter', 'email': null, 'active': false, 'language': null},
  ],
};

typedef Reply = (int, Object) Function(Map<String, dynamic> body);

/// The app with someone signed in; returns the bodies the server received, by route.
Future<Map<String, List<Map<String, dynamic>>>> signedIn(WidgetTester tester, {String role = 'manager', Map<String, Reply> routes = const {}}) async {
  final store = MemoryCredentialStore();
  await store.saveDevice(PairedDevice.fromJson('t', app.waiterDevice));
  await store.saveSession(SignedInUser.fromJson({'sessionToken': 's', 'user': {'id': 'meron', 'name': 'Meron', 'role': role}}));
  final received = <String, List<Map<String, dynamic>>>{};
  final all = <String, Reply>{
    'POST /app/admin/unlock': (_) => (200, {'managementToken': 'mt', 'expiresAt': later}),
    'GET /app/admin/staff': (_) => (200, team),
    ...routes,
  };
  await app.pumpApp(tester, app.fakeApi({
    for (final MapEntry(key: route, value: reply) in all.entries)
      route: (body) {
        (received[route] ??= []).add(body);
        return reply(body);
      },
  }), store);
  return received;
}

Future<void> openMenu(WidgetTester tester) async {
  await tester.tap(find.byKey(const Key('floor-menu')));
  await tester.pumpAndSettle();
}

Future<void> openManagement(WidgetTester tester) async {
  await openMenu(tester);
  await tester.tap(find.text(en.floorManagement));
  await tester.pumpAndSettle();
}

Future<void> typePassword(WidgetTester tester, String password) async {
  await tester.enterText(find.byKey(const Key('management-password')), password);
  await tester.pump(); // the Open button turns on once something is typed
  await tester.tap(find.text(en.unlockButton));
  await tester.runAsync(settle);
  await tester.pumpAndSettle();
}

Future<void> unlocked(WidgetTester tester) async {
  await openManagement(tester);
  await typePassword(tester, 'first-password-1');
}

Finder row(String name) => find.ancestor(of: find.text(name), matching: find.byType(ListTile));

void main() {
  group('the Management entry and the password (once per sign-in)', () {
    testWidgets("a waiter's menu has no Management", (tester) async {
      await signedIn(tester, role: 'waiter');
      await openMenu(tester);
      expect(find.text(en.floorManagement), findsNothing);
      await unmountAndFlush(tester);
    });

    testWidgets('a wrong password says so and empties the field', (tester) async {
      await signedIn(tester, routes: {'POST /app/admin/unlock': (_) => (401, {'error': 'INVALID_CREDENTIALS'})});
      await openManagement(tester);
      expect(find.text(en.unlockHelp), findsOneWidget);

      await typePassword(tester, 'wrong-password-0');

      expect(find.text(en.errorWrongPassword), findsOneWidget);
      expect(tester.widget<TextField>(find.byKey(const Key('management-password'))).controller!.text, isEmpty);
      await unmountAndFlush(tester);
    });

    testWidgets('no password yet: says where to set one', (tester) async {
      await signedIn(tester, routes: {'POST /app/admin/unlock': (_) => (409, {'error': 'NO_PASSWORD'})});
      await openManagement(tester);

      await typePassword(tester, 'anything-1!');

      expect(find.text(en.errorNoPassword), findsOneWidget);
      await unmountAndFlush(tester);
    });

    testWidgets('"Show password" reveals what was typed', (tester) async {
      await signedIn(tester);
      await openManagement(tester);
      TextField field() => tester.widget<TextField>(find.byKey(const Key('management-password')));
      expect(field().obscureText, isTrue);

      await tester.tap(find.text(en.passwordShow));
      await tester.pump();

      expect(field().obscureText, isFalse);
      await unmountAndFlush(tester);
    });

    testWidgets('the right password opens Staff; opening Management again asks nothing', (tester) async {
      final received = await signedIn(tester);
      await unlocked(tester);

      expect(find.byType(StaffScreen), findsOneWidget);
      expect(received['POST /app/admin/unlock']!.single, {'password': 'first-password-1'});
      await tester.pageBack();
      await tester.pumpAndSettle();

      await openManagement(tester);
      await tester.runAsync(settle);
      await tester.pumpAndSettle();

      expect(find.byType(StaffScreen), findsOneWidget);
      expect(received['POST /app/admin/unlock'], hasLength(1)); // no second prompt
      await unmountAndFlush(tester);
    });
  });

  group('the Staff screen', () {
    testWidgets('lists everyone with role and language; inactive people and managers have no actions', (tester) async {
      await signedIn(tester);
      await unlocked(tester);

      expect(find.descendant(of: row('Hana'), matching: find.textContaining(en.roleWaiter)), findsOneWidget);
      expect(find.descendant(of: row('Hana'), matching: find.textContaining(languageNames['am']!)), findsOneWidget);
      expect(find.descendant(of: row('Meron'), matching: find.textContaining(en.staffCafeDefault)), findsOneWidget);
      expect(find.descendant(of: row('Dawit'), matching: find.textContaining(en.staffInactive)), findsOneWidget);
      expect(find.byKey(const Key('reset-hana')), findsOneWidget);
      expect(find.byKey(const Key('reset-meron')), findsNothing);
      expect(find.byKey(const Key('reset-dawit')), findsNothing);
      await unmountAndFlush(tester);
    });

    testWidgets('Add waiter sends name, role and PIN; says the PIN is temporary; clears the PIN', (tester) async {
      final received = await signedIn(tester, routes: {'POST /app/admin/staff': (_) => (201, {'staff': {'id': 'selam'}})});
      await unlocked(tester);

      await tester.enterText(find.byKey(const Key('staff-name')), 'Selam');
      await tester.enterText(find.byKey(const Key('staff-pin')), '4321');
      await tester.pump(); // Add turns on once name and PIN are valid
      await tester.tap(find.byKey(const Key('staff-add')));
      await tester.runAsync(settle);
      await tester.pumpAndSettle();

      expect(received['POST /app/admin/staff']!.single, {'name': 'Selam', 'role': 'waiter', 'pin': '4321'});
      expect(find.text(en.staffAdded('Selam')), findsOneWidget);
      expect(tester.widget<TextField>(find.byKey(const Key('staff-pin'))).controller!.text, isEmpty);
      await unmountAndFlush(tester);
    });

    testWidgets("Reset PIN asks for the new temporary PIN and confirms", (tester) async {
      final received = await signedIn(tester, routes: {'POST /app/admin/staff/hana/pin': (_) => (200, <String, Object>{})});
      await unlocked(tester);

      await tester.tap(find.byKey(const Key('reset-hana')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('reset-pin')), '5555');
      await tester.pump();
      await tester.tap(find.text(en.pinSave));
      await tester.runAsync(settle);
      await tester.pumpAndSettle();

      expect(received['POST /app/admin/staff/hana/pin']!.single, {'pin': '5555'});
      expect(find.text(en.staffPinReset('Hana')), findsOneWidget);
      await unmountAndFlush(tester);
    });

    testWidgets('Deactivate asks first, then confirms', (tester) async {
      final received = await signedIn(tester, routes: {'POST /app/admin/staff/hana/deactivate': (_) => (200, <String, Object>{})});
      await unlocked(tester);

      await tester.tap(find.byKey(const Key('deactivate-hana')));
      await tester.pumpAndSettle();
      expect(find.text(en.staffDeactivateConfirm('Hana')), findsOneWidget);
      await tester.tap(find.widgetWithText(FilledButton, en.staffDeactivate));
      await tester.runAsync(settle);
      await tester.pumpAndSettle();

      expect(received['POST /app/admin/staff/hana/deactivate'], hasLength(1));
      expect(find.text(en.staffDeactivated('Hana')), findsOneWidget);
      await unmountAndFlush(tester);
    });

    testWidgets('locked meanwhile (e.g. signed out elsewhere): says so, and the typed name stays', (tester) async {
      await signedIn(tester, routes: {'POST /app/admin/staff': (_) => (401, {'error': 'MANAGEMENT_LOCKED'})});
      await unlocked(tester);

      await tester.enterText(find.byKey(const Key('staff-name')), 'Selam');
      await tester.enterText(find.byKey(const Key('staff-pin')), '4321');
      await tester.pump(); // Add turns on once name and PIN are valid
      await tester.tap(find.byKey(const Key('staff-add')));
      await tester.runAsync(settle);
      await tester.pumpAndSettle();

      expect(find.text(en.errorManagementLocked), findsWidgets);
      expect(tester.widget<TextField>(find.byKey(const Key('staff-name'))).controller!.text, 'Selam');
      await unmountAndFlush(tester);
    });
  });
}
