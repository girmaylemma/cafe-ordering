import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../auth/auth_controller.dart';
import '../l10n/l10n.dart';
import '../texts.dart';

/// Sign-in: tap your name, then a waiter types their PIN and a manager their password (D-100).
/// Both are checked only by the server (D-10).
class PinScreen extends ConsumerStatefulWidget {
  const PinScreen({super.key, required this.state});
  final NeedsSignIn state;

  @override
  ConsumerState<PinScreen> createState() => _PinScreenState();
}

class _PinScreenState extends ConsumerState<PinScreen> {
  late Future<List<StaffMember>> _staff;
  StaffMember? _selected;
  final _pin = TextEditingController(); // the PIN, or a manager's password
  bool _busy = false;
  bool _showPassword = false;

  bool get _isManager => _selected?.role == 'manager';

  @override
  void initState() {
    super.initState();
    _staff = ref.read(authControllerProvider.notifier).staff();
  }

  @override
  void dispose() {
    _pin.dispose();
    super.dispose();
  }

  Future<void> _signIn() async {
    final user = _selected;
    if (user == null || _busy) return;
    setState(() => _busy = true);
    final secret = _pin.text;
    _pin.clear(); // never leave a PIN or password on screen, whatever happens
    _showPassword = false;
    final auth = ref.read(authControllerProvider.notifier);
    await (_isManager ? auth.signInWithPassword(user.id, secret) : auth.signIn(user.id, secret));
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final error = widget.state.error;
    return Scaffold(
      appBar: AppBar(title: Text(widget.state.device.name)),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 480),
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: _selected == null ? _whoAreYou(context) : _enterPin(context, error),
          ),
        ),
      ),
    );
  }

  Widget _whoAreYou(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(context.l10n.pinTitle, style: Theme.of(context).textTheme.headlineMedium, textAlign: TextAlign.center),
        const SizedBox(height: 16),
        Expanded(
          child: FutureBuilder<List<StaffMember>>(
            future: _staff,
            builder: (context, snapshot) {
              if (snapshot.hasError) return Center(child: Text(errorText(context.l10n, 'NETWORK')));
              final staff = snapshot.data;
              if (staff == null) return const Center(child: CircularProgressIndicator());
              return ListView(
                children: [
                  for (final s in staff)
                    Card(
                      child: ListTile(
                        title: Text(s.name, style: const TextStyle(fontSize: 22)),
                        minTileHeight: 64, // big touch targets (design §5)
                        onTap: () => setState(() {
                          _selected = s;
                          _pin.clear();
                          _showPassword = false;
                        }),
                      ),
                    ),
                ],
              );
            },
          ),
        ),
      ],
    );
  }

  Widget _enterPin(BuildContext context, String? error) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(_selected!.name, style: Theme.of(context).textTheme.headlineMedium, textAlign: TextAlign.center),
        const SizedBox(height: 16),
        if (_isManager) ...[
          TextField(
            key: const Key('password'),
            controller: _pin,
            autofocus: true,
            obscureText: !_showPassword,
            // A phone keyboard must never change a password while it is typed.
            autocorrect: false,
            enableSuggestions: false,
            keyboardType: TextInputType.visiblePassword,
            decoration: InputDecoration(border: const OutlineInputBorder(), labelText: context.l10n.passwordLabel),
            onSubmitted: (_) => _signIn(),
          ),
          CheckboxListTile(
            contentPadding: EdgeInsets.zero,
            controlAffinity: ListTileControlAffinity.leading,
            value: _showPassword,
            title: Text(context.l10n.passwordShow),
            onChanged: (v) => setState(() => _showPassword = v ?? false),
          ),
        ] else
          TextField(
            key: const Key('pin'),
            controller: _pin,
            autofocus: true,
            obscureText: true,
            keyboardType: TextInputType.number,
            inputFormatters: [FilteringTextInputFormatter.digitsOnly, LengthLimitingTextInputFormatter(6)],
            textAlign: TextAlign.center,
            style: const TextStyle(fontSize: 32, letterSpacing: 12),
            decoration: InputDecoration(border: const OutlineInputBorder(), labelText: context.l10n.pinLabel),
            onSubmitted: (_) => _signIn(),
          ),
        if (error != null) ...[
          const SizedBox(height: 12),
          Text(
            // A wrong password is not a wrong PIN: the PIN texts would mislead a manager.
            (_isManager ? managementErrorText : errorText)(context.l10n, error, retryAfter: widget.state.retryAfter),
            style: TextStyle(color: Theme.of(context).colorScheme.error),
            textAlign: TextAlign.center,
          ),
        ],
        const SizedBox(height: 24),
        FilledButton(onPressed: _busy ? null : _signIn, child: Padding(padding: const EdgeInsets.all(12), child: Text(context.l10n.pinSignIn))),
        TextButton(onPressed: () => setState(() => _selected = null), child: Text(context.l10n.pinNotYou)),
      ],
    );
  }
}
