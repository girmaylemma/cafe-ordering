/// Management in the app (M2, D-100). A manager signs in with their password; that session is what
/// the server checks on every management call, so the app keeps no extra token and asks for nothing
/// more. Each call returns null when done, or the server's error code (MANAGEMENT_LOCKED: this
/// session may not manage, e.g. it ended elsewhere: sign in again with the password).
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../auth/auth_controller.dart';

final managementProvider = Provider<ManagementController>(ManagementController.new);

class ManagementController {
  ManagementController(this._ref);
  final Ref _ref;

  /// The staff list, or the error code.
  Future<(List<StaffEntry>?, String?)> staff() async {
    List<StaffEntry>? list;
    final error = await _call((api, keys) async => list = await api.managementStaff(keys));
    return (list, error);
  }

  Future<String?> addWaiter(String name, String pin) => _call((api, keys) => api.addWaiter(keys, name, pin));
  Future<String?> resetPin(String staffId, String pin) => _call((api, keys) => api.resetStaffPin(keys, staffId, pin));
  Future<String?> deactivate(String staffId) => _call((api, keys) => api.deactivateStaff(keys, staffId));

  /// Run a management call with the device token and the session. Null = done, else the error code.
  Future<String?> _call(Future<void> Function(ApiClient api, ManagementKeys keys) action) async {
    final store = _ref.read(credentialStoreProvider);
    final device = await store.loadDevice();
    final session = await store.loadSession();
    if (device == null || session == null) return 'SESSION_ENDED';
    try {
      await action(_ref.read(apiClientProvider), (device: device.token, session: session.sessionToken));
      return null;
    } on ApiException catch (e) {
      return e.code;
    } on NetworkException {
      return 'NEEDS_CONNECTION';
    }
  }
}
