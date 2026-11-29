/// REST calls to the server (server/src/index.ts). Live commands go over the WebSocket (F1b).
library;

import 'dart:convert';

import 'package:http/http.dart' as http;

enum DeviceKind { waiter, station }

class DeviceInfo {
  const DeviceInfo({required this.id, required this.name, required this.kind, required this.stationId});

  factory DeviceInfo.fromJson(Map<String, dynamic> json) => DeviceInfo(
        id: json['id'] as String,
        name: json['name'] as String,
        kind: json['kind'] == 'station' ? DeviceKind.station : DeviceKind.waiter,
        stationId: json['stationId'] as String?,
      );

  final String id;
  final String name;
  final DeviceKind kind;

  /// "kitchen" or "bar" for station tablets; null for waiter tablets.
  final String? stationId;

  Map<String, dynamic> toJson() => {'id': id, 'name': name, 'kind': kind.name, 'stationId': stationId};
}

class PairResult {
  const PairResult(this.token, this.device);
  final String token;
  final DeviceInfo device;
}

class StaffMember {
  const StaffMember({required this.id, required this.name, required this.role, this.language});
  factory StaffMember.fromJson(Map<String, dynamic> json) => StaffMember(
        id: json['id'] as String,
        name: json['name'] as String,
        // No owner role since migration 8 (D-97): every owner became a manager, but a phone signed in
        // before that still has 'owner' saved. Read it as what it is now (the server checks every action).
        role: switch (json['role'] as String) { 'owner' => 'manager', final role => role },
        language: json['language'] as String?, // missing (older server or saved session): null
      );
  final String id;
  final String name;
  final String role;

  /// Their own language ('am' or 'en'), or null to follow the café's (F4b).
  final String? language;
  Map<String, dynamic> toJson() => {'id': id, 'name': name, 'role': role, 'language': language};
}

/// GET /staff: the names for the PIN screen and the café's language (F4b; null from an older server).
class StaffDownload {
  const StaffDownload({required this.staff, required this.language});
  final List<StaffMember> staff;
  final String? language;
}

/// The three keys a management call needs (M2): the tablet, the PIN session, the management token.
typedef ManagementKeys = ({String device, String session, String management});

/// One person on the Staff screen (M2). No PIN data ever comes from the server.
class StaffEntry {
  const StaffEntry({required this.id, required this.name, required this.role, required this.active, this.language});
  factory StaffEntry.fromJson(Map<String, dynamic> json) => StaffEntry(
        id: json['id'] as String,
        name: json['name'] as String,
        role: json['role'] as String,
        active: json['active'] as bool,
        language: json['language'] as String?,
      );
  final String id;
  final String name;
  final String role;
  final bool active;

  /// Their own language, or null when they follow the café's.
  final String? language;
}

class SessionResult {
  const SessionResult({required this.sessionToken, required this.user, this.mustChangePin = false});
  final String sessionToken;
  final StaffMember user;

  /// The PIN was set by someone else: choose your own before anything else (M1a).
  final bool mustChangePin;
}

/// The server answered with an error code (e.g. INVALID_CODE, LOCKED, UNAUTHORIZED_DEVICE).
class ApiException implements Exception {
  const ApiException(this.status, this.code, {this.retryAfter});
  final int status;
  final String code;

  /// For LOCKED: how long until the PIN can be tried again.
  final Duration? retryAfter;

  @override
  String toString() => 'ApiException($status, $code)';
}

/// The server could not be reached (no Wi-Fi, server down). The app shows "no connection".
class NetworkException implements Exception {
  const NetworkException(this.message);
  final String message;
  @override
  String toString() => 'NetworkException($message)';
}

class ApiClient {
  ApiClient(this._http, this._base);

  final http.Client _http;
  final Uri _base;

  Future<PairResult> pair(String code) async {
    final json = await _send('POST', '/devices/pair', body: {'code': code});
    return PairResult(json['token'] as String, DeviceInfo.fromJson(json['device'] as Map<String, dynamic>));
  }

  Future<StaffDownload> staff(String deviceToken) async {
    final json = await _send('GET', '/staff', deviceToken: deviceToken);
    return StaffDownload(
      staff: (json['staff'] as List).map((s) => StaffMember.fromJson(s as Map<String, dynamic>)).toList(),
      language: json['language'] as String?,
    );
  }

  /// PIN sign-in, checked only by the server (D-10).
  Future<SessionResult> signIn(String deviceToken, String userId, String pin) async {
    final json = await _send('POST', '/auth/pin', deviceToken: deviceToken, body: {'userId': userId, 'pin': pin});
    return SessionResult(
      sessionToken: json['sessionToken'] as String,
      user: StaffMember.fromJson(json['user'] as Map<String, dynamic>),
      mustChangePin: json['mustChangePin'] == true, // missing from an older server: false
    );
  }

  /// A manager's sign-in, with their password (D-100): the session may open Management.
  Future<SessionResult> passwordSignIn(String deviceToken, String userId, String password) async {
    final json = await _send('POST', '/auth/password', deviceToken: deviceToken, body: {'userId': userId, 'password': password});
    return SessionResult(
      sessionToken: json['sessionToken'] as String,
      user: StaffMember.fromJson(json['user'] as Map<String, dynamic>),
      mustChangePin: false, // a temporary PIN never holds back a password sign-in
    );
  }

