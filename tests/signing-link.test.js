// get_signing_link: never sends, skips the full sync when the quote already has
// a proposal_id, reuses an active link, and opts new links out of follow-ups.
// Also: ensureSheet_/ensureNormalizedSalesSheets_ run once per execution.
const fs = require('fs'), vm = require('vm'), path = require('path');
const ROOT = path.join(__dirname, '..');

function load() {
  const calls = { sends: 0, sync: 0, appended: [], setCells: [], headerChecks: {}, frozenWrites: 0 };
  const sheets = {};
  function fakeSheet(name) {
    return sheets[name] || (sheets[name] = {
      name, frozen: 1, rows: [['x']],
      getName() { return name; },
      getLastRow() { return this.rows.length; },
      getLastColumn() { calls.headerChecks[name] = (calls.headerChecks[name] || 0) + 1; return 1; },
      getRange() { const s = this; return { getValues: () => [s.rows[0]], setValues() {}, setValue() {} }; },
      getFrozenRows() { return this.frozen; },
      setFrozenRows(n) { calls.frozenWrites++; this.frozen = n; },
      getDataRange() { const s = this; return { getValues: () => s.rows }; },
      appendRow() {}
    });
  }
  const ss = { getSheetByName: n => fakeSheet(n), insertSheet: n => fakeSheet(n) };
  const ctx = {
    console, String, Number, Math, JSON, Array, Object, isNaN, RegExp, parseFloat, parseInt, Date,
    Logger: { log: () => {} },
    Session: { getScriptTimeZone: () => 'America/Chicago' },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty: () => {} }) },
    CacheService: { getScriptCache: () => ({ get: () => null, put: () => {}, remove: () => {} }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, openById: () => ss },
    GmailApp: { sendEmail: () => { calls.sends++; } },
    MailApp: { sendEmail: () => { calls.sends++; } },
    UrlFetchApp: { fetch: () => { calls.sends++; } },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'appscript/SalesHub.js'), 'utf8'), ctx, { filename: 'SalesHub.js' });
  ctx.getCrmSpreadsheet_ = () => ss;
  ctx.getCrmSheet_ = () => fakeSheet('Quotes');
  ctx.commsSendViaGmail_ = () => { calls.sends++; return { ok: true }; };
  ctx.sendCommsEmail_ = () => { calls.sends++; return { ok: true }; };
  return { ctx, calls, sheets };
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

function wire(t, opts) {
  const { ctx, calls } = t;
  ctx.ensureNormalizedSalesSheets_ = () => ({ ok: true });
  ctx.getQuoteById_ = () => ({ object: { quote_id: 'Q1', proposal_id: opts.proposalId || '', agreement_id: opts.proposalId ? 'AGR-1' : '' }, sheet: {}, rowNum: 2 });
  ctx.getProposalByQuoteId_ = () => { calls.sync++; return { proposal: { proposal_id: 'P-SYNC' } }; };
  ctx.findRowByValue_ = (sheet, col, val) => {
    if (col === 'proposal_id') return opts.proposalRow === undefined ? { proposal_id: val, legacy_quote_id: 'Q1' } : opts.proposalRow;
    if (col === 'approval_id') return { _rowNum: 5, approval_id: val, token: 'tok123', expires_at: 'E' };
    if (col === 'agreement_id') return { source_quote_id: 'Q1' };
    return null;
  };
  ctx.findActiveProposalApproval_ = () => opts.active || null;
  ctx.nextSequence_ = () => 'APR-000099';
  ctx.proposalApprovalToken_ = () => 'tok123';
  ctx.appendObject_ = (s, obj) => { calls.appended.push(obj); return 5; };
  ctx.ensureColumn_ = () => {};
  ctx.softSetCell_ = (s, r, c, v) => calls.setCells.push([c, v]);
  ctx.proposalApprovalUrl_ = tok => 'https://example.com/agreement.html?token=' + tok;
}

console.log('New link, quote already synced');
let t = load(); wire(t, { proposalId: 'P-1' });
let r = t.ctx.handleGetSigningLink_({ quote_id: 'Q1' });
ok(r.ok && r.created === true && r.emailed === false, 'ok, created, emailed:false');
ok(r.approval_url.endsWith('token=tok123'), 'returns the signing URL');
ok(t.calls.sync === 0, 'skipped the full sync (fast path)');
ok(t.calls.sends === 0, 'sent NOTHING');
ok(t.calls.appended.length === 1 && t.calls.appended[0].status === 'SENT', 'approval row created with status SENT');
ok(t.calls.setCells.some(([c, v]) => c === 'followup_enabled' && v === 'false'), 'follow-ups disabled on the new link');

console.log('Existing active link is reused');
t = load(); wire(t, { proposalId: 'P-1', active: { approval_id: 'APR-1', token: 'old', expires_at: 'E' } });
r = t.ctx.handleGetSigningLink_({ quote_id: 'Q1' });
ok(r.ok && r.created === false && r.approval_url.endsWith('token=old'), 'same link back, nothing created');
ok(t.calls.appended.length === 0 && t.calls.setCells.length === 0 && t.calls.sends === 0, 'no writes, no sends');

console.log('Unsynced quote falls back to the sync');
t = load(); wire(t, { proposalId: '' });
r = t.ctx.handleGetSigningLink_({ agreement_id: 'AGR-1' });
ok(r.ok && t.calls.sync === 1 && t.calls.sends === 0, 'sync fallback used, still no send');

console.log('Missing proposal');
t = load(); wire(t, { proposalId: 'P-1', proposalRow: null });
t.ctx.getProposalByQuoteId_ = () => ({ proposal: null });
r = t.ctx.handleGetSigningLink_({ quote_id: 'Q1' });
ok(r.ok === false && /Proposal not found/.test(r.error), 'clear error');

console.log('ensureSheet_ memo');
t = load();
t.ctx.ensureSheet_('Proposals', ['a', 'b']);
const first = t.calls.headerChecks.Proposals || 0;
for (let i = 0; i < 5; i++) t.ctx.ensureSheet_('Proposals', ['a', 'b']);
ok((t.calls.headerChecks.Proposals || 0) === first, 'repeat calls do no header reads');
t.ctx.ensureSheet_('Proposals', ['a', 'b', 'c']);
ok((t.calls.headerChecks.Proposals || 0) > first, 'a different header list is still checked');
ok(t.calls.frozenWrites === 0, 'no setFrozenRows write when already frozen');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
