/* Band Scores core: parsers + metrics. A line-for-line port of pipeline/noiseband (Python).
 * Runs in Safari (window.NB) and in macOS `jsc` for parity tests. No dependencies, no network. */
(function (root) {
  'use strict';
  const NB = {};
  let TZ = 330; // minutes east of UTC; band logs are in phone-local time
  NB.setTz = (m) => { TZ = m; };

  // ------------------------------------------------------------ numbers (Python-compatible)
  // Python round(): exact decimal value, ties to even. toFixed(100) gives the exact expansion.
  function pyRound(x, nd) {
    nd = nd || 0;
    if (x === null || x === undefined || !isFinite(x)) return x;
    const neg = x < 0;
    const s = Math.abs(x).toFixed(Math.min(100, nd + 80));
    const [ip, fp] = s.split('.');
    const keep = ip + fp.slice(0, nd);
    const rest = fp.slice(nd);
    let up;
    if (rest[0] > '5') up = true;
    else if (rest[0] < '5') up = false;
    else if (/[1-9]/.test(rest.slice(1))) up = true;
    else up = Number(keep[keep.length - 1]) % 2 === 1; // exact tie -> even
    let n = BigInt(keep) + (up ? 1n : 0n);
    const v = Number(n) / Math.pow(10, nd);
    return neg ? -v : v;
  }
  const rnd = (x, nd = 1) => (x === null || x === undefined ? null : pyRound(x, nd));
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  const mean = (a) => (a.length ? sum(a) / a.length : null);
  function median(a) {
    if (!a.length) return null;
    const s = a.slice().sort((x, y) => x - y), n = s.length;
    return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  }
  function percentile(a, p) {
    if (!a.length) return null;
    const s = a.slice().sort((x, y) => x - y);
    const k = (s.length - 1) * p / 100, lo = Math.floor(k), hi = Math.ceil(k);
    return s[lo] + (s[hi] - s[lo]) * (k - lo);
  }
  function stdev(a) {
    if (a.length < 2) return null;
    const m = mean(a);
    return Math.sqrt(sum(a.map((x) => (x - m) * (x - m))) / (a.length - 1));
  }
  function robustSd(a) {
    const m = median(a);
    if (m === null || a.length < 3) return null;
    const mad = median(a.map((x) => Math.abs(x - m)));
    return mad ? 1.4826 * mad : stdev(a);
  }
  function erf(x) { // Taylor series; |x| stays below ~1.5 here
    let s = 0, term = x, n = 0;
    while (Math.abs(term) > 1e-17 * Math.max(1, Math.abs(s)) && n < 200) {
      s += term / (2 * n + 1);
      n += 1;
      term *= -x * x / n;
    }
    return 2 / Math.sqrt(Math.PI) * s;
  }
  const normCdf = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
  function cmpRow(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i], y = b[i];
      if (x === y) continue;
      if (x === undefined) return -1;
      if (y === undefined) return 1;
      return x < y ? -1 : 1;
    }
    return 0;
  }

  // ------------------------------------------------------------ time
  function epochOf(y, mo, d, h, mi, s) {
    const ms = Date.UTC(y, mo - 1, d, h, mi, s);
    const t = new Date(ms);
    if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d ||
        h > 23 || mi > 59 || s > 59) return null; // Python datetime() would raise
    return ms / 1000 - TZ * 60;
  }
  function local(ep) {
    const t = new Date((ep + TZ * 60) * 1000);
    return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate(), h: t.getUTCHours(), mi: t.getUTCMinutes() };
  }
  const p2 = (n) => String(n).padStart(2, '0');
  const dateStr = (ep) => { const l = local(ep); return l.y + '-' + p2(l.mo) + '-' + p2(l.d); };
  const hhmm = (ep) => { const l = local(ep); return p2(l.h) + ':' + p2(l.mi); };
  const midnight = (date) => { const [y, m, d] = date.split('-').map(Number); return epochOf(y, m, d, 0, 0, 0); };
  function addDays(date, n) {
    const [y, m, d] = date.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return t.getUTCFullYear() + '-' + p2(t.getUTCMonth() + 1) + '-' + p2(t.getUTCDate());
  }
  NB.util = { pyRound, median, percentile, mean, dateStr, hhmm, addDays };

  // ------------------------------------------------------------ parsers
  const RX = {
    line: /^(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2}):\d+ (.*)$/,
    hr: /^s0 0 0 0 (\d+) 0 w:/,
    spo2: /^SPO2_data=(\d+),Qi=(\d+)/,
    start: /sleep start sta (-?[\d.]+)/,
    end: /(long sleep detected|sleep nap detected|invalid sleep) sta (-?[\d.]+) (\d+)-(\d+)/,
    steps: /steps:(\d+),BindTime/,
    workout: /recoveryTime:(-?\d+),trainingLoad:(-?\d+),runVo2max:(-?[\d.]+),tlTrend:(-?[\d.]+),fitnessAge:(-?\d+),teAerobic:(-?[\d.]+),teAnaerobic:(-?[\d.]+),bobyconsume:(-?\d+)/,
  };
  const END_KIND = { 'long sleep detected': 'long', 'sleep nap detected': 'nap', 'invalid sleep': 'invalid' };
  const lines = (text) => text.split(/\r\n|\r|\n/);

  NB.classify = function (name) {
    if (name.startsWith('firmware_logs-')) return 'firmware';
    if (name.startsWith('ZHDLogs')) return 'sdk';
    if (name.startsWith('rri_logs-')) return 'rri';
    return null;
  };

  NB.parseFirmware = function (text, finalYear) {
    const raw = [];
    let roll = 0, prevMo = null;
    for (const ln of lines(text)) {
      const m = RX.line.exec(ln.trim());
      if (!m) continue;
      const [mo, d, h, mi, s] = m.slice(1, 6).map(Number);
      if (mo < 1 || mo > 12) continue;
      if (prevMo === 12 && mo === 1) roll += 1;
      prevMo = mo;
      raw.push([roll, mo, d, h, mi, s, m[6]]);
    }
    const t = { sleep_hr: [], spo2: [], sleep_start: [], sleep_end: [], steps: [], workout: [] };
    let last = null;
    for (const [r, mo, d, h, mi, s, msg] of raw) {
      const ts = epochOf(finalYear - (roll - r), mo, d, h, mi, s);
      if (ts === null) continue;
      if (last !== null && ts < last - 2 * 86400) continue;
      last = last === null ? ts : Math.max(last, ts);
      let m;
      if ((m = RX.hr.exec(msg))) t.sleep_hr.push([ts, +m[1]]);
      else if ((m = RX.spo2.exec(msg))) t.spo2.push([ts, +m[1], +m[2]]);
      else if ((m = RX.end.exec(msg))) t.sleep_end.push([ts, END_KIND[m[1]], +m[3], +m[4], parseFloat(m[2])]);
      else if ((m = RX.start.exec(msg))) t.sleep_start.push([ts, parseFloat(m[1])]);
      else if ((m = RX.steps.exec(msg))) t.steps.push([ts, +m[1]]);
      else if ((m = RX.workout.exec(msg))) t.workout.push([ts, +m[1], +m[2], parseFloat(m[3]), parseFloat(m[4]), +m[5], parseFloat(m[6]), parseFloat(m[7]), +m[8]]);
    }
    return t;
  };

  const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
  NB.sdkLastTimestamp = function (text) {
    let last = null;
    for (const ln of lines(text)) {
      const m = /^LOG: (\d{4})-([A-Za-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(ln);
      if (m) last = epochOf(+m[1], MONTHS[m[2]], +m[3], +m[4], +m[5], +m[6]);
    }
    return last;
  };

  NB.parseSdk = function (text) {
    text = text.replace(/\r\n?/g, '\n');
    const arrays = [];
    const re = /<(\w+)> Obtained daily data:[ \t]*\n([\s\S]*?)\n[ \t]*\n/g;
    let m;
    while ((m = re.exec(text))) {
      const name = m[1], kv = {};
      for (const item of m[2].split(/\n|,(?=[A-Za-z])/)) {
        const i = item.indexOf(':');
        if (i >= 0) kv[item.slice(0, i).trim()] = item.slice(i + 1).trim();
      }
      if (name === 'DailyData') {
        if ('dateStamp' in kv) {
          arrays.push({ name: 'DailyTotals', date: dateStr(+kv.dateStamp - 1), freq: null, meta: {},
            vals: ['step', 'distance', 'calories'].map((k) => parseFloat(kv[k] || 0)) });
        }
        continue;
      }
      const dm = /^(\d+)-(\d+)-(\d+)/.exec(kv.Date || '');
      if (!dm) continue;
      const date = dm[1].padStart(4, '0') + '-' + p2(+dm[2]) + '-' + p2(+dm[3]);
      const lists = Object.keys(kv).filter((k) => (kv[k].match(/,/g) || []).length >= 2);
      if (!lists.length) { arrays.push({ name, date, freq: null, vals: [], meta: kv }); continue; }
      let key = lists[0];
      for (const k of lists) if (kv[k].length > kv[key].length) key = k;
      const vals = kv[key].split(',').filter((x) => x.trim()).map(parseFloat);
      const freq = /^\d+$/.test(kv.frequency || '') ? +kv.frequency : null;
      const meta = {};
      for (const k of Object.keys(kv)) if (!lists.includes(k)) meta[k] = kv[k];
      arrays.push({ name, date, freq, vals, meta });
    }
    const profile = {};
    const pm = /user_profile \{([\s\S]*?)\}/.exec(text);
    if (pm) for (const k of ['height', 'weight', 'age', 'sex']) {
      const mm = new RegExp('\\b' + k + ': (\\S+)').exec(pm[1]);
      if (mm) profile[k] = mm[1];
    }
    return { arrays, profile };
  };

  function hashWords(words) { // FNV-1a, two seeds -> 16 hex chars (an identity key, not security)
    let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
    for (const w of words) {
      a = Math.imul(a ^ (w & 0xff), 0x01000193) >>> 0; a = Math.imul(a ^ (w >>> 8), 0x01000193) >>> 0;
      b = Math.imul(b ^ (w >>> 8), 0x01000193) >>> 0; b = Math.imul(b ^ (w & 0xff), 0x01000193) >>> 0;
    }
    return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
  }
  NB.hashText = (text) => { // cheap content id for "already imported" checks
    const w = new Array(text.length);
    for (let i = 0; i < text.length; i++) w[i] = text.charCodeAt(i) & 0xffff;
    return hashWords(w) + ':' + text.length;
  };

  NB.parseRri = function (bytes, minBeats = 200, maxGap = 64) { // bytes: Uint8Array
    const n = Math.floor(bytes.length / 2), blocks = [];
    let cur = [], gap = 0;
    for (let i = 0; i < n; i++) {
      const v = bytes[2 * i] | (bytes[2 * i + 1] << 8);
      if (v >= 300 && v <= 2000) {
        if (gap && cur.length) cur.push(0);
        cur.push(v); gap = 0;
      } else if (v === 0 && cur.length && gap < maxGap) gap += 1;
      else { if (cur.length) blocks.push(cur); cur = []; gap = 0; }
    }
    if (cur.length) blocks.push(cur);
    const beats = (c) => c.filter((x) => x).length;
    let best = [];
    for (const c of blocks) if (beats(c) > beats(best)) best = c;
    while (best.length && best[best.length - 1] === 0) best.pop();
    if (beats(best) < minBeats) return null;
    return { rr: best, sha: hashWords(best) };
  };

  // ------------------------------------------------------------ store (plain object; the app persists it)
  NB.emptyState = () => ({ tables: { sleep_hr: [], spo2: [], sleep_start: [], sleep_end: [], steps: [], workout: [] },
    sdk: {}, rri: {}, ingested: {}, profileFromBand: null });

  function mergeTable(state, name, rows) {
    const old = state.tables[name], seen = new Set(old.map((r) => JSON.stringify(r)));
    let added = 0;
    for (const r of rows) { const k = JSON.stringify(r); if (!seen.has(k)) { seen.add(k); old.push(r); added++; } }
    old.sort(cmpRow);
    return added;
  }
  const nonzero = (v) => v.filter((x) => x).length;

  /* files: [{name, text?, bytes?}] from one export. Returns log lines. */
  NB.ingest = function (state, files) {
    const log = [];
    const sdk = files.find((f) => NB.classify(f.name) === 'sdk');
    let exportTs = sdk ? NB.sdkLastTimestamp(sdk.text) : null;
    if (exportTs === null) exportTs = Math.max(...files.map((f) => f.mtime || Date.now() / 1000));
    const year = local(exportTs).y;
    for (const f of files) {
      const kind = NB.classify(f.name);
      if (!kind) continue;
      const id = kind === 'rri' ? 'rri:' + f.bytes.length + ':' + hashWords(Array.from(f.bytes.subarray(0, 4096))) : NB.hashText(f.text);
      if (state.ingested[id]) { log.push('skip (already imported): ' + f.name); continue; }
      if (kind === 'firmware') {
        const t = NB.parseFirmware(f.text, year);
        log.push('band log: ' + Object.keys(t).map((k) => k + ' +' + mergeTable(state, k, t[k])).join(', '));
      } else if (kind === 'sdk') {
        const { arrays, profile } = NB.parseSdk(f.text);
        let added = 0;
        for (const a of arrays) {
          const key = a.date + '__' + a.name, old = state.sdk[key];
          if (old && nonzero(old.vals) >= nonzero(a.vals)) continue;
          state.sdk[key] = a; added++;
        }
        if (Object.keys(profile).length) state.profileFromBand = profile;
        log.push('day arrays +' + added + ' (' + [...new Set(arrays.map((a) => a.date))].sort().join(', ') + ')');
      } else {
        const r = NB.parseRri(f.bytes);
        if (!r) log.push('RR dump: no beat block found');
        else {
          const old = state.rri[r.sha];
          state.rri[r.sha] = { rr: r.rr, firstSeen: old ? Math.min(old.firstSeen, exportTs) : exportTs };
          log.push('RR block ' + r.sha.slice(0, 8) + ': ' + r.rr.filter((x) => x).length + ' beats' + (old ? ' (seen before)' : ''));
        }
      }
      state.ingested[id] = exportTs;
    }
    return log;
  };

  // ------------------------------------------------------------ sleep
  function buildSessions(starts, ends, mergeGapMin) {
    starts = starts.slice().sort(cmpRow);
    const byA = new Map();
    for (const [ts, kind, a, b, sta] of ends.slice().sort(cmpRow)) {
      if (kind === 'invalid' || b <= a) continue;
      if (!byA.has(a)) byA.set(a, { start: a, ends: new Map(), kind: 'nap', sta_end: null });
      const s = byA.get(a);
      s.ends.set(b, Math.max(ts, s.ends.has(b) ? s.ends.get(b) : 0));
      if (kind === 'long') s.kind = 'long';
      s.sta_end = sta >= 0 ? sta : s.sta_end;
    }
    const sessions = [];
    for (const a of [...byA.keys()].sort((x, y) => x - y)) {
      const s = byA.get(a), endsSorted = [...s.ends.keys()].sort((x, y) => x - y);
      const first = starts.find(([t]) => a <= t && t <= a + 3600) || null;
      const backdate = first ? clamp(first[0] - a, 0, 1800) : 900;
      const breaks = [];
      for (let i = 0; i + 1 < endsSorted.length; i++) {
        const prevEnd = endsSorted[i], nxtEnd = endsSorted[i + 1], detected = s.ends.get(prevEnd);
        const rs = starts.find(([t]) => prevEnd < t && t < nxtEnd);
        const resumed = rs && rs[0] ? rs[0] - backdate : prevEnd;
        const wake = Math.max(detected - prevEnd, resumed - prevEnd, 0);
        breaks.push([prevEnd, Math.min(prevEnd + wake, nxtEnd)]);
      }
      sessions.push({ start: a, end: endsSorted[endsSorted.length - 1], kind: s.kind, breaks,
        sta_start: first && first[1] >= 0 ? first[1] : null, sta_end: s.sta_end });
    }
    const merged = [];
    for (const s of sessions) {
      const m = merged[merged.length - 1];
      if (m && s.start - m.end <= mergeGapMin * 60 && s.start >= m.start) {
        if (s.start > m.end) m.breaks.push([m.end, s.start]);
        m.breaks.push(...s.breaks);
        m.end = Math.max(m.end, s.end);
        m.kind = (m.kind === 'long' || s.kind === 'long') ? 'long' : 'nap';
        m.sta_end = s.sta_end !== null ? s.sta_end : m.sta_end;
      } else if (m && s.start < m.end) continue;
      else merged.push(Object.assign({}, s, { breaks: s.breaks.slice() }));
    }
    for (const s of merged) {
      s.tib_min = (s.end - s.start) / 60;
      s.wake_min = sum(s.breaks.map(([a, b]) => b - a)) / 60;
      s.asleep_min = s.tib_min - s.wake_min;
      s.awakenings = s.breaks.length;
      s.efficiency = s.tib_min ? s.asleep_min / s.tib_min : null;
      s.wake_date = dateStr(s.end);
    }
    return merged;
  }

  function pickMain(sessions, minAsleep) {
    const days = new Map();
    for (const s of sessions) {
      if (s.asleep_min < 20) continue;
      if (!days.has(s.wake_date)) days.set(s.wake_date, []);
      days.get(s.wake_date).push(s);
    }
    const out = {};
    for (const [d, ss] of days) {
      ss.sort((x, y) => y.asleep_min - x.asleep_min);
      const main = ss[0].asleep_min >= minAsleep ? ss[0] : null;
      out[d] = { main, naps: ss.filter((s) => s !== main) };
    }
    return out;
  }

  const clockMin = (ep) => { const l = local(ep); return (((l.h * 60 + l.mi - 720) % 1440) + 1440) % 1440; };

  function sleepScore(main, priorBed, needH, minHistory = 5) {
    const short = clamp(needH - main.asleep_min / 60, 0, 5), curve = [1.0, 0.9, 0.7, 0.45, 0.2, 0.0];
    const k = Math.min(Math.floor(short), 4);
    const dur = 50 * (curve[k] + (curve[k + 1] - curve[k]) * (short - k));
    const inter = 10 * clamp(1 - main.wake_min / 60, 0, 1) + 10 * clamp(1 - Math.max(0, main.awakenings - 1) / 4, 0, 1);
    let timing = null, offset = null;
    if (priorBed.length >= minHistory) {
      offset = Math.abs(clockMin(main.start) - median(priorBed));
      timing = 30 * clamp(1 - (offset - 30) / 150, 0, 1);
    }
    const total = timing === null ? (dur + inter) / 70 * 100 : dur + timing + inter;
    return { sleep_score: pyRound(total), score_duration: pyRound(dur, 1), score_timing: timing === null ? null : pyRound(timing, 1),
      score_interruptions: pyRound(inter, 1), bedtime_offset_min: offset === null ? null : pyRound(offset) };
  }

  // ------------------------------------------------------------ HRV
  function hrvFromRr(rr, cfg) {
    const segs = []; let cur = [];
    for (const v of rr) { if (v) cur.push(v); else if (cur.length) { segs.push(cur); cur = []; } }
    if (cur.length) segs.push(cur);
    const beats = []; let t = 0;
    segs.forEach((seg, sid) => seg.forEach((v, j) => {
      const nb = seg.slice(Math.max(0, j - 5), j).concat(seg.slice(j + 1, j + 6));
      const med = nb.length ? median(nb) : v;
      beats.push([t, v, Math.abs(v - med) <= cfg.artifact_pct / 100 * med, sid]);
      t += v;
    }));
    const win = cfg.window_min * 60000, windows = [];
    for (let w0 = 0; w0 < Math.floor(t); w0 += win) {
      const wb = beats.filter((b) => w0 <= b[0] && b[0] < w0 + win);
      if (wb.length < 30) continue;
      const validFrac = wb.filter((b) => b[2]).length / wb.length, diffs = [];
      for (let i = 0; i + 1 < wb.length; i++) {
        const b1 = wb[i], b2 = wb[i + 1];
        if (b1[2] && b2[2] && b1[3] === b2[3]) diffs.push(b2[1] - b1[1]);
      }
      if (validFrac >= cfg.min_valid_frac && diffs.length >= 30) windows.push(Math.sqrt(sum(diffs.map((d) => d * d)) / diffs.length));
    }
    const good = beats.filter((b) => b[2]).map((b) => b[1]);
    if (!windows.length || !good.length) return { rmssd: null, windows: 0, minutes: pyRound(t / 60000, 1) };
    return { rmssd: pyRound(mean(windows), 1), sdnn: pyRound(stdev(good), 1), windows: windows.length,
      minutes: pyRound(t / 60000, 1), mean_hr: pyRound(60000 / mean(good), 1),
      artifact_pct: pyRound(100 * (1 - good.length / beats.length), 1) };
  }

  // ------------------------------------------------------------ daily metrics
  NB.defaultConfig = () => ({
    // generic placeholders; replaced by the profile stored on the band at first import, or by Settings
    profile: { height_cm: 170, weight_kg: 70, age: 30, sex: 'male', hrmax: null },
    sleep_need_h: 8.0, main_sleep_min_asleep_min: 180, merge_gap_min: 60, bedtime_window_nights: 14,
    spo2_min_quality: 3, step_length_ratio: 0.415, trimp_min_hrr: 0.3,
    hrv: { window_min: 5, artifact_pct: 20, min_valid_frac: 0.8, min_nights_in_week: 3 },
    baseline: { days: 60, min_nights: 14, swc_sd: 0.5, softening: 1.5 },
  });

  function sdkSeries(state, name, dates) {
    const out = [];
    for (const d of dates) {
      const a = state.sdk[d + '__' + name];
      if (!a || !a.vals.length) continue;
      const step = 86400 / a.vals.length, t0 = midnight(d);
      a.vals.forEach((v, i) => { if (v) out.push([t0 + i * step, v]); });
    }
    return out;
  }
  const inBreaks = (t, breaks) => breaks.some(([a, b]) => a <= t && t < b);
  const inWindow = (series, start, end, breaks = []) =>
    series.filter(([t]) => start <= t && t <= end && !inBreaks(t, breaks)).map(([, v]) => v);

  function nightVitals(main, hrRows, spo2Rows, cfg) {
    const vals = hrRows.filter(([t, v]) => main.start <= t && t <= main.end && v > 0 && !inBreaks(t, main.breaks)).map(([, v]) => v);
    const out = { hr_samples: vals.length };
    if (vals.length >= 6) {
      out.rhr = rnd(median(vals), 1);
      const roll = [];
      for (let i = 0; i + 5 < vals.length; i++) roll.push(mean(vals.slice(i, i + 6)));
      out.rhr_low30 = rnd(Math.min(...roll), 1);
    }
    const sp = spo2Rows.filter(([t, v, q]) => main.start <= t && t <= main.end && q >= cfg.spo2_min_quality && v >= 70 && v <= 100).map(([, v]) => v);
    out.spo2_samples = sp.length;
    if (main.asleep_min >= 180 && sp.length >= 12) {
      out.spo2_median = rnd(median(sp), 1);
      out.spo2_p10 = rnd(percentile(sp, 10), 1);
      out.spo2_pct_below_90 = rnd(100 * sp.filter((v) => v < 90).length / sp.length, 1);
    }
    return out;
  }

  function baseline(rows, key, i, window, minN) {
    const vals = rows.slice(Math.max(0, i - window), i).map((r) => r[key]).filter((v) => v !== null && v !== undefined);
    if (vals.length < minN) return [null, null, vals.length];
    return [median(vals), robustSd(vals), vals.length];
  }
  function zscore(x, base, sd, swc) {
    if (x === null || x === undefined || base === null || !sd) return null;
    const z = (x - base) / sd;
    return Math.abs(z) < swc ? 0 : clamp(z, -3, 3);
  }

  function trimp(hrSeries, stepMin, rows, prof, cfg) {
    const rhrs = rows.slice(-30).map((x) => x.rhr).filter((v) => v);
    const rest = rhrs.length ? median(rhrs) : 60, k = prof.sex === 'male' ? 1.92 : 1.67;
    let total = 0;
    for (const [, hr] of hrSeries) {
      const x = (hr - rest) / (prof.hrmax - rest);
      if (x >= cfg.trimp_min_hrr) total += stepMin * x * 0.64 * Math.exp(k * x);
    }
    return total;
  }

  function recovery(r, rows, i, cfg) {
    const b = cfg.baseline, parts = [];
    let [base, sd] = baseline(rows, 'ln_hrv_7d', i, b.days, b.min_nights);
    let z = zscore(r.ln_hrv_7d, base, sd, b.swc_sd);
    if (z !== null) { parts.push([0.5, z]); r.z_hrv = rnd(z, 2); }
    [base, sd] = baseline(rows, 'rhr', i, b.days, b.min_nights);
    r.rhr_baseline = rnd(base, 1);
    z = zscore(r.rhr, base, sd, b.swc_sd);
    if (z !== null) { parts.push([0.3, -z]); r.z_rhr = rnd(-z, 2); }
    [base, sd] = baseline(rows, 'sleep_score', i, b.days, b.min_nights);
    z = zscore(r.sleep_score, base, sd, b.swc_sd);
    if (z !== null) { parts.push([0.2, z]); r.z_sleep = rnd(z, 2); }
    if (r.asleep_min && parts.length) {
      const zc = sum(parts.map(([w, zz]) => w * zz)) / sum(parts.map(([w]) => w));
      r.recovery = pyRound(100 * normCdf(zc / b.softening));
      r.recovery_inputs = [['hrv', 'z_hrv'], ['rhr', 'z_rhr'], ['sleep', 'z_sleep']].filter(([, k]) => r[k] !== undefined && r[k] !== null).map(([n]) => n).join('+');
    }
    const flags = [];
    if (r.z_rhr !== undefined && r.z_rhr !== null && r.z_rhr <= -2) flags.push('rhr_high');
    for (const [key, lim, name] of [['resp_rate', 2.0, 'resp_high'], ['skin_temp_c', 0.5, 'temp_high']]) {
      const [bb] = baseline(rows, key, i, b.days, 3);
      if (r[key] !== undefined && r[key] !== null && bb !== null) {
        r[key + '_dev'] = rnd(r[key] - bb, 2);
        if (r[key] - bb >= lim) flags.push(name);
      }
    }
    if (r.spo2_p10 !== undefined && r.spo2_p10 !== null && r.spo2_p10 < 88) flags.push('spo2_dips');
    r.flags = flags.join(' ');
  }

  NB.build = function (state, cfg) {
    const prof = Object.assign({}, cfg.profile);
    prof.hrmax = prof.hrmax || pyRound(208 - 0.7 * prof.age);
    const T = state.tables, hrRows = T.sleep_hr, spo2Rows = T.spo2;
    const sessions = buildSessions(T.sleep_start, T.sleep_end, cfg.merge_gap_min);
    const days = pickMain(sessions, cfg.main_sleep_min_asleep_min);
    const steps = {}, workouts = {};
    for (const [t, s] of T.steps) { const d = dateStr(t); steps[d] = Math.max(steps[d] || 0, s); }
    for (const row of T.workout) { const d = dateStr(row[0]); if (row[2] >= 0) (workouts[d] = workouts[d] || []).push(row[2]); }

    const mains = Object.values(days).map((v) => v.main).filter((m) => m).sort((a, b) => a.end - b.end);
    const rrByDate = {};
    for (const [sha, v] of Object.entries(state.rri).sort((a, b) => a[1].firstSeen - b[1].firstSeen)) {
      const prior = mains.filter((m) => m.end <= v.firstSeen);
      if (prior.length) rrByDate[prior[prior.length - 1].wake_date] = hrvFromRr(v.rr, cfg.hrv);
    }
    const allDates = [...new Set([...Object.keys(days), ...Object.keys(steps), ...Object.keys(workouts)])].sort();
    if (!allDates.length) return { rows: [], sessions: [] };
    const dates = [];
    for (let d = allDates[0]; d <= allDates[allDates.length - 1]; d = addDays(d, 1)) dates.push(d);

    const rows = [];
    for (const date of dates) {
      const prev = addDays(date, -1), r = { date };
      const info = days[date] || { main: null, naps: [] }, main = info.main;
      r.nap_min = pyRound(sum(info.naps.map((s) => s.asleep_min)));
      if (main) {
        Object.assign(r, { bedtime: hhmm(main.start), waketime: hhmm(main.end), time_in_bed_min: pyRound(main.tib_min),
          asleep_min: pyRound(main.asleep_min), wake_min: pyRound(main.wake_min), awakenings: main.awakenings,
          efficiency_pct: rnd(100 * main.efficiency, 1), bed_clock_min: clockMin(main.start), band_stamina_at_wake: main.sta_end });
        const priorBed = rows.slice(-cfg.bedtime_window_nights).map((x) => x.bed_clock_min).filter((v) => v !== undefined && v !== null);
        Object.assign(r, sleepScore(main, priorBed, cfg.sleep_need_h));
        Object.assign(r, nightVitals(main, hrRows, spo2Rows, cfg));
        const span = [prev, date];
        const resp = inWindow(sdkSeries(state, 'TodayRespiratoryRateData', span), main.start, main.end, main.breaks);
        const temp = inWindow(sdkSeries(state, 'ContinuousTemperature', span), main.start, main.end, main.breaks);
        const bandHrv = inWindow(sdkSeries(state, 'SESleepHRVData', span), main.start, main.end);
        if (resp.length >= 6) r.resp_rate = rnd(median(resp), 1);
        if (temp.length >= 6) r.skin_temp_c = rnd(median(temp) / 10, 2);
        if (bandHrv.length) r.band_hrv = rnd(mean(bandHrv), 1);
        const h = rrByDate[date];
        if (h && h.rmssd) {
          Object.assign(r, { hrv_rmssd: h.rmssd, hrv_sdnn: h.sdnn, hrv_minutes: h.minutes, hrv_windows: h.windows,
            hrv_source: 'rri_dump (night assumed)', hrv_rr_mean_hr: h.mean_hr });
          if (r.rhr && Math.abs(h.mean_hr - r.rhr) > 8) r.hrv_source += ' - HR mismatch, check';
        } else if (r.band_hrv) { r.hrv_rmssd = r.band_hrv; r.hrv_source = 'band SESleepHRVData'; }
        if (r.hrv_rmssd) r.ln_hrv = Math.log(r.hrv_rmssd);
      }
      const tot = state.sdk[date + '__DailyTotals'];
      const st = Math.max(steps[date] || 0, tot ? Math.trunc(tot.vals[0]) : 0);
      r.steps = st || null;
      if (st) r.distance_km = rnd(st * prof.height_cm / 100 * cfg.step_length_ratio / 1000, 2);
      r.gomore_training_load = workouts[date] ? sum(workouts[date]) : 0;
      r.gomore_workouts = (workouts[date] || []).length;
      r.bmr_kcal = pyRound(10 * prof.weight_kg + 6.25 * prof.height_cm - 5 * prof.age + (prof.sex === 'male' ? 5 : -161));
      const hrDay = sdkSeries(state, 'ContinuousHeartRateData', [date]);
      if (hrDay.length > 600) r.trimp = rnd(trimp(hrDay, 1440 / state.sdk[date + '__ContinuousHeartRateData'].vals.length, rows, prof, cfg), 1);
      let stress = sdkSeries(state, 'StressDetectionData', [date]);
      if (main) stress = stress.filter(([t]) => !(main.start <= t && t <= main.end));
      if (stress.length >= 12) {
        r.band_stress_awake_mean = rnd(mean(stress.map(([, v]) => v)), 1);
        r.band_stress_high_min = 5 * stress.filter(([, v]) => v >= 60).length;
      }
      rows.push(r);
    }

    rows.forEach((r, i) => {
      const lh = rows.slice(Math.max(0, i - 6), i + 1).map((x) => x.ln_hrv).filter((v) => v !== undefined && v !== null);
      if (r.ln_hrv !== undefined && lh.length >= cfg.hrv.min_nights_in_week) r.ln_hrv_7d = mean(lh);
      const acute = sum(rows.slice(Math.max(0, i - 6), i + 1).map((x) => x.gomore_training_load));
      const chronic = sum(rows.slice(Math.max(0, i - 27), i + 1).map((x) => x.gomore_training_load)) / 4;
      r.load_acute_7d = acute;
      r.load_chronic_weekly = rnd(chronic, 1);
      r.load_ratio = chronic ? rnd(acute / chronic, 2) : null;
      recovery(r, rows, i, cfg);
      for (const k of ['ln_hrv', 'ln_hrv_7d']) if (r[k] !== undefined && r[k] !== null) r[k] = pyRound(r[k], 3);
    });
    return { rows, sessions };
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = NB;
  else root.NB = NB;
})(this);
