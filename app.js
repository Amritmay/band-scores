/* Band Scores UI: storage on this device (IndexedDB), import, rendering. No network use. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const U = NB.util;

  // ------------------------------------------------------------ storage
  const DB_NAME = 'bandscores', STORE = 'kv';
  function db() {
    return new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  async function kvGet(key) {
    const d = await db();
    return new Promise((res, rej) => {
      const q = d.transaction(STORE).objectStore(STORE).get(key);
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
  }
  async function kvSet(key, val) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction(STORE, 'readwrite');
      t.objectStore(STORE).put(val, key);
      t.oncomplete = () => res();
      t.onerror = () => rej(t.error);
    });
  }

  let state = null, cfg = null, rows = [], sleepIdx = [], cur = -1, trend = 'sleep_score';

  function tzMinutes() { return cfg.tz_min !== undefined ? cfg.tz_min : -new Date().getTimezoneOffset(); }

  function recompute() {
    NB.setTz(tzMinutes());
    rows = NB.build(state, cfg).rows;
    sleepIdx = rows.map((r, i) => (r.asleep_min ? i : -1)).filter((i) => i >= 0);
    if (cur < 0 || !rows[cur]) cur = sleepIdx.length ? sleepIdx[sleepIdx.length - 1] : rows.length - 1;
    render();
  }

  // ------------------------------------------------------------ import
  async function importFiles(fileList) {
    const files = [];
    for (const f of fileList) {
      const kind = NB.classify(f.name);
      if (!kind) continue;
      const buf = new Uint8Array(await f.arrayBuffer());
      files.push(kind === 'rri' ? { name: f.name, bytes: buf, mtime: f.lastModified / 1000 }
        : { name: f.name, text: new TextDecoder('utf-8').decode(buf), mtime: f.lastModified / 1000 });
    }
    const log = $('importLog');
    log.classList.remove('hidden');
    if (!files.length) {
      log.textContent = 'None of those look like Noise export files (firmware_logs-…, ZHDLogs…, rri_logs-…).';
      return;
    }
    NB.setTz(tzMinutes());
    const lines = NB.ingest(state, files);
    if (state.profileFromBand && !cfg.profileConfirmed) applyBandProfile();
    await kvSet('state', state);
    await kvSet('config', cfg);
    cur = -1;
    recompute();
    log.textContent = 'Imported ' + files.length + ' file(s)\n' + lines.join('\n');
    setTimeout(() => log.classList.add('hidden'), 12000);
  }

  function applyBandProfile() {
    const p = state.profileFromBand, P = cfg.profile;
    if (p.height) P.height_cm = +p.height;
    if (p.weight) P.weight_kg = +p.weight;
    if (p.age) P.age = +p.age;
    if (p.sex) P.sex = /^f/i.test(p.sex) ? 'female' : 'male';
  }

  // ------------------------------------------------------------ formatting
  const dash = '–';
  const f = (v, suffix = '') => (v === null || v === undefined || v === '' ? dash : v + suffix);
  const hm = (m) => (m === null || m === undefined ? dash : Math.floor(m / 60) + 'h ' + String(Math.round(m % 60)).padStart(2, '0') + 'm');
  const sign = (v, unit) => (v === null || v === undefined ? dash : (v > 0 ? '+' : '') + v + unit);
  function niceDate(d) {
    const [y, m, dd] = d.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, dd)).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  }
  function item(k, sub, v, vsub) {
    return '<div class="item"><div class="k">' + k + (sub ? '<small>' + sub + '</small>' : '') + '</div><div class="v">' +
      v + (vsub ? '<small>' + vsub + '</small>' : '') + '</div></div>';
  }
  function recStatus(v) {
    if (v === null || v === undefined) return '';
    const [c, icon, txt] = v >= 67 ? ['var(--good)', '▲ ', 'Above normal'] : v <= 33 ? ['var(--serious)', '▼ ', 'Below normal'] : ['var(--text-2)', '', 'Normal'];
    return '<div class="status"><span class="dot" style="background:' + c + '"></span>' + icon + txt + '</div>';
  }
  const FLAG_TEXT = { rhr_high: 'Resting heart rate well above your normal', resp_high: 'Breathing rate up 2+/min', temp_high: 'Skin temperature up 0.5 °C or more', spo2_dips: 'SpO2 dipped (10th percentile below 88%)' };

  // ------------------------------------------------------------ render
  function render() {
    const has = rows.length > 0;
    $('empty').classList.toggle('hidden', has);
    $('dash').classList.toggle('hidden', !has);
    $('storeInfo').textContent = has ? rows.length + ' days stored (' + rows[0].date + ' to ' + rows[rows.length - 1].date + '), ' +
      Object.keys(state.ingested).length + ' files imported.' : '';
    fillSettings();
    if (!has) return;
    const r = rows[cur];
    $('subtitle').textContent = 'Latest night: ' + niceDate(rows[sleepIdx[sleepIdx.length - 1]] ? rows[sleepIdx[sleepIdx.length - 1]].date : r.date);
    $('dayLabel').textContent = niceDate(r.date) + (r.asleep_min ? '' : ' (no main sleep)');
    const pos = sleepIdx.indexOf(cur);
    $('prevDay').disabled = pos === 0 || (pos < 0 && cur <= (sleepIdx[0] || 0));
    $('nextDay').disabled = pos === sleepIdx.length - 1 || (pos < 0 && cur >= sleepIdx[sleepIdx.length - 1]);

    $('sleepCard').innerHTML = '<div class="label">Sleep</div><div class="num">' + f(r.sleep_score) + '</div>' +
      '<div class="detail">' + (r.asleep_min ? hm(r.asleep_min) + ' asleep · ' + Math.round(r.efficiency_pct) + '% efficient' : 'No main sleep') + '</div>';
    const names = { hrv: 'HRV', rhr: 'resting HR', sleep: 'sleep' };
    const inputs = r.recovery_inputs ? r.recovery_inputs.split('+') : [];
    $('recCard').innerHTML = '<div class="label">Recovery</div><div class="num">' + f(r.recovery) + '</div>' + recStatus(r.recovery) +
      '<div class="detail">' + (inputs.length ? 'from ' + inputs.map((k) => names[k]).join(', ') + (inputs.includes('hrv') ? '' : ' (no HRV yet)') : 'needs 14 nights of history') + '</div>';
    $('flags').innerHTML = (r.flags || '').split(' ').filter((x) => x).map((x) => '<div class="flag">⚠️ ' + FLAG_TEXT[x] + '</div>').join('');

    $('sleepList').innerHTML = r.asleep_min ? [
      item('In bed', '', r.bedtime + ' – ' + r.waketime, hm(r.time_in_bed_min)),
      item('Asleep', 'efficiency ' + f(r.efficiency_pct, '%'), hm(r.asleep_min), ''),
      item('Awake', r.awakenings + ' awakening' + (r.awakenings === 1 ? '' : 's'), hm(r.wake_min), ''),
      item('Score breakdown', 'duration / timing / interruptions', f(r.score_duration) + ' / ' + f(r.score_timing) + ' / ' + f(r.score_interruptions),
        r.bedtime_offset_min !== null && r.bedtime_offset_min !== undefined ? 'bedtime ' + r.bedtime_offset_min + ' min from usual' : 'timing needs 5 nights'),
      r.nap_min ? item('Naps', '', hm(r.nap_min), '') : '',
    ].join('') : item('No main sleep this day', '', '', r.nap_min ? 'naps ' + hm(r.nap_min) : '');

    $('vitalsList').innerHTML = [
      item('Resting heart rate', 'median while asleep', f(r.rhr, ' bpm'), r.rhr_baseline ? 'normal ' + r.rhr_baseline + ' · lowest 30 min ' + f(r.rhr_low30) : ''),
      item('HRV (RMSSD)', r.hrv_source || 'import daily to build HRV history', f(r.hrv_rmssd, ' ms'), r.hrv_minutes ? r.hrv_minutes + ' min of beats' : ''),
      item('SpO2', 'median · 10th percentile', r.spo2_median ? r.spo2_median + '% · ' + r.spo2_p10 + '%' : dash, r.spo2_pct_below_90 !== undefined ? r.spo2_pct_below_90 + '% of readings below 90%' : ''),
      item('Breathing rate', 'per minute', f(r.resp_rate), r.resp_rate_dev !== undefined ? sign(r.resp_rate_dev, '') + ' vs normal' : ''),
      item('Skin temperature', '', f(r.skin_temp_c, ' °C'), r.skin_temp_c_dev !== undefined ? sign(r.skin_temp_c_dev, ' °C') + ' vs normal' : ''),
    ].join('');

    $('actList').innerHTML = [
      item('Steps', '', f(r.steps), r.distance_km ? r.distance_km + ' km' : ''),
      item('Training load (GoMore)', 'last 7 days vs 4-week weekly average', r.load_acute_7d + ' / ' + f(r.load_chronic_weekly), r.load_ratio ? 'ratio ' + r.load_ratio : ''),
      r.trimp !== undefined ? item('TRIMP', 'heart-rate load today', r.trimp, '') : '',
      r.band_stress_awake_mean !== undefined ? item('Band stress (GoMore)', 'awake average', r.band_stress_awake_mean, r.band_stress_high_min + ' min at 60+') : '',
    ].join('');

    renderTrend();
    renderHistory();
  }

  const TRENDS = [
    { key: 'sleep_score', label: 'Sleep', min: 0, max: 100, ref: null, unit: '' },
    { key: 'recovery', label: 'Recovery', min: 0, max: 100, ref: 50, unit: '' },
    { key: 'rhr', label: 'Rest HR', unit: ' bpm' },
    { key: 'asleep_h', label: 'Asleep', min: 0, unit: ' h' },
  ];

  function renderTrend() {
    $('trendSeg').innerHTML = TRENDS.map((t) => '<button data-k="' + t.key + '" class="' + (t.key === trend ? 'on' : '') + '">' + t.label + '</button>').join('');
    const T = TRENDS.find((t) => t.key === trend);
    const end = cur, start = Math.max(0, end - 29);
    const pts = rows.slice(start, end + 1).map((r, i) => {
      const v = trend === 'asleep_h' ? (r.asleep_min ? Math.round(r.asleep_min / 6) / 10 : null) : r[trend];
      return { i, date: r.date, v: v === undefined ? null : v };
    });
    const vals = pts.filter((p) => p.v !== null).map((p) => p.v);
    const W = 340, H = 170, L = 30, R = 8, Tp = 22, B = 22;
    let lo = T.min !== undefined ? T.min : Math.floor((Math.min(...vals) - 3) / 5) * 5;
    let hi = T.max !== undefined ? T.max : Math.ceil((Math.max(...vals) + 3) / 5) * 5;
    if (!vals.length) { lo = 0; hi = 1; }
    if (trend === 'asleep_h') hi = Math.max(10, Math.ceil(Math.max(...vals, 0)));
    const n = Math.max(pts.length, 2);
    const x = (i) => L + (W - L - R) * (i / (n - 1));
    const y = (v) => Tp + (H - Tp - B) * (1 - (v - lo) / (hi - lo));
    const ticks = [lo, (lo + hi) / 2, hi].map((v) => Math.round(v * 10) / 10);
    let s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + T.label + ' over the last 30 days">';
    for (const t of ticks) s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(t) + '" y2="' + y(t) + '" stroke="var(--grid)" stroke-width="1"/>' +
      '<text x="' + (L - 6) + '" y="' + (y(t) + 4) + '" text-anchor="end" font-size="10" fill="var(--text-2)">' + t + '</text>';
    // line segments (broken at missing nights)
    let path = '', pen = false;
    for (const p of pts) {
      if (p.v === null) { pen = false; continue; }
      path += (pen ? 'L' : 'M') + x(p.i).toFixed(1) + ' ' + y(p.v).toFixed(1);
      pen = true;
    }
    s += '<path d="' + path + '" fill="none" stroke="var(--series-1)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>';
    for (const p of pts) if (p.v !== null) s += '<circle cx="' + x(p.i) + '" cy="' + y(p.v) + '" r="' + (p.i === pts.length - 1 ? 4.5 : 3) + '" fill="var(--series-1)" stroke="var(--surface)" stroke-width="2"/>';
    const lastP = [...pts].reverse().find((p) => p.v !== null);
    if (lastP) s += '<text x="' + x(lastP.i) + '" y="' + (y(lastP.v) - 9) + '" text-anchor="end" font-size="11" font-weight="600" fill="var(--text)">' + lastP.v + T.unit + '</text>';
    s += '<text x="' + L + '" y="' + (H - 6) + '" font-size="10" fill="var(--text-2)">' + pts[0].date.slice(5) + '</text>' +
      '<text x="' + (W - R) + '" y="' + (H - 6) + '" text-anchor="end" font-size="10" fill="var(--text-2)">' + pts[pts.length - 1].date.slice(5) + '</text>';
    s += '<line id="xhair" x1="0" x2="0" y1="' + Tp + '" y2="' + (H - B) + '" stroke="var(--text-2)" stroke-width="1" visibility="hidden"/>';
    s += '<rect x="' + L + '" y="0" width="' + (W - L - R) + '" height="' + H + '" fill="transparent" id="hit"/></svg>';
    const chart = $('chart');
    chart.innerHTML = '<div class="tip" id="tip"></div>' + s;
    $('chartNote').textContent = (T.key === 'recovery' ? '50 is your normal. ' : '') + 'Tap or drag on the chart for values. The history table below lists every night.';
    const svg = chart.querySelector('svg');
    const show = (ev) => {
      const rect = svg.getBoundingClientRect();
      const px = (ev.clientX - rect.left) / rect.width * W;
      const i = Math.max(0, Math.min(pts.length - 1, Math.round((px - L) / (W - L - R) * (n - 1))));
      const p = pts[i], tip = $('tip'), xh = svg.querySelector('#xhair');
      xh.setAttribute('x1', x(i)); xh.setAttribute('x2', x(i)); xh.setAttribute('visibility', 'visible');
      tip.style.display = 'block';
      tip.style.left = (x(i) / W * rect.width) + 'px';
      tip.textContent = niceDate(p.date) + ': ' + (p.v === null ? 'no data' : p.v + T.unit);
    };
    const hide = () => { $('tip').style.display = 'none'; svg.querySelector('#xhair').setAttribute('visibility', 'hidden'); };
    svg.addEventListener('pointermove', show);
    svg.addEventListener('pointerdown', show);
    svg.addEventListener('pointerleave', hide);
  }

  function renderHistory() {
    const cols = [['Date', (r) => r.date.slice(5)], ['Bed', (r) => f(r.bedtime)], ['Asleep', (r) => (r.asleep_min ? hm(r.asleep_min) : dash)],
      ['Sleep', (r) => f(r.sleep_score)], ['Rec', (r) => f(r.recovery)], ['RHR', (r) => f(r.rhr)], ['HRV', (r) => f(r.hrv_rmssd)],
      ['SpO2', (r) => f(r.spo2_median)], ['Steps', (r) => f(r.steps)]];
    const recent = rows.map((r, i) => [r, i]).slice(-30).reverse();
    $('hist').innerHTML = '<thead><tr>' + cols.map(([h]) => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' +
      recent.map(([r, i]) => '<tr data-i="' + i + '" class="' + (i === cur ? 'sel' : '') + '">' + cols.map(([, fn]) => '<td>' + fn(r) + '</td>').join('') + '</tr>').join('') + '</tbody>';
  }

  // ------------------------------------------------------------ settings
  function fillSettings() {
    const F = $('cfgForm').elements, P = cfg.profile;
    F.height_cm.value = P.height_cm; F.weight_kg.value = P.weight_kg; F.age.value = P.age; F.sex.value = P.sex;
    F.sleep_need_h.value = cfg.sleep_need_h; F.tz_h.value = tzMinutes() / 60;
    const b = state.profileFromBand;
    $('bandProfile').textContent = b ? 'The band has stored: height ' + b.height + ' cm, weight ' + b.weight + ' kg, age ' + b.age + ', ' + String(b.sex).toLowerCase() + '.' : '';
  }

  // ------------------------------------------------------------ events
  function bind() {
    $('importBtn').onclick = () => $('fileInput').click();
    $('fileInput').onchange = async (e) => {
      const files = [...e.target.files];
      e.target.value = '';
      try { await importFiles(files); } catch (err) {
        $('importLog').classList.remove('hidden');
        $('importLog').textContent = 'Import failed: ' + err.message;
      }
    };
    $('prevDay').onclick = () => { const p = sleepIdx.filter((i) => i < cur); if (p.length) { cur = p[p.length - 1]; render(); } };
    $('nextDay').onclick = () => { const p = sleepIdx.filter((i) => i > cur); if (p.length) { cur = p[0]; render(); } };
    $('trendSeg').onclick = (e) => { const k = e.target.dataset && e.target.dataset.k; if (k) { trend = k; renderTrend(); } };
    $('hist').onclick = (e) => {
      const tr = e.target.closest('tr[data-i]');
      if (tr) { cur = +tr.dataset.i; render(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
    };
    $('cfgForm').onsubmit = async (e) => {
      e.preventDefault();
      const F = e.target.elements, P = cfg.profile;
      P.height_cm = +F.height_cm.value; P.weight_kg = +F.weight_kg.value; P.age = +F.age.value; P.sex = F.sex.value;
      cfg.sleep_need_h = +F.sleep_need_h.value; cfg.tz_min = Math.round(+F.tz_h.value * 60); cfg.profileConfirmed = true;
      await kvSet('config', cfg);
      recompute();
      $('settings').open = false;
    };
    $('backupBtn').onclick = () => {
      const blob = new Blob([JSON.stringify({ app: 'band-scores', version: 1, state, cfg })], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'band-scores-backup-' + new Date().toISOString().slice(0, 10) + '.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    };
    $('restoreBtn').onclick = () => $('restoreInput').click();
    $('restoreInput').onchange = async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (data.app !== 'band-scores') throw new Error('not a Band Scores backup');
        if (!confirm('Replace the data on this phone with this backup?')) return;
        state = data.state; cfg = Object.assign(NB.defaultConfig(), data.cfg);
        await kvSet('state', state); await kvSet('config', cfg);
        cur = -1; recompute();
      } catch (err) { alert('Restore failed: ' + err.message); }
    };
    $('eraseBtn').onclick = async () => {
      if (!confirm('Erase all imported data and settings from this phone? This cannot be undone unless you have a backup.')) return;
      state = NB.emptyState(); cfg = NB.defaultConfig();
      await kvSet('state', state); await kvSet('config', cfg);
      cur = -1; recompute();
    };
  }

  async function start() {
    bind();
    try {
      state = (await kvGet('state')) || NB.emptyState();
      cfg = Object.assign(NB.defaultConfig(), (await kvGet('config')) || {});
    } catch (err) {
      state = NB.emptyState(); cfg = NB.defaultConfig();
      $('importLog').classList.remove('hidden');
      $('importLog').textContent = 'Storage is unavailable (private browsing?): ' + err.message;
    }
    recompute();
    if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  start();
})();
