// Agreement-link email: "Valid Until" must read "December 25, 2026", never the
// raw Date string Sheets produces ("Fri Dec 25 2026 00:00:00 GMT-0600 (...)").
const fs = require('fs'), vm = require('vm'), path = require('path');
const ROOT = path.join(__dirname, '..');

const pad = n => String(n).padStart(2, '0');
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const ctx = {
  console, String, Number, Math, JSON, Array, Object, isNaN, RegExp, parseFloat, parseInt, Date,
  Logger: { log: () => {} },
  Session: { getScriptTimeZone: () => 'America/Chicago' },
  // Minimal stand-in for Utilities.formatDate(d, tz, 'MMMM d, yyyy') in local time.
  Utilities: { formatDate: (d, tz, f) => f === 'MMMM d, yyyy'
    ? MONTHS[d.getMonth()] + ' ' + d.getDate() + ', ' + d.getFullYear()
    : d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty: () => {} }) },
  CacheService: { getScriptCache: () => ({ get: () => null, put: () => {}, remove: () => {} }) },
  SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: () => null }), openById: () => ({ getSheetByName: () => null }) },
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'appscript/SalesHub.js'), 'utf8'), ctx, { filename: 'SalesHub.js' });

let pass = 0, fail = 0;
const eq = (got, want, msg) => { if (got === want) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg + ' — got ' + JSON.stringify(got)); } };

console.log('formatEmailDate_');
eq(ctx.formatEmailDate_(new Date(2026, 11, 25)), 'December 25, 2026', 'Date object from Sheets');
eq(ctx.formatEmailDate_('2026-12-25'), 'December 25, 2026', 'yyyy-MM-dd string');
eq(ctx.formatEmailDate_('2026-01-05T00:00:00Z'), 'January 5, 2026', 'ISO string keeps its calendar day');
eq(ctx.formatEmailDate_('12/25/2026'), 'December 25, 2026', 'MM/dd/yyyy string');
eq(ctx.formatEmailDate_(''), '', 'empty stays empty');
eq(ctx.formatEmailDate_(new Date('nope')), '', 'invalid Date -> empty');
eq(ctx.formatEmailDate_('2026-13-01'), '2026-13-01', 'impossible month returned unchanged');
eq(ctx.formatEmailDate_('soon'), 'soon', 'unknown text returned unchanged');

console.log('Agreement email uses it');
const d = { firstName: 'Jordan', serviceName: 'Weekly Full Service', serviceAddress: '123 Sample St, Boerne, 78006',
  validUntil: ctx.formatEmailDate_(new Date(2026, 11, 25)), approvalUrl: 'https://example.com/sign' };
const html = ctx.buildAgreementLinkEmailHtml_(d), text = ctx.buildAgreementLinkEmailText_(d);
eq(html.includes('December 25, 2026') && !html.includes('GMT'), true, 'HTML shows the clean date');
eq(text.includes('Valid until: December 25, 2026'), true, 'plain text shows the clean date');

if (process.argv.includes('--write')) fs.writeFileSync(process.argv[process.argv.indexOf('--write') + 1], html);
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
