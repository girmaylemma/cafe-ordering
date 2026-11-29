/// D-101: the void requests waiting for this phone (all of them on a manager's phone, my own on a
/// waiter's). Kept in memory only: the server is the source of truth and sends the whole list after
/// every sync answer (when something waits), and every change as it happens. So a phone that was
/// locked or offline is right again as soon as it reconnects; nothing is stored on the phone.
library;

import 'dart:async';

class VoidRequest {
  const VoidRequest({
    required this.id,
    required this.itemId,
    required this.tableId,
    required this.tableName,
    required this.waiterId,
    required this.waiterName,
    required this.nameEn,
    required this.nameAm,
    required this.qty,
    required this.priceSantim,
    required this.reason,
    required this.status,
    required this.decidedByName,
  });

  factory VoidRequest.fromJson(Map<String, dynamic> j) => VoidRequest(
        id: j['id'] as String,
        itemId: j['itemId'] as String,
        tableId: j['tableId'] as String,
        tableName: j['tableName'] as String,
        waiterId: j['waiterId'] as String,
        waiterName: j['waiterName'] as String,
        nameEn: j['nameEn'] as String,
        nameAm: j['nameAm'] as String?,
        qty: j['qty'] as int,
        priceSantim: j['priceSantim'] as int,
        reason: j['reason'] as String,
        status: j['status'] as String,
        decidedByName: j['decidedByName'] as String?,
      );

  final String id;
  final String itemId;
  final String tableId;
  final String tableName;
  final String waiterId;
  final String waiterName;
  final String nameEn;
  final String? nameAm;
  final int qty;
  final int priceSantim;
  final String reason;

  /// waiting, approved, declined, cancelled or dropped.
  final String status;
  final String? decidedByName;
}

class VoidRequestBook {
  final _waiting = <String, VoidRequest>{};
  final _changes = StreamController<List<VoidRequest>>.broadcast();

  /// Oldest first.
  List<VoidRequest> get waiting => List.unmodifiable(_waiting.values);
  Stream<List<VoidRequest>> get changes => _changes.stream;

  /// The waiting request for this item, if any.
  VoidRequest? forItem(String itemId) {
    for (final r in _waiting.values) {
      if (r.itemId == itemId) return r;
    }
    return null;
  }

  /// Feed every push here. `synced` (the answer to a sync) clears the list: the server sends
  /// `void.requests` right after it when something still waits.
  void apply(Map<String, dynamic> push) {
    switch (push['type']) {
      case 'synced':
        if (_waiting.isEmpty) return;
        _waiting.clear();
      case 'void.requests':
        _waiting.clear();
        for (final r in (push['requests'] as List).cast<Map<String, dynamic>>()) {
          final request = VoidRequest.fromJson(r);
          _waiting[request.id] = request;
        }
      case 'void.request.changed':
        final request = VoidRequest.fromJson((push['request'] as Map).cast<String, dynamic>());
        if (request.status == 'waiting') {
          _waiting[request.id] = request;
        } else {
          _waiting.remove(request.id);
        }
      default:
        return;
    }
    _changes.add(waiting);
  }

  void dispose() => unawaited(_changes.close());
}
