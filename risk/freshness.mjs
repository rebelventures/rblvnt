// Pure freshness & publication-lag assessment for Cross-Asset Risk Monitor and Recovery Thrust.
// Never advances observation dates artificially; separates upstream observation dates from refresh execution time.
const DAY_MS = 86400000;
const HOUR_MS = 3600000;

export function parseIsoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const ms = Date.parse(s + 'T00:00:00Z');
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === s ? ms : null;
}

export function businessDaysBetween(fromIso, toIso) {
  const fromMs = parseIsoDate(fromIso);
  const toMs = parseIsoDate(toIso);
  if (fromMs === null || toMs === null) return null;
  if (fromMs >= toMs) return 0;
  let count = 0;
  for (let ms = fromMs + DAY_MS; ms <= toMs; ms += DAY_MS) {
    const day = new Date(ms).getUTCDay();
    if (day !== 0 && day !== 6) count++;
  }
  return count;
}

export function formatUtcTimestamp(iso) {
  if (typeof iso !== 'string') return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return '<1m ago';
  if (mins < 60) return mins + 'm ago';
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 48) return hours + 'h' + (remMins ? ' ' + remMins + 'm' : '') + ' ago';
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return days + 'd' + (remHours ? ' ' + remHours + 'h' : '') + ' ago';
}

// Weekday-only GitHub Actions crons (Mon-Fri 23:37 / 23:43 UTC) have a 72h weekend gap plus queue jitter.
export function maxExpectedRefreshAgeMs(now = Date.now()) {
  const d = new Date(now);
  const day = d.getUTCDay();
  const hour = d.getUTCHours();
  if (day === 6 || day === 0 || day === 1 || (day === 2 && hour < 6)) return 84 * HOUR_MS;
  return 36 * HOUR_MS;
}

export function latestSourceDateOf(latestDates) {
  if (!latestDates || typeof latestDates !== 'object') return null;
  const dates = Object.values(latestDates).filter(d => parseIsoDate(d) !== null).sort();
  return dates.at(-1) || null;
}

export function assessRiskFreshness(snapshot, now = Date.now()) {
  const asOf = parseIsoDate(snapshot?.asOf) !== null ? snapshot.asOf : null;
  const ceilingSource = snapshot?.ceilingSource || 'OFR_CREDIT';
  const latestSourceDate = latestSourceDateOf(snapshot?.latestDates);
  const errorKeys = Object.keys(snapshot?.sourceErrors || {});
  const partial = snapshot?.refreshStatus === 'partial' || errorKeys.length > 0;
  const retrievedMs = typeof snapshot?.retrievedAt === 'string' ? Date.parse(snapshot.retrievedAt) : NaN;
  const retrievedAt = Number.isFinite(retrievedMs) ? snapshot.retrievedAt : null;
  const lastFullRaw = snapshot?.lastFullSuccessAt || (!partial && retrievedAt ? retrievedAt : null);
  const lastFullSuccessAt = typeof lastFullRaw === 'string' && Number.isFinite(Date.parse(lastFullRaw)) ? lastFullRaw : null;
  const refreshAgeMs = retrievedAt !== null ? Math.max(0, now - retrievedMs) : null;
  const todayUtc = new Date(now).toISOString().slice(0, 10);
  const obsBusinessDays = asOf ? businessDaysBetween(asOf, todayUtc) : null;
  const obsCalendarDays = asOf ? Math.max(0, Math.floor((now - parseIsoDate(asOf)) / DAY_MS)) : null;

  if (!snapshot?.latest || !asOf) {
    return {
      status: 'unavailable',
      badge: 'Unavailable',
      tone: 'muted',
      asOf: null,
      ceilingSource,
      latestSourceDate,
      retrievedAt,
      lastFullSuccessAt,
      refreshAgeMs,
      refreshAgeLabel: formatAge(refreshAgeMs),
      obsBusinessDays: null,
      obsCalendarDays: null,
      partial,
      errorKeys,
      staleRefresh: false,
      staleObservation: false,
      expectedLag: false,
      summary: 'No verified risk snapshot yet.'
    };
  }

  const maxRefreshMs = maxExpectedRefreshAgeMs(now);
  const staleRefresh = refreshAgeMs !== null && refreshAgeMs > maxRefreshMs;
  // OFR FSI normally publishes with a ~2 business-day lag (up to 3-5 business days around US holidays).
  const staleObservation = obsBusinessDays !== null && obsBusinessDays > 5;
  const expectedLag = !staleObservation && obsBusinessDays !== null && obsBusinessDays >= 2;

  let status = 'current';
  let badge = 'Current';
  let tone = 'positive';
  if (staleRefresh || staleObservation) {
    status = 'stale';
    badge = staleRefresh && staleObservation ? 'Stale data & refresh' : staleRefresh ? 'Stale refresh' : 'Stale data';
    tone = 'negative';
  } else if (partial) {
    status = 'partial';
    badge = 'Partial refresh';
    tone = 'neutral';
  } else if (expectedLag) {
    status = 'lagged';
    badge = 'Current · expected OFR lag';
    tone = 'positive';
  }

  const parts = [];
  if (staleObservation) {
    parts.push(`Risk observation ${asOf} is stale (${obsBusinessDays} business days / ${obsCalendarDays} calendar days behind UTC today).`);
  } else if (expectedLag) {
    parts.push(`Risk observation ${asOf} reflects expected upstream publication lag on ${ceilingSource} (~${obsBusinessDays} business days behind UTC today).`);
  } else {
    parts.push(`Risk observation ${asOf} is current.`);
  }
  if (latestSourceDate && latestSourceDate > asOf) {
    parts.push(`Faster daily feeds already reached ${latestSourceDate}, held at the common ${ceilingSource} cutoff so future inputs are never mixed into ${asOf}.`);
  }
  if (staleRefresh) {
    parts.push(`Last successful refresh (${formatUtcTimestamp(retrievedAt)}, ${formatAge(refreshAgeMs)}) is overdue.`);
  }
  if (partial) {
    parts.push(`Partial refresh (${errorKeys.length} source issue${errorKeys.length === 1 ? '' : 's'}: ${errorKeys.join(', ')}); retained prior verified series.` + (lastFullSuccessAt ? ` Last full refresh ${formatUtcTimestamp(lastFullSuccessAt)}.` : ''));
  }

  return {
    status,
    badge,
    tone,
    asOf,
    ceilingSource,
    latestSourceDate,
    retrievedAt,
    lastFullSuccessAt,
    refreshAgeMs,
    refreshAgeLabel: formatAge(refreshAgeMs),
    obsBusinessDays,
    obsCalendarDays,
    partial,
    errorKeys,
    staleRefresh,
    staleObservation,
    expectedLag,
    summary: parts.join(' ')
  };
}

