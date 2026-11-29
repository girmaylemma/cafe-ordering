/// M2 (D-100): the Staff screen in Management. Everyone with role, language and status; add a waiter
/// (temporary PIN), reset a waiter's PIN (temporary again), deactivate a waiter. Managers manage
/// waiters only (the server's rule); managers and inactive people have no actions here.
library;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../l10n/l10n.dart';
import '../management/management_controller.dart';
import '../texts.dart';

final _waiterPin = RegExp(r'^\d{4,6}$');

/// Open Management (managers only: the floor map menu shows it to them). Their password sign-in is
/// all the server needs, so it opens straight to the Staff screen (D-100).
Future<void> openManagement(BuildContext context) =>
    Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const StaffScreen()));

class StaffScreen extends ConsumerStatefulWidget {
  const StaffScreen({super.key});
  @override
  ConsumerState<StaffScreen> createState() => _StaffScreenState();
}

class _StaffScreenState extends ConsumerState<StaffScreen> {
  List<StaffEntry>? _staff;
  final _name = TextEditingController();
  final _pin = TextEditingController();
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _name.dispose();
    _pin.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final (staff, error) = await ref.read(managementProvider).staff();
    if (!mounted) return;
    if (staff != null) setState(() => _staff = staff);
    if (error != null) _say(managementErrorText(context.l10n, error));
  }

  void _say(String text) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));

  /// Run one action; on success say [done] and reload the list. Returns whether it worked.
  Future<bool> _run(Future<String?> Function(ManagementController m) action, String done) async {
    setState(() => _busy = true);
    final error = await action(ref.read(managementProvider));
    if (!mounted) return false;
    setState(() => _busy = false);
    if (error != null) {
      _say(managementErrorText(context.l10n, error)); // what was typed stays
      return false;
    }
    _say(done);
    await _load();
    return true;
  }

  Future<void> _add() async {
    final name = _name.text.trim();
    final ok = await _run((m) => m.addWaiter(name, _pin.text), context.l10n.staffAdded(name));
    if (ok) {
      _name.clear();
      _pin.clear();
    }
  }

  Future<void> _resetPin(StaffEntry person) async {
    final t = context.l10n;
    final pin = await showDialog<String>(context: context, builder: (_) => _ResetPinDialog(name: person.name));
    if (pin == null || !mounted) return;
    await _run((m) => m.resetPin(person.id, pin), t.staffPinReset(person.name));
  }

  Future<void> _deactivate(StaffEntry person) async {
    final t = context.l10n;
    final sure = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        content: Text(t.staffDeactivateConfirm(person.name)),
        actions: [
          TextButton(onPressed: () => Navigator.of(context).pop(false), child: Text(t.commonCancel)),
          FilledButton(onPressed: () => Navigator.of(context).pop(true), child: Text(t.staffDeactivate)),
        ],
      ),
    );
    if (sure != true || !mounted) return;
    await _run((m) => m.deactivate(person.id), t.staffDeactivated(person.name));
  }

  @override
  Widget build(BuildContext context) {
    final t = context.l10n;
    final canAdd = !_busy && _name.text.trim().isNotEmpty && _waiterPin.hasMatch(_pin.text);
    return Scaffold(
      appBar: AppBar(title: Text(t.staffTitle)),
      body: ListView(
        padding: const EdgeInsets.all(12),
        children: [
          Card(
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(t.staffAddWaiter, style: Theme.of(context).textTheme.titleMedium),
                  const SizedBox(height: 8),
                  TextField(
                    key: const Key('staff-name'),
                    controller: _name,
                    maxLength: 60,
                    decoration: InputDecoration(border: const OutlineInputBorder(), labelText: t.staffName),
                    onChanged: (_) => setState(() {}),
                  ),
                  TextField(
                    key: const Key('staff-pin'),
                    controller: _pin,
                    keyboardType: TextInputType.number,
                    inputFormatters: [FilteringTextInputFormatter.digitsOnly, LengthLimitingTextInputFormatter(6)],
                    decoration: InputDecoration(border: const OutlineInputBorder(), labelText: t.staffTemporaryPin),
                    onChanged: (_) => setState(() {}),
                  ),
                  const SizedBox(height: 8),
                  FilledButton(key: const Key('staff-add'), onPressed: canAdd ? _add : null, child: Text(t.staffAdd)),
                ],
              ),
            ),
          ),
          const SizedBox(height: 8),
          if (_staff == null) const Center(child: Padding(padding: EdgeInsets.all(24), child: CircularProgressIndicator())),
          for (final person in _staff ?? const <StaffEntry>[]) _row(context, person),
        ],
      ),
    );
  }

  Widget _row(BuildContext context, StaffEntry person) {
    final t = context.l10n;
    final role = person.role == 'manager' ? t.roleManager : t.roleWaiter;
    final language = person.language == null ? t.staffCafeDefault : (languageNames[person.language] ?? person.language!);
    final parts = [role, language, if (!person.active) t.staffInactive];
    final actionable = person.active && person.role == 'waiter';
    return ListTile(
      enabled: person.active,
      title: Text(person.name),
      subtitle: Text(parts.join(' · ')),
      trailing: !actionable
          ? null
          : Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                IconButton(key: Key('reset-${person.id}'), tooltip: t.staffResetPin, icon: const Icon(Icons.pin), onPressed: _busy ? null : () => _resetPin(person)),
                IconButton(
                  key: Key('deactivate-${person.id}'),
                  tooltip: t.staffDeactivate,
                  icon: const Icon(Icons.person_off),
                  onPressed: _busy ? null : () => _deactivate(person),
                ),
              ],
            ),
    );
  }
}

class _ResetPinDialog extends StatefulWidget {
  const _ResetPinDialog({required this.name});
  final String name;
  @override
  State<_ResetPinDialog> createState() => _ResetPinDialogState();
}

class _ResetPinDialogState extends State<_ResetPinDialog> {
  final _pin = TextEditingController();

  @override
  void dispose() {
    _pin.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = context.l10n;
    return AlertDialog(
      title: Text(t.staffResetPinTitle(widget.name)),
      content: TextField(
        key: const Key('reset-pin'),
        controller: _pin,
        autofocus: true,
        keyboardType: TextInputType.number,
        inputFormatters: [FilteringTextInputFormatter.digitsOnly, LengthLimitingTextInputFormatter(6)],
        decoration: InputDecoration(border: const OutlineInputBorder(), labelText: t.staffTemporaryPin),
        onChanged: (_) => setState(() {}),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: Text(t.commonCancel)),
        FilledButton(onPressed: _waiterPin.hasMatch(_pin.text) ? () => Navigator.of(context).pop(_pin.text) : null, child: Text(t.pinSave)),
      ],
    );
  }
}
