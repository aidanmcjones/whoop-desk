// Heart-rate monitor for whoop-desk.
//
// WHOOP's public developer API exposes NO heart-rate time series: no
// intraday, per-second or realtime samples. The finest-grained figures on
// the in-progress cycle are:
//
//   average_heart_rate  integer  (rounded to whole bpm)
//   max_heart_rate      integer
//   kilojoule           fractional, 3 decimals, monotonically increasing
//
// Differencing consecutive cumulative AVERAGES looks appealing but is
// unusable in practice: the average is an integer, so its +/-0.5 bpm
// quantisation is multiplied by elapsed-time/span. Measured on real data at
// 1292 minutes into a cycle, a 2-minute span carries +/-646 bpm of error.
// Sampling faster makes that strictly worse.
//
// Energy is the precise channel. kilojoule is fractional, so the energy
// burned between two readings is exact to three decimals at any span, and
// energy expenditure maps onto heart rate. That map is personal, so it is
// fitted from the user's OWN history: every workout and completed cycle
// supplies a (kJ/min, average bpm) pair. On this user's 1,317 pairs the fit
// is R^2 0.884 with 9.6 bpm RMSE, and a 4-fold hold-out gives 9.0 bpm
// median error. Heart rate is therefore reported as an ESTIMATE, with the
// model's own error published alongside it, never as a measurement.
//
// Measured values (day average, day max, per-workout average and max) are
// passed through untouched and labelled as measured.
//
// Node >= 20, ESM. Runs in the Electron MAIN process.
//
// Exports:
//   initHrMonitor({ dataDir })   -> store
//   store.record({ cycle })      -> { added, sample }
//   store.setModel(model)        -> install a fitted model
//   store.getSeries({...})       -> see buildSeries()
//   calibrationPoints({ workouts, cycles })
//   fitEnergyModel(points)
//   estimateBpm(kjPerMin, model)
//   deriveIntervals(samples, model)
//   RETENTION_DAYS

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const RETENTION_DAYS = 3;

// A derived value outside this band means the cumulative averages moved in a
// way a real heart cannot (usually a cycle rollover or a corrected reading).
const MIN_PLAUSIBLE_BPM = 25;
const MAX_PLAUSIBLE_BPM = 240;

// Two readings closer together than this carry too little new signal for the
// difference of cumulative averages to be numerically meaningful.
const MIN_SPAN_MIN = 0.75;

function localDateOf(iso, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(iso));
    const get = (t) => parts.find((p) => p.type === t)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return String(iso).slice(0, 10);
  }
}


// -----------------------------------------------------------------------
// Pure helpers shared with the renderer (renderer keeps tiny copies since
// it cannot import ESM; these exported versions are the tested truth).
// -----------------------------------------------------------------------

// RMSSD over a window of RR intervals in milliseconds. Needs at least 4
// plausible beats; artifacts outside 250-2500 ms are dropped pairwise.
export function rmssd(rrMs) {
  const diffs = [];
  for (let i = 1; i < (rrMs || []).length; i++) {
    const a = rrMs[i - 1];
    const b = rrMs[i];
    if (a > 250 && a < 2500 && b > 250 && b < 2500) diffs.push(b - a);
  }
  if (diffs.length < 3) return null;
  const meanSq = diffs.reduce((s, d) => s + d * d, 0) / diffs.length;
  return Math.round(Math.sqrt(meanSq));
}

// Live HRV from the strap's Heart Rate Measurement broadcast.
//
// The WHOOP 5.0 broadcast is a poor RR source: on a 3-minute resting capture
// only about 1 in 3 notifications carried RR at all, the RR it did send
// covered under half the elapsed time, and two thirds of the intervals were
// split or merged beats (325 ms and 2100+ ms at 60 bpm). Naively differencing
// that stream gave RMSSD near 700 ms, an order of magnitude too high.
//
// So the RMSSD here only differences intervals that are truly consecutive and
// clean, and it refuses to answer (null) unless the window holds enough of
// them. A blank is accurate; a filtered guess from a broken stream is not.
//
// notes: [{ at: msEpoch, bpm, rr: [ms, ...] | undefined }], oldest first, one
// per notification (notifications without RR included: they break the chain).
export const LIVE_HRV = {
  windowMs: 5 * 60000,  // look-back window
  maxGapMs: 1600,       // a longer silence between notifications breaks the chain
  bpmTol: 0.25,         // beat must be within 25% of the strap's own bpm
  succTol: 0.2,         // and within 20% of the previous clean beat
  minPairs: 30,         // clean successive differences needed for an answer
  minCoverage: 0.8,     // RR must account for 80% of the elapsed time
  maxArtifactRate: 0.2, // at most 20% of intervals rejected
  minSpanMs: 60000,     // and the window must span at least a minute
};

