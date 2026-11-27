/// Management in the app (M2, D-100). A manager types their password once per sign-in; the server
/// answers with a management token, kept here IN MEMORY ONLY and sent with every management call.
/// It is forgotten when the server says MANAGEMENT_LOCKED, when it expires (with the PIN session),
/// or when the signed-in person changes (sign-out).
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../auth/auth_controller.dart';
import '../session/providers.dart';

sealed class ManagementState {
  const ManagementState();
}

/// Management needs the password. [error]: why the last unlock or action failed, if it did.
class Locked extends ManagementState {
  const Locked({this.error, this.retryAfter});
  final String? error;

  /// For LOCKED (5 wrong passwords): how long until the password can be tried again.
  final Duration? retryAfter;
}

class Unlocked extends ManagementState {
  const Unlocked(this.expiresAt);
  final DateTime expiresAt;
}

final managementProvider = NotifierProvider<ManagementController, ManagementState>(ManagementController.new);

class ManagementController extends Notifier<ManagementState> {
  String? _token;
  DateTime? _expiresAt;

  @override
  ManagementState build() {
    // A different person (or nobody) signed in: forget the token. Only the person's id is watched,
    // so a small change (e.g. "sign-out refused") does not lock Management.
    ref.watch(currentUserProvider.select((user) => user?.id));
    _token = null;
    _expiresAt = null;
    return const Locked();
  }

  /// Unlock with the password. Returns null when unlocked, else the error code (also in the state).
  Future<String?> unlock(String password) async {
    final keys = await _deviceAndSession();
    if (keys == null) return _lock('SESSION_ENDED');
    try {
      final result = await ref.read(apiClientProvider).unlockManagement(keys.device, keys.session, password);
      _token = result.token;
      _expiresAt = result.expiresAt;
      state = Unlocked(result.expiresAt);
      return null;
    } on ApiException catch (e) {
      return _lock(e.code, retryAfter: e.retryAfter);
    } on NetworkException {
      return _lock('NEEDS_CONNECTION');
    }
  }

  /// The staff list, or the error code.
  Future<(List<StaffEntry>?, String?)> staff() async {
    List<StaffEntry>? list;
    final error = await _call((api, keys) async => list = await api.managementStaff(keys));
    return (list, error);
  }

  Future<String?> addWaiter(String name, String pin) => _call((api, keys) => api.addWaiter(keys, name, pin));
  Future<String?> resetPin(String staffId, String pin) => _call((api, keys) => api.resetStaffPin(keys, staffId, pin));
  Future<String?> deactivate(String staffId) => _call((api, keys) => api.deactivateStaff(keys, staffId));

  /// Run a management call with the three keys. Null = done, else the error code.
  Future<String?> _call(Future<void> Function(ApiClient api, ManagementKeys keys) action) async {
    final token = _token;
    final expiresAt = _expiresAt;
    if (token == null || expiresAt == null || !DateTime.now().isBefore(expiresAt)) return _lock('MANAGEMENT_LOCKED');
    final keys = await _deviceAndSession();
    if (keys == null) return _lock('SESSION_ENDED');
    try {
      await action(ref.read(apiClientProvider), (device: keys.device, session: keys.session, management: token));
      return null;
    } on ApiException catch (e) {
      if (e.code == 'MANAGEMENT_LOCKED') return _lock(e.code);
      return e.code; // a refusal of this one action (e.g. FORBIDDEN): Management stays open
    } on NetworkException {
      return 'NEEDS_CONNECTION';
    }
  }

  Future<({String device, String session})?> _deviceAndSession() async {
    final store = ref.read(credentialStoreProvider);
    final device = await store.loadDevice();
    final session = await store.loadSession();
    if (device == null || session == null) return null;
    return (device: device.token, session: session.sessionToken);
  }

  String _lock(String code, {Duration? retryAfter}) {
    _token = null;
    _expiresAt = null;
    state = Locked(error: code, retryAfter: retryAfter);
    return code;
  }
}
