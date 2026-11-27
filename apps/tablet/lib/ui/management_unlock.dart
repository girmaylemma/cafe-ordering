/// M2 (D-100): opening Management. The password is asked once per sign-in; after that Management
/// opens directly until the manager signs out.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../l10n/l10n.dart';
import '../management/management_controller.dart';
import '../texts.dart';
import 'staff_screen.dart';

/// Open Management: ask for the password if it is still locked, then show the Staff screen.
Future<void> openManagement(BuildContext context, WidgetRef ref) async {
  final state = ref.read(managementProvider);
  var open = state is Unlocked && DateTime.now().isBefore(state.expiresAt);
  if (!open) open = await showDialog<bool>(context: context, builder: (_) => const _UnlockDialog()) == true;
  if (open && context.mounted) {
    await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const StaffScreen()));
  }
}

class _UnlockDialog extends ConsumerStatefulWidget {
  const _UnlockDialog();
  @override
  ConsumerState<_UnlockDialog> createState() => _UnlockDialogState();
}

class _UnlockDialogState extends ConsumerState<_UnlockDialog> {
  final _password = TextEditingController();
  bool _show = false;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _password.dispose();
    super.dispose();
  }

  Future<void> _unlock() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    final code = await ref.read(managementProvider.notifier).unlock(_password.text);
    if (!mounted) return;
    if (code == null) {
      Navigator.of(context).pop(true);
      return;
    }
    final state = ref.read(managementProvider);
    setState(() {
      _busy = false;
      _error = managementErrorText(context.l10n, code, retryAfter: state is Locked ? state.retryAfter : null);
      _password.clear(); // never leave a password in the field after a refusal
      _show = false;
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = context.l10n;
    return AlertDialog(
      title: Text(t.unlockTitle),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(t.unlockHelp),
            const SizedBox(height: 16),
            TextField(
              key: const Key('management-password'),
              controller: _password,
              obscureText: !_show,
              autofocus: true,
              decoration: InputDecoration(border: const OutlineInputBorder(), labelText: t.passwordLabel),
              onChanged: (_) => setState(() => _error = null),
              onSubmitted: (_) => _busy ? null : _unlock(),
            ),
            CheckboxListTile(
              contentPadding: EdgeInsets.zero,
              controlAffinity: ListTileControlAffinity.leading,
              value: _show,
              title: Text(t.passwordShow),
              onChanged: (v) => setState(() => _show = v ?? false),
            ),
            if (_error != null) Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(false), child: Text(t.commonCancel)),
        FilledButton(onPressed: _busy || _password.text.isEmpty ? null : _unlock, child: Text(t.unlockButton)),
      ],
    );
  }
}
