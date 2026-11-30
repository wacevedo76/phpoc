/// Shared date/time/duration formatters used by screens.
///
/// All methods are static to allow import-and-use without instantiation.
class FormatUtils {
  FormatUtils._(); // no instances

  /// Three-letter month abbreviations (Jan–Dec).
  static const monthAbbr = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];

  /// Parse a YYYY-MM-DD date string into (year, month, day).
  /// Returns null if the string is not a valid ISO date.
  static ({int year, int month, int day})? parseIsoDateStr(String dateStr) {
    final parts = dateStr.split('-');
    if (parts.length != 3) return null;
    final y = int.tryParse(parts[0]);
    final m = int.tryParse(parts[1]);
    final d = int.tryParse(parts[2]);
    if (y == null || m == null || d == null) return null;
    return (year: y, month: m, day: d);
  }

  /// Full date-time: "2026-07-21 15:37"
  static String dateTime(DateTime dt) =>
      '${dt.year}-${dt.month.toString().padLeft(2, '0')}-'
      '${dt.day.toString().padLeft(2, '0')} '
      '${dt.hour.toString().padLeft(2, '0')}:'
      '${dt.minute.toString().padLeft(2, '0')}';

  /// Human-friendly date: "Jul 21, 2026"
  static String date(DateTime dt) =>
      '${monthAbbr[dt.month - 1]} ${dt.day}, ${dt.year}';

  /// Short numeric date: "7/21/2026"
  static String dateShort(DateTime dt) => '${dt.month}/${dt.day}/${dt.year}';

  /// Time only: "15:37"
  static String time(DateTime dt) =>
      '${dt.hour.toString().padLeft(2, '0')}:'
      '${dt.minute.toString().padLeft(2, '0')}';

  /// Compact duration: "2h 15m" or "45m"
  static String duration(Duration d) {
    final hours = d.inHours;
    final minutes = d.inMinutes.remainder(60);
    if (hours > 0) return '${hours}h ${minutes}m';
    return '${minutes}m';
  }

  /// Compute active wall-time (ms) minus all completed pause intervals.
  ///
  /// Returns 0 when [endEpoch] or [startEpoch] is null, and floors a
  /// negative result (pauses exceeding wall time) to 0. Open pauses
  /// (with a null stop) are ignored. Pure helper extracted from the retired
  /// legacy `LocalCache` class; used by row-level staging duration math.
  static int computeDurationMsec(int? startEpoch, int? endEpoch, List pauses) {
    if (endEpoch == null || startEpoch == null) return 0;
    int totalPauseMs = 0;
    for (final p in pauses) {
      if (p is Map) {
        final stop = p['pause_stop'];
        final start = p['pause_start'];
        if (stop != null && start != null) {
          totalPauseMs += (stop as int) - (start as int);
        }
      }
    }
    final result = endEpoch - startEpoch - totalPauseMs;
    return result < 0 ? 0 : result;
  }

  /// Convert epoch seconds to ISO date string (YYYY-MM-DD).
  /// Returns "1970-01-01" for epochSeconds ≤ 0.
  static String epochToIsoDate(int epochSeconds) {
    if (epochSeconds <= 0) return '1970-01-01';
    final dt = DateTime.fromMillisecondsSinceEpoch(
      epochSeconds * 1000,
      isUtc: true,
    );
    return '${dt.year.toString().padLeft(4, '0')}'
        '-${dt.month.toString().padLeft(2, '0')}'
        '-${dt.day.toString().padLeft(2, '0')}';
  }

  /// Convert epoch milliseconds to ISO date string (YYYY-MM-DD).
  /// Returns "unknown" for null, "1970-01-01" for 0 or negative.
  static String epochToDateStr(int? epochMs) {
    if (epochMs == null) return 'unknown';
    if (epochMs <= 0) return '1970-01-01';
    final dt = DateTime.fromMillisecondsSinceEpoch(epochMs, isUtc: true);
    return '${dt.year.toString().padLeft(4, '0')}'
        '-${dt.month.toString().padLeft(2, '0')}'
        '-${dt.day.toString().padLeft(2, '0')}';
  }

  /// Sort staging entry DTOs most-recent-first by `start_epoch` (descending),
  /// tie-broken by `activity_id` (ascending) for a deterministic order.
  static void sortEntriesMostRecentFirst(List<Map<String, dynamic>> entries) {
    entries.sort((a, b) {
      final sa = a['start_epoch'] as int? ?? 0;
      final sb = b['start_epoch'] as int? ?? 0;
      final byTime = sb.compareTo(sa);
      if (byTime != 0) return byTime;
      final ia = (a['activity_id'] as String?) ?? '';
      final ib = (b['activity_id'] as String?) ?? '';
      return ia.compareTo(ib);
    });
  }
}
