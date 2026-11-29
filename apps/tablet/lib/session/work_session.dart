/// Everything that runs while a waiter is signed in (or a kitchen tablet is paired): the
/// connection, the outbox, keeping the local menu and tables current, and applying pushes.
library;

import 'dart:async';

import '../alerts/keep_alive.dart';
import '../alerts/kitchen_alerts.dart';
import '../alerts/waiter_alerts.dart';
import '../api/api_client.dart';
import '../data/database.dart';
import '../l10n/l10n.dart';
import '../sync/commands.dart';
import '../sync/connection.dart';
import '../sync/outbox.dart';
import '../sync/server_clock.dart';
import 'void_requests.dart';

class WorkSession {
  WorkSession({
    required this._api,
    required this._db,
    required this.device,
    required this._deviceToken,
    this._sessionToken,
    required SocketConnector connect,
    Future<void> Function(Duration)? delay,
    this._onAccessEnded,
    String? userId,
    AlertOutput? alertOutput,
    KeepAlive? keepAlive,
    ServerClock? clock,
    AppLocalizations Function() texts = englishTexts,
  })  : clock = clock ?? ServerClock(),
        _userId = userId {
    connection = Connection(connect: connect, db: _db, delay: delay);
    // A round that waited offline: show its final answer on the table screen.
    outbox = Outbox(_db, connection, onAnswer: (key, result) {
      final ok = result['ok'] == true;
      unawaited(_db.setLinesSync(key, ok ? 'sent' : 'needs_attention', error: ok ? null : '${result['error']}'));
    });
    commands = TableCommands(connection);
    stationCommands = StationCommands(connection);
    // A signed-in waiter's tablet rings by the waiter rules, a kitchen tablet by the kitchen ones.
    alerts = userId == null || alertOutput == null
        ? null
        : WaiterAlerts(db: _db, myUserId: userId, output: alertOutput, staffName: staffName, texts: texts);
    kitchenAlerts = device.kind != DeviceKind.station || alertOutput == null ? null : KitchenAlerts(db: _db, output: alertOutput);
    // Only a waiter's phone needs to stay awake for alerts (a kitchen tablet stays on screen).
    _keepAlive = alerts == null ? null : keepAlive;
  }

  final ApiClient _api;
  final AppDatabase _db;
  final String _deviceToken;

  /// The waiter's PIN session (null on a kitchen tablet): GET /lines answers per waiter.
  final String? _sessionToken;
  final Future<void> Function()? _onAccessEnded;
  final DeviceInfo device;
  late final Connection connection;

  /// The void requests waiting for this phone (D-101), from the server's pushes.
  final voidRequests = VoidRequestBook();
  late final Outbox outbox;

  /// Actions that need a connection (delivered, cancel, void, close, move, merge, hand over).
  late final TableCommands commands;

  /// A kitchen or bar tablet's taps: accept, ready, undo (F3a).
  late final StationCommands stationCommands;

  /// The waiter's alerts (null on a kitchen tablet).
  late final WaiterAlerts? alerts;

  /// New-ticket and void alerts (only on a kitchen or bar tablet, F3b).
  late final KitchenAlerts? kitchenAlerts;

  /// The server's time, learned on every catch-up: ticket timers use it (K-04).
  final ServerClock clock;

  final _staff = <String, StaffMember>{};
  final _subscriptions = <StreamSubscription<Object?>>[];
  late final KeepAlive? _keepAlive;
  bool _accessEndedReported = false;

  /// A staff member's name for the floor map (null if unknown, e.g. never downloaded).
  String? staffName(String? id) => id == null ? null : _staff[id]?.name;

  /// Active staff as last downloaded (for hand-over and the manager list of a void).
  List<StaffMember> get staff => List.unmodifiable(_staff.values);

  Future<void> start() async {
    final keepAlive = _keepAlive;
    if (keepAlive != null) {
      _subscriptions.add(alerts!.alerts.listen((a) => unawaited(keepAlive.show(a.text))));
      // Not awaited: the permission questions must not hold up the connection. Best effort:
      // if Android refuses, alerts still work while the app is on screen.
      unawaited(keepAlive.start().catchError((Object _) {}));
    }
    _subscriptions
      ..add(connection.pushes.listen(_onPush))
      ..add(connection.states.listen((state) {
        // Table states are not part of event catch-up: download them again on every reconnect.
        if (state == LinkState.online) unawaited(refresh());
        if (state == LinkState.signedOut) unawaited(_accessEnded());
      }));
    outbox.start();
    connection.start();
    await refresh(); // offline: fails quietly and the last downloaded data stays
    // Catch-up brings only what came after this tablet last listened: a person signing in here
    // (e.g. a manager seeing every table, D-78) needs their tables' lines as they are now.
    if (device.kind == DeviceKind.waiter) await _reloadLines();
  }

  Future<void> stop() async {
    for (final s in _subscriptions) {
      await s.cancel();
    }
    _subscriptions.clear();
    await outbox.stop();
    await connection.stop();
    alerts?.dispose();
    kitchenAlerts?.dispose();
    await _keepAlive?.stop().catchError((Object _) {});
  }