export function liveHrv(notes, now = Date.now(), opts = {}) {
  const o = { ...LIVE_HRV, ...opts };
  // reason: 'ok' | 'warming' (window still too short to judge) | 'noisy'
  const empty = { rmssd: null, pairs: 0, coverage: 0, artifactRate: null, beats: 0, reason: 'warming' };
  const win = (notes || []).filter((n) => n && Number.isFinite(n.at) && n.at > now - o.windowMs && n.at <= now);
  if (win.length < 2) return empty;

  const diffs = [];
  let beats = 0;
  let rejected = 0;
  let rrSum = 0;
  let prev = null;   // last clean beat in an unbroken chain
  let prevAt = null;
  for (const n of win) {
    const rr = Array.isArray(n.rr) ? n.rr.filter(Number.isFinite) : [];
    if (!rr.length || (prevAt != null && n.at - prevAt > o.maxGapMs)) prev = null;
    prevAt = n.at;
    const expected = Number.isFinite(n.bpm) && n.bpm > 0 ? 60000 / n.bpm : null;
    for (const x of rr) {
      beats += 1;
      rrSum += x;
      const okAbs = x >= 300 && x <= 2000;
      const okBpm = expected == null || Math.abs(x - expected) <= o.bpmTol * expected;
      const okSucc = prev == null || Math.abs(x - prev) <= o.succTol * prev;
      if (!(okAbs && okBpm && okSucc)) {
        rejected += 1;
        prev = null;
        continue;
      }
      if (prev != null) diffs.push(x - prev);
      prev = x;
    }
  }

  const span = win[win.length - 1].at - win[0].at;
  const coverage = span > 0 ? rrSum / span : 0;
  const artifactRate = beats ? rejected / beats : null;
  const out = { rmssd: null, pairs: diffs.length, coverage, artifactRate, beats, reason: 'warming' };
  if (span < o.minSpanMs) return out;
  out.reason = 'noisy';
  if (diffs.length < o.minPairs) return out;
  if (coverage < o.minCoverage) return out;
  if (artifactRate == null || artifactRate > o.maxArtifactRate) return out;
  out.reason = 'ok';
  out.rmssd = Math.round(Math.sqrt(diffs.reduce((s, d) => s + d * d, 0) / diffs.length));
  return out;
}

// Inverse of the personal energy model: bpm -> kJ/min. Used to turn a live
// measured heart rate into a calorie burn rate.
export function invertEnergyModel(bpm, model) {
  if (!model || !Number.isFinite(bpm) || !Number.isFinite(model.intercept) || !model.slope) return null;
  const x = (bpm - model.intercept) / model.slope;
  if (!(x > 0)) return 0;
  return x * x;
}

// Rough WHOOP-style strain from time in HR zones. Zone minutes are weighted
// exponentially (harder zones count much more) and squashed onto the 0-21
// scale. This is an approximation and is always labelled as such.
export function approxStrain(zoneSeconds) {
  const w = { z1: 1, z2: 2, z3: 4, z4: 8, z5: 16 };
  let raw = 0;
  for (const k of Object.keys(w)) raw += ((zoneSeconds && zoneSeconds[k]) || 0) / 60 * w[k];
  return Number((21 * (1 - Math.exp(-raw / 200))).toFixed(1));
}

// Average measured beats into fixed buckets so a 1 Hz stream can sit on the
// day chart without swamping it.
export function bucketMeasured(measured, bucketSec = 120) {
  const buckets = new Map();
  for (const m of measured || []) {
    const ms = new Date(m.t).getTime();
    if (!Number.isFinite(ms) || !Number.isFinite(m.bpm)) continue;
    const key = Math.floor(ms / (bucketSec * 1000));
    const b = buckets.get(key) || { sum: 0, n: 0, key };
    b.sum += m.bpm;
    b.n += 1;
    buckets.set(key, b);
  }
  return [...buckets.values()]
    .sort((a, b) => a.key - b.key)
    .map((b) => ({
      t: new Date((b.key + 1) * bucketSec * 1000).toISOString(),
      bpm: Math.round(b.sum / b.n),
      source: 'measured',
    }));
}

