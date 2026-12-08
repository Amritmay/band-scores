# Band Scores

A web app for iPhone that turns the log files exported by the Noise app (Noise REP band) into
sleep, recovery and vitals scores. **All computation and storage happen on the phone.** The page's
Content Security Policy sets `connect-src 'none'`, so the page cannot send data anywhere.

## Use

1. Open the app's page in Safari, tap Share → **Add to Home Screen**.
2. In the Noise app, sync the band, export the logs and save them to Files.
3. In Band Scores, tap **Import** and select the exported files
   (`firmware_logs-…`, `ZHDLogs…`, `rri_logs-…`). Import once a day, late in the evening.

History builds up in the phone's local storage (IndexedDB). Use **Back up** to save a copy.

## Files

- `core.js`: parsers and metrics, a port of the Python reference pipeline. A parity test
  (`test/parity.js`, run with macOS `jsc`) checks it against the Python output.
- `app.js`: UI, import and on-device storage.
- `sw.js`: offline cache.

Scores: sleep (duration 50 / timing vs your own schedule 30 / interruptions 20), recovery
(HRV, resting HR and sleep against your 60-day baseline, 50 = normal), resting HR, HRV (RMSSD,
5-min windows), SpO2 (median and 10th percentile, no offset), and load trend. These are personal
estimates, not medical measurements.