export function assessThrustFreshness(thrust, now = Date.now()) {
  const asOf = parseIsoDate(thrust?.date) !== null ? thrust.date : null;
  const retrievedMs = typeof thrust?.retrievedAt === 'string' ? Date.parse(thrust.retrievedAt) : NaN;
  const retrievedAt = Number.isFinite(retrievedMs) ? thrust.retrievedAt : null;
  const refreshAgeMs = retrievedAt !== null ? Math.max(0, now - retrievedMs) : null;
  const todayUtc = new Date(now).toISOString().slice(0, 10);
  const obsBusinessDays = asOf ? businessDaysBetween(asOf, todayUtc) : null;
  const obsCalendarDays = asOf ? Math.max(0, Math.floor((now - parseIsoDate(asOf)) / DAY_MS)) : null;

  if (thrust?.status !== 'ready' || !asOf) {
    return {
      status: thrust?.status === 'warming' ? 'warming' : 'unavailable',
      badge: thrust?.status === 'warming' ? 'Warming up' : 'Unavailable',
      tone: 'muted',
      asOf,
      retrievedAt,
      refreshAgeMs,
      refreshAgeLabel: formatAge(refreshAgeMs),
      obsBusinessDays,
      obsCalendarDays,
      staleRefresh: false,
      staleObservation: false,
      summary: thrust?.status === 'warming' ? 'Need 30 consecutive daily breadth readings.' : 'No verified Recovery Thrust reading.'
    };
  }

  const maxRefreshMs = maxExpectedRefreshAgeMs(now);
  const staleRefresh = refreshAgeMs !== null && refreshAgeMs > maxRefreshMs;
  // Daily 15-ETF signal tracks equity closes directly (no OFR 2-day lag); >3 business days or >=6 calendar days is stale.
  const staleObservation = (obsBusinessDays !== null && obsBusinessDays > 3) || (obsCalendarDays !== null && obsCalendarDays >= 6);
  const stale = staleObservation || staleRefresh;

  return {
    status: stale ? 'stale' : 'current',
    badge: stale ? (staleRefresh && !staleObservation ? 'Stale refresh' : 'Stale') : 'Current',
    tone: stale ? 'negative' : 'positive',
    asOf,
    retrievedAt,
    refreshAgeMs,
    refreshAgeLabel: formatAge(refreshAgeMs),
    obsBusinessDays,
    obsCalendarDays,
    staleRefresh,
    staleObservation,
    summary: stale
      ? `Recovery Thrust ${asOf} is stale (${obsBusinessDays} business days old${staleRefresh ? '; refresh ' + formatAge(refreshAgeMs) : ''}).`
      : `Recovery Thrust observation ${asOf} is current.`
  };
}