// Day chart series: measured buckets are ground truth; estimated intervals
// fill only the stretches no strap session covered.
export function mergeDayPoints(estimated, measuredBuckets) {
  const pts = (measuredBuckets || []).map((m) => ({ t: m.t, bpm: m.bpm, source: 'measured' }));
  for (const e of estimated || []) {
    const eMs = new Date(e.t).getTime();
    const windowMs = Math.max(2, e.spanMin || 2) * 60000;
    const covered = (measuredBuckets || []).some(
      (m) => Math.abs(new Date(m.t).getTime() - eMs) < windowMs
    );
    if (!covered) pts.push({ t: e.t, bpm: e.bpm, source: 'estimated' });
  }
  pts.sort((a, b) => new Date(a.t) - new Date(b.t));
  return pts;
}

// -----------------------------------------------------------------------
// Personal energy -> heart-rate model
// -----------------------------------------------------------------------
// Heart rate rises with energy burn but flattens out, so the fit is done
// against sqrt(kJ/min), which linearises it better than the raw rate
// (R^2 0.884 vs 0.874 on this user's history).
const MIN_CALIBRATION_POINTS = 12;

export function calibrationPoints({ workouts = [], cycles = [] } = {}) {
  const pts = [];
  const add = (kj, min, bpm, kind) => {
    if (!Number.isFinite(kj) || !Number.isFinite(min) || !Number.isFinite(bpm)) return;
    if (kj <= 0 || min <= 0 || bpm <= 0) return;
    pts.push({ kjPerMin: kj / min, bpm, kind });
  };
  // Workouts are short and span the high end of the range.
  for (const w of workouts) add(w.kilojoules, w.durationMin, w.avgHr, 'workout');
  // Completed cycles anchor the resting end. An in-progress cycle has no
  // end and is skipped, since its duration is not yet known.
  for (const c of cycles) {
    if (!c.end || !c.start) continue;
    const min = (new Date(c.end) - new Date(c.start)) / 60000;
    if (min < 60) continue;
    add(c.kilojoules, min, c.avgHr, 'cycle');
  }
  return pts;
}

export function fitEnergyModel(points) {
  const pts = (points || []).filter((p) => p && p.kjPerMin > 0 && p.bpm > 0);
  if (pts.length < MIN_CALIBRATION_POINTS) return null;

  const x = pts.map((p) => Math.sqrt(p.kjPerMin));
  const y = pts.map((p) => p.bpm);
  const n = pts.length;
  const sx = x.reduce((a, b) => a + b, 0);
  const sy = y.reduce((a, b) => a + b, 0);
  const sxx = x.reduce((a, b) => a + b * b, 0);
  const sxy = x.reduce((a, b, i) => a + b * y[i], 0);
  const denom = n * sxx - sx * sx;
  if (!denom) return null;

  const slope = (n * sxy - sx * sy) / denom;
  const intercept = (sy - slope * sx) / n;
  const predict = (xi) => intercept + slope * xi;
  const ssRes = x.reduce((a, xi, i) => a + (y[i] - predict(xi)) ** 2, 0);
  const mean = sy / n;
  const ssTot = y.reduce((a, yi) => a + (yi - mean) ** 2, 0);

  return {
    intercept,
    slope,
    n,
    r2: ssTot ? Number((1 - ssRes / ssTot).toFixed(3)) : null,
    rmse: Number(Math.sqrt(ssRes / n).toFixed(1)),
    fittedAt: new Date().toISOString(),
  };
}

export function estimateBpm(kjPerMin, model) {
  if (!model || !Number.isFinite(kjPerMin) || kjPerMin < 0) return null;
  const bpm = model.intercept + model.slope * Math.sqrt(kjPerMin);
  if (!Number.isFinite(bpm) || bpm < MIN_PLAUSIBLE_BPM || bpm > MAX_PLAUSIBLE_BPM) return null;
  return Math.round(bpm);
}

// -----------------------------------------------------------------------
// Interval derivation from energy (pure, exported for tests)
// -----------------------------------------------------------------------
export function deriveIntervals(samples, model) {
  const out = [];
  const sorted = (samples || [])
    .filter((s) => s && Number.isFinite(s.kilojoules) && Number.isFinite(s.elapsedMin))
    .slice()
    .sort((a, b) => new Date(a.t) - new Date(b.t));

  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1];
    const b = sorted[i];
    // A new cycle resets both elapsed time and cumulative energy.
    if (b.cycleId != null && a.cycleId != null && b.cycleId !== a.cycleId) continue;

    const spanMin = b.elapsedMin - a.elapsedMin;
    if (spanMin < MIN_SPAN_MIN) continue;

    const deltaKj = b.kilojoules - a.kilojoules;
    // Energy only accumulates; a decrease means a corrected or reset record.
    if (!(deltaKj >= 0)) continue;

    const kjPerMin = deltaKj / spanMin;
    const bpm = estimateBpm(kjPerMin, model);
    if (bpm == null) continue;

    out.push({
      t: b.t,
      from: a.t,
      bpm,
      kjPerMin: Number(kjPerMin.toFixed(2)),
      spanMin: Number(spanMin.toFixed(1)),
      estimated: true,
    });
  }
  return out;
}

