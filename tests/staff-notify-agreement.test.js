// Staff "Agreement signed" email: renders the optional service / signed-via /
// amendment fields, and stays backward compatible with the old 3-field ctx.
const fs = require('fs'), vm = require('vm'), path = require('path');
const ROOT = path.join(__dirname, '..');

const ctx = { console, String, Number, Math, JSON, Array, Object, isNaN, RegExp, Date, Logger: { log: () => {} } };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'appscript/StaffNotify.js'), 'utf8'), ctx, { filename: 'StaffNotify.js' });

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

const full = ctx.staffNotifyRenderEmail_('agreement_signed', {
  customerName: 'Jordan Sample', quoteId: 'Q-1', poolId: 'P-1', serviceName: 'Weekly Full Service', signedVia: 'SignRequest'
});
ok(full.subject === 'Agreement signed — Jordan Sample', 'subject');
ok(full.html.includes('Weekly Full Service') && full.html.includes('SignRequest'), 'HTML has service + signed via');
ok(full.text.includes('(Weekly Full Service) via SignRequest'), 'text has service + signed via');

const amend = ctx.staffNotifyRenderEmail_('agreement_signed', { isAmendment: true, customerName: 'Jordan Sample' });
ok(amend.subject === 'Amendment signed — Jordan Sample', 'amendment subject');
ok(amend.html.includes('>Amendment signed<'), 'amendment heading');

const old = ctx.staffNotifyRenderEmail_('agreement_signed', { customerName: 'Jordan Sample', quoteId: 'Q-1', poolId: 'P-1' });
ok(old.subject === 'Agreement signed — Jordan Sample' && !old.html.includes('Signed via'), 'old ctx renders, empty rows hidden');

ok(ctx.STAFF_NOTIFY_EVENTS.agreement_signed.defaultOnUsernames.join() === 'mau,tony', 'on by default for mau + tony');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
