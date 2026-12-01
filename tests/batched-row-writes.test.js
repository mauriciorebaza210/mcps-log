// updateObjectRow_ (batched) must leave the sheet exactly as N x softSetCell_
// would — including appending missing columns — while reading the header once.
// Also: the proposal logo is cached instead of re-downloaded every Generate.
const fs = require('fs'), vm = require('vm'), path = require('path');
const ROOT = path.join(__dirname, '..');

function load() {
  const store = {}; const counts = { cachePuts: 0, driveReads: 0 };
  const ctx = {
    console, String, Number, Math, JSON, Array, Object, isNaN, RegExp, parseFloat, parseInt, Date,
    Logger: { log: () => {} },
    Session: { getScriptTimeZone: () => 'America/Chicago' },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty: () => {} }) },
    CacheService: { getScriptCache: () => ({ get: k => store[k] || null, put: (k, v) => { counts.cachePuts++; store[k] = v; }, remove: k => delete store[k] }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: () => null }), openById: () => ({ getSheetByName: () => null }) },
    DriveApp: { getFileById: () => { counts.driveReads++; return { getBlob: () => ({}) }; } },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'appscript/SalesHub.js'), 'utf8'), ctx, { filename: 'SalesHub.js' });
  return { ctx, counts };
}

// Minimal grid-backed sheet that counts header-row reads.
function grid(rows) {
  const g = rows.map(r => r.slice()); let headerReads = 0;
  return {
    g, get headerReads() { return headerReads; },
    getLastColumn() { return Math.max(...g.map(r => r.length)); },
    getRange(r, c, nr, nc) {
      return {
        getValues() { if (r === 1) headerReads++; const out = []; for (let i = 0; i < (nr || 1); i++) { const row = []; for (let j = 0; j < (nc || 1); j++) row.push((g[r - 1 + i] || [])[c - 1 + j] ?? ''); out.push(row); } return out; },
        setValue(v) { while (g.length < r) g.push([]); g[r - 1][c - 1] = v; }
      };
    }
  };
}
const norm = s => JSON.stringify(s.g.map(r => Array.from(r, v => v ?? '')));

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

const { ctx } = load();
const base = [['client_id', 'Status', 'notes', 'total'], ['C1', 'OPEN', 'n', 10], ['C2', 'OPEN', 'm', 20]];
const fields = { client_id: 'C9', status: 'SENT', total: 0, new_col: 'x', notes: null, 'Another Col': undefined };

const a = grid(base), b = grid(base);
Object.keys(fields).forEach(k => ctx.softSetCell_(a, 2, k, fields[k]));
ctx.updateObjectRow_(b, 2, fields);

console.log('updateObjectRow_ vs softSetCell_');
ok(norm(a) === norm(b), 'identical sheet contents (values, appended columns, header names)');
ok(b.g[0].includes('new_col') && b.g[0].includes('Another Col'), 'missing columns appended with their given names');
ok(b.g[1][2] === '' && b.g[2][0] === 'C2', 'null -> empty; other rows untouched');
ok(b.headerReads === 1 && a.headerReads === Object.keys(fields).length, 'one header read instead of ' + Object.keys(fields).length);
const c = grid(base); ctx.updateObjectRow_(c, 2, {});
ok(norm(c) === norm(grid(base)) && c.headerReads === 0, 'empty fields: no reads, no writes');

console.log('Logo cache');
const t = load();
t.ctx.blobToDataUri_ = () => 'data:image/png;base64,AAAA';
const props = { getProperty: k => (k === 'PROPOSAL_LOGO_FILE_ID' ? 'file1' : null) };
const u1 = t.ctx.getProposalLogoDataUri_(props), u2 = t.ctx.getProposalLogoDataUri_(props);
ok(u1 === 'data:image/png;base64,AAAA' && u2 === u1, 'same logo returned');
ok(t.counts.driveReads === 1, 'Drive read once, then served from cache');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