// WHOOP-measured workout averages. Used as context markers and to cover
// stretches of the day that happened before sampling began. Marked
// estimated:false — these come from WHOOP, not from the model.
export function workoutPoints(workouts, date) {
  return (workouts || [])
    .filter((w) => w && w.date === date && Number.isFinite(w.avgHr) && w.start)
    .map((w) => ({
      t: w.start,
      bpm: Math.round(w.avgHr),
      maxBpm: Number.isFinite(w.maxHr) ? Math.round(w.maxHr) : null,
      spanMin: Number.isFinite(w.durationMin) ? w.durationMin : null,
      sport: w.sport || 'Activity',
      estimated: false,
    }));
}

export function buildSeries({ samples, measured, sessions, strapInfo, cycle, workouts, date, timeZone, model }) {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = date || localDateOf(new Date().toISOString(), tz);
  const todays = (samples || []).filter((s) => localDateOf(s.t, tz) === today);

  const intervals = deriveIntervals(todays, model);
  const activities = workoutPoints(workouts, today);

  const newest = todays.length ? todays[todays.length - 1] : null;
  const latest = intervals.length ? intervals[intervals.length - 1] : null;
  const bpms = intervals.map((i) => i.bpm);

  // Measured (strap broadcast) readings for the same local day, plus the
  // last 20 minutes at full resolution so a reopened window can restore its
  // live strip.
  const measuredToday = (measured || []).filter((m) => localDateOf(m.t, tz) === today);
  const recentCutoff = Date.now() - 20 * 60000;
  const measuredRecent = measuredToday.filter((m) => new Date(m.t).getTime() >= recentCutoff);
  const mLatest = measuredToday.length ? measuredToday[measuredToday.length - 1] : null;
  const mBpms = measuredToday.map((m) => m.bpm);

  return {
    // Estimated bpm per polling interval, from energy burned.
    points: intervals,
    // WHOOP-measured per-activity averages.
    activities,
    // Measured, straight off the cycle.
    cycleAvgHr: cycle && Number.isFinite(cycle.avgHr) ? Math.round(cycle.avgHr) : null,
    cycleMaxHr: cycle && Number.isFinite(cycle.maxHr) ? Math.round(cycle.maxHr) : null,
    latestBpm: latest ? latest.bpm : null,
    latestAt: latest ? latest.t : null,
    latestKjPerMin: latest ? latest.kjPerMin : null,
    rangeBpm: bpms.length ? { lo: Math.min(...bpms), hi: Math.max(...bpms) } : null,
    sampleCount: todays.length,
    lastSampleAt: newest ? newest.t : null,
    date: today,
    dayPoints: mergeDayPoints(intervals, bucketMeasured(measuredToday)),
    lastSession: sessions && sessions.length ? sessions[sessions.length - 1] : null,
    sessionCount: (sessions || []).length,
    strapInfo: strapInfo || null,
    measured: {
      count: measuredToday.length,
      latestBpm: mLatest ? mLatest.bpm : null,
      latestAt: mLatest ? mLatest.t : null,
      rangeBpm: mBpms.length ? { lo: Math.min(...mBpms), hi: Math.max(...mBpms) } : null,
      recent: measuredRecent,
    },
    // Published so the UI can state the estimate's accuracy rather than
    // implying the line is measured.
    model: model
      ? {
          n: model.n, r2: model.r2, rmse: model.rmse, fittedAt: model.fittedAt,
          // Coefficients are published so the renderer can invert the model
          // for live calorie burn during a workout.
          intercept: model.intercept, slope: model.slope,
        }
      : null,
    warmingUp: intervals.length < 1,
  };
}


// -----------------------------------------------------------------------
// Range queries (any time scale) and minute rollups
// -----------------------------------------------------------------------
export const ROLLUP_RETENTION_DAYS = 90;
const ROLLUP_WRITE_MIN_GAP_MS = 60000;
const MINUTE = 60000;
const DAY = 86400000;
export const BUCKET_LADDER_MS = [
  1000, 2000, 5000, 10000, 15000, 30000,
  MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE,
  3600000, 2 * 3600000, 3 * 3600000, 6 * 3600000, 12 * 3600000, DAY,
];
const DEFAULT_MAX_POINTS = 600;

