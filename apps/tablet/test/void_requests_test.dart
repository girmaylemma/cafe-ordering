/// D-101: the void requests this phone knows about. The server is the source of truth: it sends the
/// whole list after every sync answer (when something waits) and every change as it happens.
library;

import 'package:cafe_tablet/session/void_requests.dart';
import 'package:flutter_test/flutter_test.dart';

Map<String, dynamic> request(String id, {String status = 'waiting', String waiterId = 'hana'}) => {
      'id': id,
      'itemId': 'i-$id',
      'tableId': 't7',
      'tableName': 'Table 7',
      'waiterId': waiterId,
      'waiterName': 'Hana',
      'nameEn': 'Tibs',
      'nameAm': 'ጥብስ',
      'qty': 2,
      'priceSantim': 32000,
      'reason': 'spilled',
      'status': status,
      'decidedBy': status == 'waiting' ? null : 'meron',
      'decidedByName': status == 'waiting' ? null : 'Meron',
    };

void main() {
  test('the list after a sync replaces what was there; a sync answer with nothing waiting clears it', () async {
    final book = VoidRequestBook();
    final seen = <List<VoidRequest>>[];
    book.changes.listen(seen.add);

    book.apply({'type': 'void.requests', 'requests': [request('a'), request('b')]});
    expect(book.waiting.map((r) => r.id), ['a', 'b']);
    expect(book.waiting.first.qty, 2);
    expect(book.waiting.first.nameAm, 'ጥብስ');

    book.apply({'type': 'synced'});
    expect(book.waiting, isEmpty);
    await Future<void>.delayed(Duration.zero);
    expect(seen.map((l) => l.length), [2, 0]);
  });

  test('a change adds a waiting request and removes a decided one; other pushes do nothing', () {
    final book = VoidRequestBook();
    book.apply({'type': 'void.request.changed', 'request': request('a')});
    book.apply({'type': 'void.request.changed', 'request': request('b')});
    expect(book.waiting.map((r) => r.id), ['a', 'b']);

    book.apply({'type': 'void.request.changed', 'request': request('a', status: 'approved')});
    book.apply({'type': 'table.state', 'tableId': 't7'});

    expect(book.waiting.map((r) => r.id), ['b']);
    expect(book.forItem('i-b')?.id, 'b');
    expect(book.forItem('i-a'), isNull);
  });
}