  /// Change your own PIN (M1a); also the way out of a temporary one. Throws [ApiException] with
  /// INVALID_CREDENTIALS, LOCKED, INVALID_PIN, SAME_PIN or SESSION_ENDED.
  Future<void> changePin(String deviceToken, String sessionToken, String currentPin, String newPin) async {
    await _send('POST', '/auth/pin/change',
        deviceToken: deviceToken, sessionToken: sessionToken, body: {'currentPin': currentPin, 'newPin': newPin});
  }

  // ---------- Management (M2, D-100): the manager's password unlocks it once per sign-in ----------

  /// Returns the management token (keep it in memory only) and when it expires (with the session).
  Future<({String token, DateTime expiresAt})> unlockManagement(String deviceToken, String sessionToken, String password) async {
    final json = await _send('POST', '/app/admin/unlock', deviceToken: deviceToken, sessionToken: sessionToken, body: {'password': password});
    return (token: json['managementToken'] as String, expiresAt: DateTime.fromMillisecondsSinceEpoch(json['expiresAt'] as int));
  }

  Future<List<StaffEntry>> managementStaff(ManagementKeys keys) async {
    final json = await _send('GET', '/app/admin/staff', deviceToken: keys.device, sessionToken: keys.session, managementToken: keys.management);
    return [for (final s in json['staff'] as List) StaffEntry.fromJson(s as Map<String, dynamic>)];
  }

  Future<void> addWaiter(ManagementKeys keys, String name, String pin) async {
    await _send('POST', '/app/admin/staff',
        deviceToken: keys.device, sessionToken: keys.session, managementToken: keys.management, body: {'name': name, 'role': 'waiter', 'pin': pin});
  }

  Future<void> resetStaffPin(ManagementKeys keys, String staffId, String pin) async {
    await _send('POST', '/app/admin/staff/${Uri.encodeComponent(staffId)}/pin',
        deviceToken: keys.device, sessionToken: keys.session, managementToken: keys.management, body: {'pin': pin});
  }

  Future<void> deactivateStaff(ManagementKeys keys, String staffId) async {
    await _send('POST', '/app/admin/staff/${Uri.encodeComponent(staffId)}/deactivate',
        deviceToken: keys.device, sessionToken: keys.session, managementToken: keys.management, body: const {});
  }

  Future<void> signOut(String deviceToken, String sessionToken) async {
    await _send('POST', '/auth/sign-out', deviceToken: deviceToken, sessionToken: sessionToken, body: const {});
  }

  Future<Map<String, dynamic>> menu(String deviceToken) => _send('GET', '/menu', deviceToken: deviceToken);

  Future<Map<String, dynamic>> tables(String deviceToken) => _send('GET', '/tables', deviceToken: deviceToken);

  /// A kitchen or bar tablet's open rounds plus the newest event number: {tickets, seq}.
  /// Only when catch-up was too long to replay (reload).
  Future<Map<String, dynamic>> tickets(String deviceToken) => _send('GET', '/tickets', deviceToken: deviceToken);

  /// The lines of the signed-in waiter's open tables, when catch-up is too long (reload).
  Future<Map<String, dynamic>> lines(String deviceToken, String sessionToken) =>
      _send('GET', '/lines', deviceToken: deviceToken, sessionToken: sessionToken);

  Future<Map<String, dynamic>> _send(
    String method,
    String path, {
    String? deviceToken,
    String? sessionToken,
    String? managementToken,
    Map<String, Object?>? body,
  }) async {
    final request = http.Request(method, _base.resolve(path));
    if (deviceToken != null) request.headers['Authorization'] = 'Bearer $deviceToken';
    if (managementToken != null) request.headers['X-Management-Token'] = managementToken;
    if (sessionToken != null) request.headers['X-Staff-Session'] = sessionToken;
    if (body != null) {
      request.headers['Content-Type'] = 'application/json';
      request.body = jsonEncode(body);
    }

    final http.Response response;
    try {
      response = await http.Response.fromStream(await _http.send(request)).timeout(const Duration(seconds: 15));
    } on http.ClientException catch (e) {
      throw NetworkException(e.message);
    } on Exception catch (e) {
      throw NetworkException(e.toString());
    }

    final decoded = response.body.isEmpty ? <String, dynamic>{} : _decode(response.body);
    if (response.statusCode >= 200 && response.statusCode < 300) return decoded;
    final retryMs = decoded['retryAfterMs'];
    throw ApiException(
      response.statusCode,
      decoded['error'] is String ? decoded['error'] as String : 'HTTP_${response.statusCode}',
      retryAfter: retryMs is int ? Duration(milliseconds: retryMs) : null,
    );
  }

  Map<String, dynamic> _decode(String text) {
    try {
      final value = jsonDecode(text);
      return value is Map<String, dynamic> ? value : <String, dynamic>{};
    } on FormatException {
      return <String, dynamic>{};
    }
  }
}