// Smallest ladder step that keeps the span within maxPoints buckets.
export function chooseBucketMs(spanMs, maxPoints = DEFAULT_MAX_POINTS) {
  for (const step of BUCKET_LADDER_MS) {
    if (spanMs / step <= maxPoints) return step;
  }
  return BUCKET_LADDER_MS[BUCKET_LADDER_MS.length - 1];
}

// First index whose value (read through `get`) is >= x in a sorted array.
function lowerBound(arr, x, get = (v) => v) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (get(arr[mid]) < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Local-midnight [start, end) of the day containing ms (DST-safe).
function localDayBounds(ms) {
  const d = new Date(ms);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  return [start, end];
}

// Daily buckets align to local midnight; everything else to epoch multiples.
function bucketStarter(bucketMs) {
  if (bucketMs >= DAY) {
    let s = 0;
    let e = 0;
    return (ms) => {
      if (ms < s || ms >= e) [s, e] = localDayBounds(ms);
      return s;
    };
  }
  return (ms) => Math.floor(ms / bucketMs) * bucketMs;
}

function bucketEnd(start, bucketMs) {
  return bucketMs >= DAY ? localDayBounds(start)[1] : start + bucketMs;
}

// Folds time-ordered rows [t, avg, min, max, n] into buckets.
function foldBuckets(count, rowAt, bucketMs, fromMs, toMs) {
  const startOf = bucketStarter(bucketMs);
  const out = [];
  let cur = null;
  let sum = 0;
  const close = () => {
    if (cur) {
      cur.avg = Math.round((sum / cur.n) * 10) / 10;
      out.push(cur);
    }
  };
  for (let i = 0; i < count; i++) {
    const r = rowAt(i);
    if (r[0] < fromMs || r[0] > toMs) continue;
    const t = startOf(r[0]);
    if (!cur || cur.t !== t) {
      close();
      cur = { t, avg: 0, min: r[2], max: r[3], n: 0 };
      sum = 0;
    }
    sum += r[1] * r[4];
    cur.n += r[4];
    if (r[2] < cur.min) cur.min = r[2];
    if (r[3] > cur.max) cur.max = r[3];
  }
  close();
  return out;
}

function validRollupRows(parsed) {
  if (!Array.isArray(parsed)) return null;
  const rows = [];
  for (const r of parsed) {
    if (!Array.isArray(r) || r.length < 5) return null;
    const [t, avg, min, max, n] = r;
    if (![t, avg, min, max, n].every(Number.isFinite) || n <= 0) return null;
    rows.push([t, avg, min, max, n]);
  }
  rows.sort((a, b) => a[0] - b[0]);
  return rows;
}

// Minute rows from raw beats at index >= startIdx (beats time ordered).
function rollupsFromRaw(measuredMs, measured, startIdx = 0) {
  const rows = [];
  let cur = null;
  let sum = 0;
  const close = () => {
    if (cur) {
      cur[1] = Math.round((sum / cur[4]) * 100) / 100;
      rows.push(cur);
    }
  };
  for (let i = startIdx; i < measuredMs.length; i++) {
    const minute = Math.floor(measuredMs[i] / MINUTE) * MINUTE;
    const bpm = measured[i].bpm;
    if (!cur || cur[0] !== minute) {
      close();
      cur = [minute, 0, bpm, bpm, 0];
      sum = 0;
    }
    sum += bpm;
    cur[4] += 1;
    if (bpm < cur[2]) cur[2] = bpm;
    if (bpm > cur[3]) cur[3] = bpm;
  }
  close();
  return rows;
}

// -----------------------------------------------------------------------
// Persisted store
// -----------------------------------------------------------------------
export async function initHrMonitor({ dataDir } = {}) {
  if (!dataDir) throw new Error('initHrMonitor requires a dataDir');
  const filePath = path.join(dataDir, 'hr-samples.json');
  const rollupPath = path.join(dataDir, 'hr-rollups.json');
  let samples = [];
  let measured = []; // BLE strap broadcast: [{ t, bpm }], truly measured
  let sessions = []; // completed live-workout sessions, newest last
  let strapInfo = null; // probe results: battery, firmware, rrSupported, ...
  let model = null;
  let queue = Promise.resolve();

  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.samples)) samples = parsed.samples;
    if (Array.isArray(parsed?.measured)) measured = parsed.measured;
    if (Array.isArray(parsed?.sessions)) sessions = parsed.sessions;
    if (parsed?.strapInfo) strapInfo = parsed.strapInfo;
    if (parsed?.model) model = parsed.model;
  } catch (err) {
    if (err && err.code !== 'ENOENT') console.error('hr-monitor: could not read store:', err);
  }

  // Parallel numeric timestamps for `measured`, so range queries binary
  // search numbers instead of parsing ISO strings. Kept in sync with it.
  let measuredMs = [];
  {
    const keyed = measured
      .map((m) => ({ m, ms: new Date(m && m.t).getTime() }))
      .filter((x) => Number.isFinite(x.ms) && Number.isFinite(x.m.bpm));
    let sorted = keyed.length === measured.length;
    for (let i = 1; sorted && i < keyed.length; i++) if (keyed[i].ms < keyed[i - 1].ms) sorted = false;
    if (!sorted) {
      keyed.sort((a, b) => a.ms - b.ms);
      measured = keyed.map((x) => x.m);
    }
    measuredMs = keyed.map((x) => x.ms);
  }

  // Minute rollups: [[minuteStartMs, avg, min, max, n], ...], time ordered,
  // always current in memory; the file is written at most once a minute.
  let rollups = null;
  let rollupsDirty = false;
  let lastRollupWrite = 0;
  try {
    rollups = validRollupRows(JSON.parse(await fsp.readFile(rollupPath, 'utf8')));
  } catch (err) {
    if (err && err.code !== 'ENOENT') console.error('hr-monitor: could not read rollups, rebuilding:', err);
  }
  if (!rollups) {
    rollups = rollupsFromRaw(measuredMs, measured);
    rollupsDirty = true;
  } else if (measured.length) {
    // Catch up on beats recorded after the last rollup write (crash or
    // restart): recompute from the last stored minute onwards.
    const lastMin = rollups.length ? rollups[rollups.length - 1][0] : -Infinity;
    // Only recompute the last stored minute if raw beats cover all of it;
    // otherwise keep it and roll up just the minutes after it, so a restart
    // never discards a minute the raw store no longer holds.
    const rawCoversLast = measuredMs[0] <= lastMin;
    const idx = lowerBound(measuredMs, rawCoversLast ? lastMin : lastMin + MINUTE);
    if (idx < measuredMs.length) {
      if (rawCoversLast) {
        while (rollups.length && rollups[rollups.length - 1][0] >= lastMin) rollups.pop();
      }
      rollups.push(...rollupsFromRaw(measuredMs, measured, idx));
      rollupsDirty = true;
    }
  }

  function pruneRollups() {
    const cutoff = Date.now() - ROLLUP_RETENTION_DAYS * DAY;
    if (rollups.length && rollups[0][0] < cutoff) {
      rollups = rollups.slice(lowerBound(rollups, cutoff, (r) => r[0]));
      rollupsDirty = true;
    }
  }

  function addToRollups(fresh, freshMs) {
    for (let i = 0; i < fresh.length; i++) {
      const bpm = fresh[i].bpm;
      const minute = Math.floor(freshMs[i] / MINUTE) * MINUTE;
      const last = rollups[rollups.length - 1];
      if (last && last[0] === minute) {
        last[1] = Math.round(((last[1] * last[4] + bpm) / (last[4] + 1)) * 100) / 100;
        last[4] += 1;
        if (bpm < last[2]) last[2] = bpm;
        if (bpm > last[3]) last[3] = bpm;
      } else if (!last || last[0] < minute) {
        rollups.push([minute, bpm, bpm, bpm, 1]);
      }
    }
    rollupsDirty = true;
  }

  async function writeRollups(force = false) {
    if (!rollupsDirty) return false;
    if (!force && Date.now() - lastRollupWrite < ROLLUP_WRITE_MIN_GAP_MS) return false;
    pruneRollups();
    lastRollupWrite = Date.now();
    rollupsDirty = false;
    await fsp.mkdir(dataDir, { recursive: true });
    const tmp = path.join(dataDir, `.hr-rollups.json.${process.pid}.${Date.now()}.tmp`);
    await fsp.writeFile(tmp, JSON.stringify(rollups), 'utf8');
    await fsp.rename(tmp, rollupPath);
    return true;
  }

  // Estimated intervals are derived from samples; cache on what changes them.
  let estCache = { samples: null, len: -1, model: null, list: [] };
  function estimatedIntervals() {
    if (estCache.samples !== samples || estCache.len !== samples.length || estCache.model !== model) {
      const list = deriveIntervals(samples, model)
        .map((i) => ({ t: new Date(i.t).getTime(), bpm: i.bpm }))
        .filter((i) => Number.isFinite(i.t));
      estCache = { samples, len: samples.length, model, list };
    }
    return estCache.list;
  }

  function prune() {
    const cutoff = Date.now() - RETENTION_DAYS * 86400000;
    samples = samples.filter((s) => new Date(s.t).getTime() >= cutoff);
    const idx = lowerBound(measuredMs, cutoff);
    if (idx > 0) {
      measured = measured.slice(idx);
      measuredMs = measuredMs.slice(idx);
    }
  }

  async function persist() {
    await fsp.mkdir(dataDir, { recursive: true });
    const tmp = path.join(dataDir, `.hr-samples.json.${process.pid}.${Date.now()}.tmp`);
    await fsp.writeFile(tmp, JSON.stringify({ samples, measured, sessions, strapInfo, model }, null, 2), 'utf8');
    await fsp.rename(tmp, filePath);
  }

  function enqueue(fn) {
    queue = queue.then(fn, fn);
    return queue;
  }

  return {
    filePath,

    // Records one reading of the in-progress cycle. Returns { added } so the
    // caller can skip pushing an unchanged series to the renderer.
    record({ cycle, at = new Date().toISOString() } = {}) {
      return enqueue(async () => {
        // kilojoule is the channel that actually carries resolution.
        if (!cycle || !Number.isFinite(cycle.kilojoules) || !cycle.start) return { added: false };
        const elapsedMin = (new Date(at) - new Date(cycle.start)) / 60000;
        if (!Number.isFinite(elapsedMin) || elapsedMin <= 0) return { added: false };

        const last = samples[samples.length - 1];
        // WHOOP publishes new data in batches, so most polls see an
        // unchanged record. Storing those adds zero-energy spans that would
        // read as a resting heart rate the user never had.
        if (last && last.cycleId === (cycle.id ?? null) && last.kilojoules === cycle.kilojoules) {
          return { added: false };
        }

        const sample = {
          t: at,
          cycleId: cycle.id ?? null,
          cycleStart: cycle.start,
          elapsedMin: Number(elapsedMin.toFixed(2)),
          kilojoules: cycle.kilojoules,
          avgHr: Number.isFinite(cycle.avgHr) ? cycle.avgHr : null,
          maxHr: cycle.maxHr ?? null,
        };
        samples.push(sample);
        prune();
        await persist();
        return { added: true, sample };
      });
    },

    getSeries({ cycle, workouts, date, timeZone } = {}) {
      return buildSeries({
        samples: samples.slice(),
        measured: measured.slice(),
        sessions: sessions.slice(),
        strapInfo,
        cycle, workouts, date, timeZone, model,
      });
    },

    addSession(session) {
      return enqueue(async () => {
        if (!session || !session.startedAt) return { added: false };
        sessions.push(session);
        if (sessions.length > 50) sessions = sessions.slice(-50);
        await persist();
        return { added: true, count: sessions.length };
      });
    },

    setStrapInfo(info) {
      return enqueue(async () => {
        if (!info || typeof info !== 'object') return { ok: false };
        strapInfo = { ...(strapInfo || {}), ...info, updatedAt: new Date().toISOString() };
        await persist();
        return { ok: true, strapInfo };
      });
    },

    getStrapInfo() {
      return strapInfo ? { ...strapInfo } : null;
    },

    listMeasured() {
      return measured.slice();
    },

    listSessions() {
      return sessions.slice();
    },

    // Batch of truly measured readings from the strap's Bluetooth heart-rate
    // broadcast. Deduped on timestamp, clamped to plausible bpm, appended in
    // time order.
    recordMeasuredBatch(batch) {
      return enqueue(async () => {
        const clean = (batch || [])
          .filter((x) => x && x.t && Number.isFinite(x.bpm)
            && x.bpm >= MIN_PLAUSIBLE_BPM && x.bpm <= MAX_PLAUSIBLE_BPM
            && !Number.isNaN(new Date(x.t).getTime()))
          .map((x) => ({ t: x.t, bpm: Math.round(x.bpm) }));
        if (!clean.length) return { added: 0 };
        const lastT = measured.length ? new Date(measured[measured.length - 1].t).getTime() : -Infinity;
        const fresh = clean
          .filter((x) => new Date(x.t).getTime() > lastT)
          .sort((a, b) => new Date(a.t) - new Date(b.t));
        if (!fresh.length) return { added: 0 };
        const freshMs = fresh.map((x) => new Date(x.t).getTime());
        for (let i = 0; i < fresh.length; i++) {
          measured.push(fresh[i]);
          measuredMs.push(freshMs[i]);
        }
        addToRollups(fresh, freshMs);
        prune();
        await persist();
        try {
          await writeRollups();
        } catch (err) {
          console.error('hr-monitor: rollup write failed:', err);
        }
        return { added: fresh.length };
      });
    },

    // Installs a freshly fitted model and persists it, so a restart keeps
    // estimating before the first refit completes.
    setModel(next) {
      if (!next) return null;
      model = next;
      enqueue(persist).catch((err) => console.error('hr-monitor: model persist failed:', err));
      return model;
    },

    getModel() {
      return model;
    },

    // Writes the rollup file now if it has unsaved changes (init, shutdown).
    flushRollups() {
      return enqueue(() => writeRollups(true));
    },

    listRollups() {
      return rollups.map((r) => r.slice());
    },

    // Heart rate over any window. Buckets under a minute come from raw
    // beats, longer ones from the minute rollups (always current in memory).
    queryRange({ fromMs, toMs, maxPoints } = {}) {
      if (typeof fromMs !== 'number' || typeof toMs !== 'number'
        || !Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
        return { error: 'fromMs and toMs must be finite numbers' };
      }
      if (!(fromMs < toMs)) return { error: 'fromMs must be less than toMs' };
      let mp = Number.isFinite(maxPoints) ? Math.round(maxPoints) : DEFAULT_MAX_POINTS;
      mp = Math.min(2000, Math.max(50, mp));

      let bucketMs = chooseBucketMs(toMs - fromMs, mp);
      // Raw beats are kept only RETENTION_DAYS; a fine-grained window that
      // reaches further back falls back to the minute rollups, so zooming
      // into an older hour shows minute detail instead of a blank chart.
      const rawStart = measuredMs.length ? measuredMs[0] : null;
      if (bucketMs < MINUTE && (rawStart == null || fromMs < rawStart) && rollups.length
        && rollups[0][0] < (rawStart == null ? toMs : Math.min(toMs, rawStart))) {
        bucketMs = MINUTE;
      }
      let buckets;
      if (bucketMs < MINUTE) {
        const lo = lowerBound(measuredMs, fromMs);
        const hi = lowerBound(measuredMs, toMs + 1);
        buckets = foldBuckets(hi - lo, (i) => {
          const bpm = measured[lo + i].bpm;
          return [measuredMs[lo + i], bpm, bpm, bpm, 1];
        }, bucketMs, fromMs, toMs);
      } else {
        const lo = lowerBound(rollups, fromMs, (r) => r[0]);
        const hi = lowerBound(rollups, toMs + 1, (r) => r[0]);
        buckets = foldBuckets(hi - lo, (i) => rollups[lo + i], bucketMs, fromMs, toMs);
      }

      const estAll = estimatedIntervals();
      const estimated = [];
      let bi = 0;
      for (const e of estAll) {
        if (e.t < fromMs || e.t > toMs) continue;
        while (bi < buckets.length && bucketEnd(buckets[bi].t, bucketMs) <= e.t) bi++;
        const covered = bi < buckets.length && buckets[bi].t <= e.t;
        if (!covered) estimated.push({ t: e.t, bpm: e.bpm });
      }

      const rawFrom = measuredMs.length ? measuredMs[0] : null;
      const rollFrom = rollups.length ? rollups[0][0] : null;
      return {
        fromMs,
        toMs,
        bucketMs,
        available: {
          measuredFromMs: rawFrom == null ? rollFrom : (rollFrom == null ? rawFrom : Math.min(rawFrom, rollFrom)),
          estimatedFromMs: estAll.length ? estAll[0].t : null,
          rawFromMs: rawFrom,
        },
        measured: buckets,
        estimated,
      };
    },

    // Test/debug helper: the raw readings.
    listSamples() {
      return samples.slice();
    },
  };
}

export default {
  initHrMonitor, chooseBucketMs, BUCKET_LADDER_MS, ROLLUP_RETENTION_DAYS, deriveIntervals, workoutPoints, buildSeries,
  calibrationPoints, fitEnergyModel, estimateBpm,
  rmssd, liveHrv, LIVE_HRV, invertEnergyModel, approxStrain, bucketMeasured, mergeDayPoints,
  RETENTION_DAYS,
};
