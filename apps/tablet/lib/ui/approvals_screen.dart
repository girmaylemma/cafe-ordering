/// D-101: a manager's Approvals. Every waiting void request, with Approve and Decline. The first
/// manager to answer decides it; the list updates from the server's pushes on every manager's phone.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../l10n/l10n.dart';
import '../l10n/names.dart';
import '../ordering/order_draft.dart';
import '../session/providers.dart';
import '../session/void_requests.dart';
import '../texts.dart';

Future<void> openApprovals(BuildContext context) =>
    Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const ApprovalsScreen()));

class ApprovalsScreen extends ConsumerStatefulWidget {
  const ApprovalsScreen({super.key});
  @override
  ConsumerState<ApprovalsScreen> createState() => _ApprovalsScreenState();
}

class _ApprovalsScreenState extends ConsumerState<ApprovalsScreen> {
  final _busy = <String>{};

  Future<void> _decide(VoidRequest r, {required bool approve}) async {
    final work = await ref.read(workSessionProvider.future);
    if (work == null || !mounted) return;
    setState(() => _busy.add(r.id));
    final result = await work.commands.decideVoid(r.id, approve: approve);
    if (!mounted) return;
    setState(() => _busy.remove(r.id));
    if (!result.ok) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(errorText(context.l10n, result.error!))));
  }

  @override
  Widget build(BuildContext context) {
    final t = context.l10n;
    final lang = Localizations.localeOf(context).languageCode;
    final waiting = ref.watch(voidRequestsProvider).value ?? const <VoidRequest>[];
    return Scaffold(
      appBar: AppBar(title: Text(t.approvalsTitle)),
      body: waiting.isEmpty
          ? Center(child: Text(t.approvalsEmpty))
          : ListView(
              padding: const EdgeInsets.all(12),
              children: [
                for (final r in waiting)
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Text(
                            // Names and numbers only: nothing in this line needs translating.
                            '${r.tableName} · ${r.waiterName} · ${r.qty}× ${primaryName(r.nameEn, r.nameAm, lang)}',
                            style: Theme.of(context).textTheme.titleMedium,
                          ),
                          Text(formatEtb(r.priceSantim * r.qty)),
                          Text(t.approvalsReason(r.reason)),
                          const SizedBox(height: 8),
                          Row(
                            mainAxisAlignment: MainAxisAlignment.end,
                            children: [
                              OutlinedButton(
                                key: Key('decline-${r.id}'),
                                onPressed: _busy.contains(r.id) ? null : () => _decide(r, approve: false),
                                child: Text(t.approvalsDecline),
                              ),
                              const SizedBox(width: 12),
                              FilledButton(
                                key: Key('approve-${r.id}'),
                                onPressed: _busy.contains(r.id) ? null : () => _decide(r, approve: true),
                                child: Text(t.approvalsApprove),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ),
              ],
            ),
    );
  }
}
