import 'package:flutter/material.dart';

import '../sync/commands.dart';
import '../l10n/l10n.dart';
import '../texts.dart';

/// Void an item the kitchen already accepted (D-57, D-101): a reason, and a manager's approval.
/// A signed-in manager voids directly. A waiter asks the managers: the request waits until a manager
/// answers on their own phone, and the waiter keeps working. No PIN is typed here.
///
/// The dialog sends the command itself, so a refusal keeps it open (the reason stays typed).
/// Returns true when it was voided (manager) or asked (waiter).
Future<bool> showVoidDialog(
  BuildContext context, {
  required String itemName,
  required bool signedInAsManager,
  required Future<ActionResult> Function(String reason) send,
}) async =>
    await showDialog<bool>(
      context: context,
      builder: (_) => _VoidDialog(itemName: itemName, signedInAsManager: signedInAsManager, send: send),
    ) ??
    false;

class _VoidDialog extends StatefulWidget {
  const _VoidDialog({required this.itemName, required this.signedInAsManager, required this.send});
  final String itemName;
  final bool signedInAsManager;
  final Future<ActionResult> Function(String reason) send;

  @override
  State<_VoidDialog> createState() => _VoidDialogState();
}

class _VoidDialogState extends State<_VoidDialog> {
  final _reason = TextEditingController();
  String? _error;
  bool _sending = false;

  @override
  void initState() {
    super.initState();
    _reason.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _reason.dispose();
    super.dispose();
  }

  bool get _ready => !_sending && _reason.text.trim().isNotEmpty;

  Future<void> _submit() async {
    setState(() {
      _sending = true;
      _error = null;
    });
    final result = await widget.send(_reason.text.trim());
    if (!mounted) return;
    if (result.ok) {
      Navigator.of(context).pop(true);
      return;
    }
    setState(() {
      _sending = false;
      _error = errorText(context.l10n, result.error!, retryAfter: result.retryAfter);
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = context.l10n;
    return AlertDialog(
      title: Text(t.voidTitle(widget.itemName)),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            TextField(
              key: const Key('void-reason'),
              controller: _reason,
              maxLength: 200,
              decoration: InputDecoration(labelText: t.voidReason),
            ),
            if (_error != null) Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: _sending ? null : () => Navigator.of(context).pop(false), child: Text(t.commonBack)),
        FilledButton(onPressed: _ready ? _submit : null, child: Text(widget.signedInAsManager ? t.voidButton : t.voidAskManager)),
      ],
    );
  }
}
