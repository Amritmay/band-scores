// Run with macOS JavaScriptCore (the engine iPhone Safari uses):
//   jsc webapp/test/parity.js -- <export dir>   -> prints daily rows as JSON lines
load(arguments[0].replace(/[^/]*$/, '') + '../core.js');
const dir = arguments[1];
const names = arguments.slice(2);
const files = names.map((n) => (NB.classify(n) === 'rri'
  ? { name: n, bytes: read(dir + '/' + n, 'binary') }
  : { name: n, text: readFile(dir + '/' + n) }));
const state = NB.emptyState();
NB.ingest(state, files).forEach((l) => print('#', l));
const cfg = Object.assign(NB.defaultConfig(), JSON.parse(readFile(arguments[0].replace(/[^/]*$/, '') + '../../pipeline/config.json')));
const { rows } = NB.build(state, cfg);
rows.forEach((r) => print(JSON.stringify(r)));
