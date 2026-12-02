// Quote Tool speed step 3: Generate / Send / Preview / Copy link skip the full
// syncQuoteToNormalized_ when the quote is fully linked, and fall back to the
// exact old sync path when it is not. Nothing here may send an email.
const fs = require('fs'), vm = require('vm'), path = require('path');
const ROOT = path.join(__dirname, '..');

function load(opts) {
  const calls = { sync: 0, sends: 0, quoteReads: 0, setCells: [] };
  const ctx = {
    console, String, Number, Math, JSON, Array, Object, isNaN, RegExp, parseFloat, parseInt, Date,
    Logger: { log: () => {} },
    Session: { getScriptTimeZone: () => 'America/Chicago' },
    // No folder id -> Generate stops right after finding the proposal, before Drive.
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty: () => {} }) },
    CacheService: { getScriptCache: () => ({ get: () => null, put: () => {}, remove: () => {} }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({}), openById: () => ({}) },
    GmailApp: { sendEmail: () => { calls.sends++; } },
    MailApp: { sendEmail: () => { calls.sends++; } },
    UrlFetchApp: { fetch: () => { calls.sends++; } },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'appscript/SalesHub.js'), 'utf8'), ctx, { filename: 'SalesHub.js' });

  const quote = Object.assign({ quote_id: 'Q1', email: 'client@example.com', first_name: 'Test' }, opts.quote);
  const proposalRow = opts.proposalRow === undefined
    ? { _rowNum: 7, proposal_id: 'P-1', proposal_number: 'PRO-1', legacy_quote_id: 'Q1', proposal_pdf_url: opts.pdf || '' }
    : opts.proposalRow;
  ctx.ensureNormalizedSalesSheets_ = () => ({ ok: true });
  ctx.ensureSheet_ = name => ({ name });
  ctx.getQuoteById_ = () => { calls.quoteReads++; return { object: quote, sheet: { name: 'Quotes' }, rowNum: 2 }; };
  ctx.findRowByValue_ = (sheet, col, val) => (col === 'proposal_id' && proposalRow && proposalRow.proposal_id === val ? proposalRow : null);
  ctx.syncQuoteToNormalized_ = () => { calls.sync++; return { ok: true, proposal_id: 'P-1', proposal_number: 'PRO-1' }; };
  ctx.softSetCell_ = (s, r, c, v) => calls.setCells.push([c, v]);
  ctx.ensureColumn_ = () => {};
  ctx.resolveScopeItemsJson_ = () => '';
  ctx.buildAgreementPagePayload_ = (q, p) => ({ proposal_id: p.proposal_id });
  ctx.commsSendViaGmail_ = () => { calls.sends++; return { ok: true }; };
  ctx.sendCommsEmail_ = () => { calls.sends++; return { ok: true }; };
  return { ctx, calls };
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };
const LINKED = { proposal_id: 'P-1', agreement_id: 'AGR-1' };

console.log('Fast helper');
let t = load({ quote: LINKED });
let r = t.ctx.getProposalByQuoteIdFast_('Q1', { quote_id: 'Q1', proposal_id: 'P-1', agreement_id: 'AGR-1' });
ok(r.proposal && r.proposal.proposal_id === 'P-1' && r.synced === false && t.calls.sync === 0, 'fully linked -> direct read, no sync');
t = load({ quote: { proposal_id: 'P-1' } });
r = t.ctx.getProposalByQuoteIdFast_('Q1', { proposal_id: 'P-1' });
ok(r.synced === true && t.calls.sync === 1, 'no agreement_id on the quote -> old sync (creates the agreement)');
t = load({ quote: LINKED, proposalRow: { _rowNum: 7, proposal_id: 'P-1', legacy_quote_id: 'Q-OTHER' } });
r = t.ctx.getProposalByQuoteIdFast_('Q1', LINKED);
ok(r.synced === true && t.calls.sync === 1, 'proposal belongs to another quote -> old sync');
t = load({ quote: LINKED, proposalRow: null });
r = t.ctx.getProposalByQuoteIdFast_('Q1', LINKED);
ok(r.synced === true && t.calls.sync === 1, 'proposal row missing -> old sync');
t = load({ quote: {} });
r = t.ctx.getProposalByQuoteIdFast_('Q1', {});
ok(r.synced === true && t.calls.sync === 1, 'never-synced quote -> old sync');

console.log('Preview');
t = load({ quote: LINKED });
r = t.ctx.handleGetAgreementPreview_({ quote_id: 'Q1' });
ok(r.ok && r.preview && r.proposal_id === 'P-1' && t.calls.sync === 0, 'linked: preview without sync');
ok(t.calls.setCells.length === 0, 'preview writes nothing');
t = load({ quote: {} });
r = t.ctx.handleGetAgreementPreview_({ quote_id: 'Q1' });
ok(r.ok && t.calls.sync === 1, 'unlinked: falls back to sync');

console.log('Generate');
t = load({ quote: LINKED });
r = t.ctx.handleGenerateProposal_({ quote_id: 'Q1' });
ok(/PROPOSAL_FOLDER_ID/.test(r.error || '') && t.calls.sync === 0, 'linked: proposal found without sync (stops at the Drive folder check)');
ok(t.calls.quoteReads === 1, 'linked: quote read once');
t = load({ quote: {} });
r = t.ctx.handleGenerateProposal_({ quote_id: 'Q1' });
ok(/PROPOSAL_FOLDER_ID/.test(r.error || '') && t.calls.sync === 1 && t.calls.quoteReads === 2, 'unlinked: sync, then quote re-read like before');

console.log('Send');
t = load({ quote: LINKED });
r = t.ctx.handleSendProposalForApproval_({ quote_id: 'Q1' });
ok(r.error === 'Generate proposal PDF first.' && t.calls.sync === 0 && t.calls.sends === 0, 'linked: proposal found without sync; no PDF -> stops, nothing sent');
t = load({ quote: {} });
r = t.ctx.handleSendProposalForApproval_({ quote_id: 'Q1' });
ok(t.calls.sync === 1 && t.calls.sends === 0, 'unlinked: sync fallback');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
