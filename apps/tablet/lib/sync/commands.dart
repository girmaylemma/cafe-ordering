/// Waiter actions that need a live connection (D-18): item taps (delivered, cancel, void) and
/// table actions (close, move, merge, hand over).
///
/// They are NEVER queued: a cancel kept offline could arrive after the kitchen accepted the item,
/// and the waiter would believe it was cancelled. Failing at tap time ("Needs internet") is honest.
library;

import 'dart:async';

import '../ids.dart';
import 'connection.dart';

/// What the screen shows after an action: done, or an error code for [errorText].
class ActionResult {
  const ActionResult.done()
      : error = null,
        retryAfter = null;
  const ActionResult.failed(String this.error, {this.retryAfter});

  /// A server refusal (e.g. ITEMS_NOT_FINISHED), NEEDS_CONNECTION (nothing was sent), or
  /// NO_ANSWER (sent, but the connection dropped: it may have happened; the screen updates
  /// from the server's event if it did).
  final String? error;
  final Duration? retryAfter;
  bool get ok => error == null;
}

class TableCommands extends _LiveCommands {
  TableCommands(super._connection);

  /// The signed-in waiter's own language (F4b); null = follow the café's.
  Future<ActionResult> setLanguage(String? language) => _send({'type': 'staff.language', 'language': language});

  Future<ActionResult> delivered(String itemId) => _item(itemId, {'type': 'delivered'});
  Future<ActionResult> cancel(String itemId) => _item(itemId, {'type': 'cancel'});

  /// A signed-in manager voids directly (the server checks the role, never this tablet, D-57).
  Future<ActionResult> voidItem(String itemId, {required String reason}) => _item(itemId, {'type': 'void', 'reason': reason});

  /// A waiter asks the managers to void (D-101); the request waits until a manager answers.
  Future<ActionResult> requestVoid(String itemId, {required String reason}) =>
      _send({'type': 'void.request', 'requestId': newId(), 'itemId': itemId, 'reason': reason});
  Future<ActionResult> cancelVoidRequest(String requestId) => _send({'type': 'void.request.cancel', 'requestId': requestId});

  /// A manager's answer, from their own phone.
  Future<ActionResult> decideVoid(String requestId, {required bool approve}) =>
      _send({'type': 'void.decide', 'requestId': requestId, 'approve': approve});

  Future<ActionResult> close(String sessionId) => _send({'type': 'session.close', 'sessionId': sessionId});
  Future<ActionResult> move(String sessionId, {required String toTableId}) =>
      _send({'type': 'session.move', 'sessionId': sessionId, 'toTableId': toTableId});
  Future<ActionResult> merge(String sessionId, {required String intoSessionId}) =>
      _send({'type': 'session.merge', 'sessionId': sessionId, 'intoSessionId': intoSessionId});
  Future<ActionResult> handOver(String sessionId, {required String toWaiterId}) =>
      _send({'type': 'session.transfer', 'sessionId': sessionId, 'toWaiterId': toWaiterId});
}

/// A kitchen or bar tablet's taps (F3a). Live only, like the waiter's: an Accept kept offline
/// could arrive after the waiter cancelled, and the kitchen would cook something nobody wants.
class StationCommands extends _LiveCommands {
  StationCommands(super._connection);

  Future<ActionResult> accept(String itemId) => _item(itemId, {'type': 'accept'});
  Future<ActionResult> ready(String itemId) => _item(itemId, {'type': 'ready'});

  /// Undo this station's last tap on the item; the server refuses it after 10 s (UNDO_EXPIRED).
  Future<ActionResult> undo(String itemId) => _item(itemId, {'type': 'undo'});

  /// Mark one of this station's menu items sold out, or back in stock (K-05). Back in stock is
  /// also the undo of a wrong sold-out tap.
  Future<ActionResult> soldOut(String menuItemId, {required bool soldOut}) =>
      _send({'type': 'menu.sold_out', 'menuItemId': menuItemId, 'soldOut': soldOut});
}

/// Sends one command and waits for the server's answer. Never queues (see the top of this file).
abstract class _LiveCommands {
  _LiveCommands(this._connection);
  final Connection _connection;

  Future<ActionResult> _item(String itemId, Map<String, dynamic> command) =>
      _send({'type': 'item.command', 'itemId': itemId, 'command': command});

  /// One tap = one new idempotency key, so a double tap is answered "already done" (D-35).
  Future<ActionResult> _send(Map<String, dynamic> message) async {
    final Map<String, dynamic> result;
    try {
      result = await _connection.send({...message, 'idempotencyKey': newId()});
    } on NotConnected {
      return const ActionResult.failed('NEEDS_CONNECTION');
    } on ConnectionLost {
      return const ActionResult.failed('NO_ANSWER');
    } on TimeoutException {
      return const ActionResult.failed('NO_ANSWER');
    }
    if (result['ok'] == true) return const ActionResult.done();
    final wait = result['retryAfterMs'];
    return ActionResult.failed('${result['error']}', retryAfter: wait is int ? Duration(milliseconds: wait) : null);
  }
}
