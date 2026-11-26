// Welcome email billing note: recurring clients see "How billing works"
// (QuickBooks invoice on the first service day = monthly due date);
// startups, Green-to-Clean and one-time jobs do not.
const fs = require('fs'), vm = require('vm'), path = require('path');
const ROOT = path.join(__dirname, '..');

const ctx = {
  console, String, Number, Math, JSON, Array, Object, isNaN, RegExp, parseFloat, parseInt, Date,
  Logger: { log: () => {} },
  Session: { getScriptTimeZone: () => 'America/Chicago' },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty: () => {} }) },
  CacheService: { getScriptCache: () => ({ get: () => null, put: () => {}, remove: () => {} }) },
  SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: () => null }), openById: () => ({ getSheetByName: () => null }) },
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'appscript/SalesHub.js'), 'utf8'), ctx, { filename: 'SalesHub.js' });

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } };

const sample = (service, extra) => Object.assign({
  firstName: 'Jordan', customerName: 'Jordan Sample', serviceName: service,
  signedPdfUrl: 'https://example.com/agreement.pdf', serviceDay: 'Tuesday', techName: 'Sam Tech'
}, extra || {});

const NOTE = 'invoice from QuickBooks on the day of your first';

console.log('Recurring service shows the billing note');
// Real labels from js/lib/pricing.js
['Weekly Full Service', 'Bi-Weekly Maintenance'].forEach(svc => {
  const html = ctx.buildWelcomeEmailHtml_(sample(svc));
  const text = ctx.buildWelcomeEmailText_(sample(svc));
  ok(html.includes('How billing works') && html.includes(NOTE), svc + ': HTML has note');
  ok(html.includes('monthly due date'), svc + ': HTML says monthly due date');
  ok(text.includes('HOW BILLING WORKS') && text.includes(NOTE), svc + ': plain text has note');
  ok(html.indexOf('How billing works') > html.indexOf('What happens next') &&
     html.indexOf('How billing works') < html.indexOf('View Your Signed Agreement'),
     svc + ': note sits after the steps, before the button');
});

console.log('Also shows with no service day yet (fallback layout)');
ok(ctx.buildWelcomeEmailHtml_(sample('Weekly Full Service', { serviceDay: '', techName: '' })).includes(NOTE),
   'unscheduled weekly client still gets the note');

console.log('One-time services do NOT show it');
['Pool Startup', 'Green-to-Clean Cleaning Service', 'Repair / Replacement / Other Job',
 'Pool Service' /* fallback when the quote has no service */, ''].forEach(svc => {
  ok(!ctx.buildWelcomeEmailHtml_(sample(svc)).includes('How billing works'), svc + ': no HTML note');
  ok(!ctx.buildWelcomeEmailText_(sample(svc)).includes('HOW BILLING WORKS'), svc + ': no text note');
});

if (process.argv.includes('--write')) {
  const out = process.argv[process.argv.indexOf('--write') + 1];
  fs.writeFileSync(out, ctx.buildWelcomeEmailHtml_(sample('Weekly Full Service')));
  console.log('wrote ' + out);
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
