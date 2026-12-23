import 'package:flutter_test/flutter_test.dart';
import 'package:phpoc_flutter/services/ledger_state_check.dart';

/// Cross-client ledger state check — E/F wiring (Phase 2, RED).
///
/// Blueprint: docs/planning/CROSS_CLIENT_LEDGER_STATE_CHECK_PHASE1.md
///   Group E5/E6: Flutter handoff reconcile decision (warn-and-defer)
///   Group F2/F3: auto_reconcile_ledger toggle gating
///
/// Expected: RED — `ledgerReconcileAction` does not exist yet.

Map<String, dynamic> _state(String forkType, {int local = 2, int remote = 2}) =>
    <String, dynamic>{
      'remote_exists': true,
      'in_sync': forkType == 'none',
      'fork_type': forkType,
      'fork_index': 1,
      'local_count': local,
      'remote_count': remote,
    };

void main() {
  group('E/F: reconcile decision + auto_reconcile toggle', () {
    test('E5/F2: linear_remote → pull when auto-reconcile on', () {
      expect(
        ledgerReconcileAction(_state('linear_remote'), autoReconcile: true),
        'pull',
      );
    });

    test('F2: linear_local → push when auto-reconcile on', () {
      expect(
        ledgerReconcileAction(_state('linear_local'), autoReconcile: true),
        'push',
      );
    });

    test('E6: divergent → warn (never auto-merge)', () {
      expect(
        ledgerReconcileAction(_state('divergent'), autoReconcile: true),
        'warn',
      );
    });

    test('E6: genesis_mismatch → warn', () {
      expect(
        ledgerReconcileAction(_state('genesis_mismatch'), autoReconcile: true),
        'warn',
      );
    });

    test('F3: linear_remote → warn when auto-reconcile off', () {
      expect(
        ledgerReconcileAction(_state('linear_remote'), autoReconcile: false),
        'warn',
      );
    });

    test('F3: linear_local → warn when auto-reconcile off', () {
      expect(
        ledgerReconcileAction(_state('linear_local'), autoReconcile: false),
        'warn',
      );
    });

    test('in-sync → none', () {
      expect(
        ledgerReconcileAction(_state('none'), autoReconcile: true),
        'none',
      );
    });

    test('remote missing → none', () {
      expect(
        ledgerReconcileAction(
            <String, dynamic>{'remote_exists': false, 'in_sync': false},
            autoReconcile: true),
        'none',
      );
    });
  });
}