  /// Download the menu, tables and staff names. Never deletes data when offline.
  Future<void> refresh() async {
    try {
      final menu = await _api.menu(_deviceToken);
      final tables = await _api.tables(_deviceToken);
      final staff = await _api.staff(_deviceToken);
      final heldBefore = await _db.tableWaiters();
      await _db.replaceMenu(menu);
      await _db.replaceTables(tables['tables'] as List);
      _staff
        ..clear()
        ..addEntries(staff.staff.map((s) => MapEntry(s.id, s)));
      // A café language changed in the dashboard reaches the tablet here (start or reconnect).
      final cafeLanguage = staff.language;
      if (cafeLanguage != null) await _db.setCafeLanguage(cafeLanguage);
      // Handed over to me while offline: the live notice was missed and catch-up brings only what
      // came after this tablet last listened, so download the rounds sent before (as on a notice).
      final me = _userId;
      final handedToMe = me != null &&
          (tables['tables'] as List).cast<Map<String, dynamic>>().any((t) {
            final was = heldBefore[t['id']];
            return t['waiterId'] == me && was != null && was != me;
          });
      if (handedToMe) await _reloadLines();
    } on NetworkException {
      // keep what we have; we'll try again when the connection is back
    } on ApiException catch (e) {
      if (e.status == 401) await _accessEnded();
    }
  }

  Future<void> _onPush(Map<String, dynamic> push) async {
    voidRequests.apply(push);
    switch (push['type']) {
      case 'table.state':
        await _db.setTableState(push['tableId'] as String, push['state'] as String, push['sessionId'] as String?, push['waiterId'] as String?);
      case 'menu.sold_out':
        await _db.setSoldOut(push['menuItemId'] as String, push['soldOut'] as bool);
      case 'reload':
        await refresh();
        await (device.kind == DeviceKind.station ? _reloadTickets() : _reloadLines());
      case 'table.transferred':
        // A hand-over sends no item events: the rounds sent before it reach this phone only by download.
        await _reloadLines();
      case 'synced':
        clock.learn(push['serverNow'] as int?);
        await _sendPendingLanguage();
      case 'event':
        final event = (push['event'] as Map).cast<String, dynamic>();
        // A kitchen tablet keeps tickets; a waiter's tablet keeps the lines of its tables.
        await (device.kind == DeviceKind.station ? _db.applyTicketEvent(event) : _db.applyItemEvent(event));
    }
    // After the database: the rules read the item's current table, or which tickets are open.
    await alerts?.onPush(push);
    await kitchenAlerts?.onPush(push);
  }

  /// Too much was missed to replay (more than the server's catch-up limit): download the open
  /// tickets instead, then continue catch-up from the download's seq, so anything that happened
  /// while the download travelled is replayed (events are safe to apply twice).
  Future<void> _reloadTickets() async {
    final Map<String, dynamic> download;
    try {
      download = await _api.tickets(_deviceToken);
    } on NetworkException {
      return; // the next reconnect asks again (seq was not advanced)
    } on ApiException catch (e) {
      if (e.status == 401) await _accessEnded();
      return;
    }
    final fresh = await _db.replaceTickets((download['tickets'] as List).cast<Map<String, dynamic>>());
    await _db.setLastSeq(download['seq'] as int); // may go back: what came after it is replayed
    if (fresh.isNotEmpty) kitchenAlerts?.newTicketsDownloaded();
    await connection.resync();
  }

  /// The waiter's half of a reload: download the lines of this waiter's tables, the same way as
  /// _reloadTickets (replace, continue catch-up from the download's seq, then resync).
  Future<void> _reloadLines() async {
    final sessionToken = _sessionToken;
    if (sessionToken == null) return; // not signed in: this tablet has no tables
    final Map<String, dynamic> download;
    try {
      download = await _api.lines(_deviceToken, sessionToken);
    } on NetworkException {
      return; // the next reconnect asks again (seq was not advanced)
    } on ApiException catch (e) {
      if (e.status == 401) await _accessEnded(); // the PIN session ended (or the device was revoked)
      return;
    }
    await _db.replaceServerLines((download['lines'] as List).cast<Map<String, dynamic>>());
    await _db.setLastSeq(download['seq'] as int); // may go back: what came after it is replayed
    await connection.resync();
  }

  /// The signed-in waiter (null on a kitchen tablet).
  final String? _userId;

  /// The waiter taps አማ / EN (F4b). The screen switches from the stored value at once; the server
  /// is told live, and a choice it hasn't confirmed stays "to send" until the next reconnect.
  Future<void> setMyLanguage(String language) async {
    final userId = _userId;
    if (userId == null) return;
    await _db.setMyLanguage(userId, language, pending: true);
    await _sendLanguage(userId, language);
  }

  Future<void> _sendLanguage(String userId, String? language) async {
    final result = await commands.setLanguage(language);
    // Clears "to send" only if nothing newer was chosen meanwhile (one transaction, no gap).
    if (result.error == null) await _db.confirmMyLanguage(userId, language);
  }

  Future<void> _sendPendingLanguage() async {
    final userId = _userId;
    if (userId == null) return;
    for (final (who, language) in await _db.pendingLanguages()) {
      if (who == userId) await _sendLanguage(userId, language);
    }
  }

  Future<void> _accessEnded() async {
    if (_accessEndedReported) return;
    _accessEndedReported = true;
    await _onAccessEnded?.call();
  }
}
