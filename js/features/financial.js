// ══════════════════════════════════════════════════════════════════════════════
// FINANCIAL HUB — job history, pay estimates, chem cost visibility
// Depends on: constants.js (SEC), api.js (apiGet), auth.js (isAdmin, _s)
// Uses globals: _s
// ══════════════════════════════════════════════════════════════════════════════

let _finCache      = [];   // raw rows from GAS (newest first)
let _finVisitCache = {};   // id → visit object for drawer lookup
let _finGrouped    = [];   // aggregated rows displayed in table
let _finPage       = 1;
let _finPayRates   = {};   // { "Tech Name": rate } — per-tech pay rate map
let _finPayRate    = '';   // own pay_rate (fallback / My Jobs tech view)
let _finPeriod     = 'this_month'; // period key
let _finCustomFrom = '';           // 'YYYY-MM-DD' — used when _finPeriod === 'custom'
let _finCustomTo   = '';           // 'YYYY-MM-DD'
let _finTechFilter = '';           // '' = all techs (admin only)
let _finLoaded     = false;

let _finActiveTab  = 'payouts'; // 'payouts', 'profit', 'chemicals', 'visits', 'clients', 'payroll', 'unmatched', 'companies'
let _finCrmCache   = [];        // cache for CRM/Quote data

const FIN_PAGE_SIZE = 15;
const CHEM_KW = ['muriatic','liquid chlor','chlorine tablet', 'tablet', 'cal hypo','soda ash',
                 'borax','algae','algaTec','scaleTec','scale tec','startup','cyanuric acid add',
                 'shock','bicarb','acid'];

// ── Period presets (QB-style) ─────────────────────────────────────────────────

const FIN_PERIODS = [
  { key: 'this_week',    label: 'This Week' },
  { key: 'last_week',    label: 'Last Week' },
  { key: 'this_month',   label: 'This Month' },
  { key: 'last_month',   label: 'Last Month' },
  { key: 'this_quarter', label: 'This Quarter' },
  { key: 'ytd',          label: 'Year to Date' },
  { key: 'all',          label: 'All Time' },
  { key: 'custom',       label: 'Custom dates' },
];

// Returns { start: Date, end: Date } for the given period key, or null for 'all'
function _finGetDateRange(period) {
  return _finGetDateRangeBy(period, _finCustomFrom, _finCustomTo);
}

// Parameterized variant — lets callers (e.g. the W2 employee section) supply their own
// custom-date state instead of mutating the shared Payouts/Profit globals.
function _finGetDateRangeBy(period, customFrom, customTo) {
  const now   = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  switch (period) {
    case 'this_week': {
      const s = new Date(today); s.setDate(today.getDate() - today.getDay());
      const e = new Date(s);     e.setDate(s.getDate() + 6);
      return { start: s, end: e };
    }
    case 'last_week': {
      const s = new Date(today); s.setDate(today.getDate() - today.getDay() - 7);
      const e = new Date(s);     e.setDate(s.getDate() + 6);
      return { start: s, end: e };
    }
    case 'this_month':
      return { start: new Date(now.getFullYear(), now.getMonth(), 1),
               end:   new Date(now.getFullYear(), now.getMonth() + 1, 0) };
    case 'last_month':
      return { start: new Date(now.getFullYear(), now.getMonth() - 1, 1),
               end:   new Date(now.getFullYear(), now.getMonth(), 0) };
    case 'this_quarter': {
      const q = Math.floor(now.getMonth() / 3);
      return { start: new Date(now.getFullYear(), q * 3, 1),
               end:   new Date(now.getFullYear(), q * 3 + 3, 0) };
    }
    case 'ytd':
      return { start: new Date(now.getFullYear(), 0, 1), end: today };
    case 'custom': {
      const s = customFrom ? new Date(customFrom + 'T00:00:00') : new Date(now.getFullYear(), now.getMonth(), 1);
      const e = customTo   ? new Date(customTo   + 'T00:00:00') : today;
      return { start: s, end: e };
    }
    default:
      return null; // 'all'
  }
}

// "Apr 1, 2026 – Apr 20, 2026"
function _finDateRangeText(period) {
  const range = _finGetDateRange(period);
  if (!range) return '';
  const fmt = d => d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  return `${fmt(range.start)} – ${fmt(range.end)}`;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function _finRate(tech) {
  if (tech && _finPayRates[tech] !== undefined) return _finPayRates[tech];
  return parseFloat(_finPayRate) || 0;
}

function _finFmtCurrency(n) {
  const num = parseFloat(n) || 0;
  return '$' + num.toFixed(2);
}

function _finFilterRows(rows) {
  return _finFilterRowsBy(rows, _finPeriod, _finCustomFrom, _finCustomTo);
}

// Parameterized variant — filters by an explicit period/custom range and an optional
// date-field accessor (defaults to `r.timestamp`; the employee feed uses `r.date`).
function _finFilterRowsBy(rows, period, from, to, dateField) {
  const range = _finGetDateRangeBy(period, from, to);
  if (!range) return rows;
  const endMs = range.end.getTime() + 86399999; // inclusive end-of-day
  const field = dateField || 'timestamp';
  return rows.filter(r => {
    const raw = r[field];
    const d = (field === 'date' && typeof raw === 'string') ? new Date(raw + 'T12:00:00') : new Date(raw);
    return !isNaN(d) && d >= range.start && d.getTime() <= endMs;
  });
}

function _finIsThisWeek(dateStr) {
  const d = new Date(dateStr);
  if (isNaN(d)) return false;
  const range = _finGetDateRange('this_week');
  return d >= range.start && d.getTime() <= range.end.getTime() + 86399999;
}

function _finIsThisMonth(dateStr) {
  const d = new Date(dateStr);
  if (isNaN(d)) return false;
  const range = _finGetDateRange('this_month');
  return d >= range.start && d.getTime() <= range.end.getTime() + 86399999;
}

// Compute "M/D-M/D" week key from a timestamp string (Sun–Sat week)
function _finWeekKey(timestamp) {
  const d = new Date(timestamp);
  if (isNaN(d)) return null;
  const day = d.getDay();
  const s   = new Date(d); s.setDate(d.getDate() - day);
  const e   = new Date(s); e.setDate(s.getDate() + 6);
  return `${s.getMonth()+1}/${s.getDate()}-${e.getMonth()+1}/${e.getDate()}`;
}

// Resolve a raw technician name to the canonical name in _finPayRates.
// Handles short-name entries: "Chuy" → "Chuy Silva", "Mau" → "Mauricio Rebaza"
function _finCanonicalName(tech) {
  if (!tech) return null;
  if (_finPayRates[tech] !== undefined) return tech;
  const lower = tech.trim().toLowerCase();
  const match = Object.keys(_finPayRates).find(n => {
    const nl = n.toLowerCase();
    return nl === lower ||
           nl.startsWith(lower + ' ') ||        // "Chuy" → "Chuy Silva"
           nl.split(' ')[0].startsWith(lower);  // "Mau"  → "Mauricio Rebaza"
  });
  return match || tech;
}

// Is the current period a single-week view? (Week column redundant)
function _finIsSingleWeek() {
  return _finPeriod === 'this_week' || _finPeriod === 'last_week';
}

// Group by technician only — for single-week periods
function _finGroupByTech(rows) {
  const map = {};
  rows.forEach(r => {
    const tech = _finCanonicalName(r.technician);
    if (!tech) return;
    if (!map[tech]) map[tech] = { technician: tech, job_count: 0, chem_cost: 0, visits: [] };
    map[tech].job_count++;
    map[tech].chem_cost += parseFloat(r.chem_cost) || 0;
    map[tech].visits.push(r);
  });
  return Object.values(map).sort((a, b) => b.job_count - a.job_count);
}

// Group filtered rows by canonical-tech + week_key
function _finGroupByWeek(rows) {
  const map = {};
  rows.forEach(r => {
    const tech = _finCanonicalName(r.technician);
    if (!tech) return; // skip rows with no technician recorded

    const wk  = r.week_key || _finWeekKey(r.timestamp) || '?';
    const key  = tech + '|' + wk;
    if (!map[key]) {
      // derive week_start for sorting if missing
      const ws = r.week_start || (() => {
        const d = new Date(r.timestamp);
        if (isNaN(d)) return '';
        const s = new Date(d); s.setDate(d.getDate() - d.getDay());
        return s.toISOString().slice(0, 10);
      })();
      map[key] = {
        technician: tech,
        week_key:   wk,
        week_start: ws,
        job_count:  0,
        chem_cost:  0,
        visits:     []
      };
    }
    map[key].job_count++;
    map[key].chem_cost += parseFloat(r.chem_cost) || 0;
    map[key].visits.push(r);
  });

  return Object.values(map).sort((a, b) => {
    const wd = (b.week_start || b.week_key).localeCompare(a.week_start || a.week_key);
    return wd !== 0 ? wd : a.technician.localeCompare(b.technician);
  });
}

// ── Admin: Financial Hub page ─────────────────────────────────────────────────

// ── Helpers ───────────────────────────────────────────────────────────────────

function _finGetRowChemData(detail) {
  const chemMap = {};
  let totalCost = 0;
  
  Object.entries(detail || {}).forEach(([k, v2]) => {
    // Ignore meta columns and pre-calculated totals from the sheet
    if (k.includes('Unit Cost (Snapshot)') || k.toLowerCase().includes('total')) return;

    const kl = k.toLowerCase();
    const isChem = CHEM_KW.some(kw => kl.includes(kw));
    const num = parseFloat(v2);

    if (isChem && !isNaN(num) && num > 0) {
      const unitCost = parseFloat(detail[k + ' Unit Cost (Snapshot)']) || 0;
      const unit = (k.match(/\((.*?)\)/) || [])[1] || '';
      const name = k.replace(/\(.*?\)/, '').trim();
      const rowCost = num * unitCost;

      // Deduplicate by name: ensure each chemical is only counted once per visit
      if (!chemMap[name]) {
        chemMap[name] = { k: name, v: v2, unit, cost: rowCost };
        totalCost += rowCost;
      }
    }
  });
  return { chemRows: Object.values(chemMap), totalCost };
}

function _finGetClientNameFromCrm(item) {
  if (!item) return null;
  const combined = `${item.first_name || ''} ${item.last_name || ''}`.trim();
  return combined || item.client_name || null;
}

function _finNormalizePoolId(id) {
  return String(id || '').replace(/^MCPS-/i, '').trim();
}

function _finFindCrm(poolId, poolName) {
  const normId = _finNormalizePoolId(poolId);
  return _finCrmCache.find(c => {
    const cNormId = _finNormalizePoolId(c.pool_id || c.quote_id);
    if (normId && cNormId && normId === cNormId) return true;
    if (poolName && c.client_name && c.client_name.toLowerCase() === poolName.toLowerCase()) return true;
    return false;
  });
}

const _finTabTitles = {
  payouts:   'Payouts',
  profit:    'Profitability',
  chemicals: 'Chemical Analysis',
  visits:    'Visit History',
  clients:   'Clients',
  payroll:   'Payroll',
  unmatched: 'Unmatched Submissions',
  companies: 'Startup Companies'
};

function switchFinTab(tab) {
  _finActiveTab = tab;

  // Sync the hash to drive routing and sidebar state
  const newHash = `financial_hub/${tab}`;
  if (location.hash !== `#` + newHash) {
    location.hash = newHash;
  }

  // Update page title
  const hdr = document.querySelector('#page-financial_hub .fin-page-hdr h2');
  if (hdr) hdr.textContent = _finTabTitles[tab] || 'Financial Hub';

  // Toggle view visibility
  ['payouts', 'profit', 'chemicals', 'visits', 'clients', 'payroll', 'unmatched', 'companies'].forEach(t => {
    const view = document.getElementById(`fin-view-${t}`);
    if (view) view.style.display = t === tab ? 'block' : 'none';
  });

  // Ensure sidebar is highlighted correctly (router handles this but call just in case)
  if (typeof _setSidebarActive === 'function') {
    _setSidebarActive('financial_hub', tab);
  }

  loadFinancialHub(); // Re-trigger load to ensure data is synced for the active tab
}

async function loadFinancialHub() {
  const loading = document.getElementById('fin-loading');

  const hash = location.hash.replace('#','');
  if (hash.startsWith('financial_hub/') && hash.split('/')[1] !== _finActiveTab) {
    _finActiveTab = hash.split('/')[1];
  }

  const hdr = document.querySelector('#page-financial_hub .fin-page-hdr h2');
  if (hdr) hdr.textContent = _finTabTitles[_finActiveTab] || 'Financial Hub';

  ['payouts', 'profit', 'chemicals', 'visits', 'clients', 'payroll', 'unmatched', 'companies'].forEach(t => {
    const view = document.getElementById(`fin-view-${t}`);
    if (view) view.style.display = t === _finActiveTab ? 'block' : 'none';
  });

  const cachedVisits = _appCacheGet('fin_visits', 5 * 60 * 1000);
  const cachedCrm = _appCacheGet('crm_data', 15 * 60 * 1000);

  if (cachedVisits && cachedCrm) {
    _finCache = cachedVisits.rows || [];
    _finPayRate = String(cachedVisits.pay_rate || '');
    _finPayRates = cachedVisits.pay_rates || {};
    _finCrmCache = cachedCrm || [];
    
    _renderFinFilters();
    if (_finActiveTab === 'payouts') _finApplyAndRender();
    else if (_finActiveTab === 'profit') _renderProfitTab();
    else if (_finActiveTab === 'chemicals') _renderChemTab();
    else if (_finActiveTab === 'visits') loadVisitHistoryTab();
    else if (_finActiveTab === 'clients') _renderClientsTab();
    else if (_finActiveTab === 'payroll') _loadAndRenderPayroll();
    else if (_finActiveTab === 'unmatched') _loadAndRenderUnmatched();
    else if (_finActiveTab === 'companies') _loadAndRenderCompaniesTab();
  } else {
    if (loading) loading.style.display = 'block';
    if (_finActiveTab === 'unmatched') _loadAndRenderUnmatched();
    else if (_finActiveTab === 'companies') _loadAndRenderCompaniesTab();
  }

  try {
    const [visitsRes, crmRes] = await Promise.all([
      apiGet({ action: 'get_visit_history', token: _s.token }),
      apiGet({ action: 'get_crm_data',      token: _s.token })
    ]);

    let changed = false;

    if (visitsRes.ok) {
      const freshVisits = { rows: visitsRes.rows || [], pay_rate: visitsRes.pay_rate, pay_rates: visitsRes.pay_rates };
      if (!cachedVisits || JSON.stringify(cachedVisits) !== JSON.stringify(freshVisits)) {
        _finCache = freshVisits.rows;
        _finPayRate = String(freshVisits.pay_rate || '');
        _finPayRates = freshVisits.pay_rates || {};
        _appCacheSet('fin_visits', freshVisits);
        changed = true;
      }
    }
    
    if (crmRes.ok) {
      // ⚠️ ASSIGN UNCONDITIONALLY. On the very first Financial Hub visit of a
      // session, `cachedVisits` (financial.js:323) is reliably null — nothing
      // else writes 'fin_visits' — so the synchronous hydration branch above
      // never runs and `_finCrmCache` is still its `[]` module default. If
      // `crm_data` had ALREADY been warmed by home.js's prefetch and happens to
      // match this response byte-for-byte, the old code's `changed`-gated
      // assignment never fired either — leaving `_finCrmCache` empty even
      // though a fresh, correct response just arrived, which is why Clients
      // showed zero rows until a hard refresh re-ran the (working) cached path.
      _finCrmCache = crmRes.data || [];
      if (!cachedCrm || JSON.stringify(cachedCrm) !== JSON.stringify(crmRes.data)) {
        _appCacheSet('crm_data', _finCrmCache);
        changed = true;
      }
    }

    if (changed || (!cachedVisits || !cachedCrm)) {
      _renderFinFilters();
      if (_finActiveTab === 'payouts') _finApplyAndRender();
      else if (_finActiveTab === 'profit') _renderProfitTab();
      else if (_finActiveTab === 'chemicals') _renderChemTab();
      else if (_finActiveTab === 'visits') loadVisitHistoryTab();
      else if (_finActiveTab === 'clients') _renderClientsTab();
      else if (_finActiveTab === 'payroll') _loadAndRenderPayroll();
      // unmatched and companies are loaded independently — skip here to avoid double-fetch
    }
  } catch(e) {
    console.error('Financial Hub load error:', e);
    if (!cachedVisits || !cachedCrm) {
      const targetId = _finActiveTab === 'payouts' ? 'fin-tbody' : (_finActiveTab === 'profit' ? 'profit-tbody' : (_finActiveTab === 'chemicals' ? 'chem-tbody' : (_finActiveTab === 'clients' ? 'clients-tbody' : 'vh-tbody')));
      const el = document.getElementById(targetId);
      if (el) el.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:2rem;color:var(--error)">Failed to load data. Network error.</td></tr>`;
    }
  } finally {
    if (loading) loading.style.display = 'none';
  }
}

function _finApplyAndRender() {
  let filtered = _finFilterRows(_finCache);
  if (_finTechFilter) {
    filtered = filtered.filter(r => _finCanonicalName(r.technician) === _finTechFilter);
  }
  _finGrouped = _finGroupByTech(filtered);
  _finPage = 1;
  _renderFinStats(_finGrouped);
  _renderFinTable(_finGrouped);
  document.getElementById('fin-table-wrap').style.display = 'block';
}

function _renderFinFilters() {
  const el = document.getElementById('fin-shared-filters');
  if (!el) return;
  if (_finActiveTab === 'clients' || _finActiveTab === 'payroll') { el.innerHTML = ''; return; }

  const rangeText = (_finPeriod !== 'all' && _finPeriod !== 'custom') ? _finDateRangeText(_finPeriod) : '';

  // Default custom dates to current month if not yet set
  const nowForDef = new Date();
  const defaultFrom = `${nowForDef.getFullYear()}-${String(nowForDef.getMonth()+1).padStart(2,'0')}-01`;
  const lastDay = new Date(nowForDef.getFullYear(), nowForDef.getMonth()+1, 0).getDate();
  const defaultTo   = `${nowForDef.getFullYear()}-${String(nowForDef.getMonth()+1).padStart(2,'0')}-${String(lastDay).padStart(2,'0')}`;

  const customInputs = _finPeriod === 'custom' ? `
    <div style="display:flex;flex-direction:column;gap:.3rem">
      <label style="font-size:.68rem;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)">From</label>
      <input type="date" class="si" style="min-width:140px" value="${_finCustomFrom || defaultFrom}"
        onchange="_finCustomFrom=this.value;_finLoaded=true;loadFinancialHub()">
      <div style="min-height:.9rem"></div>
    </div>
    <div style="display:flex;flex-direction:column;gap:.3rem">
      <label style="font-size:.68rem;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)">To</label>
      <input type="date" class="si" style="min-width:140px" value="${_finCustomTo || defaultTo}"
        onchange="_finCustomTo=this.value;_finLoaded=true;loadFinancialHub()">
      <div style="min-height:.9rem"></div>
    </div>` : '';

  const periodSelect = `
    <div style="display:flex;flex-direction:column;gap:.3rem">
      <label for="fin-period-select" style="font-size:.68rem;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)">Report Period</label>
      <select id="fin-period-select" name="fin-period-select" class="si" style="min-width:170px" onchange="
        _finPeriod=this.value;
        if(_finPeriod==='custom'){_finCustomFrom='';_finCustomTo='';}
        _finLoaded=true;loadFinancialHub()">
        ${FIN_PERIODS.map(p => `<option value="${p.key}" ${_finPeriod===p.key?'selected':''}>${p.label}</option>`).join('')}
      </select>
      <div style="font-size:.72rem;color:var(--muted);min-height:.9rem">${rangeText}</div>
    </div>
    ${customInputs}`;

  // Tech dropdown — canonical names from pay_rates, plus any unmatched from cache
  const canonicalTechs = Object.keys(_finPayRates).sort();
  const cacheTechs = [...new Set(_finCache.map(r => _finCanonicalName(r.technician)).filter(Boolean))];
  const extraTechs = cacheTechs.filter(t => !canonicalTechs.includes(t)).sort();
  const techs = [...canonicalTechs, ...extraTechs];

  const techSelect = isAdmin() && techs.length > 1
    ? `<div style="display:flex;flex-direction:column;gap:.3rem">
        <label style="font-size:.68rem;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)">Technician</label>
        <select class="si" style="min-width:170px" onchange="_finTechFilter=this.value;_finLoaded=true;loadFinancialHub()">
          <option value="">All Techs</option>
          ${techs.map(t => `<option value="${t}" ${_finTechFilter===t?'selected':''}>${t}</option>`).join('')}
        </select>
        <div style="font-size:.72rem;color:transparent;min-height:.9rem">.</div>
      </div>`
    : '';

  el.innerHTML = `
    <div style="display:flex;gap:1.5rem;flex-wrap:wrap;align-items:flex-end;padding:0 1rem .85rem">
      ${periodSelect}
      ${techSelect}
      <div style="margin-left:auto">
        <button class="mvt-btn" onclick="_finPeriod='this_month';_finLoaded=false;loadFinancialHub()">↻ Refresh</button>
      </div>
    </div>`;
}

function _renderFinStats(groups) {
  const el = document.getElementById('fin-stats');
  if (!el) return;

  const totalJobs = groups.reduce((s, g) => s + g.job_count, 0);
  const totalPay  = groups.reduce((s, g) => s + g.job_count * _finRate(g.technician), 0);
  const totalChem = groups.reduce((s, g) => s + g.chem_cost, 0);
  const hasAnyRate = Object.keys(_finPayRates).length > 0 || parseFloat(_finPayRate);

  // Top tech by job count
  const topTech = groups.length ? groups.reduce((a, b) => b.job_count > a.job_count ? b : a) : null;

  el.innerHTML = `
    <div style="display:flex;gap:.75rem;flex-wrap:wrap;padding:0 1rem .5rem">
      ${_finStatCard('Total Jobs', totalJobs)}
      ${hasAnyRate ? _finStatCard('Est. Total Pay', _finFmtCurrency(totalPay)) : ''}
      ${topTech ? _finStatCard('Top Tech', `${topTech.technician.split(' ')[0]} (${topTech.job_count})`) : ''}
      ${_finStatCard('Chem Cost', _finFmtCurrency(totalChem))}
    </div>`;
}

function _finStatCard(label, value) {
  return `<div style="background:var(--card-bg,#fff);border:1px solid var(--border);border-radius:10px;padding:.75rem 1.1rem;min-width:130px;flex:1">
    <div style="font-size:.7rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)">${label}</div>
    <div style="font-size:1.4rem;font-weight:700;color:var(--teal);margin-top:.15rem">${value}</div>
  </div>`;
}

function _renderFinTable(groups) {
  const thead = document.getElementById('fin-thead');
  const tbody = document.getElementById('fin-tbody');
  if (!tbody) return;

  // Clear visit cache on every full table render to prevent memory leak
  _finVisitCache = {};

  if (thead) {
    thead.innerHTML = `<tr>
      <th>Technician</th>
      <th style="text-align:center">Jobs</th>
      <th style="text-align:right">Est. Pay</th>
      <th style="text-align:right">Chem Cost</th>
    </tr>`;
  }

  if (!groups.length) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;padding:2rem;color:var(--muted)">No visits found for this period.</td></tr>`;
    document.getElementById('fin-pagination').innerHTML = '';
    return;
  }

  const start = (_finPage - 1) * FIN_PAGE_SIZE;
  const page  = groups.slice(start, start + FIN_PAGE_SIZE);

  tbody.innerHTML = page.map((g, idx) => {
    const techRate = _finRate(g.technician);
    const estPay   = techRate ? _finFmtCurrency(g.job_count * techRate) : '—';
    const chemFmt  = g.chem_cost ? _finFmtCurrency(g.chem_cost) : '—';
    const rowId    = `fin-row-${start + idx}`;
    
    // Find first visit to get pool info for the detail view (groups are tech-based, 
    // but in Payouts we want to see visits by tech. Wait, Payouts is Tech-based.)
    
    // Actually, in Payouts, clicking a Tech shows their visits. 
    // I should create a separate detail view for Tech visits or stick to the dropdown there.
    
    // User said "when i click on one i wanna see the detail of the visit... maybe not as a dropdown but as a card"
    // This specifically refers to the analytical views where "one" is a POOL.
    
    // In Payouts, "one" is a TECHNICIAN. 
    // I will keep the Payouts dropdown for now as it's tech-centric, 
    // unless the user clarifies they want tech-detail cards too.
    
    return `
      <tr style="cursor:pointer" onclick="_finToggleDetail('${rowId}')">
        <td>${g.technician}</td>
        <td style="text-align:center"><strong>${g.job_count}</strong></td>
        <td style="text-align:right;color:var(--teal)">${estPay}</td>
        <td style="text-align:right;color:var(--muted)">${chemFmt}</td>
      </tr>
      <tr id="${rowId}" style="display:none;background:var(--bg-subtle,#f8f9fa)">
        <td colspan="4" style="padding:.5rem 1rem .75rem">
          <div style="font-size:.7rem;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:.4rem">Pools Serviced</div>
          ${g.visits.map((v, vIdx) => {
            const d   = v.timestamp ? new Date(v.timestamp).toLocaleDateString([],{weekday:'short',month:'short',day:'numeric'}) : '—';
            const pid = String(v.pool_id||'').replace(/.*-\s*/,'').trim();
            // Enrichment using CRM for Payouts visit list
            const crmItem = _finFindCrm(v.pool_id, v.pool_name);
            const clientDisplay = _finGetClientNameFromCrm(crmItem) || v.client_name || v.pool_name || pid || '—';
            const hasPhotos = (() => { try { return JSON.parse((v.detail||{})._photo_urls||'[]').length > 0; } catch(e){ return false; } })();
            
            // Store in cache and use ID to avoid JSON escaping issues in HTML attributes
            const vid = `v_${start + idx}_${vIdx}`;
            _finVisitCache[vid] = v;

            return `<div onclick="_finOpenVisit('${vid}')" style="display:flex;justify-content:space-between;align-items:center;padding:.45rem .6rem;margin-bottom:.25rem;background:var(--surface,#fff);border:1px solid var(--border);border-radius:8px;cursor:pointer;font-size:.875rem;transition:background .15s" onmouseover="this.style.background='var(--teal-light, #e8f4f2)'" onmouseout="this.style.background='var(--surface,#fff)'">
              <div>
                <div style="font-weight:600">${clientDisplay}</div>
                <div style="font-size:.75rem;color:var(--muted)">${pid}${v.client_service ? ' · '+v.client_service : ''}</div>
              </div>
              <div style="text-align:right">
                <div style="color:var(--muted);font-size:.8rem">${d}</div>
                ${hasPhotos ? '<div style="font-size:.7rem;color:var(--teal)">📷 photos</div>' : ''}
              </div>
            </div>`;
          }).join('')}
        </td>
      </tr>`;
  }).join('');

  _renderFinPagination(groups.length);
}

function _finToggleDetail(rowId) {
  const el = document.getElementById(rowId);
  if (el) el.style.display = el.style.display === 'none' ? 'table-row' : 'none';
}

function _renderFinPagination(total) {
  const el = document.getElementById('fin-pagination');
  if (!el) return;
  const pages = Math.ceil(total / FIN_PAGE_SIZE);
  if (pages <= 1) { el.innerHTML = ''; return; }

  let html = '<div style="display:flex;gap:.4rem;justify-content:center;flex-wrap:wrap">';
  for (let i = 1; i <= pages; i++) {
    html += `<button class="mvt-btn${i===_finPage?' active':''}" onclick="_finPage=${i};_renderFinTable(_finGrouped)">${i}</button>`;
  }
  html += '</div>';
  el.innerHTML = html;
}

// ── Visit detail drawer ───────────────────────────────────────────────────────

function _finOpenVisit(vid) {
  const v = _finVisitCache[vid];
  if (!v) return;
  const detail = v.detail || {};

  // Parse and sanitize photos
  let photos = [];
  try { 
    const raw = detail._photo_urls || '[]';
    photos = JSON.parse(raw);
    if (!Array.isArray(photos)) photos = [photos];
  } catch(e) {}
  photos = photos.filter(Boolean).map(u => String(u).trim());

  // Known water-test reading keywords
  const TEST_KW = ['ph','chlorine','free chlorine','total chlorine','combined chlorine',
                   'alkalinity','calcium','stabilizer','cyanuric','salt','temp',
                   'tds','orp','phosphate'];
  
  const testRows = [], noteKeys = ['Notes','Internal Notes','Observations','Comments'];
  let notes = '';

  // Process all fields first to categorize them
  const rowChem = _finGetRowChemData(detail);
  const chemRows = rowChem.chemRows;
  const visitChemCost = rowChem.totalCost;

  const rawTests = {};
  Object.entries(detail).forEach(([k, v2]) => {
    if (k === '_photo_urls' || k.includes('Unit Cost (Snapshot)')) return;
    const kl = k.toLowerCase();
    if (noteKeys.includes(k)) { notes = notes || String(v2); return; }

    const isTest = TEST_KW.some(kw => kl.includes(kw));

    if (isTest) {
      rawTests[k] = (v2 === '' || v2 === null) ? '-' : v2;
    }
  });

  // Map standard tests to ensure they always show up (even if 0 or missing)
  const STANDARDS = [
    { label: 'Free Chlorine', kw: ['free chlorine', 'chlorine'] },
    { label: 'pH', kw: ['ph'] },
    { label: 'Total Alkalinity (TA)', kw: ['alkalinity'] },
    { label: 'Calcium Hardness (CH)', kw: ['calcium'] }
  ];

  STANDARDS.forEach(st => {
    const matchKey = Object.keys(rawTests).find(k => st.kw.some(kw => k.toLowerCase().includes(kw)));
    if (matchKey) {
      testRows.push({ k: st.label, v: rawTests[matchKey] });
      delete rawTests[matchKey];
    } else {
      testRows.push({ k: st.label, v: '-' });
    }
  });
  // Add remaining non-standard tests
  Object.entries(rawTests).forEach(([k, v]) => testRows.push({ k, v }));

  const d = v.timestamp ? new Date(v.timestamp).toLocaleDateString([],{weekday:'long',month:'long',day:'numeric',year:'numeric'}) : '—';
  const pid = String(v.pool_id||'').replace(/.*-\s*/,'').trim();

  // Remove old drawer if any
  const old = document.getElementById('fin-drawer');
  if (old) old.remove();

  const drawer = document.createElement('div');
  drawer.id = 'fin-drawer';
  drawer.style.cssText = 'position:fixed;inset:0;z-index:9000;display:flex;justify-content:flex-end';

  drawer.innerHTML = `
    <div style="position:absolute;inset:0;background:rgba(0,0,0,.35)" onclick="document.getElementById('fin-drawer').remove()"></div>
    <div style="position:relative;width:min(480px,100vw);height:100%;background:var(--surface,#fff);display:flex;flex-direction:column;box-shadow:-6px 0 32px rgba(0,0,0,.18);animation:finDrawerIn .22s ease">

      <!-- Header -->
      <div style="padding:1.25rem 1.25rem 1rem;border-bottom:1px solid var(--border);flex-shrink:0">
        <div style="display:flex;justify-content:space-between;align-items:flex-start">
          <div>
            <div style="font-size:1.15rem;font-weight:700;line-height:1.2">${v.client_name || pid}</div>
            <div style="font-size:.8rem;color:var(--muted);margin-top:.2rem">${pid}${v.client_service?' · '+v.client_service:''}</div>
            ${v.client_address ? `<div style="font-size:.8rem;color:var(--muted)">${v.client_address}</div>` : ''}
            <div style="font-size:.8rem;color:var(--muted);margin-top:.3rem">${d} · ${v.technician}</div>
          </div>
          <button onclick="document.getElementById('fin-drawer').remove()" style="background:none;border:none;font-size:1.5rem;line-height:1;cursor:pointer;color:var(--muted);padding:.2rem .4rem;border-radius:6px">×</button>
        </div>
        ${visitChemCost > 0 ? `<div style="margin-top:.6rem;display:inline-block;background:var(--teal);color:#fff;font-size:.8rem;font-weight:600;padding:.25rem .6rem;border-radius:20px">Chem cost: ${_finFmtCurrency(visitChemCost)}</div>` : ''}
      </div>

      <!-- Scrollable body -->
      <div style="flex:1;overflow-y:auto;padding:1rem 1.25rem 2rem">

        ${photos.length ? `
          <div style="margin-bottom:1.5rem">
            <div class="fin-drawer-label">Photos</div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:.5rem">
              ${photos.map(url => `<img src="${url}" style="width:100%;border-radius:10px;object-fit:cover;aspect-ratio:4/3;cursor:zoom-in" onclick="window.open('${url}','_blank')" loading="lazy">`).join('')}
            </div>
          </div>` : ''}

        ${testRows.length ? `
          <div style="margin-bottom:1.5rem">
            <div class="fin-drawer-label">Water Test</div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:.4rem">
              ${testRows.map(r => `
                <div style="background:var(--bg-subtle,#f4f6f5);border-radius:9px;padding:.55rem .75rem">
                  <div style="font-size:.65rem;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);margin-bottom:.1rem">${r.k}</div>
                  <div style="font-weight:700;font-size:1rem;color:var(--teal)">${r.v}</div>
                </div>`).join('')}
            </div>
          </div>` : ''}

        ${chemRows.length ? `
          <div style="margin-bottom:1.5rem">
            <div class="fin-drawer-label">Chemicals Added</div>
            <div style="border:1px solid var(--border);border-radius:10px;overflow:hidden">
              ${chemRows.map((r, i) => `
                <div style="display:flex;justify-content:space-between;align-items:center;padding:.6rem .85rem;${i<chemRows.length-1?'border-bottom:1px solid var(--border)':''}">
                  <div style="font-size:.875rem">
                    <div>${r.k}</div>
                    ${r.cost ? `<div style="font-size:.7rem;color:var(--teal)">${_finFmtCurrency(r.cost)} total</div>` : ''}
                  </div>
                  <div style="text-align:right">
                    <span style="font-weight:700;font-size:.9rem">${r.v}</span>
                    ${r.unit ? `<span style="font-size:.7rem;color:var(--muted);margin-left:.2rem">${r.unit}</span>` : ''}
                  </div>
                </div>`).join('')}
            </div>
          </div>` : ''}

        ${notes ? `
          <div style="margin-bottom:1.5rem">
            <div class="fin-drawer-label">Notes</div>
            <div style="background:var(--bg-subtle,#f4f6f5);border-radius:10px;padding:.85rem;font-size:.875rem;line-height:1.55;white-space:pre-wrap">${notes}</div>
          </div>` : ''}

      </div>
    </div>`;

  document.body.appendChild(drawer);
}

function _finOpenPoolDetail(poolId, poolName) {
  // 1. Filter visits for this pool and current period
  let rows = _finFilterRows(_finCache);
  rows = rows.filter(r => r.pool_id === poolId || (poolName && r.pool_name === poolName));
  
  // Sort by date desc
  rows.sort((a,b) => new Date(b.timestamp) - new Date(a.timestamp));

  // 2. Identify client detail from CRM
  const crm = _finFindCrm(poolId, poolName);
  const clientName = _finGetClientNameFromCrm(crm) || poolName || poolId;
  const status = crm?.status || 'UNKNOWN';

  // 3. Remove old drawer if any
  const old = document.getElementById('fin-pool-detail');
  if (old) old.remove();

  const drawer = document.createElement('div');
  drawer.id = 'fin-pool-detail';
  drawer.style.cssText = 'position:fixed;inset:0;z-index:8000;display:flex;justify-content:flex-end';

  const periodText = _finDateRangeText(_finPeriod) || 'All Time';

  drawer.innerHTML = `
    <div style="position:absolute;inset:0;background:rgba(0,0,0,.35)" onclick="document.getElementById('fin-pool-detail').remove()"></div>
    <div style="position:relative;width:min(520px,100vw);height:100%;background:var(--bg-subtle,#f8f9fa);display:flex;flex-direction:column;box-shadow:-6px 0 32px rgba(0,0,0,.18);animation:finDrawerIn .22s ease">
      
      <!-- Header -->
      <div style="padding:1.5rem 1.5rem 1rem;background:var(--surface,#fff);border-bottom:1px solid var(--border);flex-shrink:0">
        <div style="display:flex;justify-content:space-between;align-items:flex-start">
          <div>
            <div style="font-size:1.25rem;font-weight:700;line-height:1.2;color:var(--teal)">${clientName}</div>
            <div style="font-size:.85rem;color:var(--muted);margin-top:.2rem">${poolId} · ${status}</div>
            <div style="font-size:.75rem;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);margin-top:.5rem">${periodText}</div>
          </div>
          <button onclick="document.getElementById('fin-pool-detail').remove()" style="background:none;border:none;font-size:1.5rem;line-height:1;cursor:pointer;color:var(--muted);padding:.2rem .4rem;border-radius:6px">×</button>
        </div>
      </div>

      <!-- Visit List -->
      <div style="flex:1;overflow-y:auto;padding:1.25rem 1.5rem 2.5rem">
        <div style="font-size:.7rem;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);margin-bottom:.85rem">Visit History Card</div>
        
        ${rows.length ? rows.map((r, idx) => {
          const d = r.timestamp ? new Date(r.timestamp).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : '—';
          const rate = _finRate(r.tech_name);
          const rowChem = _finGetRowChemData(r.detail);
          const chemCost = rowChem.totalCost;
          const totalCost = chemCost + rate;
          
          // Store in global visit cache for drill-down to individual visit details
          const vid = `pdetail_${idx}`;
          _finVisitCache[vid] = r;

          return `
            <div class="fin-visit-card" onclick="_finOpenVisit('${vid}')" style="background:var(--surface,#fff);border:1px solid var(--border);border-radius:12px;padding:1rem;margin-bottom:.85rem;cursor:pointer;transition:transform .15s, box-shadow .15s">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:.6rem">
                <div>
                  <div style="font-weight:700;font-size:.95rem">${d}</div>
                  <div style="font-size:.75rem;color:var(--muted)">${r.tech_name || 'Unassigned'}</div>
                </div>
                <div style="text-align:right">
                  <div style="font-weight:700;color:var(--teal);font-size:1rem">${_finFmtCurrency(totalCost)}</div>
                  <div style="font-size:0.65rem;color:var(--muted)">Total Cost</div>
                </div>
              </div>
              <div style="display:flex;gap:1.5rem;padding-top:.6rem;border-top:1px solid var(--border-light, #eee);font-size:.75rem">
                <div><span style="color:var(--muted)">Chem:</span> <b>${_finFmtCurrency(chemCost)}</b></div>
                <div><span style="color:var(--muted)">Labor:</span> <b>${_finFmtCurrency(rate)}</b></div>
              </div>
            </div>
          `;
        }).join('') : `<div style="text-align:center;padding:3rem 1rem;color:var(--muted)">No service logs found for this period.</div>`}
      </div>
    </div>
  `;

  document.body.appendChild(drawer);
}

// ── Tech: My Jobs hub tab ─────────────────────────────────────────────────────

let _myJobsCache  = [];
let _myJobsRate   = '';
let _myJobsLoaded = false;

async function loadMyJobsTab() {
  const root = document.getElementById('myjobs-root');
  if (!root) return;

  if (_myJobsLoaded && _myJobsCache.length) {
    _renderMyJobs();
    return;
  }

  root.innerHTML = '<div class="route-loading" style="display:flex;padding:2rem"><div class="spinner"></div></div>';

  try {
    const res = await apiGet({ action: 'get_visit_history', token: _s.token });
    if (!res.ok) {
      root.innerHTML = `<div style="padding:2rem;color:var(--error)">Error: ${res.error || 'Failed to load.'}</div>`;
      return;
    }
    _myJobsCache  = res.rows || [];
    _myJobsRate   = String(res.pay_rate || '');
    _myJobsLoaded = true;
    _renderMyJobs();
  } catch(e) {
    root.innerHTML = `<div style="padding:2rem;color:var(--error)">Network error. Please try again.</div>`;
  }
}

function _renderMyJobs() {
  const root = document.getElementById('myjobs-root');
  if (!root) return;

  const rate  = parseFloat(_myJobsRate) || 0;
  const rows  = _myJobsCache;

  const thisWeek  = rows.filter(r => _finIsThisWeek(r.timestamp));
  const thisMonth = rows.filter(r => _finIsThisMonth(r.timestamp));

  const weekJobs  = thisWeek.length;
  const monthJobs = thisMonth.length;
  const weekPay   = rate ? _finFmtCurrency(weekJobs * rate) : null;
  const monthPay  = rate ? _finFmtCurrency(monthJobs * rate) : null;

  // Recent visits — last 20
  const recent = rows.slice(0, 20);

  root.innerHTML = `
    <div style="padding:1rem">

      <!-- Summary cards -->
      <div style="display:flex;gap:.75rem;flex-wrap:wrap;margin-bottom:1.25rem">
        <div style="flex:1;min-width:140px;background:var(--teal);color:#fff;border-radius:12px;padding:1rem 1.25rem">
          <div style="font-size:.7rem;text-transform:uppercase;letter-spacing:.06em;opacity:.8">This Week</div>
          <div style="font-size:2rem;font-weight:700;line-height:1.1">${weekJobs}</div>
          <div style="font-size:.8rem;opacity:.85">${weekPay ? `Est. ${weekPay}` : 'jobs completed'}</div>
        </div>
        <div style="flex:1;min-width:140px;background:var(--card-bg,#fff);border:1px solid var(--border);border-radius:12px;padding:1rem 1.25rem">
          <div style="font-size:.7rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)">This Month</div>
          <div style="font-size:2rem;font-weight:700;line-height:1.1;color:var(--teal)">${monthJobs}</div>
          <div style="font-size:.8rem;color:var(--muted)">${monthPay ? `Est. ${monthPay}` : 'jobs completed'}</div>
        </div>
        ${rate ? `
        <div style="flex:1;min-width:140px;background:var(--card-bg,#fff);border:1px solid var(--border);border-radius:12px;padding:1rem 1.25rem">
          <div style="font-size:.7rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)">Pay Rate</div>
          <div style="font-size:2rem;font-weight:700;line-height:1.1;color:var(--teal)">${_finFmtCurrency(rate)}</div>
          <div style="font-size:.8rem;color:var(--muted)">per stop</div>
        </div>` : ''}
      </div>

      <!-- Recent visits list -->
      <div style="font-size:.7rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:.5rem">Recent Visits</div>
      ${recent.length ? recent.map(r => {
        const d   = r.timestamp ? new Date(r.timestamp).toLocaleDateString([],{weekday:'short',month:'short',day:'numeric'}) : '—';
        const pid = String(r.pool_id||'').replace(/.*-\s*/,'').trim();
        return `<div style="display:flex;justify-content:space-between;align-items:center;padding:.6rem .75rem;margin-bottom:.35rem;background:var(--card-bg,#fff);border:1px solid var(--border);border-radius:8px;font-size:.875rem">
          <div>
            <div style="font-weight:600">${pid || r.pool_id || '—'}</div>
            <div style="font-size:.75rem;color:var(--muted)">${r.week_key || ''}</div>
          </div>
          <div style="color:var(--muted);font-size:.8rem">${d}</div>
        </div>`;
      }).join('') : '<div style="color:var(--muted);padding:.5rem 0">No visits recorded yet.</div>'}

      <button class="mvt-btn" style="margin-top:.75rem" onclick="_myJobsLoaded=false;loadMyJobsTab()">↻ Refresh</button>
    </div>`;
}

// ── Profitability Tab ────────────────────────────────────────────────────────

function _renderProfitTab() {
  let rows = _finFilterRows(_finCache);
  if (_finTechFilter) {
    rows = rows.filter(r => _finCanonicalName(r.technician || r.tech_name) === _finTechFilter);
  }
  const grouped = {};

  // 1. Group logs by pool
  rows.forEach(r => {
    const key = r.pool_id || r.pool_name;
    if (!grouped[key]) {
      grouped[key] = {
        pool_id: r.pool_id,
        pool_name: r.pool_name,
        chem_cost: 0,
        labor_cost: 0,
        visit_count: 0,
        last_visit: null
      };
    }
    const g = grouped[key];
    const rowChem = _finGetRowChemData(r.detail);
    g.chem_cost += rowChem.totalCost;
    const rate = _finRate(r.tech_name);
    g.labor_cost += rate;
    g.visit_count++;
    if (!g.last_visit || new Date(r.timestamp) > new Date(g.last_visit)) {
      g.last_visit = r.timestamp;
    }
  });

  // 2. Join with CRM and calculate metrics
  const analysis = Object.values(grouped).map(g => {
    // Attempt match in CRM
    const crm = _finFindCrm(g.pool_id, g.pool_name);
    
    const revenue = parseFloat(crm?.discounted_service_subtotal) || 0;
    const totalCost = g.chem_cost + g.labor_cost;
    const profit = revenue - totalCost;
    const margin = revenue > 0 ? (profit / revenue) : 0;
    const marginEst = parseFloat(crm?.margin_est) || 0;
    const variance = margin - (marginEst / 100);

    return {
      ...g,
      display_name: _finGetClientNameFromCrm(crm) || g.pool_name || g.pool_id,
      status: crm?.status || 'UNKNOWN',
      revenue,
      totalCost,
      profit,
      margin,
      marginEst: marginEst / 100,
      variance
    };
  });

  // Sort by profit desc
  analysis.sort((a,b) => b.profit - a.profit);

  // 3. Render
  const tbody = document.getElementById('profit-tbody');
  const thead = document.getElementById('profit-thead');
  const stats = document.getElementById('profit-stats');

  thead.innerHTML = `
    <tr>
      <th style="padding-left:1rem">Pool</th>
      <th>Status</th>
      <th>Visits</th>
      <th>Revenue (Est.)</th>
      <th>Actual Cost</th>
      <th>Profit</th>
      <th>Margin</th>
      <th style="text-align:right;padding-right:1rem">Variance</th>
    </tr>
  `;

  if (!analysis.length) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:2rem;color:var(--muted)">No data for this period.</td></tr>`;
  } else {
    tbody.innerHTML = analysis.map(a => {
      const statusClass = a.status === 'ACTIVE_CUSTOMER' ? 'svc-weekly' : (a.status === 'LOST' ? 'svc-gtc' : 'svc-other');
      const varColor = a.variance >= 0 ? '#16a34a' : '#dc2626';
      const marginColor = a.margin >= 0.4 ? '#16a34a' : (a.margin >= 0.2 ? '#b45309' : '#dc2626');

      return `
        <tr onclick="_finOpenPoolDetail('${a.pool_id}', '${a.pool_name}')" style="cursor:pointer">
          <td style="padding-left:1rem;font-weight:600">${a.display_name || '—'}</td>
          <td><span class="ps-label ${statusClass}">${a.status}</span></td>
          <td>${a.visit_count}</td>
          <td>${_finFmtCurrency(a.revenue)}</td>
          <td>
            <div style="font-weight:600">${_finFmtCurrency(a.totalCost)}</div>
            <div style="font-size:0.7rem;color:var(--muted)">Chem: ${_finFmtCurrency(a.chem_cost)} | Lab: ${_finFmtCurrency(a.labor_cost)}</div>
          </td>
          <td style="font-weight:700;color:${a.profit >= 0 ? 'var(--text)' : '#dc2626'}">${_finFmtCurrency(a.profit)}</td>
          <td style="color:${marginColor};font-weight:600">${(a.margin * 100).toFixed(1)}%</td>
          <td style="text-align:right;padding-right:1rem;color:${varColor};font-weight:700">
            ${a.variance >= 0 ? '+' : ''}${(a.variance * 100).toFixed(1)}%
          </td>
        </tr>
      `;
    }).join('');
  }

  // Stats cards
  const totalRev = analysis.reduce((sum, a) => sum + a.revenue, 0);
  const totalCost = analysis.reduce((sum, a) => sum + a.totalCost, 0);
  const totalProfit = totalRev - totalCost;
  const avgMargin = totalRev > 0 ? (totalProfit / totalRev) : 0;

  stats.innerHTML = `
    <div style="display:flex;gap:1rem;padding:1rem;flex-wrap:wrap">
      <div class="q-met hi" style="flex:1;min-width:140px">
        <div class="q-met-lbl">Total Period Revenue</div>
        <div class="q-met-val">${_finFmtCurrency(totalRev)}</div>
      </div>
      <div class="q-met" style="flex:1;min-width:140px">
        <div class="q-met-lbl">Actual Operating Cost</div>
        <div class="q-met-val">${_finFmtCurrency(totalCost)}</div>
      </div>
      <div class="q-met" style="flex:1;min-width:140px">
        <div class="q-met-lbl">Net Operating Profit</div>
        <div class="q-met-val" style="color:${totalProfit >= 0 ? 'var(--teal)' : '#dc2626'}">${_finFmtCurrency(totalProfit)}</div>
      </div>
      <div class="q-met" style="flex:1;min-width:140px">
        <div class="q-met-lbl">Avg Period Margin</div>
        <div class="q-met-val">${(avgMargin * 100).toFixed(1)}%</div>
      </div>
    </div>
  `;
}

// ── Chemical Analysis Tab ──────────────────────────────────────────────────

function _renderChemTab() {
  let rows = _finFilterRows(_finCache);
  if (_finTechFilter) {
    rows = rows.filter(r => _finCanonicalName(r.technician || r.tech_name) === _finTechFilter);
  }
  const fleetChems = {}; // chemical_name -> { cost: 0, amount: 0, unit: '', visits: 0 }
  const poolChems  = {}; // pool_id -> { pool_name, cost: 0, breakdown: {} }


    rows.forEach(r => {
      const detail = r.detail || {};
      const pk = r.pool_id || r.pool_name;
      
      const rowChem = _finGetRowChemData(detail);
      rowChem.chemRows.forEach(cr => {
        const name = cr.k;
        const cost = cr.cost;
        const num  = parseFloat(cr.v) || 0;
        const unit = cr.unit;

        // Fleet aggregation
        if (!fleetChems[name]) fleetChems[name] = { cost: 0, amount: 0, unit, visits: 0 };
        fleetChems[name].cost += cost;
        fleetChems[name].amount += num;
        fleetChems[name].visits++;

        // Pool aggregation
        const crmItem = _finFindCrm(r.pool_id, r.pool_name);
        const dispName = _finGetClientNameFromCrm(crmItem) || r.pool_name || r.pool_id;

        if (!poolChems[pk]) poolChems[pk] = { pool_name: dispName, pool_id: r.pool_id, cost: 0, breakdown: {} };
        poolChems[pk].cost += cost;
        if (!poolChems[pk].breakdown[name]) poolChems[pk].breakdown[name] = 0;
        poolChems[pk].breakdown[name] += cost;
      });
    });

  const sortedFleet = Object.entries(fleetChems).sort((a,b) => b[1].cost - a[1].cost);
  const sortedPools = Object.values(poolChems).sort((a,b) => b.cost - a.cost).slice(0, 10);

  // Stats: Top chemicals
  const stats = document.getElementById('chem-stats');
  stats.innerHTML = `
    <div style="padding:1rem; background:var(--surface); margin:1rem; border-radius:12px; border:1px solid var(--border)">
      <div class="q-met-lbl" style="margin-bottom:0.75rem">FLEET-WIDE CHEMICAL CONSUMPTION</div>
      <div style="display:flex; gap:1.5rem; flex-wrap:wrap">
        ${sortedFleet.slice(0, 4).map(([name, data]) => `
          <div style="min-width:120px">
            <div style="font-size:0.75rem; color:var(--muted); font-weight:600">${name.toUpperCase()}</div>
            <div style="font-size:1.1rem; font-weight:700; color:var(--teal)">${_finFmtCurrency(data.cost)}</div>
            <div style="font-size:0.65rem; color:var(--muted)">${data.amount.toFixed(1)}${data.unit} total</div>
          </div>
        `).join('')}
      </div>
    </div>
  `;

  const thead = document.getElementById('chem-thead');
  const tbody = document.getElementById('chem-tbody');

  thead.innerHTML = `
    <tr>
      <th style="padding-left:1rem">Pool (Top 10 High-Utilization)</th>
      <th>Total Chem Spend</th>
      <th style="text-align:right;padding-right:1rem">Highest Cost Factor</th>
    </tr>
  `;

  if (!sortedPools.length) {
    tbody.innerHTML = `<tr><td colspan="3" style="text-align:center;padding:2rem;color:var(--muted)">No chemical usage recorded.</td></tr>`;
  } else {
    tbody.innerHTML = sortedPools.map(p => {
      const topChem = Object.entries(p.breakdown).sort((a,b) => b[1] - a[1])[0];
      return `
        <tr onclick="_finOpenPoolDetail('${p.pool_id}', '${p.pool_name}')" style="cursor:pointer">
          <td style="padding-left:1rem;font-weight:600">${p.pool_name || '—'}</td>
          <td style="font-weight:700;color:var(--teal)">${_finFmtCurrency(p.cost)}</td>
          <td style="text-align:right;padding-right:1rem;font-size:0.85rem">
            ${topChem ? `<b>${topChem[0]}</b> (${_finFmtCurrency(topChem[1])})` : '—'}
          </td>
        </tr>
      `;
    }).join('');
  }
}

// ── Clients Tab ────────────────────────────────────────────────────────────────

let _clientsSearch = '';
let _clientsAreaFilter = '';
let _clientsBillingFilter = '';
let _clientsQuickFilter = '';
let _clientsSort = 'attention';

function _clientsPaymentLog(item) {
  try {
    const raw = item?.payment_log;
    const parsed = Array.isArray(raw) ? raw : (raw ? JSON.parse(raw) : []);
    return parsed.map(e => ({ ...e }));
  } catch(e) {
    return [];
  }
}

function _clientsCurrentMonthKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function _clientsMonthStatus(item, monthKey = _clientsCurrentMonthKey()) {
  const entry = _clientsPaymentLog(item).find(e => e.month === monthKey);
  if (entry?.status) return entry.status;
  return item.invoice_day && item.billing_start ? 'pending' : 'none';
}

function _clientsDaysAgo(dateStr) {
  const d = new Date(dateStr || '');
  if (isNaN(d)) return null;
  return Math.floor((Date.now() - d.getTime()) / (24 * 60 * 60 * 1000));
}

function _clientsSetQuickFilter(filter) {
  _clientsQuickFilter = _clientsQuickFilter === filter ? '' : filter;
  _renderClientsTable();
}

function _clientsSetBillingFilter(filter) {
  _clientsBillingFilter = filter || '';
  _renderClientsTable();
}

// ── Dry run ───────────────────────────────────────────────────────────────────
// `vercel dev` serves this page locally, but `api()` still reaches the PRODUCTION
// Apps Script, so a "local" Pause or Lost would edit a real client. On localhost
// every Clients-tab write is logged instead of sent, unless the URL has ?live=1.
const _clientsDryRun = ['localhost', '127.0.0.1'].includes(location.hostname)
  && !new URLSearchParams(location.search).has('live');

async function _clientsWrite(payload, options) {
  if (_clientsDryRun) {
    console.info('[dry-run] not sent:', JSON.stringify(payload));
    return { ok: true, dry_run: true };
  }
  try {
    return await api({ token: _s.token, ...payload }, options);
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// Patch one quote in every client-side copy (Financial Hub + Sales Hub caches).
function _clientsPatch(quoteId, fields) {
  const item = (_finCrmCache || []).find(i => i.quote_id === quoteId);
  if (item) Object.assign(item, fields);
  if (typeof _crmCache !== 'undefined' && _crmCache !== _finCrmCache) {
    const other = _crmCache.find(i => i.quote_id === quoteId);
    if (other) Object.assign(other, fields);
  }
  _appCacheSet('crm_data', _finCrmCache);
  return item;
}

const _finBillingPending = new Set();

// Set this month's (or `month`'s) payment_log entry. `extra` carries QuickBooks
// fields (qbo_invoice_id, total, …) onto the entry.
async function _clientsMarkBilling(quoteId, status, extra = {}, month = _clientsCurrentMonthKey()) {
  const pendingKey = quoteId + '|' + month;
  if (_finBillingPending.has(pendingKey)) {   // a save for this client/month is already in flight
    return { ok: false, error: 'A billing save for this client is already in progress.' };
  }
  const item = (_finCrmCache || []).find(i => i.quote_id === quoteId);
  if (!item) return { ok: false, error: 'Client not found.' };

  _finBillingPending.add(pendingKey);
  try {
    const log = _clientsPaymentLog(item);
    const entryIdx = log.findIndex(e => e.month === month);
    const entry = { ...(entryIdx > -1 ? log[entryIdx] : { month }), ...extra, status };
    if (entryIdx > -1) log[entryIdx] = entry;
    else log.push(entry);

    const prevLog = item.payment_log;
    _clientsPatch(quoteId, { payment_log: log });
    _renderClientsTab();

    const res = await _clientsWrite({ action: 'update_lead', quote_id: quoteId, payment_log: log });
    if (!res.ok) {
      _clientsPatch(quoteId, { payment_log: prevLog });
      _renderClientsTab();
      _clientsToast(`${res.error || 'Billing update failed.'}`, null, 'error');
    }
    return res;
  } finally {
    _finBillingPending.delete(pendingKey);
  }
}

function _renderClientsTab() {
  // Hide the period/tech shared filters — not relevant for clients
  const sharedFilters = document.getElementById('fin-shared-filters');
  if (sharedFilters) sharedFilters.innerHTML = '';

  // Seed the CRM drawer's cache so viewCRMDetail works from this tab
  if (typeof _crmCache !== 'undefined' && _finCrmCache && _finCrmCache.length) {
    _crmCache = [..._finCrmCache];
  }

  // Paused clients ride along so the Paused filter can reactivate them; every
  // count and the default table view below use active clients only.
  const clients = (_finCrmCache || []).filter(r => r.status === 'ACTIVE_CUSTOMER' || r.status === 'PAUSED');

  // Build route and last-visit signals from service submissions.
  const cutoff = Date.now() - 60 * 24 * 60 * 60 * 1000;
  const visitRows = (_finCache || []).filter(r => r.pool_id);
  const inRouteIds = new Set(
    visitRows
      .filter(r => {
        const ts = new Date(r.timestamp || r.date || '').getTime();
        return !isNaN(ts) && ts >= cutoff;
      })
      .map(r => _finNormalizePoolId(r.pool_id))
  );
  const lastVisitByPool = {};
  const visitsThisMonthByPool = {};
  const currentMonthKey = _clientsCurrentMonthKey();
  visitRows.forEach(r => {
    const normPoolId = _finNormalizePoolId(r.pool_id);
    const ts = new Date(r.timestamp || r.date || '');
    if (!isNaN(ts)) {
      if (!lastVisitByPool[normPoolId] || ts > new Date(lastVisitByPool[normPoolId].timestamp || lastVisitByPool[normPoolId].date || '')) {
        lastVisitByPool[normPoolId] = r;
      }
      const key = `${ts.getFullYear()}-${String(ts.getMonth() + 1).padStart(2, '0')}`;
      if (key === currentMonthKey) visitsThisMonthByPool[normPoolId] = (visitsThisMonthByPool[normPoolId] || 0) + 1;
    }
  });

  const now = new Date();

  // Days of the current week (Mon–Sun) that fall within the current month
  const dow = now.getDay();
  const monday = new Date(now);
  monday.setDate(now.getDate() - (dow === 0 ? 6 : dow - 1));
  const weekDaysInMonth = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    if (d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear()) {
      weekDaysInMonth.push(d.getDate());
    }
  }

  let enriched = clients.map(c => {
    const normPoolId = _finNormalizePoolId(c.pool_id);
    const inRoutes = !!(normPoolId && inRouteIds.has(normPoolId));
    const thisMonthStatus = _clientsMonthStatus(c, currentMonthKey);
    const monthlyRate = parseFloat(c.discounted_service_subtotal) || parseFloat(c.total_with_tax) || 0;
    const name = c.client_name || `${c.first_name || ''} ${c.last_name || ''}`.trim() || '—';
    const dueThisWeek = !!(c.invoice_day && weekDaysInMonth.includes(Number(c.invoice_day)));
    const lastVisit = normPoolId ? lastVisitByPool[normPoolId] : null;
    const lastVisitDays = _clientsDaysAgo(lastVisit?.timestamp || lastVisit?.date);
    const visitsThisMonth = normPoolId ? (visitsThisMonthByPool[normPoolId] || 0) : 0;
    const needsBilling = ['pending', 'none'].includes(thisMonthStatus);
    const noRoute = !inRoutes;
    const stale = lastVisitDays === null || lastVisitDays > 21;
    const noDay = !c.invoice_day;
    const paused = c.status === 'PAUSED';
    const attentionScore = (needsBilling ? 4 : 0) + (dueThisWeek ? 3 : 0) + (noRoute ? 3 : 0) + (stale ? 2 : 0) + (noDay ? 2 : 0);
    return { ...c, inRoutes, thisMonthStatus, monthlyRate, name, dueThisWeek, lastVisit, lastVisitDays, visitsThisMonth, needsBilling, noRoute, stale, noDay, paused, attentionScore };
  });
  const enrichedAll = enriched;
  const pausedCount = enrichedAll.filter(c => c.paused).length;
  const cleanupCount = enrichedAll.filter(c => !c.paused && (c.noDay || c.stale || c.noRoute)).length;
  enriched = enrichedAll.filter(c => !c.paused);

  const totalMRR = enriched.reduce((s, c) => s + c.monthlyRate, 0);
  const inRoutesCount = enriched.filter(c => c.inRoutes).length;
  const billingIssues = enriched.filter(c => c.needsBilling).length;
  const routeMissing = enriched.filter(c => c.noRoute).length;
  const dueThisWeek = enriched.filter(c => c.dueThisWeek && c.thisMonthStatus !== 'paid').length;
  const staleVisits = enriched.filter(c => c.stale).length;

  const statsEl = document.getElementById('clients-stats');
  if (statsEl) {
    statsEl.innerHTML = `
      <div class="clients-ops-grid">
        <button class="clients-op-card" onclick="_clientsSetQuickFilter('billing')">
          <span>Needs Billing</span><strong>${billingIssues}</strong><small>${dueThisWeek} due this week</small>
        </button>
        <button class="clients-op-card" onclick="_clientsSetQuickFilter('routes')">
          <span>Missing From Routes</span><strong>${routeMissing}</strong><small>${inRoutesCount} active in route logs</small>
        </button>
        <button class="clients-op-card" onclick="_clientsSetQuickFilter('stale')">
          <span>Stale / No Visits</span><strong>${staleVisits}</strong><small>Over 21 days or no log</small>
        </button>
        <div class="clients-op-card clients-op-card--money">
          <span>Monthly Revenue</span><strong>${_finFmtCurrency(totalMRR)}</strong><small>${enriched.length} active accounts</small>
        </div>
      </div>`;
  }

  const areas = [...new Set(enriched.map(c => c.area).filter(Boolean))].sort();
  const filtersEl = document.getElementById('clients-filters');
  if (filtersEl) {
    filtersEl.innerHTML = `
      <div class="clients-toolbar">
        <div class="clients-quick-filters">
          ${[
            ['cleanup', `Clean up${cleanupCount ? ` (${cleanupCount})` : ''}`],
            ['billing', 'Needs Billing'],
            ['routes', 'Not In Routes'],
            ['stale', 'Stale Visits'],
            ['due', 'Due This Week'],
            ['paid', 'Paid'],
            ['paused', `Paused${pausedCount ? ` (${pausedCount})` : ''}`]
          ].map(([key, label]) => `<button class="clients-chip ${_clientsQuickFilter===key?'active':''}" onclick="_clientsSetQuickFilter('${key}')">${label}</button>`).join('')}
        </div>
        <div class="clients-keys">Keys: <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>d</kbd> invoice day · <kbd>p</kbd> pause · <kbd>l</kbd> lost · <kbd>u</kbd> undo · <kbd>Enter</kbd> open${_clientsDryRun ? ' · <span class="clients-dryrun">DRY RUN — changes stay in this browser</span>' : ''}</div>
        <div class="clients-filter-grid">
        <div style="flex:1;min-width:220px;display:flex;flex-direction:column;gap:.3rem">
          <label style="font-size:.68rem;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)">Search</label>
          <input type="text" class="si" placeholder="Name, email, or pool ID…"
            value="${_clientsSearch}" oninput="_clientsSearch=this.value;_renderClientsTable()">
        </div>
        <div style="display:flex;flex-direction:column;gap:.3rem">
          <label style="font-size:.68rem;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)">Area</label>
          <select class="si" style="width:auto" onchange="_clientsAreaFilter=this.value;_renderClientsTable()">
            <option value="">All Areas</option>
            ${areas.map(a => `<option value="${a}" ${_clientsAreaFilter===a?'selected':''}>${a}</option>`).join('')}
          </select>
        </div>
        <div style="display:flex;flex-direction:column;gap:.3rem">
          <label style="font-size:.68rem;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)">Billing</label>
          <select class="si" style="width:auto" onchange="_clientsBillingFilter=this.value;_renderClientsTable()">
            <option value="">All</option>
            <option value="due_this_week" ${_clientsBillingFilter==='due_this_week'?'selected':''}>Due This Week</option>
            <option value="paid" ${_clientsBillingFilter==='paid'?'selected':''}>Paid</option>
            <option value="invoiced" ${_clientsBillingFilter==='invoiced'?'selected':''}>Invoiced</option>
            <option value="pending" ${_clientsBillingFilter==='pending'?'selected':''}>Pending</option>
            <option value="none" ${_clientsBillingFilter==='none'?'selected':''}>No Record</option>
          </select>
        </div>
        <div style="display:flex;flex-direction:column;gap:.3rem">
          <label style="font-size:.68rem;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)">Sort</label>
          <select class="si" style="width:auto" onchange="_clientsSort=this.value;_renderClientsTable()">
            <option value="attention" ${_clientsSort==='attention'?'selected':''}>Needs attention</option>
            <option value="invoice_day" ${_clientsSort==='invoice_day'?'selected':''}>Invoice day</option>
            <option value="rate" ${_clientsSort==='rate'?'selected':''}>Monthly rate</option>
            <option value="last_visit" ${_clientsSort==='last_visit'?'selected':''}>Last visit</option>
            <option value="name" ${_clientsSort==='name'?'selected':''}>Client name</option>
          </select>
        </div>
        </div>
      </div>`;
  }

  window._clientsEnriched = enrichedAll;
  _clientsRenderInvoicePanel();
  _renderClientsTable(enrichedAll);
  _clientsSyncPaid();
}

function _renderClientsTable(enriched) {
  const all = window._clientsEnriched || enriched || [];
  let rows = all.filter(c => _clientsQuickFilter === 'paused' ? c.paused : !c.paused);

  if (_clientsSearch) {
    const q = _clientsSearch.toLowerCase();
    rows = rows.filter(c =>
      c.name.toLowerCase().includes(q) ||
      (c.email || '').toLowerCase().includes(q) ||
      (c.pool_id || '').toLowerCase().includes(q)
    );
  }
  if (_clientsAreaFilter) rows = rows.filter(c => c.area === _clientsAreaFilter);
  if (_clientsBillingFilter) {
    if (_clientsBillingFilter === 'due_this_week') {
      rows = rows.filter(c => c.dueThisWeek);
    } else {
      rows = rows.filter(c => c.thisMonthStatus === _clientsBillingFilter);
    }
  }
  if (_clientsQuickFilter === 'cleanup') rows = rows.filter(c => c.noDay || c.stale || c.noRoute);
  if (_clientsQuickFilter === 'billing') rows = rows.filter(c => c.needsBilling);
  if (_clientsQuickFilter === 'routes') rows = rows.filter(c => c.noRoute);
  if (_clientsQuickFilter === 'stale') rows = rows.filter(c => c.stale);
  if (_clientsQuickFilter === 'due') rows = rows.filter(c => c.dueThisWeek && c.thisMonthStatus !== 'paid');
  if (_clientsQuickFilter === 'paid') rows = rows.filter(c => c.thisMonthStatus === 'paid');

  rows.sort((a, b) => {
    if (_clientsSort === 'attention') return (b.attentionScore - a.attentionScore) || a.name.localeCompare(b.name);
    if (_clientsSort === 'invoice_day') return (Number(a.invoice_day) || 99) - (Number(b.invoice_day) || 99);
    if (_clientsSort === 'rate') return b.monthlyRate - a.monthlyRate;
    if (_clientsSort === 'last_visit') return (b.lastVisitDays ?? 9999) - (a.lastVisitDays ?? 9999);
    return a.name.localeCompare(b.name);
  });

  const thead = document.getElementById('clients-thead');
  const tbody = document.getElementById('clients-tbody');
  if (!thead || !tbody) return;

  thead.innerHTML = `<tr>
    <th style="padding-left:1rem">Client</th>
    <th>Billing</th>
    <th>Service / Route</th>
    <th>Last Visit</th>
    <th style="text-align:right;padding-right:1rem">Actions</th>
  </tr>`;

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:2rem;color:var(--muted)">${_clientsQuickFilter === 'paused' ? 'No paused clients.' : 'No active clients match your filters.'}</td></tr>`;
    return;
  }


  const billingBadge = (s, due) => {
    const map = {
      paid:     ['#d1fae5','#065f46','Paid'],
      invoiced: ['#fef3c7','#92400e','Invoiced'],
      draft:    ['#e0f2fe','#075985','Draft in QBO'],
      pending:  ['#fee2e2','#991b1b','Pending'],
      none:     ['#f3f4f6','#6b7280','No Record']
    };
    const [bg, color, label] = map[s] || map.none;
    const duePill = due ? ` <span style="background:#fef3c7;color:#b45309;padding:.1rem .4rem;border-radius:99px;font-size:.72rem;font-weight:600">Due</span>` : '';
    return `<span style="background:${bg};color:${color};padding:.15rem .55rem;border-radius:99px;font-size:.78rem;font-weight:600">${label}</span>${duePill}`;
  };

  const routeBadge = c => c.inRoutes
    ? `<span class="clients-pill ok">In routes</span>`
    : `<span class="clients-pill warn">Not in routes</span>`;
  const visitText = c => {
    if (c.lastVisitDays === null) return '<span class="clients-pill warn">No visit log</span>';
    const date = new Date(c.lastVisit.timestamp || c.lastVisit.date).toLocaleDateString([], { month: 'short', day: 'numeric' });
    const tone = c.lastVisitDays > 21 ? 'warn' : 'ok';
    return `<span class="clients-pill ${tone}">${date}</span><div class="clients-sub">${c.lastVisitDays === 0 ? 'Today' : `${c.lastVisitDays} days ago`} · ${c.visitsThisMonth} this month</div>`;
  };

  tbody.innerHTML = rows.map(c => {
    const quote = escHtml(c.quote_id);
    const email = escHtml(c.email || '');
    const phone = escHtml(c.phone || '');
    const mapUrl = c.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([c.address, c.city, c.zip_code].filter(Boolean).join(', '))}` : '';
    return `
      <tr class="clients-row${quote === _clientsFocusId ? ' clients-row--focus' : ''}" data-quote="${quote}" onclick="viewCRMDetail('${quote}')">
        <td style="padding-left:1rem">
          <div class="clients-name">${escHtml(c.name)}</div>
          <div class="clients-sub">${escHtml([c.city, c.area].filter(Boolean).join(' · ') || c.pool_id || 'No pool ID')}</div>
          <div class="clients-contact">
            ${email ? `<a onclick="event.stopPropagation()" href="mailto:${email}" title="${email}">✉ Email</a>` : ''}
            ${phone ? `<a onclick="event.stopPropagation()" href="tel:${phone}" title="${phone}">📞 ${escHtml(phone)}</a>` : ''}
            ${mapUrl ? `<a class="clients-map" onclick="event.stopPropagation()" href="${escHtml(mapUrl)}" target="_blank" rel="noopener">📍 Map</a>` : ''}
          </div>
        </td>
        <td>
          <div style="font-weight:700">${c.monthlyRate ? _finFmtCurrency(c.monthlyRate) : '—'}</div>
          <div class="clients-day" id="clients-day-${quote}">${c.invoice_day
            ? `<button class="clients-day-btn" title="Change invoice day" onclick="event.stopPropagation();_clientsEditDay('${quote}')">Invoice day ${escHtml(String(c.invoice_day))}</button>`
            : `<button class="clients-day-btn clients-day-btn--missing" onclick="event.stopPropagation();_clientsEditDay('${quote}')">＋ Set invoice day</button>`}</div>
          <div style="margin-top:.35rem">${billingBadge(c.thisMonthStatus, c.dueThisWeek)}</div>
        </td>
        <td>
          <div style="font-weight:600;font-size:.88rem">${escHtml(c.service || '—')}</div>
          <div style="margin-top:.35rem">${routeBadge(c)}</div>
        </td>
        <td>${visitText(c)}</td>
        <td style="text-align:right;padding-right:1rem">
          <div class="clients-actions">
            ${c.paused
              ? `<button onclick="event.stopPropagation();_clientsSetStatus('${quote}','ACTIVE_CUSTOMER')">Reactivate</button>`
              : `${c.thisMonthStatus !== 'invoiced' && c.thisMonthStatus !== 'paid' ? `<button onclick="event.stopPropagation();_clientsMarkBilling('${quote}','invoiced')">Mark invoiced</button>` : ''}
            ${c.thisMonthStatus !== 'paid' ? `<button onclick="event.stopPropagation();_clientsMarkBilling('${quote}','paid')">Mark paid</button>` : ''}`}
            <button class="clients-more" title="Pause or cancel" aria-label="More actions" onclick="event.stopPropagation();_clientsOpenMenu('${quote}', this)">⋯</button>
          </div>
        </td>
      </tr>`;
  }).join('');
}

// ── Clients: fast cleanup ─────────────────────────────────────────────────────
// Everything here edits in place and never refetches: the cache is patched, the
// table re-renders at once, and the write goes out in the background. That is
// what makes a cleanup pass take seconds per client instead of a drawer each.

let _clientsFocusId = '';
const _clientsPending = {};   // quoteId → { status, prevStatus, payload, timer }
const CLIENTS_UNDO_MS = 6000;

function _clientsFind(quoteId) {
  return (window._clientsEnriched || []).find(c => c.quote_id === quoteId)
    || (_finCrmCache || []).find(c => c.quote_id === quoteId);
}

function _clientsName(quoteId) {
  const c = _clientsFind(quoteId) || {};
  return c.name || c.client_name || `${c.first_name || ''} ${c.last_name || ''}`.trim() || quoteId;
}

function _clientsToast(message, undoFn, tone) {
  let el = document.getElementById('clients-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'clients-toast';
    el.className = 'clients-toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  clearTimeout(el._hide);
  el.className = `clients-toast show${tone === 'error' ? ' clients-toast--error' : ''}`;
  el.innerHTML = `<span>${escHtml(message)}</span>${undoFn ? '<button type="button">Undo</button>' : ''}`;
  if (undoFn) el.querySelector('button').onclick = () => { undoFn(); el.classList.remove('show'); };
  el._hide = setTimeout(() => el.classList.remove('show'), undoFn ? CLIENTS_UNDO_MS : 4000);
}

// ── Invoice day, inline ──
function _clientsEditDay(quoteId) {
  const cell = document.getElementById(`clients-day-${quoteId}`);
  if (!cell) return;
  const c = _clientsFind(quoteId) || {};
  cell.innerHTML = `<input class="clients-day-input" type="number" min="1" max="28" inputmode="numeric"
    value="${escHtml(String(c.invoice_day || ''))}" placeholder="1–28" aria-label="Invoice day"
    onclick="event.stopPropagation()"
    onkeydown="event.stopPropagation();if(event.key==='Enter'){_clientsSaveDay('${quoteId}',this.value)}else if(event.key==='Escape'){this.dataset.done='1';_renderClientsTable()}"
    onblur="_clientsSaveDay('${quoteId}',this.value)">`;
  const input = cell.querySelector('input');
  input.focus();
  input.select();
}

async function _clientsSaveDay(quoteId, raw) {
  const cell = document.getElementById(`clients-day-${quoteId}`);
  const input = cell && cell.querySelector('input');
  if (!input || input.dataset.done) return; // Enter saves; the blur that follows must not save again
  input.dataset.done = '1';
  const c = _clientsFind(quoteId) || {};
  const day = parseInt(raw, 10);
  if (!raw || Number(c.invoice_day) === day) { _renderClientsTab(); return; }
  if (!(day >= 1 && day <= 28)) { _clientsToast('Invoice day must be 1–28.', null, 'error'); _renderClientsTab(); return; }

  const prev = { invoice_day: c.invoice_day || '', billing_start: c.billing_start || '' };
  const fields = { invoice_day: day };
  if (!c.billing_start) fields.billing_start = _clientsCurrentMonthKey();
  _clientsPatch(quoteId, fields);
  _renderClientsTab();

  const res = await _clientsWrite({ action: 'update_lead', quote_id: quoteId, ...fields });
  if (!res.ok) {
    _clientsPatch(quoteId, prev);
    _renderClientsTab();
    _clientsToast(`Couldn't save invoice day for ${_clientsName(quoteId)}: ${res.error || 'error'}`, null, 'error');
  }
}

// ── Pause / Lost / Reactivate — applied now, written after the undo window ──
// LOST has side effects in update_lead (sets service_end, pulls the pool off
// routes), so undo works by never sending the write rather than reversing it.
function _clientsSetStatus(quoteId, status, extraPayload = {}) {
  const c = (_finCrmCache || []).find(i => i.quote_id === quoteId);
  if (!c) return;
  if (_clientsPending[quoteId]) _clientsCommitStatus(quoteId); // finish an earlier change first

  const prevStatus = c.status;
  _clientsPatch(quoteId, { status });
  _clientsMoveFocusOff(quoteId);
  _renderClientsTab();

  const pending = { status, prevStatus, payload: { action: 'update_lead', quote_id: quoteId, status, ...extraPayload } };
  pending.timer = setTimeout(() => _clientsCommitStatus(quoteId), CLIENTS_UNDO_MS);
  _clientsPending[quoteId] = pending;

  const verb = { PAUSED: 'Paused', LOST: 'Marked lost', ACTIVE_CUSTOMER: 'Reactivated' }[status] || status;
  _clientsToast(`${verb}: ${_clientsName(quoteId)}`, () => _clientsUndoStatus(quoteId));
}

function _clientsUndoStatus(quoteId) {
  const p = _clientsPending[quoteId];
  if (!p) return;
  clearTimeout(p.timer);
  delete _clientsPending[quoteId];
  _clientsPatch(quoteId, { status: p.prevStatus });
  _clientsFocusId = quoteId;
  _renderClientsTab();
}

function _clientsUndoLast() {
  const ids = Object.keys(_clientsPending);
  if (ids.length) _clientsUndoStatus(ids[ids.length - 1]);
}

async function _clientsCommitStatus(quoteId, keepalive) {
  const p = _clientsPending[quoteId];
  if (!p) return;
  clearTimeout(p.timer);
  delete _clientsPending[quoteId];
  const res = await _clientsWrite(p.payload, keepalive ? { keepalive: true } : undefined);
  if (!res.ok) {
    _clientsPatch(quoteId, { status: p.prevStatus });
    _renderClientsTab();
    _clientsToast(`Couldn't update ${_clientsName(quoteId)}: ${res.error || 'error'}. Nothing was changed.`, null, 'error');
  }
}

// Closing the tab inside the undo window still saves what was decided.
window.addEventListener('pagehide', () => {
  Object.keys(_clientsPending).forEach(id => _clientsCommitStatus(id, true));
});

// ── ⋯ menu ──
function _clientsCloseMenu() {
  const m = document.getElementById('clients-menu');
  if (m) m.remove();
}

function _clientsOpenMenu(quoteId, anchor) {
  _clientsCloseMenu();
  const c = _clientsFind(quoteId) || {};
  const menu = document.createElement('div');
  menu.id = 'clients-menu';
  menu.className = 'clients-menu';
  menu.onclick = e => e.stopPropagation();
  menu.innerHTML = c.paused || c.status === 'PAUSED'
    ? `<button type="button" onclick="_clientsCloseMenu();_clientsSetStatus('${quoteId}','ACTIVE_CUSTOMER')">Reactivate</button>
       <button type="button" onclick="_clientsLostForm('${quoteId}')">Lost / cancelled…</button>`
    : `<button type="button" onclick="_clientsCloseMenu();_clientsSetStatus('${quoteId}','PAUSED')">Pause <kbd>p</kbd></button>
       <button type="button" class="danger" onclick="_clientsLostForm('${quoteId}')">Lost / cancelled… <kbd>l</kbd></button>
       <button type="button" onclick="_clientsCloseMenu();_clientsEditDay('${quoteId}')">Set invoice day <kbd>d</kbd></button>`;
  menu._anchor = anchor || document.querySelector(`tr[data-quote="${quoteId}"] .clients-more`) || document.body;
  document.body.appendChild(menu);
  _clientsPlaceMenu(menu);
  setTimeout(() => document.addEventListener('click', _clientsCloseMenu, { once: true }), 0);
}

// Below the ⋯ button, or above it when there isn't room (rows near the bottom).
function _clientsPlaceMenu(menu) {
  const r = menu._anchor.getBoundingClientRect();
  const w = menu.offsetWidth, h = menu.offsetHeight;
  const below = r.bottom + 4 + h <= window.innerHeight - 8;
  const top = below ? r.bottom + 4 : Math.max(8, r.top - 4 - h);
  menu.style.top = `${window.scrollY + top}px`;
  menu.style.left = `${Math.max(8, Math.min(window.scrollX + r.right - w, window.scrollX + document.documentElement.clientWidth - w - 8))}px`;
}

const CLIENTS_LOST_REASONS = ['Moved', 'Price', 'Unhappy with service', 'Went with another company', 'Seasonal / no longer needed', 'Other'];

function _clientsLostForm(quoteId) {
  const menu = document.getElementById('clients-menu');
  if (!menu) { _clientsOpenMenu(quoteId); return _clientsLostForm(quoteId); }
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  menu.classList.add('clients-menu--form');
  menu.innerHTML = `
    <div class="clients-menu-title">Cancel ${escHtml(_clientsName(quoteId))}</div>
    <div class="clients-reasons">${CLIENTS_LOST_REASONS.map((r, i) =>
      `<button type="button" class="clients-reason${i === 0 ? ' active' : ''}" onclick="this.parentNode.querySelectorAll('.clients-reason').forEach(b=>b.classList.remove('active'));this.classList.add('active')">${escHtml(r)}</button>`).join('')}</div>
    <label class="clients-menu-label">Last day of service <input type="date" id="clients-lost-end" value="${today}"></label>
    <input type="text" id="clients-lost-note" placeholder="Note (optional)" onkeydown="if(event.key==='Enter')document.getElementById('clients-lost-go').click()">
    <div class="clients-menu-row">
      <button type="button" onclick="_clientsCloseMenu()">Keep</button>
      <button type="button" id="clients-lost-go" class="danger solid" onclick="_clientsConfirmLost('${quoteId}')">Mark lost</button>
    </div>
    <div class="clients-menu-hint">Takes the pool off routes. You can undo for ${CLIENTS_UNDO_MS / 1000}s.</div>`;
  _clientsPlaceMenu(menu);
  const note = document.getElementById('clients-lost-note');
  if (note) note.focus();
}

function _clientsConfirmLost(quoteId) {
  const menu = document.getElementById('clients-menu');
  const reason = (menu && menu.querySelector('.clients-reason.active') || {}).textContent || 'Other';
  const end = (document.getElementById('clients-lost-end') || {}).value || '';
  const note = ((document.getElementById('clients-lost-note') || {}).value || '').trim();
  _clientsCloseMenu();
  _clientsSetStatus(quoteId, 'LOST', {
    service_end: end,
    contact_entry: {
      date: new Date().toISOString().slice(0, 10),
      method: 'Cancellation',
      outcome: `Lost — ${reason}`,
      notes: note
    }
  });
}

// ── Keyboard: j/k move, d day, p pause, l lost, u undo, Enter open ──
function _clientsVisibleIds() {
  return [...document.querySelectorAll('#clients-tbody tr[data-quote]')].map(tr => tr.dataset.quote);
}

function _clientsMoveFocusOff(quoteId) {
  if (_clientsFocusId !== quoteId) return;
  const ids = _clientsVisibleIds();
  const i = ids.indexOf(quoteId);
  _clientsFocusId = ids[i + 1] || ids[i - 1] || '';
}

function _clientsSetFocus(quoteId) {
  _clientsFocusId = quoteId;
  document.querySelectorAll('#clients-tbody tr.clients-row--focus').forEach(tr => tr.classList.remove('clients-row--focus'));
  const tr = document.querySelector(`#clients-tbody tr[data-quote="${quoteId}"]`);
  if (tr) { tr.classList.add('clients-row--focus'); tr.scrollIntoView({ block: 'nearest' }); }
}

document.addEventListener('keydown', e => {
  if (typeof _curPage === 'undefined' || _curPage !== 'financial_hub' || _finActiveTab !== 'clients') return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  const drawer = document.getElementById('lead-drawer');
  if (drawer && drawer.classList.contains('open')) return;
  if (document.getElementById('clients-menu')) { if (e.key === 'Escape') _clientsCloseMenu(); return; }

  const ids = _clientsVisibleIds();
  if (!ids.length) return;
  const i = ids.indexOf(_clientsFocusId);
  const key = e.key.toLowerCase();
  if (key === 'j' || e.key === 'ArrowDown') { _clientsSetFocus(ids[Math.min(ids.length - 1, i + 1)]); e.preventDefault(); return; }
  if (key === 'k' || e.key === 'ArrowUp')   { _clientsSetFocus(ids[Math.max(0, i - 1)] || ids[0]); e.preventDefault(); return; }
  if (key === 'u') { _clientsUndoLast(); return; }
  if (i < 0) return;
  const id = ids[i];
  const c = _clientsFind(id) || {};
  if (key === 'd') { e.preventDefault(); _clientsEditDay(id); }
  else if (key === 'p' && !c.paused) _clientsSetStatus(id, 'PAUSED');
  else if (key === 'l') _clientsOpenMenu(id), _clientsLostForm(id);
  else if (e.key === 'Enter') viewCRMDetail(id);
});

// ── Clients: monthly invoices ─────────────────────────────────────────────────
// Two steps, both reviewed: (1) copy each due client's last monthly QuickBooks
// invoice into a new UNSENT invoice numbered with the month name, (2) send.
// The server refuses step 2 unless QBO_INVOICE_SEND=on.

const _clientsInv = {
  open: false,
  loading: false,
  error: '',
  qbo: null,          // /status response
  customers: null,    // [{ id, name, email }]
  map: null,          // quote_id → { qbo_customer_id, qbo_customer_name, card_on_file }
  rows: {},           // quote_id → { customerId, auto, month, prep, checked, state, msg, invoice, billAnyway }
  alsoEmailCards: false,
  busy: ''
};

const CLIENTS_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function _clientsMonthLabel(key) {
  const [y, m] = String(key).split('-').map(Number);
  return `${CLIENTS_MONTHS[m - 1] || '?'} ${y}`;
}

function _clientsPrevMonthKey(key = _clientsCurrentMonthKey()) {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(y, m - 2, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

async function _clientsQbo(op, body) {
  try {
    const res = body
      ? await fetch(`/api/qbo/${op}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: _s.token, ...body }) })
      : await fetch(`/api/qbo/${op}?token=${encodeURIComponent(_s.token)}`);
    const json = await res.json().catch(() => ({}));
    if (!res.ok && json.ok === undefined) json.ok = false;
    if (!res.ok && !json.error) json.error = `QuickBooks request failed (${res.status}).`;
    return json;
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// Due = active, has an invoice day that has arrived, billing has started, and
// this month isn't already drafted / invoiced / paid.
function _clientsDueClients() {
  const monthKey = _clientsCurrentMonthKey();
  const today = new Date().getDate();
  return (window._clientsEnriched || []).filter(c =>
    !c.paused &&
    c.invoice_day && Number(c.invoice_day) <= today &&
    (!c.billing_start || String(c.billing_start).slice(0, 7) <= monthKey) &&
    !['draft', 'invoiced', 'paid'].includes(c.thisMonthStatus)
  );
}

const _clientsNorm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');

function _clientsAutoMatch(c) {
  const customers = _clientsInv.customers || [];
  const email = String(c.email || '').trim().toLowerCase();
  if (email) {
    const byEmail = customers.filter(q => q.email && q.email.toLowerCase() === email);
    if (byEmail.length === 1) return byEmail[0].id;
  }
  const name = _clientsNorm(c.name);
  if (name) {
    const byName = customers.filter(q => _clientsNorm(q.name) === name);
    if (byName.length === 1) return byName[0].id;
  }
  return '';
}

function _clientsInvToggle() {
  _clientsInv.open = !_clientsInv.open;
  _clientsRenderInvoicePanel();
  if (_clientsInv.open && !_clientsInv.customers && !_clientsInv.loading) _clientsInvLoad();
}

async function _clientsInvLoad() {
  _clientsInv.loading = true;
  _clientsInv.error = '';
  _clientsRenderInvoicePanel();

  const status = await _clientsQbo('status');
  _clientsInv.qbo = status;
  if (!status.ok || !status.connected) {
    _clientsInv.loading = false;
    _clientsInv.error = status.ok ? '' : (status.error || 'Could not reach QuickBooks.');
    return _clientsRenderInvoicePanel();
  }
  const [cust, map] = await Promise.all([_clientsQbo('customers'), _clientsQbo('customer_map')]);
  if (!cust.ok || !map.ok) {
    _clientsInv.loading = false;
    _clientsInv.error = cust.error || map.error || 'Could not load QuickBooks customers.';
    return _clientsRenderInvoicePanel();
  }
  _clientsInv.customers = cust.customers || [];
  _clientsInv.map = map.map || {};
  await _clientsInvPrepare();
}

// (Re)build rows for every due client and ask QBO what each invoice would copy.
async function _clientsInvPrepare(onlyIds) {
  const monthKey = _clientsCurrentMonthKey();
  const due = _clientsDueClients();
  due.forEach(c => {
    if (_clientsInv.rows[c.quote_id]) return;
    const linked = (_clientsInv.map || {})[c.quote_id];
    const customerId = (linked && linked.qbo_customer_id) || _clientsAutoMatch(c);
    _clientsInv.rows[c.quote_id] = {
      customerId,
      auto: !!customerId && !(linked && linked.qbo_customer_id),
      month: monthKey,
      prep: null, checked: false, state: 'idle', msg: '', invoice: null, billAnyway: false
    };
  });

  const targets = due.filter(c => {
    const r = _clientsInv.rows[c.quote_id];
    return r && r.customerId && (!onlyIds || onlyIds.includes(c.quote_id));
  });
  _clientsInv.loading = true;
  _clientsRenderInvoicePanel();
  if (targets.length) {
    const res = await _clientsQbo('invoice_prepare', {
      clients: targets.map(c => ({
        quote_id: c.quote_id,
        qbo_customer_id: _clientsInv.rows[c.quote_id].customerId,
        month_key: _clientsInv.rows[c.quote_id].month,
        portal_rate: c.monthlyRate
      }))
    });
    if (!res.ok) _clientsInv.error = res.error || 'QuickBooks lookup failed.';
    const found = [];
    (res.results || []).forEach(p => {
      const r = _clientsInv.rows[p.quote_id];
      if (!r) return;
      r.prep = p;
      if (p.existing) { r.invoice = p.existing; r.state = 'exists'; found.push(p.quote_id); }
      r.checked = _clientsInvDefaultChecked(_clientsFind(p.quote_id), r);
    });
    // Already billed in QuickBooks (often made by hand): record it here so the
    // client stops showing as Pending, without anyone clicking Mark invoiced.
    for (const id of found) {
      const r = _clientsInv.rows[id];
      const inv = r.invoice;
      const status = inv.total > 0 && inv.balance === 0 ? 'paid' : (inv.email_status === 'EmailSent' ? 'invoiced' : 'draft');
      await _clientsMarkBilling(id, status, { qbo_invoice_id: inv.id, qbo_doc: inv.doc_number, total: inv.total }, r.month);
    }
  }
  _clientsInv.loading = false;
  _clientsRenderInvoicePanel();
}

function _clientsInvFlags(c, r) {
  const flags = [];
  if (c.stale) flags.push({ gate: true, text: c.lastVisitDays === null ? 'No visit logged' : `No visit in ${c.lastVisitDays} days` });
  if (c.noRoute) flags.push({ gate: true, text: 'Not in routes' });
  if (!r.customerId) flags.push({ text: 'Pick the QuickBooks customer' });
  const p = r.prep;
  if (p && p.ok && !p.template && !p.existing) flags.push({ text: 'No previous monthly invoice in QBO to copy' });
  if (p && p.rate_mismatch && p.template) flags.push({ text: `QBO rate ${_finFmtCurrency(p.template.subtotal)} ≠ portal ${_finFmtCurrency(c.monthlyRate)}` });
  if (p && p.template && !p.existing) {
    const expected = CLIENTS_MONTHS[Number(_clientsPrevMonthKey(r.month).slice(5)) - 1];
    if (p.template.doc_number && p.template.doc_number.toLowerCase() !== expected.toLowerCase()) {
      flags.push({ text: `Last QBO invoice was "${p.template.doc_number}" — ${expected} may be unbilled` });
    }
  }
  if (p && !p.ok) flags.push({ text: p.error || 'Lookup failed' });
  return flags;
}

// Unchecked unless everything is clean: anything that might be churn, a wrong
// customer, or a changed price waits for an explicit decision.
function _clientsInvDefaultChecked(c, r) {
  if (!c || !r.prep || !r.prep.ok) return false;
  if (r.prep.existing) return false;
  if (!r.prep.template) return false;
  if (r.auto) return false;
  return _clientsInvFlags(c, r).length === 0 || r.billAnyway;
}

function _clientsInvSetCustomer(quoteId, customerId) {
  const r = _clientsInv.rows[quoteId];
  if (!r) return;
  r.customerId = customerId;
  r.auto = false;
  r.prep = null; r.invoice = null; r.state = 'idle'; r.checked = false;
  _clientsInvPrepare([quoteId]);
}

function _clientsInvSetMonth(quoteId, month) {
  const r = _clientsInv.rows[quoteId];
  if (!r) return;
  r.month = month;
  r.prep = null; r.invoice = null; r.state = 'idle'; r.checked = false;
  _clientsInvPrepare([quoteId]);
}

function _clientsInvBillAnyway(quoteId) {
  const r = _clientsInv.rows[quoteId];
  if (!r) return;
  r.billAnyway = true;
  r.auto = false; // looking at the row counts as confirming the match
  r.checked = !!(r.prep && r.prep.template && !r.prep.existing);
  _clientsRenderInvoicePanel();
}

async function _clientsInvSetCard(quoteId, on) {
  const r = _clientsInv.rows[quoteId];
  _clientsInv.map = _clientsInv.map || {};
  _clientsInv.map[quoteId] = { ...(_clientsInv.map[quoteId] || {}), qbo_customer_id: r ? r.customerId : '', card_on_file: on };
  _clientsRenderInvoicePanel();
  if (_clientsDryRun) return console.info('[dry-run] not sent: customer_map', { [quoteId]: { card_on_file: on } });
  await _clientsQbo('customer_map', { entries: { [quoteId]: { card_on_file: on, qbo_customer_id: r ? r.customerId : undefined } } });
}

// Step 1 — create unsent invoices in QuickBooks.
async function _clientsInvCreate() {
  const ids = Object.keys(_clientsInv.rows).filter(id => {
    const r = _clientsInv.rows[id];
    return r.checked && r.state !== 'draft' && r.state !== 'sent';
  });
  if (!ids.length) return;
  _clientsInv.busy = 'create';
  _clientsRenderInvoicePanel();

  // Remember every confirmed customer link so next month needs no matching.
  const entries = {};
  ids.forEach(id => {
    const r = _clientsInv.rows[id];
    const cust = (_clientsInv.customers || []).find(q => q.id === r.customerId) || {};
    const prev = (_clientsInv.map || {})[id] || {};
    if (prev.qbo_customer_id !== r.customerId) entries[id] = { qbo_customer_id: r.customerId, qbo_customer_name: cust.name || '' };
  });
  if (Object.keys(entries).length) {
    if (_clientsDryRun) console.info('[dry-run] not sent: customer_map', entries);
    else await _clientsQbo('customer_map', { entries });
    Object.entries(entries).forEach(([id, e]) => { _clientsInv.map[id] = { ...(_clientsInv.map[id] || {}), ...e }; });
  }

  for (const id of ids) {
    const r = _clientsInv.rows[id];
    r.state = 'working'; r.msg = '';
    _clientsRenderInvoicePanel();
    const res = await _clientsQbo('invoice_create', { quote_id: id, qbo_customer_id: r.customerId, month_key: r.month });
    if (!res.ok) {
      r.state = 'error'; r.msg = res.error || 'QuickBooks rejected the invoice.';
      continue;
    }
    r.invoice = res.invoice;
    const sentAlready = res.already_exists && (res.invoice.email_status === 'EmailSent' || !res.invoice.auto);
    r.state = res.already_exists ? 'exists' : 'draft';
    r.checked = false;
    await _clientsMarkBilling(id, sentAlready ? 'invoiced' : 'draft', {
      qbo_invoice_id: res.invoice.id,
      qbo_doc: res.invoice.doc_number,
      total: res.invoice.total,
      created_at: new Date().toISOString()
    }, r.month);
  }
  _clientsInv.busy = '';
  _clientsRenderInvoicePanel();
}

function _clientsInvSendable() {
  return Object.keys(_clientsInv.rows).filter(id => {
    const r = _clientsInv.rows[id];
    if (r.state !== 'draft' || !r.invoice || !r.invoice.auto) return false;
    const card = ((_clientsInv.map || {})[id] || {}).card_on_file;
    return !card || _clientsInv.alsoEmailCards;
  });
}

// Step 2 — email the drafts through QuickBooks.
async function _clientsInvSend() {
  const ids = _clientsInvSendable();
  if (!ids.length) return;
  const list = ids.map(id => {
    const r = _clientsInv.rows[id];
    return `• ${_clientsName(id)} — ${_finFmtCurrency(r.invoice.total)} → ${r.invoice.email || 'NO EMAIL'}`;
  }).join('\n');
  if (!confirm(`Email ${ids.length} invoice${ids.length === 1 ? '' : 's'} from QuickBooks?\n\n${list}`)) return;

  _clientsInv.busy = 'send';
  _clientsRenderInvoicePanel();
  for (const id of ids) {
    const r = _clientsInv.rows[id];
    r.state = 'working'; r.msg = '';
    _clientsRenderInvoicePanel();
    const res = await _clientsQbo('invoice_send', { quote_id: id, invoice_id: r.invoice.id });
    if (res.send_disabled) {
      ids.forEach(x => { if (_clientsInv.rows[x].state === 'working' || x === id) _clientsInv.rows[x].state = 'draft'; });
      _clientsInv.error = res.error;
      break;
    }
    if (!res.ok) { r.state = 'draft'; r.msg = res.error || 'Send failed.'; continue; }
    r.invoice = { ...r.invoice, ...(res.invoice || {}) };
    r.state = 'sent';
    await _clientsMarkBilling(id, 'invoiced', { sent_at: new Date().toISOString() }, r.month);
  }
  _clientsInv.busy = '';
  _clientsRenderInvoicePanel();
}

function _clientsRenderInvoicePanel() {
  let host = document.getElementById('clients-invoice-panel');
  if (!host) {
    const filters = document.getElementById('clients-filters');
    if (!filters) return;
    host = document.createElement('div');
    host.id = 'clients-invoice-panel';
    filters.parentNode.insertBefore(host, filters);
  }
  if (typeof isAdmin === 'function' && !isAdmin()) { host.innerHTML = ''; return; }

  const due = _clientsDueClients();
  const rowsWithState = Object.keys(_clientsInv.rows);
  const monthKey = _clientsCurrentMonthKey();
  const head = `
    <button class="clients-inv-head" onclick="_clientsInvToggle()" aria-expanded="${_clientsInv.open}">
      <span class="clients-inv-title">Invoices · ${escHtml(_clientsMonthLabel(monthKey))}</span>
      <span class="clients-inv-count">${due.length ? `${due.length} ready to invoice` : 'Nobody due right now'}</span>
      ${_clientsDryRun ? '<span class="clients-dryrun">DRY RUN</span>' : ''}
      <span class="clients-inv-caret">${_clientsInv.open ? '▾' : '▸'}</span>
    </button>`;
  if (!_clientsInv.open) { host.innerHTML = `<div class="clients-inv">${head}</div>`; return; }

  let body = '';
  const q = _clientsInv.qbo;
  if (_clientsInv.loading && !_clientsInv.customers) {
    body = `<div class="clients-inv-msg">Checking QuickBooks…</div>`;
  } else if (q && q.ok && !q.connected) {
    body = `<div class="clients-inv-msg">QuickBooks isn't connected.
      <button class="clients-inv-btn" onclick="window.open('/api/qbo/connect?token=${encodeURIComponent(_s.token)}','_blank')">Connect QuickBooks</button>
      <button class="clients-inv-btn ghost" onclick="_clientsInv.customers=null;_clientsInvLoad()">I connected — refresh</button></div>`;
  } else if (_clientsInv.error && !_clientsInv.customers) {
    body = `<div class="clients-inv-msg error">${escHtml(_clientsInv.error)} <button class="clients-inv-btn ghost" onclick="_clientsInvLoad()">Retry</button></div>`;
  } else {
    const ids = [...new Set([...due.map(c => c.quote_id), ...rowsWithState.filter(id => _clientsInv.rows[id].state !== 'idle')])];
    const customers = _clientsInv.customers || [];
    const custOptions = sel => `<option value="">— pick customer —</option>` + customers
      .slice().sort((a, b) => a.name.localeCompare(b.name))
      .map(cu => `<option value="${escHtml(cu.id)}" ${cu.id === sel ? 'selected' : ''}>${escHtml(cu.name)}${cu.email ? ` · ${escHtml(cu.email)}` : ''}</option>`).join('');
    const monthOptions = sel => [monthKey, _clientsPrevMonthKey()].map(k =>
      `<option value="${k}" ${k === sel ? 'selected' : ''}>${escHtml(CLIENTS_MONTHS[Number(k.slice(5)) - 1])}</option>`).join('');

    const rowsHtml = ids.map(id => {
      const c = _clientsFind(id) || {};
      const r = _clientsInv.rows[id];
      if (!r) return '';
      const flags = _clientsInvFlags(c, r);
      const gated = flags.some(f => f.gate) && !r.billAnyway;
      const card = ((_clientsInv.map || {})[id] || {}).card_on_file;
      const tpl = r.prep && r.prep.template;
      const inv = r.invoice;
      const locked = ['working', 'draft', 'sent', 'exists'].includes(r.state);
      const canCheck = !locked && r.customerId && tpl && !(r.prep && r.prep.existing);

      let result = '';
      if (r.state === 'working') result = '<span class="clients-inv-state">Working…</span>';
      else if (inv && r.state === 'exists') result = `<span class="clients-inv-state ok">Already in QBO · ${escHtml(inv.doc_number)} · ${_finFmtCurrency(inv.total)}</span> <a href="${escHtml(inv.qbo_url)}" target="_blank" rel="noopener">Open</a>${inv.balance > 0 && inv.email_status !== 'EmailSent' ? '<div class="clients-sub">Not emailed yet — send it from QBO</div>' : ''}`;
      else if (inv && r.state === 'draft') result = `<span class="clients-inv-state draft">Draft · ${_finFmtCurrency(inv.subtotal)} + ${_finFmtCurrency(inv.tax)} tax = <strong>${_finFmtCurrency(inv.total)}</strong></span><div class="clients-sub">to ${escHtml(inv.email || 'no email on file')}</div><a href="${escHtml(inv.qbo_url)}" target="_blank" rel="noopener">Open in QBO</a>`;
      else if (inv && r.state === 'sent') result = `<span class="clients-inv-state ok">Sent · ${_finFmtCurrency(inv.total)}</span> <a href="${escHtml(inv.qbo_url)}" target="_blank" rel="noopener">Open</a>`;
      if (r.msg) result += `<div class="clients-inv-err">${escHtml(r.msg)}</div>`;

      return `
        <tr class="${gated ? 'gated' : ''}">
          <td><input type="checkbox" ${r.checked ? 'checked' : ''} ${canCheck ? '' : 'disabled'} aria-label="Include ${escHtml(c.name || id)}"
                onchange="_clientsInv.rows['${id}'].checked=this.checked;_clientsInv.rows['${id}'].auto=false;_clientsRenderInvoicePanel()"></td>
          <td>
            <div class="clients-name" style="font-size:.92rem">${escHtml(c.name || id)}</div>
            <div class="clients-sub">Invoice day ${escHtml(String(c.invoice_day || '—'))} · portal ${c.monthlyRate ? _finFmtCurrency(c.monthlyRate) : '—'}</div>
            ${flags.map(f => `<div class="clients-inv-flag${f.gate ? ' gate' : ''}">${f.gate ? 'Check first: ' : '⚠ '}${escHtml(f.text)}</div>`).join('')}
            ${gated && !locked ? `<div class="clients-inv-gate">
                <button onclick="_clientsInvBillAnyway('${id}')">Bill anyway</button>
                <button onclick="_clientsSetStatus('${id}','PAUSED')">Pause</button>
                <button class="danger" onclick="event.stopPropagation();_clientsOpenMenu('${id}', this);_clientsLostForm('${id}')">Lost…</button>
              </div>` : ''}
          </td>
          <td>
            ${locked ? escHtml(((customers.find(cu => cu.id === r.customerId)) || {}).name || r.customerId)
              : `<select class="si clients-inv-select" onchange="_clientsInvSetCustomer('${id}', this.value)">${custOptions(r.customerId)}</select>`}
            ${r.auto && !locked ? '<div class="clients-sub">Auto-matched — confirm by ticking</div>' : ''}
            <label class="clients-inv-card"><input type="checkbox" ${card ? 'checked' : ''} onchange="_clientsInvSetCard('${id}', this.checked)"> Card on file</label>
          </td>
          <td>${locked ? escHtml(CLIENTS_MONTHS[Number(r.month.slice(5)) - 1])
              : `<select class="si clients-inv-select" onchange="_clientsInvSetMonth('${id}', this.value)">${monthOptions(r.month)}</select>`}</td>
          <td>${tpl ? `<div>${escHtml(tpl.lines.map(l => l.item).join(', ') || 'Item')}</div>
              <div class="clients-sub">${_finFmtCurrency(tpl.subtotal)} + tax · copied from "${escHtml(tpl.doc_number)}" (${escHtml(tpl.txn_date)})</div>`
              : (r.customerId && !r.prep && _clientsInv.loading ? '<span class="clients-sub">Looking up…</span>' : '<span class="clients-sub">—</span>')}</td>
          <td>${result}</td>
        </tr>`;
    }).join('');

    const toCreate = ids.filter(id => _clientsInv.rows[id] && _clientsInv.rows[id].checked).length;
    const sendable = _clientsInvSendable().length;
    const cardDrafts = ids.filter(id => {
      const r = _clientsInv.rows[id];
      return r && r.invoice && (r.state === 'draft' || r.state === 'sent') && ((_clientsInv.map || {})[id] || {}).card_on_file;
    });

    body = `
      ${_clientsInv.error ? `<div class="clients-inv-msg error">${escHtml(_clientsInv.error)}</div>` : ''}
      ${ids.length ? `<div class="clients-inv-table-wrap"><table class="clients-inv-table">
        <thead><tr><th></th><th>Client</th><th>QuickBooks customer</th><th>Month</th><th>Copies</th><th>Result</th></tr></thead>
        <tbody>${rowsHtml}</tbody></table></div>`
        : `<div class="clients-inv-msg">Everyone due this month is drafted, invoiced, or paid.</div>`}
      <div class="clients-inv-actions">
        <button class="clients-inv-btn" ${toCreate && !_clientsInv.busy ? '' : 'disabled'} onclick="_clientsInvCreate()">
          ${_clientsInv.busy === 'create' ? 'Creating…' : `1 · Create ${toCreate || ''} draft${toCreate === 1 ? '' : 's'} in QuickBooks`}</button>
        <span class="clients-sub">Nothing is emailed in this step. Open any draft in QBO to check it.</span>
      </div>
      <div class="clients-inv-actions">
        <button class="clients-inv-btn send" ${sendable && !_clientsInv.busy ? '' : 'disabled'} onclick="_clientsInvSend()">
          ${_clientsInv.busy === 'send' ? 'Sending…' : `2 · Send ${sendable || ''} invoice${sendable === 1 ? '' : 's'}`}</button>
        <label class="clients-inv-card"><input type="checkbox" ${_clientsInv.alsoEmailCards ? 'checked' : ''} onchange="_clientsInv.alsoEmailCards=this.checked;_clientsRenderInvoicePanel()"> Also email card-on-file clients</label>
      </div>
      ${cardDrafts.length ? `<div class="clients-inv-cards"><strong>Charge in QuickBooks</strong> (Receive payment → saved card):
        ${cardDrafts.map(id => { const r = _clientsInv.rows[id]; return `<a href="${escHtml(r.invoice.qbo_url)}" target="_blank" rel="noopener">${escHtml(_clientsName(id))} · ${_finFmtCurrency(r.invoice.total)}</a>`; }).join('')}
        <div class="clients-sub">They flip to Paid here on their own once the charge clears.</div></div>` : ''}`;
  }
  host.innerHTML = `<div class="clients-inv open">${head}<div class="clients-inv-body">${body}</div></div>`;
}

// ── Paid auto-sync ──
// Portal-tracked QBO invoices from this month and last; any with a zero balance
// in QuickBooks was paid (payment link or a charged card) → mark Paid here.
let _clientsPaidSyncAt = 0;
async function _clientsSyncPaid() {
  if (typeof isAdmin === 'function' && !isAdmin()) return;
  if (Date.now() - _clientsPaidSyncAt < 5 * 60 * 1000) return;
  _clientsPaidSyncAt = Date.now();

  const months = [_clientsCurrentMonthKey(), _clientsPrevMonthKey()];
  const open = [];
  (_finCrmCache || []).forEach(c => {
    _clientsPaymentLog(c).forEach(e => {
      if (months.includes(e.month) && e.qbo_invoice_id && ['draft', 'invoiced'].includes(e.status)) {
        open.push({ quoteId: c.quote_id, month: e.month, id: String(e.qbo_invoice_id) });
      }
    });
  });
  if (!open.length) return;
  const res = await _clientsQbo('invoice_status', { ids: open.map(o => o.id) });
  if (!res.ok) return;
  for (const o of open) {
    const s = (res.invoices || {})[o.id];
    if (s && s.total > 0 && s.balance === 0) {
      await _clientsMarkBilling(o.quoteId, 'paid', { paid_detected_at: new Date().toISOString() }, o.month);
    }
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// PAYROLL TAB — K-1 partner distributions + W-2 owner-employee (Texas, Single)
// ══════════════════════════════════════════════════════════════════════════════

let _finPayrollData  = null; // { w2, partners, log }
let _finPayrollMonth = '';   // 'YYYY-MM'

// ── IRS Pub 15-T 2025/2026 Percentage Method (Single, no adjustments) ─────────
function _calcW2Withholding(grossMonthly) {
  const annual = grossMonthly * 12;
  const brackets = [
    { floor: 0,       base: 0,           rate: 0.10 },
    { floor: 11925,   base: 1192.50,     rate: 0.12 },
    { floor: 47150,   base: 5418.50,     rate: 0.22 },
    { floor: 100525,  base: 17161.00,    rate: 0.24 },
    { floor: 191950,  base: 39105.00,    rate: 0.32 },
    { floor: 243725,  base: 56172.00,    rate: 0.35 },
    { floor: 609350,  base: 184015.75,   rate: 0.37 },
  ];
  let annualFed = 0;
  for (let i = brackets.length - 1; i >= 0; i--) {
    if (annual > brackets[i].floor) {
      annualFed = brackets[i].base + (annual - brackets[i].floor) * brackets[i].rate;
      break;
    }
  }
  const r = n => Math.round(n * 100) / 100;
  const fed = annualFed / 12;
  const ss  = grossMonthly * 0.062;
  const med = grossMonthly * 0.0145;
  return {
    fed:    r(fed),
    ss:     r(ss),
    med:    r(med),
    net:    r(grossMonthly - fed - ss - med),
    er_ss:  r(ss),
    er_med: r(med),
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// W2 EMPLOYEE PAYROLL — per-pool pay + persistent approvals + full-W4 withholding
// ══════════════════════════════════════════════════════════════════════════════

let _finEmpEmployees   = [];   // [{ username, name, pay_rate, w4 }]
let _finEmpSelected    = '';   // username
let _finEmpCompletions = [];   // rows from get_employee_completions (review range)
let _finEmpApprovals   = {};   // { payroll_uid: true }
let _finEmpRates       = {};   // { payroll_uid: { rate, note } } — one-off per-submission rate overrides
let _finEmpPeriod      = 'this_month'; // review-range period (independent of _finPeriod)
let _finEmpCustomFrom  = '';
let _finEmpCustomTo     = '';
let _finEmpPeriodStart = '';   // 'YYYY-MM-DD' Thursday — start of the weekly (Thu–Wed) pay period
let _finEmpPayCompletions = []; // completions for the pay period (independent of review range)
let _finEmpPaychecks   = [];   // recorded paychecks for the selected employee (history)
let _finEmpPayDate     = '';   // inline "Pay date" input ('' = default to today) — drives cumulative tax year
let _finEmpVerifiedDate = '';  // inline "Date verified" input ('' = default to today)
// Bonus inputs. null = untouched, so the panel shows the recorded paycheck's bonus for an
// already-recorded period (and 0 otherwise) instead of silently proposing its removal.
let _finEmpBonus       = null; // inline "Bonus" input — supplemental wages added to gross for this period
let _finEmpBonusNote    = null; // reason for the bonus (saved on the paycheck row)
let _finDetailPhotos   = [];   // high-res photo URLs for the open submission-detail modal
let _finEmpLoading     = false;
let _finEmpPayLoading  = false;
let _prlActiveW4       = null; // w4 object for the currently open log-payment modal

// ── IRS Pub. 15-T (2026) Worksheet 1A — Percentage Method for Automated Payroll Systems ──
// 2026 Percentage Method Tables (Pub 15-T p.12). The standard deduction is NOT baked into
// these brackets — it is applied via Worksheet 1A line 1g ($12,900 MFJ / $8,600 otherwise
// when the Step 2 box is not checked). Two full schedule sets: STANDARD (Step 2 box not
// checked) and STEP 2 CHECKBOX (box checked). Rows: { a: at-least/excess-over, c: base
// amount, d: rate } from columns A, C, D of each table.
const _PUB15T_2026 = {
  standard: {
    single: [
      { a: 0,      c: 0,         d: 0    },
      { a: 7500,   c: 0,         d: 0.10 },
      { a: 19900,  c: 1240.00,   d: 0.12 },
      { a: 57900,  c: 5800.00,   d: 0.22 },
      { a: 113200, c: 17966.00,  d: 0.24 },
      { a: 209275, c: 41024.00,  d: 0.32 },
      { a: 263725, c: 58448.00,  d: 0.35 },
      { a: 648100, c: 192979.25, d: 0.37 },
    ],
    mfj: [
      { a: 0,      c: 0,         d: 0    },
      { a: 19300,  c: 0,         d: 0.10 },
      { a: 44100,  c: 2480.00,   d: 0.12 },
      { a: 120100, c: 11600.00,  d: 0.22 },
      { a: 230700, c: 35932.00,  d: 0.24 },
      { a: 422850, c: 82048.00,  d: 0.32 },
      { a: 531750, c: 116896.00, d: 0.35 },
      { a: 788000, c: 206583.50, d: 0.37 },
    ],
    hoh: [
      { a: 0,      c: 0,         d: 0    },
      { a: 15550,  c: 0,         d: 0.10 },
      { a: 33250,  c: 1770.00,   d: 0.12 },
      { a: 83000,  c: 7740.00,   d: 0.22 },
      { a: 121250, c: 16155.00,  d: 0.24 },
      { a: 217300, c: 39207.00,  d: 0.32 },
      { a: 271750, c: 56631.00,  d: 0.35 },
      { a: 656150, c: 191171.00, d: 0.37 },
    ],
  },
  step2: {
    single: [
      { a: 0,      c: 0,         d: 0    },
      { a: 8050,   c: 0,         d: 0.10 },
      { a: 14250,  c: 620.00,    d: 0.12 },
      { a: 33250,  c: 2900.00,   d: 0.22 },
      { a: 60900,  c: 8983.00,   d: 0.24 },
      { a: 108938, c: 20512.00,  d: 0.32 },
      { a: 136163, c: 29224.00,  d: 0.35 },
      { a: 328350, c: 96489.63,  d: 0.37 },
    ],
    mfj: [
      { a: 0,      c: 0,         d: 0    },
      { a: 16100,  c: 0,         d: 0.10 },
      { a: 28500,  c: 1240.00,   d: 0.12 },
      { a: 66500,  c: 5800.00,   d: 0.22 },
      { a: 121800, c: 17966.00,  d: 0.24 },
      { a: 217875, c: 41024.00,  d: 0.32 },
      { a: 272325, c: 58448.00,  d: 0.35 },
      { a: 400450, c: 103291.75, d: 0.37 },
    ],
    hoh: [
      { a: 0,      c: 0,         d: 0    },
      { a: 12075,  c: 0,         d: 0.10 },
      { a: 20925,  c: 885.00,    d: 0.12 },
      { a: 45800,  c: 3870.00,   d: 0.22 },
      { a: 64925,  c: 8077.50,   d: 0.24 },
      { a: 112950, c: 19603.50,  d: 0.32 },
      { a: 140175, c: 28315.50,  d: 0.35 },
      { a: 332375, c: 95585.50,  d: 0.37 },
    ],
  },
};

// Compute federal withholding + FICA for one pay period via Pub 15-T (2026) Worksheet 1A.
// grossPerPeriod: this paycheck's gross wages (line 1a). w4: stored 2020+ W-4 fields.
function _calcW2WithholdingW4(grossPerPeriod, w4, periodsPerYear) {
  const r = n => Math.round(n * 100) / 100;
  w4 = w4 || {};
  const p      = parseInt(periodsPerYear, 10) || parseInt(w4.pay_periods_per_year, 10) || 26; // 1b
  const status = ['single', 'mfj', 'hoh'].indexOf(w4.filing_status) >= 0 ? w4.filing_status : 'single';
  const checked = !!w4.multiple_jobs;
  const gross  = parseFloat(grossPerPeriod) || 0; // 1a

  // Step 1 — Adjusted Annual Wage Amount (lines 1c–1i)
  const c1 = gross * p;                                            // 1c
  const e1 = c1 + (parseFloat(w4.other_income) || 0);             // 1e = 1c + 1d (Step 4a)
  const f1 = parseFloat(w4.deductions) || 0;                     // 1f = Step 4b
  const g1 = checked ? 0 : (status === 'mfj' ? 12900 : 8600);    // 1g
  const h1 = f1 + g1;                                             // 1h
  const adjAnnual = Math.max(0, e1 - h1);                         // 1i

  // Step 2 — Tentative Withholding Amount (lines 2a–2h)
  const table = (checked ? _PUB15T_2026.step2 : _PUB15T_2026.standard)[status];
  let row = table[0];
  for (let i = table.length - 1; i >= 0; i--) {
    if (adjAnnual >= table[i].a) { row = table[i]; break; }
  }
  const tentativeAnnual    = row.c + (adjAnnual - row.a) * row.d; // 2g
  const perPeriodTentative = tentativeAnnual / p;                 // 2h

  // Step 3 — tax credits (lines 3a–3c)
  const step3PerPeriod = (parseFloat(w4.dependents_amt) || 0) / p; // 3b
  const afterCredits   = Math.max(0, perPeriodTentative - step3PerPeriod); // 3c

  // Step 4 — final amount to withhold (lines 4a–4b)
  const fed = afterCredits + (parseFloat(w4.extra_withholding) || 0);

  const ss  = gross * 0.062;
  const med = gross * 0.0145;
  return { fed: r(fed), ss: r(ss), med: r(med), net: r(gross - fed - ss - med), er_ss: r(ss), er_med: r(med) };
}

// Browser-console fixture test (no test runner exists). Run: _payrollWithholdingSelfTest()
// Fixtures derived directly from the 2026 Pub 15-T Worksheet 1A tables (p.12).
function _payrollWithholdingSelfTest() {
  const approx = (a, b) => Math.abs(a - b) <= 1.0;
  const cases = [
    // STANDARD: Single $4,000/mo (12) → 1i=39,400 → 1,240+12%×19,500=3,580/yr → 298.33/period
    { label: 'Standard Single $4000/mo',          gross: 4000, periods: 12, w4: { filing_status: 'single' }, expectFed: 298.33 },
    // STEP 2 CHECKBOX: Single $4,000/mo → 1i=48,000 → 2,900+22%×14,750=6,145/yr → 512.08/period
    { label: 'Step2 Single $4000/mo',             gross: 4000, periods: 12, w4: { filing_status: 'single', multiple_jobs: true }, expectFed: 512.08 },
    // STEP 3 CREDIT: Single $4,000/mo + $2,000 dependents → 298.33 − 166.67 = 131.67
    { label: 'Standard Single $4000/mo +2k dep',  gross: 4000, periods: 12, w4: { filing_status: 'single', dependents_amt: 2000 }, expectFed: 131.67 },
    // STEP 4(c) EXTRA: MFJ $6,000 semimonthly (24) +$100 → 1i=131,100 → 14,020/yr → 584.17 +100 = 684.17
    { label: 'MFJ $6000 semimo +$100 4(c)',       gross: 6000, periods: 24, w4: { filing_status: 'mfj', extra_withholding: 100 }, expectFed: 684.17 },
  ];
  let pass = 0;
  cases.forEach(c => {
    const got = _calcW2WithholdingW4(c.gross, c.w4, c.periods).fed;
    const ok = approx(got, c.expectFed);
    if (ok) pass++;
    console.log(`${ok ? '✅' : '❌'} ${c.label}: fed=${got} (expected ~${c.expectFed})`);
  });
  console.log(`Pub 15-T (2026) self-test: ${pass}/${cases.length} passed`);
  return pass === cases.length;
}

// Cumulative-wages method (IRS Pub 15-T): withholds based on year-to-date average pace,
// so lumpy per-pool pay tracks his real annual liability instead of annualizing one check.
//   periodsElapsed   = weekly payroll periods elapsed this year, incl. this one
//   ytdGrossPrior    = gross from recorded paychecks earlier this year
//   ytdFedPrior      = federal income tax already withheld earlier this year
//   priorCount       = number of recorded paychecks earlier this year (for 4c reconciliation)
function _calcW2WithholdingCumulative(grossThisPeriod, w4, periodsElapsed, ytdGrossPrior, ytdFedPrior, periodsPerYear, priorCount) {
  const r = n => Math.round(n * 100) / 100;
  w4 = w4 || {};
  const p = parseInt(periodsPerYear, 10) || 52;
  const extra = parseFloat(w4.extra_withholding) || 0;
  const gross = parseFloat(grossThisPeriod) || 0;
  const elapsed = Math.max(1, periodsElapsed || 1);

  const totalGross = (parseFloat(ytdGrossPrior) || 0) + gross;
  const avg = totalGross / elapsed; // average wage per payroll period YTD

  // Income-tax-only per period on the average (exclude 4c, which is a flat per-check add)
  const w4NoExtra = Object.assign({}, w4, { extra_withholding: 0 });
  const taxPerPeriodOnAvg = _calcW2WithholdingW4(avg, w4NoExtra, p).fed;
  const cumulativeShould  = taxPerPeriodOnAvg * elapsed; // total income tax that should be withheld YTD
  const priorIncomeTax    = Math.max(0, (parseFloat(ytdFedPrior) || 0) - extra * (priorCount || 0));
  const fed = Math.max(0, cumulativeShould - priorIncomeTax) + extra;

  const ss = gross * 0.062, med = gross * 0.0145;
  return { fed: r(fed), ss: r(ss), med: r(med), net: r(gross - fed - ss - med), er_ss: r(ss), er_med: r(med) };
}

// Weekly payroll periods elapsed this calendar year through the given period start (Thu).
function _finWeeksElapsedInYear(periodStartYmd) {
  const [y, m, d] = periodStartYmd.split('-').map(Number);
  const periodStart = new Date(y, m - 1, d);
  const yearStart = _finThursdayOf(new Date(y, 0, 1)); // Thursday of the week containing Jan 1
  return Math.round((periodStart - yearStart) / (7 * 86400000)) + 1;
}

// Single source of truth for an employee's withholding on a given weekly period.
// The pay schedule is weekly (Thu–Wed) → 52 periods/year, regardless of the W4 field.
// Cumulative YTD follows the PAY DATE (W-2 convention: wages count in the year paid),
// falling back to the period start when a check has no pay date. `payDate` is the pay
// date for THIS paycheck (defaults to today in the live panel).
function _finEmpComputeWithholding(emp, gross, periodStart, payDate) {
  const w4 = (emp && emp.w4) || {};
  const ppy = 52;
  if (emp && emp.withholding_method === 'cumulative') {
    const ref = payDate || _finFmtYmd(new Date()); // this check's pay date
    const yr  = ref.slice(0, 4);
    const refOf = p => (p.pay_date || p.period_start || '');           // a recorded check's effective date
    const prior = (_finEmpPaychecks || []).filter(p => refOf(p).startsWith(yr) && refOf(p) < ref);
    const ytdGrossPrior = prior.reduce((s, p) => s + (p.gross || 0), 0);
    const ytdFedPrior   = prior.reduce((s, p) => s + (p.fed || 0), 0);
    const elapsedPeriodStart = (periodStart && periodStart.slice(0, 4) === yr) ? periodStart : (() => {
      const [y, m, d] = ref.split('-').map(Number);
      return _finFmtYmd(_finThursdayOf(new Date(y, m - 1, d)));
    })();
    const elapsed = _finWeeksElapsedInYear(elapsedPeriodStart); // payroll periods elapsed through the Thu period start
    return _calcW2WithholdingCumulative(gross, w4, elapsed, ytdGrossPrior, ytdFedPrior, ppy, prior.length);
  }
  return _calcW2WithholdingW4(gross, w4, ppy);
}

async function _loadAndRenderPayroll() {
  const now = new Date();
  if (!_finPayrollMonth) {
    _finPayrollMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }
  if (!_finEmpPeriodStart) _finEmpPeriodStart = _finFmtYmd(_finThursdayOf(new Date()));
  const el = document.getElementById('payroll-content');
  if (el) el.innerHTML = `<div style="padding:2rem;text-align:center;color:var(--muted)">Loading payroll data…</div>`;
  try {
    // Fetch the full log (all years) and filter client-side, so the owner month-nav and
    // the employee paycheck pay-period can sit in different years without stale YTD/paid state.
    const [configRes, logRes, empRes] = await Promise.all([
      apiGet({ action: 'get_payroll_config',    token: _s.token }),
      apiGet({ action: 'get_payroll_log',       token: _s.token }),
      apiGet({ action: 'get_payroll_employees', token: _s.token }),
    ]);
    _finPayrollData = {
      w2:       configRes.w2       || null,
      partners: configRes.partners || [],
      log:      logRes.rows        || [],
    };
    _finEmpEmployees = (empRes && empRes.employees) || [];
    if (!_finEmpSelected || !_finEmpEmployees.some(e => e.username === _finEmpSelected)) {
      _finEmpSelected = _finEmpEmployees.length ? _finEmpEmployees[0].username : '';
    }
  } catch (e) {
    if (el) el.innerHTML = `<div style="padding:2rem;color:var(--error)">Failed to load payroll data.</div>`;
    return;
  }
  _renderPayrollTab();
  if (_finEmpSelected) { _loadEmpCompletions(); _loadEmpPayCompletions(); _loadEmpPaychecks(); }
}

function _payrollPrevMonth() {
  const [y, m] = _finPayrollMonth.split('-').map(Number);
  const d = new Date(y, m - 2, 1);
  _finPayrollMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  _loadAndRenderPayroll();
}

function _payrollNextMonth() {
  const [y, m] = _finPayrollMonth.split('-').map(Number);
  const d = new Date(y, m, 1);
  _finPayrollMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  _loadAndRenderPayroll();
}

function _renderPayrollTab() {
  const el = document.getElementById('payroll-content');
  if (!el) return;

  const data = _finPayrollData;
  const notConfigured = !data || (!data.w2 && (!data.partners || data.partners.length === 0));

  const [selYear, selMon] = _finPayrollMonth.split('-').map(Number);
  const monthLabel = new Date(selYear, selMon - 1, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });

  const setupBtn = isAdmin()
    ? `<button class="adm-new-btn" style="background:var(--teal)" onclick="_finPayrollSetupModal()">⚙ Setup Payroll</button>`
    : '';

  const empConfigured = _finEmpEmployees.length > 0;

  // Only the all-empty state short-circuits — and it still shows the W2-employee section
  // (with its own setup empty state) so employee payroll works without owner/K-1 config.
  if (notConfigured && !empConfigured) {
    el.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.5rem;margin-bottom:1.5rem">
        <h3 style="margin:0;color:var(--teal)">Payroll</h3>
        ${setupBtn}
      </div>
      <div style="background:var(--card);border:1px solid var(--border);border-radius:12px;padding:2rem;text-align:center;color:var(--muted)">
        <div style="font-size:2rem;margin-bottom:.75rem">💼</div>
        <div style="font-weight:600;margin-bottom:.5rem">Owner payroll not configured</div>
        <div style="font-size:.9rem">Set up your W-2 owner and K-1 partners, or add a W2 employee below.</div>
        ${isAdmin() ? `<button class="adm-new-btn" style="margin-top:1.25rem;background:var(--teal)" onclick="_finPayrollSetupModal()">Setup Owner Payroll</button>` : ''}
      </div>
      <div id="emp-payroll-section" style="margin-top:1rem"></div>`;
    _renderEmpSection();
    return;
  }

  // ── Month nav ────────────────────────────────────────────────────────────────
  const nav = `
    <div style="display:flex;align-items:center;gap:1rem">
      <button class="mvt-btn" onclick="_payrollPrevMonth()">←</button>
      <span style="font-weight:600;font-size:1rem;min-width:130px;text-align:center">${monthLabel}</span>
      <button class="mvt-btn" onclick="_payrollNextMonth()">→</button>
    </div>`;

  // ── Shared profit estimate (used by both W-2 and K-1 sections) ───────────────
  const monthlyRevenue = _finCrmCache
    .filter(c => c.status === 'ACTIVE_CUSTOMER')
    .reduce((s, c) => s + (parseFloat(c.discounted_service_subtotal) || parseFloat(c.total_with_tax) || 0), 0);
  const monthVisits = _finCache.filter(r => {
    const d = new Date(r.timestamp || r.date || '');
    return !isNaN(d) && d.getFullYear() === selYear && (d.getMonth() + 1) === selMon;
  });
  const monthChem  = monthVisits.reduce((s, r) => s + (parseFloat(r.chem_cost)  || 0), 0);
  const monthLabor = monthVisits.reduce((s, r) => s + (parseFloat(r.labor_cost) || 0), 0);
  const estNet     = monthlyRevenue - monthChem - monthLabor; // gross profit — split by % for each owner

  // ── W-2 owner section ────────────────────────────────────────────────────────
  let w2Html = '';
  if (data.w2) {
    const w2Pct    = parseFloat(data.w2.pct) || 0;
    const w2Gross  = estNet > 0 ? estNet * w2Pct / 100 : 0;
    const wh       = _calcW2Withholding(w2Gross);
    const paidEntry = data.log.find(r => r.type === 'w2' && r.period === _finPayrollMonth);

    const ytdEntries  = data.log.filter(r => r.type === 'w2' && r.period.startsWith(String(selYear)));
    const ytdGross    = ytdEntries.reduce((s, r) => s + (r.gross || 0), 0);
    const futuaWageBase = 7000;
    const sutaWageBase  = 9000;
    const prevYtd     = ytdGross - (paidEntry ? (paidEntry.gross || 0) : 0);
    const futaWages   = Math.max(0, Math.min(w2Gross, futuaWageBase - prevYtd));
    const sutaWages   = Math.max(0, Math.min(w2Gross, sutaWageBase  - prevYtd));

    const statusBadge = paidEntry
      ? `<span style="background:#dcfce7;color:#166534;padding:.25rem .75rem;border-radius:99px;font-size:.82rem;font-weight:600">
           Paid ${_finFmtCurrency(paidEntry.net)} net on ${paidEntry.timestamp ? paidEntry.timestamp.split(' ')[0] : '—'}
         </span>`
      : (isAdmin()
          ? `<button class="adm-new-btn" style="background:var(--teal)" onclick="_finPayrollLogModal('w2',${JSON.stringify(data.w2.name).replace(/"/g, '&quot;')},${w2Gross.toFixed(2)},${wh.net.toFixed(2)},'${_finPayrollMonth}')">Log W-2 Payment (net ${_finFmtCurrency(wh.net)})</button>`
          : `<span style="color:var(--muted)">Not yet logged</span>`);

    w2Html = `
      <div style="background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.25rem;margin-bottom:1rem">
        <div style="display:flex;align-items:baseline;gap:.75rem;margin-bottom:1rem">
          <span style="font-weight:700;font-size:1rem;color:var(--teal)">W-2 Owner: ${escHtml(data.w2.name)}</span>
          <span style="background:#dbeafe;color:#1d4ed8;padding:.15rem .55rem;border-radius:99px;font-size:.75rem;font-weight:600">${w2Pct}% ownership → W-2 wages</span>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:.4rem 2rem;font-size:.9rem;margin-bottom:1rem">
          <span style="color:var(--muted)">Gross wages (${w2Pct}% of est. net)</span><span style="font-weight:600">${_finFmtCurrency(w2Gross)}</span>
          <span style="color:var(--muted)">Federal income tax</span><span style="color:#dc2626">−${_finFmtCurrency(wh.fed)}</span>
          <span style="color:var(--muted)">Social Security (6.2%)</span><span style="color:#dc2626">−${_finFmtCurrency(wh.ss)}</span>
          <span style="color:var(--muted)">Medicare (1.45%)</span><span style="color:#dc2626">−${_finFmtCurrency(wh.med)}</span>
          <span style="border-top:1px solid var(--border);padding-top:.4rem;font-weight:600">Net take-home</span>
          <span style="border-top:1px solid var(--border);padding-top:.4rem;font-weight:700;color:var(--teal)">${_finFmtCurrency(wh.net)}</span>
        </div>
        <div style="margin-bottom:1rem">${statusBadge}</div>
        <div style="background:rgba(0,0,0,.03);border-radius:8px;padding:.75rem;font-size:.83rem;color:var(--muted)">
          <strong style="color:var(--text)">Employer taxes also owed (EFTPS, separately):</strong><br>
          SS ${_finFmtCurrency(wh.er_ss)} · Medicare ${_finFmtCurrency(wh.er_med)}
          ${futaWages > 0 ? ` · FUTA ${_finFmtCurrency(futaWages * 0.006)} (${_finFmtCurrency(prevYtd)} of $7,000 YTD)` : ' · FUTA $0 (wage base met)'}
          ${sutaWages > 0 ? ` · SUTA TX ${_finFmtCurrency(sutaWages * 0.027)} (${_finFmtCurrency(prevYtd)} of $9,000 YTD)` : ' · SUTA TX $0 (wage base met)'}
        </div>
        <div style="font-size:.8rem;color:var(--muted);margin-top:.5rem">YTD gross paid: <strong>${_finFmtCurrency(ytdGross)}</strong> · IRS Pub 15-T 2025/2026 (Single, TX)</div>
      </div>`;
  }

  // ── K-1 section ──────────────────────────────────────────────────────────────
  let k1Html = '';
  if (data.partners && data.partners.length > 0) {
    const partnerRows = data.partners.map(p => {
      const suggested = estNet > 0 ? (estNet * p.pct / 100) : 0;
      const paidEntry = data.log.find(r => r.type === 'k1' && r.person === p.name && r.period === _finPayrollMonth);
      const ytdPaid   = data.log.filter(r => r.type === 'k1' && r.person === p.name && r.period.startsWith(String(selYear))).reduce((s, r) => s + (r.gross || 0), 0);
      const actionCell = paidEntry
        ? `<span style="background:#dcfce7;color:#166534;padding:.2rem .6rem;border-radius:99px;font-size:.8rem;font-weight:600">Paid ${_finFmtCurrency(paidEntry.gross)}</span>`
        : (isAdmin() ? `<button class="mvt-btn" style="font-size:.82rem" onclick="_finPayrollLogModal('k1',${JSON.stringify(p.name).replace(/"/g, '&quot;')},${suggested.toFixed(2)},${suggested.toFixed(2)},'${_finPayrollMonth}')">Log Distribution</button>` : '—');
      return `<tr>
        <td style="font-weight:600">${escHtml(p.name)}</td>
        <td style="color:var(--muted)">${p.pct}%</td>
        <td style="font-weight:600;color:var(--teal)">${estNet > 0 ? _finFmtCurrency(suggested) : '—'}</td>
        <td>${actionCell}</td>
        <td style="color:var(--muted);font-size:.85rem">${_finFmtCurrency(ytdPaid)} YTD</td>
      </tr>`;
    }).join('');

    k1Html = `
      <div style="background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.25rem;margin-bottom:1rem">
        <div style="font-weight:700;font-size:1rem;margin-bottom:1rem;color:var(--teal)">K-1 Partner Distributions</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:.35rem 2rem;font-size:.88rem;margin-bottom:1rem">
          <span style="color:var(--muted)">Est. monthly revenue</span><span style="font-weight:600">${_finFmtCurrency(monthlyRevenue)}</span>
          <span style="color:var(--muted)">Est. costs (labor + chemicals)</span><span style="color:#dc2626">−${_finFmtCurrency(monthChem + monthLabor)}</span>
          <span style="border-top:1px solid var(--border);padding-top:.35rem;font-weight:600">Est. net (split pool)</span>
          <span style="border-top:1px solid var(--border);padding-top:.35rem;font-weight:700;color:${estNet > 0 ? 'var(--teal)' : '#dc2626'}">${_finFmtCurrency(estNet)}</span>
        </div>
        <div style="font-size:.78rem;color:var(--muted);margin-bottom:1rem">⚠ Estimate from service data only. K-1 partners pay their own quarterly estimated taxes (Form 1040-ES).</div>
        <table class="adm-table" style="width:100%">
          <thead><tr><th>Partner</th><th>Share</th><th>Suggested</th><th>Action</th><th>YTD Paid</th></tr></thead>
          <tbody>${partnerRows}</tbody>
        </table>
      </div>`;
  }

  // ── IRS deposit tracker ──────────────────────────────────────────────────────
  let trackerHtml = '';
  if (data.w2) {
    const ytdEntries = data.log.filter(r => r.type === 'w2' && r.period.startsWith(String(selYear)));
    const ytdGross = ytdEntries.reduce((s, r) => s + (r.gross || 0), 0);
    const ytdNet   = ytdEntries.reduce((s, r) => s + (r.net   || 0), 0);
    const ytdWithheld = ytdGross - ytdNet;
    const ytdSS   = ytdGross * 0.062 * 2;
    const ytdMed  = ytdGross * 0.0145 * 2;
    const futaBase = Math.min(ytdGross, 7000);
    const sutaBase = Math.min(ytdGross, 9000);
    const ytdFuta = futaBase * 0.006;
    const ytdSuta = sutaBase * 0.027;
    const totalEftps = ytdWithheld + ytdSS + ytdMed;

    // Next Form 941 due date (last day of month following quarter end)
    const quarter941Dates = ['Apr 30', 'Jul 31', 'Oct 31', 'Jan 31'];
    const curQ = Math.floor((selMon - 1) / 3);
    const next941 = quarter941Dates[curQ];

    trackerHtml = `
      <div style="background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.25rem;margin-bottom:1rem">
        <div style="font-weight:700;font-size:1rem;margin-bottom:1rem;color:var(--teal)">IRS Tax Deposit Tracker — YTD ${selYear}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:.35rem 2rem;font-size:.88rem">
          <span style="color:var(--muted)">Federal income tax withheld</span><span style="font-weight:600">${_finFmtCurrency(ytdWithheld)}</span>
          <span style="color:var(--muted)">Total SS (employee + employer)</span><span style="font-weight:600">${_finFmtCurrency(ytdSS)}</span>
          <span style="color:var(--muted)">Total Medicare (employee + employer)</span><span style="font-weight:600">${_finFmtCurrency(ytdMed)}</span>
          <span style="border-top:1px solid var(--border);padding-top:.35rem;font-weight:600">Deposit via EFTPS (Form 941)</span>
          <span style="border-top:1px solid var(--border);padding-top:.35rem;font-weight:700;color:var(--teal)">${_finFmtCurrency(totalEftps)} <span style="font-size:.8rem;color:var(--muted)">due ${next941}</span></span>
          <span style="color:var(--muted);padding-top:.5rem">FUTA owed YTD (Form 940)</span><span style="padding-top:.5rem">${_finFmtCurrency(ytdFuta)} <span style="font-size:.8rem;color:var(--muted)">(${_finFmtCurrency(futaBase)} of $7,000 wage base)</span></span>
          <span style="color:var(--muted)">SUTA TX owed YTD</span><span>${_finFmtCurrency(ytdSuta)} <span style="font-size:.8rem;color:var(--muted)">(${_finFmtCurrency(sutaBase)} of $9,000 wage base)</span></span>
        </div>
        <div style="font-size:.78rem;color:var(--muted);margin-top:.75rem">All amounts based on logged W-2 payments only.</div>
      </div>`;
  }

  // ── Payment history ──────────────────────────────────────────────────────────
  const yearLog = data.log.filter(r => r.period && r.period.startsWith(String(selYear)));
  const histRows = yearLog.map(r => `
    <tr>
      <td style="color:var(--muted);font-size:.85rem">${r.timestamp ? r.timestamp.split(' ')[0] : '—'}</td>
      <td style="font-weight:600">${escHtml(r.person)}</td>
      <td><span style="background:${(r.type==='w2'||r.type==='w2_employee')?'#dbeafe':'#fef9c3'};color:${(r.type==='w2'||r.type==='w2_employee')?'#1d4ed8':'#854d0e'};padding:.15rem .55rem;border-radius:99px;font-size:.78rem;font-weight:600">${r.type==='w2_employee'?'W-2 EMP':r.type.toUpperCase()}</span></td>
      <td style="text-align:right;font-weight:600">${_finFmtCurrency(r.gross)}</td>
      <td style="text-align:right;color:var(--muted)">${r.net && r.net !== r.gross ? _finFmtCurrency(r.net) : '—'}</td>
      <td style="color:var(--muted);font-size:.85rem">${r.period}</td>
      <td style="color:var(--muted);font-size:.82rem">${escHtml(r.note || '')}</td>
    </tr>`).join('');

  // YTD totals per person
  const allPersons = [...new Set(data.log.map(r => r.person))];
  const ytdTotals = allPersons.map(p => {
    const t = data.log.filter(r => r.person === p && r.period.startsWith(String(selYear)));
    const gross = t.reduce((s, r) => s + (r.gross || 0), 0);
    return `${escHtml(p)}: <strong>${_finFmtCurrency(gross)}</strong>`;
  }).join(' &nbsp;·&nbsp; ');

  const histHtml = `
    <div style="background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.25rem;margin-bottom:1rem">
      <div style="font-weight:700;font-size:1rem;margin-bottom:1rem;color:var(--teal)">${selYear} Payment History</div>
      ${yearLog.length === 0 ? `<div style="color:var(--muted);text-align:center;padding:1rem">No payments logged for ${selYear} yet.</div>` : `
      <div style="overflow-x:auto">
        <table class="adm-table" style="width:100%">
          <thead><tr><th>Date</th><th>Person</th><th>Type</th><th style="text-align:right">Gross</th><th style="text-align:right">Net</th><th>Period</th><th>Note</th></tr></thead>
          <tbody>${histRows}</tbody>
        </table>
      </div>`}
      ${allPersons.length > 0 ? `<div style="font-size:.85rem;margin-top:.75rem;color:var(--muted)">YTD ${selYear}: ${ytdTotals}</div>` : ''}
    </div>`;

  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.75rem;margin-bottom:1.25rem">
      <div style="display:flex;align-items:center;gap:1rem">
        <h3 style="margin:0;color:var(--teal)">Payroll</h3>
        ${nav}
      </div>
      ${isAdmin() ? `<button class="mvt-btn" onclick="_finPayrollSetupModal()">⚙ Edit Setup</button>` : ''}
    </div>
    ${w2Html}
    ${k1Html}
    ${trackerHtml}
    ${histHtml}
    <div id="emp-payroll-section" style="margin-top:1rem"></div>`;
  _renderEmpSection();
}

// ── Generic payroll modal helper ──────────────────────────────────────────────
function _prlOpenModal(title, bodyHtml) {
  _prlCloseModal();
  const el = document.createElement('div');
  el.id = 'prl-modal-backdrop';
  el.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:9000;display:flex;align-items:center;justify-content:center;padding:1rem';
  el.innerHTML = `
    <div onclick="event.stopPropagation()" style="background:var(--card);border-radius:14px;padding:1.5rem;width:100%;max-width:480px;max-height:90vh;overflow-y:auto;box-shadow:0 20px 60px rgba(0,0,0,.35)">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1.25rem">
        <div style="font-weight:700;font-size:1.05rem">${title}</div>
        <button onclick="_prlCloseModal()" style="background:none;border:none;font-size:1.4rem;cursor:pointer;color:var(--muted);line-height:1">✕</button>
      </div>
      <div id="prl-modal-body">${bodyHtml}</div>
    </div>`;
  el.addEventListener('click', _prlCloseModal);
  document.body.appendChild(el);
}

function _prlCloseModal() {
  const el = document.getElementById('prl-modal-backdrop');
  if (el) el.remove();
}

function _prlUpdatePctTotal() {
  const w2  = parseFloat(document.getElementById('prl-w2-pct')?.value)  || 0;
  const p1  = parseFloat(document.getElementById('prl-p1-pct')?.value)  || 0;
  const p2  = parseFloat(document.getElementById('prl-p2-pct')?.value)  || 0;
  const tot = w2 + p1 + p2;
  const el  = document.getElementById('prl-pct-total');
  if (el) {
    el.textContent = `Total: ${tot.toFixed(2)}%`;
    el.style.color = Math.abs(tot - 100) < 0.01 ? '#166534' : (tot > 100 ? 'var(--error)' : 'var(--muted)');
  }
}

// ── Log payment modal ─────────────────────────────────────────────────────────
function _finPayrollLogModal(type, person, grossAmount, netAmount, period, w4) {
  const isW2 = type === 'w2' || type === 'w2_employee';
  const gross = parseFloat(grossAmount) || 0;
  const net   = parseFloat(netAmount)   || gross;
  _prlActiveW4 = (type === 'w2_employee' && w4) ? w4 : null;

  let withholding = '';
  if (isW2) {
    const wh = _prlActiveW4 ? _calcW2WithholdingW4(gross, _prlActiveW4, _prlActiveW4.pay_periods_per_year) : _calcW2Withholding(gross);
    withholding = `
      <div style="background:rgba(0,0,0,.04);border-radius:8px;padding:.75rem;font-size:.83rem;margin-bottom:1rem">
        <div id="prl-wh-breakdown" style="display:grid;grid-template-columns:1fr 1fr;gap:.3rem .75rem">
          <span style="color:var(--muted)">Federal income tax</span><span>−${_finFmtCurrency(wh.fed)}</span>
          <span style="color:var(--muted)">Social Security</span><span>−${_finFmtCurrency(wh.ss)}</span>
          <span style="color:var(--muted)">Medicare</span><span>−${_finFmtCurrency(wh.med)}</span>
          <span style="font-weight:600">Net take-home</span><span style="font-weight:700">${_finFmtCurrency(wh.net)}</span>
        </div>
      </div>`;
  }

  _prlOpenModal(`Log ${isW2 ? 'W-2 Payment' : 'K-1 Distribution'} — ${escHtml(person)}`, `
    <input id="prl-type"   type="hidden" value="${escHtml(type)}">
    <input id="prl-person" type="hidden" value="${escHtml(person)}">
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:.5rem;font-size:.9rem;margin-bottom:.75rem">
      <div><label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Person</label><div style="padding:.45rem .75rem;background:rgba(0,0,0,.04);border-radius:8px;font-weight:600">${escHtml(person)}</div></div>
      <div><label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Type</label><div style="padding:.45rem .75rem;background:rgba(0,0,0,.04);border-radius:8px;font-weight:600">${escHtml(type).toUpperCase()}</div></div>
    </div>
    <div style="margin-bottom:.75rem">
      <label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Period</label>
      <input id="prl-period" class="si" type="month" value="${escHtml(period)}" style="width:100%">
    </div>
    <div style="margin-bottom:.75rem">
      <label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Gross amount ($)</label>
      <input id="prl-gross" class="si" type="number" min="0" step="0.01" value="${gross.toFixed(2)}" style="width:100%" oninput="_finPayrollModalSync()">
    </div>
    ${withholding}
    ${isW2 ? `<div style="margin-bottom:.75rem">
      <label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Net amount paid to employee ($)</label>
      <input id="prl-net" class="si" type="number" min="0" step="0.01" value="${net.toFixed(2)}" style="width:100%">
    </div>` : `<input id="prl-net" type="hidden" value="${gross.toFixed(2)}">`}
    <div style="margin-bottom:1.25rem">
      <label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Note (optional)</label>
      <input id="prl-note" class="si" type="text" placeholder="e.g. Zelle, bank transfer, check #…" style="width:100%">
    </div>
    <div style="display:flex;gap:.5rem;justify-content:flex-end">
      <button class="mvt-btn" onclick="_prlCloseModal()">Cancel</button>
      <button class="adm-new-btn" style="background:var(--teal)" onclick="_finPayrollSave()">Save Payment</button>
    </div>`);
}

function _finPayrollModalSync() {
  const type = document.getElementById('prl-type')?.value;
  const grossIn = document.getElementById('prl-gross');
  const netIn = document.getElementById('prl-net');
  const whCont = document.getElementById('prl-wh-breakdown');
  
  const gross = parseFloat(grossIn?.value) || 0;

  if (type === 'w2' || type === 'w2_employee') {
    const wh = (type === 'w2_employee' && _prlActiveW4)
      ? _calcW2WithholdingW4(gross, _prlActiveW4, _prlActiveW4.pay_periods_per_year)
      : _calcW2Withholding(gross);
    if (netIn) netIn.value = wh.net.toFixed(2);
    if (whCont) {
      whCont.innerHTML = `
        <span style="color:var(--muted)">Federal income tax</span><span>−${_finFmtCurrency(wh.fed)}</span>
        <span style="color:var(--muted)">Social Security</span><span>−${_finFmtCurrency(wh.ss)}</span>
        <span style="color:var(--muted)">Medicare</span><span>−${_finFmtCurrency(wh.med)}</span>
        <span style="font-weight:600">Net take-home</span><span style="font-weight:700">${_finFmtCurrency(wh.net)}</span>
      `;
    }
  } else {
    // K-1: Gross = Net
    if (netIn) netIn.value = gross.toFixed(2);
  }
}

async function _finPayrollSave() {
  const type   = document.getElementById('prl-type')?.value   || '';
  const person = document.getElementById('prl-person')?.value || '';
  const period = document.getElementById('prl-period')?.value || _finPayrollMonth;
  const gross  = parseFloat(document.getElementById('prl-gross')?.value)  || 0;
  const net    = parseFloat(document.getElementById('prl-net')?.value)    || gross;
  const note   = document.getElementById('prl-note')?.value?.trim()       || '';

  if (!gross) { alert('Amount is required.'); return; }

  const btn = document.querySelector('#prl-modal-backdrop .adm-new-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }

  try {
    const res = await api({ action: 'log_payroll_payment', token: _s.token, type, person, period, gross_amount: gross, net_amount: net, note });
    if (!res.ok) throw new Error(res.error || 'Failed to save');
    _prlCloseModal();
    const logRes = await apiGet({ action: 'get_payroll_log', token: _s.token });
    if (_finPayrollData) _finPayrollData.log = logRes.rows || [];
    if (type !== 'w2_employee') _finPayrollMonth = period; // owner nav jumps to saved month; employee paychecks don't move it
    _renderPayrollTab();
  } catch (e) {
    alert('Error: ' + e.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Save Payment'; }
  }
}

// ── Partner setup modal ───────────────────────────────────────────────────────
function _finPayrollSetupModal() {
  const existing = _finPayrollData || { w2: null, partners: [] };
  const w2 = existing.w2 || {};
  const p1 = existing.partners[0] || {};
  const p2 = existing.partners[1] || {};

  _prlOpenModal('Payroll Setup', `
    <div style="font-size:.82rem;color:var(--muted);margin-bottom:1rem">All three ownership percentages must sum to 100. The W-2 owner receives their share as payroll wages (with withholding); K-1 partners receive distributions.</div>
    <div style="font-weight:600;margin-bottom:.5rem;font-size:.9rem">W-2 Owner (F-1 OPT)</div>
    <div style="display:grid;grid-template-columns:2fr 1fr;gap:.5rem;margin-bottom:1rem">
      <div><label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Name</label><input id="prl-w2-name" class="si" type="text" value="${escHtml(w2.name || '')}" style="width:100%"></div>
      <div><label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Ownership %</label><input id="prl-w2-pct" class="si" type="number" min="0" max="100" step="0.01" value="${w2.pct || ''}" oninput="_prlUpdatePctTotal()" style="width:100%"></div>
    </div>
    <div style="font-weight:600;margin-bottom:.5rem;font-size:.9rem">K-1 Partners</div>
    <div style="display:grid;grid-template-columns:2fr 1fr;gap:.5rem;margin-bottom:.5rem">
      <div><label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Partner 1 Name</label><input id="prl-p1-name" class="si" type="text" value="${escHtml(p1.name || '')}" style="width:100%"></div>
      <div><label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Ownership %</label><input id="prl-p1-pct" class="si" type="number" min="0" max="100" step="0.01" value="${p1.pct || ''}" oninput="_prlUpdatePctTotal()" style="width:100%"></div>
    </div>
    <div style="display:grid;grid-template-columns:2fr 1fr;gap:.5rem;margin-bottom:.75rem">
      <div><label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Partner 2 Name</label><input id="prl-p2-name" class="si" type="text" value="${escHtml(p2.name || '')}" style="width:100%"></div>
      <div><label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Ownership %</label><input id="prl-p2-pct" class="si" type="number" min="0" max="100" step="0.01" value="${p2.pct || ''}" oninput="_prlUpdatePctTotal()" style="width:100%"></div>
    </div>
    <div id="prl-pct-total" style="font-size:.82rem;text-align:right;color:var(--muted);margin-bottom:.5rem">Total: ${((w2.pct||0)+(p1.pct||0)+(p2.pct||0)).toFixed(2)}%</div>
    <div id="prl-setup-err" style="color:var(--error);font-size:.85rem;display:none;margin-bottom:.5rem"></div>
    <div style="display:flex;gap:.5rem;justify-content:flex-end">
      <button class="mvt-btn" onclick="_prlCloseModal()">Cancel</button>
      <button class="adm-new-btn" style="background:var(--teal)" onclick="_finPayrollSetupSave()">Save Setup</button>
    </div>`);
}

async function _finPayrollSetupSave() {
  const w2Name   = document.getElementById('prl-w2-name')?.value?.trim();
  const w2Pct    = parseFloat(document.getElementById('prl-w2-pct')?.value);
  const p1Name   = document.getElementById('prl-p1-name')?.value?.trim();
  const p1Pct    = parseFloat(document.getElementById('prl-p1-pct')?.value);
  const p2Name   = document.getElementById('prl-p2-name')?.value?.trim();
  const p2Pct    = parseFloat(document.getElementById('prl-p2-pct')?.value);
  const errEl    = document.getElementById('prl-setup-err');

  const showErr = msg => { if (errEl) { errEl.textContent = msg; errEl.style.display = 'block'; } };

  if (!w2Name || isNaN(w2Pct)) { showErr('W-2 owner name and ownership % are required.'); return; }
  if (!p1Name || isNaN(p1Pct) || !p2Name || isNaN(p2Pct)) { showErr('Both partner names and percentages are required.'); return; }
  const totalPct = w2Pct + p1Pct + p2Pct;
  if (Math.abs(totalPct - 100) > 0.01) { showErr(`All percentages must sum to 100 (currently ${totalPct.toFixed(2)}%).`); return; }

  const config = {
    w2: { name: w2Name, pct: w2Pct, filing_status: 'single' },
    partners: [
      { name: p1Name, pct: p1Pct },
      { name: p2Name, pct: p2Pct },
    ],
  };

  const btn = document.querySelector('#prl-modal-backdrop .adm-new-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }

  try {
    const res = await api({ action: 'save_payroll_config', token: _s.token, config });
    if (!res.ok) throw new Error(res.error || 'Failed to save');
    _prlCloseModal();
    if (_finPayrollData) { _finPayrollData.w2 = config.w2; _finPayrollData.partners = config.partners; }
    else _finPayrollData = { w2: config.w2, partners: config.partners, log: [] };
    _renderPayrollTab();
  } catch (e) {
    showErr('Error: ' + e.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Save Setup'; }
  }
}

// ── W2 employee section: helpers, load, render, handlers ──────────────────────

function _finEmpSelectedObj() {
  return _finEmpEmployees.find(e => e.username === _finEmpSelected) || null;
}

function _finParsePayrollNumber(value) {
  const m = String(value ?? '').replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  return m ? (parseFloat(m[0]) || 0) : 0;
}

function _finW4HasValues(w4) {
  if (!w4) return false;
  return ['filing_status', 'multiple_jobs', 'dependents_amt', 'other_income', 'deductions', 'extra_withholding', 'pay_periods_per_year']
    .some(k => w4[k] !== undefined && w4[k] !== null && String(w4[k]) !== '');
}

async function _finFetchOnboardingW4(username) {
  if (!username) return null;
  try {
    const res = await apiGet({ action: 'get_payroll_onboarding_w4', token: _s.token, username });
    return res && res.ok ? (res.w4 || null) : null;
  } catch (e) {
    return null;
  }
}

function _finEmpConfiguredObj(username) {
  return _finEmpEmployees.find(e => e.username === username) || null;
}

function _finFmtYmd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Weekly pay period = Thursday → Wednesday. Returns the Thursday on/before a date.
function _finThursdayOf(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const off = (x.getDay() - 4 + 7) % 7; // 4 = Thursday
  x.setDate(x.getDate() - off);
  return x;
}
function _finPeriodEnd(startYmd) { // Wednesday = start + 6 days
  const [y, m, d] = startYmd.split('-').map(Number);
  return _finFmtYmd(new Date(y, m - 1, d + 6));
}
function _finPeriodLabel(startYmd) {
  const [y, m, d] = startYmd.split('-').map(Number);
  const s = new Date(y, m - 1, d), e = new Date(y, m - 1, d + 6);
  const f = dt => dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `${f(s)} – ${f(e)}, ${e.getFullYear()}`;
}

async function _loadEmpCompletions() {
  if (!_finEmpSelected) { _finEmpCompletions = []; _finEmpApprovals = {}; _renderEmpSection(); return; }
  _finEmpLoading = true;
  _renderEmpSection();
  const range = _finGetDateRangeBy(_finEmpPeriod, _finEmpCustomFrom, _finEmpCustomTo);
  const start = range ? _finFmtYmd(range.start) : '';
  const end   = range ? _finFmtYmd(range.end)   : '';
  try {
    const [compRes, apprRes] = await Promise.all([
      apiGet({ action: 'get_employee_completions', token: _s.token, username: _finEmpSelected, start, end }),
      apiGet({ action: 'get_payroll_approvals',    token: _s.token, username: _finEmpSelected }),
    ]);
    _finEmpCompletions = (compRes && compRes.rows) || [];
    _finEmpApprovals   = (apprRes && apprRes.approved) || {};
    _finEmpRates       = (apprRes && apprRes.rates) || {};
  } catch (e) {
    _finEmpCompletions = [];
  }
  _finEmpLoading = false;
  _renderEmpSection();
}

// Loads completions for the weekly (Thu–Wed) pay period, independent of the review range,
// so paycheck gross is correct even when the review range is narrower/elsewhere.
async function _loadEmpPayCompletions() {
  if (!_finEmpSelected || !_finEmpPeriodStart) { _finEmpPayCompletions = []; _renderEmpSection(); return; }
  _finEmpPayLoading = true;
  _renderEmpSection();
  const start = _finEmpPeriodStart;
  const end   = _finPeriodEnd(start);
  try {
    const res = await apiGet({ action: 'get_employee_completions', token: _s.token, username: _finEmpSelected, start, end });
    _finEmpPayCompletions = (res && res.rows) || [];
  } catch (e) {
    _finEmpPayCompletions = [];
  }
  _finEmpPayLoading = false;
  _renderEmpSection();
}

async function _loadEmpPaychecks() {
  if (!_finEmpSelected) { _finEmpPaychecks = []; _renderEmpSection(); return; }
  try {
    const res = await apiGet({ action: 'get_employee_paychecks', token: _s.token, username: _finEmpSelected });
    _finEmpPaychecks = (res && res.paychecks) || [];
  } catch (e) {
    _finEmpPaychecks = [];
  }
  _renderEmpSection();
}

// Pay for one submission: its one-off override if set, else the employee's standard rate.
function _finEmpRateFor(uid, defaultRate) {
  const o = _finEmpRates[uid];
  return (o && parseFloat(o.rate) > 0) ? parseFloat(o.rate) : defaultRate;
}

// Sum of per-submission pay across rows — the override-aware replacement for count × rate.
function _finEmpPayForRows(rows, defaultRate) {
  return rows.reduce((s, r) => s + _finEmpRateFor(r.payroll_uid, defaultRate), 0);
}

function _renderEmpSection() {
  const el = document.getElementById('emp-payroll-section');
  if (!el) return;

  const adminBtns = isAdmin()
    ? `<button class="mvt-btn" onclick="_finEmpSetupModal()">⚙ Employee W4</button>
       <button class="mvt-btn" onclick="_finQboSetupModal()">📘 QuickBooks</button>`
    : '';

  // No employees configured yet.
  if (!_finEmpEmployees.length) {
    el.innerHTML = `
      <div style="background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.5rem">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.5rem;margin-bottom:1rem">
          <div style="font-weight:700;font-size:1rem;color:var(--teal)">W2 Employee Payroll</div>
          ${adminBtns}
        </div>
        <div style="text-align:center;color:var(--muted);padding:1rem">
          <div style="font-size:1.6rem;margin-bottom:.5rem">🧑‍🔧</div>
          <div style="font-weight:600;margin-bottom:.35rem">No W2 employee set up</div>
          <div style="font-size:.88rem">Add an employee and their W-4 to track per-pool pay and withholding.</div>
          ${isAdmin() ? `<button class="adm-new-btn" style="margin-top:1rem;background:var(--teal)" onclick="_finEmpSetupModal()">Add W2 Employee</button>` : ''}
        </div>
      </div>`;
    return;
  }

  const emp  = _finEmpSelectedObj();
  const rate = emp ? (parseFloat(emp.pay_rate) || 0) : 0;
  const w4   = (emp && emp.w4) || {};

  const empOptions = _finEmpEmployees.map(e =>
    `<option value="${escHtml(e.username)}" ${e.username === _finEmpSelected ? 'selected' : ''}>${escHtml(e.name)}</option>`
  ).join('');

  const periodOptions = FIN_PERIODS.map(p =>
    `<option value="${p.key}" ${p.key === _finEmpPeriod ? 'selected' : ''}>${p.label}</option>`
  ).join('');
  const customInputs = _finEmpPeriod === 'custom'
    ? `<input type="date" class="si" value="${_finEmpCustomFrom}" onchange="_finEmpSetCustom('from', this.value)" style="max-width:150px">
       <input type="date" class="si" value="${_finEmpCustomTo}" onchange="_finEmpSetCustom('to', this.value)" style="max-width:150px">`
    : '';

  // Review-range aggregates
  const rows = _finEmpCompletions;
  const totalVisits   = rows.length;
  const distinctPools = new Set(rows.map(r => r.pool_id)).size;
  const approvedRows  = rows.filter(r => _finEmpApprovals[r.payroll_uid]);
  const approvedCount = approvedRows.length;
  const pendingCount  = totalVisits - approvedCount;

  const tableRows = rows.map(r => {
    const uid = r.payroll_uid || '';
    const approved = !!_finEmpApprovals[uid];
    const manualTag = r.manual ? ` <span style="background:#fef3c7;color:#92400e;padding:.05rem .35rem;border-radius:99px;font-size:.68rem;font-weight:600">manual</span>` : '';
    const ov = _finEmpRates[uid];
    const rowRate = _finEmpRateFor(uid, rate);
    // An overridden rate is called out so a one-off never hides inside a column of identical numbers.
    const rateCell = ov
      ? `<span style="font-weight:700;color:var(--teal)" title="${escHtml(ov.note || 'One-off rate')} · standard ${_finFmtCurrency(rate)}">${_finFmtCurrency(rowRate)}</span>
         <span style="background:#e0f2f1;color:#0d4d44;padding:.05rem .35rem;border-radius:99px;font-size:.68rem;font-weight:600">1×</span>`
      : `<span style="color:var(--muted)">${_finFmtCurrency(rowRate)}</span>`;
    const rateBtn = (isAdmin() && uid)
      ? ` <button class="mvt-btn" style="font-size:.7rem;padding:.05rem .4rem" onclick="event.stopPropagation();_finEmpRateModal('${uid}')">edit</button>`
      : '';
    return `<tr style="cursor:pointer" onclick="_finEmpShowDetail('${uid}')">
      <td onclick="event.stopPropagation()" style="text-align:center">
        <input type="checkbox" ${approved ? 'checked' : ''} ${uid ? '' : 'disabled'} onchange="_finEmpToggleApproval('${uid}', this)">
      </td>
      <td style="color:var(--muted);font-size:.85rem">${escHtml(r.date || '—')}</td>
      <td style="font-weight:600">${escHtml(r.pool_id || '—')}${manualTag}</td>
      <td>${escHtml(r.client_name || '')}</td>
      <td onclick="event.stopPropagation()" style="text-align:right;white-space:nowrap">${rateCell}${rateBtn}</td>
    </tr>`;
  }).join('');

  const tableHtml = _finEmpLoading
    ? `<div style="padding:1.5rem;text-align:center"><div class="spinner"></div></div>`
    : (totalVisits === 0
        ? `<div style="padding:1.25rem;text-align:center;color:var(--muted)">No pools serviced in this range.</div>`
        : `<div style="overflow-x:auto">
            <table class="adm-table" style="width:100%">
              <thead><tr><th style="width:2.5rem">✓</th><th>Date</th><th>Pool</th><th>Client</th><th style="text-align:right">Pay</th></tr></thead>
              <tbody>${tableRows}</tbody>
            </table>
          </div>`);

  // ── Paycheck panel (weekly Thu–Wed pay period, independent of the review range) ──
  const periodStart = _finEmpPeriodStart;
  const periodEnd   = _finPeriodEnd(periodStart);
  const periodYear  = periodStart.slice(0, 4);
  // The already-recorded check for this period seeds the editable fields, so navigating
  // back to a recorded period shows what was actually paid rather than fresh defaults.
  const recordedThisPeriod = _finEmpPaychecks.find(p => p.period_start === periodStart);

  const payApproved = _finEmpPayCompletions.filter(r => _finEmpApprovals[r.payroll_uid]);
  const payVisits = payApproved.length;
  // Bonus is supplemental wages: it joins gross, so withholding, employer taxes,
  // YTD and the QBO journal all pick it up without special-casing.
  const poolPay = _finEmpPayForRows(payApproved, rate);
  const bonus = _finEmpBonus === null
    ? (recordedThisPeriod ? (recordedThisPeriod.bonus || 0) : 0)
    : (parseFloat(_finEmpBonus) || 0);
  const bonusNote = _finEmpBonusNote === null
    ? (recordedThisPeriod ? (recordedThisPeriod.bonus_note || '') : '')
    : _finEmpBonusNote;
  const gross = poolPay + bonus;
  // Any one-off override makes "N × rate" a lie, so show the plain sum instead.
  const mixedRates = payApproved.some(r => _finEmpRates[r.payroll_uid]);
  const todayYmd     = _finFmtYmd(new Date());
  const payDateVal   = _finEmpPayDate      || (recordedThisPeriod && recordedThisPeriod.pay_date)      || todayYmd; // drives cumulative tax year — kept in sync with the input
  const verifiedVal  = _finEmpVerifiedDate || (recordedThisPeriod && recordedThisPeriod.verified_date) || todayYmd;
  // Compute with the entered pay date so the displayed federal/net match what Record Paycheck saves.
  const wh = _finEmpComputeWithholding(emp, gross, periodStart, payDateVal);
  const methodLabel = (emp && emp.withholding_method === 'cumulative') ? 'Cumulative YTD' : 'Standard per-paycheck';

  // YTD comes from recorded paychecks (Employee_Paychecks).
  const ytdChecks = _finEmpPaychecks.filter(p => (p.period_start || '').startsWith(periodYear));
  const ytdGross = ytdChecks.reduce((s, p) => s + (p.gross || 0), 0);
  // Employer taxes (employer FICA + FUTA/SUTA). FUTA/SUTA wage bases follow the
  // PAY-DATE year so they agree with federal withholding (wages count when paid).
  // Same helper is used by _finEmpRecordPaycheck, so shown and saved values match.
  const et = _finEmpComputeEmployerTaxes(gross, periodStart, payDateVal);

  const atAnchorFloor = emp && emp.pay_anchor && periodStart <= emp.pay_anchor;

  // Field drift is local and undoable; approval/rate drift is already saved to the sheet
  // and can only be undone by re-checking the pool — so only the former offers a reset.
  const fieldDrift = !!recordedThisPeriod && (
       Math.abs((recordedThisPeriod.bonus || 0) - bonus) > 0.005
    || (recordedThisPeriod.bonus_note || '') !== bonusNote
    || (recordedThisPeriod.pay_date || '') !== payDateVal
    || (recordedThisPeriod.verified_date || '') !== verifiedVal
  );
  // Does the live calculation still match the recorded check? Un-approving a pool, editing
  // a rate, or changing the bonus/dates makes it drift — that's what enables Update.
  const drift = !!recordedThisPeriod && (
       fieldDrift
    || (recordedThisPeriod.pool_count || 0) !== payVisits
    || Math.abs((recordedThisPeriod.gross || 0) - gross) > 0.005
  );

  const editFields = `
    <div><label style="display:block;font-size:.78rem;color:var(--muted);margin-bottom:.2rem">Date verified</label>
      <input id="emp-verified-date" type="date" class="si" value="${verifiedVal}" onchange="_finEmpSetVerifiedDate(this.value)" style="max-width:160px"></div>
    <div><label style="display:block;font-size:.78rem;color:var(--muted);margin-bottom:.2rem">Pay date</label>
      <input id="emp-pay-date" type="date" class="si" value="${payDateVal}" onchange="_finEmpSetPayDate(this.value)" style="max-width:160px"></div>
    <div><label style="display:block;font-size:.78rem;color:var(--muted);margin-bottom:.2rem">Bonus ($)</label>
      <input id="emp-bonus" type="number" min="0" step="0.01" class="si" value="${bonus ? bonus.toFixed(2) : ''}" placeholder="0.00" onchange="_finEmpSetBonus(this.value)" style="max-width:110px"></div>
    <div><label style="display:block;font-size:.78rem;color:var(--muted);margin-bottom:.2rem">Bonus reason</label>
      <input id="emp-bonus-note" type="text" class="si" value="${escHtml(bonusNote)}" placeholder="e.g. rained-out day" onchange="_finEmpSetBonusNote(this.value)" style="max-width:200px"></div>`;

  let recordControls;
  if (recordedThisPeriod) {
    const rec = recordedThisPeriod;
    recordControls = `
      <div style="background:${drift ? '#fef3c7' : '#dcfce7'};color:${drift ? '#92400e' : '#166534'};padding:.5rem .75rem;border-radius:8px;font-size:.85rem;font-weight:600">
        Recorded ${_finFmtCurrency(rec.net)} net · ${rec.pool_count} pool${rec.pool_count === 1 ? '' : 's'}${rec.pay_date ? ` · paid ${rec.pay_date}` : ''} ·
        <a href="#" onclick="_finEmpShowPaycheck('${rec.paycheck_id}');return false" style="color:inherit;text-decoration:underline">view</a>
      </div>
      ${drift ? `
        <div style="background:rgba(0,0,0,.03);border:1px solid #fcd34d;border-radius:8px;padding:.75rem;margin-top:.5rem">
          <div style="font-weight:600;font-size:.85rem;margin-bottom:.4rem">Unsaved changes to this paycheck</div>
          <div style="font-size:.82rem;color:var(--muted);margin-bottom:.6rem">
            Recorded: ${rec.pool_count} pool${rec.pool_count === 1 ? '' : 's'} · gross ${_finFmtCurrency(rec.gross)} · net ${_finFmtCurrency(rec.net)}<br>
            Now: ${payVisits} pool${payVisits === 1 ? '' : 's'} · gross ${_finFmtCurrency(gross)} · net ${_finFmtCurrency(wh.net)}
          </div>
          ${isAdmin() ? `
            <div style="display:flex;gap:.75rem;flex-wrap:wrap;align-items:end">
              ${editFields}
              <button class="adm-new-btn" style="background:#b45309${gross > 0 ? '' : ';opacity:.5'}" ${gross > 0 ? '' : 'disabled'} onclick="_finEmpUpdatePaycheck('${rec.paycheck_id}')">Update Paycheck</button>
              ${fieldDrift ? `<button class="mvt-btn" title="Restore the bonus and dates from the recorded paycheck. Re-check a pool to undo an approval change." onclick="_finEmpDiscardEdits()">Reset fields</button>` : ''}
            </div>
            ${gross > 0 ? '' : `<div style="font-size:.8rem;color:var(--error);margin-top:.5rem">Gross is $0 — a paycheck can't be updated to nothing. Delete it instead.</div>`}`
          : ''}
        </div>`
        : `${isAdmin() ? `<div style="display:flex;gap:.75rem;flex-wrap:wrap;align-items:end;margin-top:.6rem">${editFields}</div>` : ''}`}
      <div style="margin-top:.5rem">${_finQboStatusHtml(rec)}</div>`;
  } else {
    recordControls = isAdmin()
      ? `<div style="display:flex;gap:.75rem;flex-wrap:wrap;align-items:end;margin-bottom:.5rem">
           ${editFields}
           <button class="adm-new-btn" style="background:var(--teal)${gross > 0 ? '' : ';opacity:.5'}" ${gross > 0 ? '' : 'disabled'} onclick="_finEmpRecordPaycheck()">Record Paycheck</button>
         </div>`
      : '';
  }

  el.innerHTML = `
    <div style="background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.5rem;margin-bottom:1rem">
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.5rem;margin-bottom:1rem">
        <div style="display:flex;align-items:center;gap:.75rem;flex-wrap:wrap">
          <span style="font-weight:700;font-size:1rem;color:var(--teal)">W2 Employee Payroll</span>
          <select class="si" onchange="_finEmpChangeSelected(this.value)" style="max-width:200px">${empOptions}</select>
        </div>
        ${adminBtns}
      </div>

      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.5rem;margin-bottom:.4rem">
        <span style="font-weight:600;font-size:.85rem;color:var(--muted)">Review pools serviced</span>
        ${isAdmin() ? `<button class="mvt-btn" style="font-size:.8rem" onclick="_finEmpAddPoolModal()">+ Add pool manually</button>` : ''}
      </div>
      <div style="display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin-bottom:1rem">
        <select class="si" onchange="_finEmpChangeReviewPeriod(this.value)" style="max-width:170px">${periodOptions}</select>
        ${customInputs}
      </div>

      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:.5rem;margin-bottom:1rem">
        <div style="background:rgba(0,0,0,.03);border-radius:8px;padding:.6rem;text-align:center"><div style="font-size:1.3rem;font-weight:700;color:var(--teal)">${distinctPools}</div><div style="font-size:.78rem;color:var(--muted)">Pools</div></div>
        <div style="background:rgba(0,0,0,.03);border-radius:8px;padding:.6rem;text-align:center"><div style="font-size:1.3rem;font-weight:700">${totalVisits}</div><div style="font-size:.78rem;color:var(--muted)">Visits</div></div>
        <div style="background:rgba(0,0,0,.03);border-radius:8px;padding:.6rem;text-align:center"><div style="font-size:1.3rem;font-weight:700;color:#166534">${approvedCount}</div><div style="font-size:.78rem;color:var(--muted)">Approved</div></div>
        <div style="background:rgba(0,0,0,.03);border-radius:8px;padding:.6rem;text-align:center"><div style="font-size:1.3rem;font-weight:700;color:#b45309">${pendingCount}</div><div style="font-size:.78rem;color:var(--muted)">Pending</div></div>
      </div>

      ${tableHtml}
    </div>

    <div style="background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.5rem;margin-bottom:1rem">
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.5rem;margin-bottom:1rem">
        <span style="font-weight:700;font-size:1rem;color:var(--teal)">Paycheck</span>
        <div style="display:flex;align-items:center;gap:.5rem">
          <button class="mvt-btn" ${atAnchorFloor ? 'disabled style="opacity:.4"' : ''} onclick="_finEmpShiftPeriod(-1)">←</button>
          <span style="font-weight:600;font-size:.9rem;min-width:155px;text-align:center">${_finPeriodLabel(periodStart)}</span>
          <button class="mvt-btn" onclick="_finEmpShiftPeriod(1)">→</button>
        </div>
      </div>
      <div style="font-size:.78rem;color:var(--muted);margin-bottom:.75rem">Pay period: Thu ${periodStart} → Wed ${periodEnd}${_finEmpPayLoading ? ' · loading…' : ''}</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:.4rem 2rem;font-size:.9rem;margin-bottom:1rem">
        <span style="color:var(--muted)">Approved pools this period</span><span style="font-weight:600">${mixedRates ? `${payVisits} pools = ${_finFmtCurrency(poolPay)} <span style="font-size:.78rem;color:var(--muted)">(incl. adjusted rates)</span>` : `${payVisits} × ${_finFmtCurrency(rate)} = ${_finFmtCurrency(poolPay)}`}</span>
        ${bonus ? `<span style="color:var(--muted)">Bonus${bonusNote ? ` <span style="font-size:.8rem">(${escHtml(bonusNote)})</span>` : ''}</span><span style="font-weight:600">+${_finFmtCurrency(bonus)}</span>` : ''}
        <span style="color:var(--muted)">Gross wages</span><span style="font-weight:700">${_finFmtCurrency(gross)}</span>
        <span style="color:var(--muted)">Federal income tax</span><span style="color:#dc2626">−${_finFmtCurrency(wh.fed)}</span>
        <span style="color:var(--muted)">Social Security (6.2%)</span><span style="color:#dc2626">−${_finFmtCurrency(wh.ss)}</span>
        <span style="color:var(--muted)">Medicare (1.45%)</span><span style="color:#dc2626">−${_finFmtCurrency(wh.med)}</span>
        <span style="border-top:1px solid var(--border);padding-top:.4rem;font-weight:600">Net take-home</span>
        <span style="border-top:1px solid var(--border);padding-top:.4rem;font-weight:700;color:var(--teal)">${_finFmtCurrency(wh.net)}</span>
      </div>
      ${recordControls}
      <div style="background:rgba(0,0,0,.03);border-radius:8px;padding:.75rem;font-size:.82rem;color:var(--muted);margin-top:.5rem">
        <strong style="color:var(--text)">Employer taxes also owed (EFTPS):</strong> SS ${_finFmtCurrency(et.er_ss)} · Medicare ${_finFmtCurrency(et.er_med)}
        ${et.futaWages > 0 ? ` · FUTA ${_finFmtCurrency(et.futa)}` : ' · FUTA $0 (wage base met)'}
        ${et.sutaWages > 0 ? ` · SUTA TX ${_finFmtCurrency(et.suta)}` : ' · SUTA TX $0 (wage base met)'}
        <div style="margin-top:.4rem">YTD ${periodYear} gross paid: <strong>${_finFmtCurrency(ytdGross)}</strong> · Federal withholding per IRS Pub 15-T (2026) Worksheet 1A · ${methodLabel} method (weekly, 52/yr).</div>
      </div>
    </div>

    ${_finEmpPaychecksHistoryHtml()}`;
}

// Recorded-paychecks history (browse any past paycheck anytime).
function _finEmpPaychecksHistoryHtml() {
  const checks = _finEmpPaychecks || [];
  const rows = checks.map(p => `
    <tr style="cursor:pointer" onclick="_finEmpShowPaycheck('${p.paycheck_id}')">
      <td style="font-weight:600">${escHtml(_finPeriodLabel(p.period_start))}</td>
      <td style="color:var(--muted);font-size:.85rem">${escHtml(p.pay_date || '—')}</td>
      <td style="text-align:center">${p.pool_count}</td>
      <td style="text-align:right">${_finFmtCurrency(p.gross)}</td>
      <td style="text-align:right;font-weight:600;color:var(--teal)">${_finFmtCurrency(p.net)}</td>
      <td style="text-align:right" onclick="event.stopPropagation()">${_finQboStatusHtml(p)}</td>
    </tr>`).join('');
  return `
    <div style="background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.5rem">
      <div style="font-weight:700;font-size:1rem;color:var(--teal);margin-bottom:1rem">Paycheck History</div>
      ${checks.length === 0
        ? `<div style="color:var(--muted);text-align:center;padding:1rem">No paychecks recorded yet.</div>`
        : `<div style="overflow-x:auto"><table class="adm-table" style="width:100%">
             <thead><tr><th>Pay period</th><th>Paid</th><th style="text-align:center">Pools</th><th style="text-align:right">Gross</th><th style="text-align:right">Net</th><th style="text-align:right">QuickBooks</th></tr></thead>
             <tbody>${rows}</tbody></table></div>`}
    </div>`;
}

function _finEmpChangeSelected(username) { _finEmpSelected = username; _finEmpResetEdits(); _loadEmpCompletions(); _loadEmpPayCompletions(); _loadEmpPaychecks(); }

// Clear the inline edit fields back to "untouched" so they re-derive from the recorded
// paycheck (or today's defaults) for whatever employee/period is shown next.
function _finEmpResetEdits() {
  _finEmpPayDate = ''; _finEmpVerifiedDate = '';
  _finEmpBonus = null; _finEmpBonusNote = null;
}

function _finEmpDiscardEdits() { _finEmpResetEdits(); _renderEmpSection(); }

// Jump the Paycheck panel to a given pay period — the entry point for editing a check
// from history, since the panel is where approvals, rates and the bonus live.
function _finEmpGoToPeriod(periodStart) {
  if (!periodStart) return;
  _prlCloseModal();
  _finEmpPeriodStart = periodStart;
  _finEmpResetEdits();
  // Point the review range at exactly this pay week too — its checkboxes are the only way
  // to un-approve a pool, and they'd be missing if the range sat on a different month.
  _finEmpPeriod = 'custom';
  _finEmpCustomFrom = periodStart;
  _finEmpCustomTo   = _finPeriodEnd(periodStart);
  _loadEmpCompletions();
  _loadEmpPayCompletions();
  document.getElementById('emp-payroll-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function _finEmpChangeReviewPeriod(v) {
  _finEmpPeriod = v;
  if (v === 'custom') _renderEmpSection(); else _loadEmpCompletions();
}

function _finEmpSetCustom(which, val) {
  if (which === 'from') _finEmpCustomFrom = val; else _finEmpCustomTo = val;
  if (_finEmpCustomFrom && _finEmpCustomTo) _loadEmpCompletions(); else _renderEmpSection();
}

function _finEmpShiftPeriod(deltaWeeks) {
  const [y, m, d] = _finEmpPeriodStart.split('-').map(Number);
  let next = _finFmtYmd(new Date(y, m - 1, d + deltaWeeks * 7));
  const emp = _finEmpSelectedObj();
  if (emp && emp.pay_anchor && next < emp.pay_anchor) next = emp.pay_anchor; // don't go before first counted week
  _finEmpPeriodStart = next;
  _finEmpResetEdits(); // fields re-derive from the new period's recorded check, or today's defaults
  _loadEmpPayCompletions();
}

// Pay date drives the cumulative tax year, so re-render to keep the displayed federal/net
// exactly matching what _finEmpRecordPaycheck will save.
function _finEmpSetPayDate(v) { _finEmpPayDate = v || ''; _renderEmpSection(); }
// Verified date doesn't affect withholding — just persist it so a re-render won't lose it.
function _finEmpSetVerifiedDate(v) { _finEmpVerifiedDate = v || ''; }
// Bonus is part of gross, so re-render to refresh withholding, net, and employer taxes.
function _finEmpSetBonus(v) { _finEmpBonus = Math.max(0, parseFloat(v) || 0); _renderEmpSection(); }
function _finEmpSetBonusNote(v) { _finEmpBonusNote = v || ''; _renderEmpSection(); }

async function _finEmpToggleApproval(uid, cb) {
  if (!uid) return;
  const approved = cb.checked;
  const row = _finEmpCompletions.find(r => r.payroll_uid === uid) || {};
  if (approved) _finEmpApprovals[uid] = true; else delete _finEmpApprovals[uid];
  _renderEmpSection();
  try {
    const res = await api({ action: 'set_payroll_approval', token: _s.token, payroll_uid: uid,
                            username: _finEmpSelected, pool_id: row.pool_id, visit_date: row.date, approved });
    if (!res.ok) throw new Error(res.error || 'failed');
  } catch (e) {
    if (approved) delete _finEmpApprovals[uid]; else _finEmpApprovals[uid] = true; // revert
    _renderEmpSection();
    alert('Could not save approval: ' + e.message);
  }
}

// One-off rate for a single submission. Scoped to this payroll_uid only — it never
// touches the employee's standard rate or that pool's future visits.
function _finEmpRateModal(uid) {
  if (!isAdmin() || !uid) return;
  const emp = _finEmpSelectedObj();
  if (!emp) return;
  const stdRate = parseFloat(emp.pay_rate) || 0;
  const row = _finEmpCompletions.find(r => r.payroll_uid === uid)
           || _finEmpPayCompletions.find(r => r.payroll_uid === uid) || {};
  const ov  = _finEmpRates[uid];
  const cur = ov ? parseFloat(ov.rate) : stdRate;
  _prlOpenModal('Pay for this visit', `
    <div style="font-size:.9rem;margin-bottom:1rem">
      <div style="margin-bottom:.3rem"><strong>${escHtml(row.pool_id || '—')}</strong>${row.client_name ? ` · ${escHtml(row.client_name)}` : ''}</div>
      <div style="color:var(--muted);font-size:.85rem">Visit date ${escHtml(row.date || '—')} · standard rate ${_finFmtCurrency(stdRate)}</div>
    </div>
    <div style="margin-bottom:.75rem">
      <label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Pay for this visit ($)</label>
      <input id="emp-rate-input" class="si" type="number" min="0" step="0.01" value="${cur.toFixed(2)}" style="width:100%">
    </div>
    <div style="margin-bottom:.75rem">
      <label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Reason (optional)</label>
      <input id="emp-rate-note" class="si" type="text" value="${escHtml(ov ? (ov.note || '') : '')}" placeholder="e.g. extra-heavy cleanup" style="width:100%">
    </div>
    <div style="background:rgba(0,0,0,.03);border-radius:8px;padding:.6rem;font-size:.8rem;color:var(--muted);margin-bottom:1rem">
      Applies to this submission only. ${escHtml(emp.name)}'s standard rate stays ${_finFmtCurrency(stdRate)} for every other visit, including future visits to this pool.
    </div>
    <div style="display:flex;gap:.5rem;justify-content:flex-end">
      ${ov ? `<button class="mvt-btn" onclick="_finEmpSaveRate('${uid}', true)">Reset to standard</button>` : ''}
      <button class="mvt-btn" onclick="_prlCloseModal()">Cancel</button>
      <button class="adm-new-btn" style="background:var(--teal)" onclick="_finEmpSaveRate('${uid}', false)">Save</button>
    </div>`);
}

async function _finEmpSaveRate(uid, reset) {
  const emp = _finEmpSelectedObj();
  if (!emp) return;
  const stdRate = parseFloat(emp.pay_rate) || 0;
  const input = parseFloat(document.getElementById('emp-rate-input')?.value);
  const note  = document.getElementById('emp-rate-note')?.value || '';
  // Reset, or a value equal to the standard rate, means "no override" — clear it.
  const rate = reset ? 0 : (isNaN(input) || input === stdRate ? 0 : input);
  if (!reset && !isNaN(input) && input < 0) { alert('Rate cannot be negative.'); return; }
  const row = _finEmpCompletions.find(r => r.payroll_uid === uid)
           || _finEmpPayCompletions.find(r => r.payroll_uid === uid) || {};
  const prev = _finEmpRates[uid];
  if (rate > 0) _finEmpRates[uid] = { rate, note }; else delete _finEmpRates[uid];
  _prlCloseModal();
  _renderEmpSection();
  try {
    const res = await api({ action: 'set_payroll_rate', token: _s.token, payroll_uid: uid,
                            username: _finEmpSelected, pool_id: row.pool_id, visit_date: row.date,
                            rate, rate_note: note });
    if (!res.ok) throw new Error(res.error || 'failed');
  } catch (e) {
    if (prev) _finEmpRates[uid] = prev; else delete _finEmpRates[uid]; // revert
    _renderEmpSection();
    alert('Could not save rate: ' + e.message);
  }
}

async function _finEmpShowDetail(uid) {
  if (!uid) return;
  // Manual entries have no submitted form — show the entry itself, no fetch.
  const row = _finEmpCompletions.find(r => r.payroll_uid === uid) || _finEmpPayCompletions.find(r => r.payroll_uid === uid);
  if (row && row.manual) {
    _prlOpenModal('Manual Pool Entry', `<div style="padding:.5rem">
      <div style="margin-bottom:.4rem">Pool: <strong>${escHtml(row.pool_id || '')}</strong></div>
      <div style="margin-bottom:.4rem">Date: ${escHtml(row.date || '')}</div>
      ${row.client_name ? `<div style="margin-bottom:.4rem">Client: ${escHtml(row.client_name)}</div>` : ''}
      <div style="margin-top:.5rem;color:var(--muted);font-size:.85rem">Manually added (no submitted form).${row.note ? ' Note: ' + escHtml(row.note) : ''}</div>
    </div>`);
    return;
  }
  _prlOpenModal('Submission Detail', `<div style="padding:1rem;text-align:center"><div class="spinner"></div></div>`);
  let detail = null;
  try {
    const res = await apiGet({ action: 'get_submission_detail', token: _s.token, payroll_uid: uid });
    if (res && res.ok) detail = res.detail;
  } catch (e) {}
  const body = document.getElementById('prl-modal-body');
  if (!body) return;
  if (!detail) {
    // No chem-log detail resolved — show the completion's basic info instead of a dead end.
    body.innerHTML = `<div style="padding:.5rem">
      ${row && row.pool_id ? `<div style="margin-bottom:.4rem">Pool: <strong>${escHtml(row.pool_id)}</strong></div>` : ''}
      ${row && row.date ? `<div style="margin-bottom:.4rem">Date: ${escHtml(row.date)}</div>` : ''}
      ${row && row.client_name ? `<div style="margin-bottom:.4rem">Client: ${escHtml(row.client_name)}</div>` : ''}
      ${row && row.technician ? `<div style="margin-bottom:.4rem">Technician: ${escHtml(row.technician)}</div>` : ''}
      <div style="margin-top:.5rem;color:var(--muted);font-size:.85rem">No chemical-log detail found for this completion (it may predate chem logging or have been voided).</div>
    </div>`;
    return;
  }
  body.innerHTML = _finSubmissionDetailHtml(detail, row);
}

// Renders the categorized submission detail: Timestamp · Test · Chemicals (used vs
// recommended) · Notes · Pictures.
function _finSubmissionDetailHtml(detail, row) {
  const sectionTitle = t => `<div style="font-weight:700;font-size:.82rem;text-transform:uppercase;letter-spacing:.04em;color:var(--teal);margin:1rem 0 .5rem">${t}</div>`;
  const kv = (k, v) => `<div style="display:flex;justify-content:space-between;gap:1rem;padding:.3rem 0;border-bottom:1px solid var(--border)">
      <span style="color:var(--muted);font-size:.85rem">${k}</span><span style="font-weight:600;font-size:.85rem;text-align:right">${v}</span></div>`;

  // ── Timestamp ──
  let html = sectionTitle('When') + kv('Timestamp', escHtml(detail.timestamp || row?.date || '—'));
  const poolBits = [detail.pool_size && `${escHtml(detail.pool_size)} pool`, detail.pool_material && escHtml(detail.pool_material), detail.tablet_level && `tablets: ${escHtml(detail.tablet_level)}`].filter(Boolean).join(' · ');
  if (poolBits) html += kv('Pool', poolBits);

  // ── Tests (with target / status) ──
  const tests = detail.tests || [];
  if (tests.length) {
    html += sectionTitle('Test');
    html += tests.map(t => {
      const badge = t.status
        ? `<span style="background:${t.ok ? '#dcfce7' : '#fef3c7'};color:${t.ok ? '#166534' : '#92400e'};padding:.1rem .5rem;border-radius:99px;font-size:.72rem;font-weight:600">${t.status}</span>`
        : '';
      return `<div style="display:grid;grid-template-columns:1fr auto auto;gap:.5rem;align-items:center;padding:.3rem 0;border-bottom:1px solid var(--border)">
        <span style="color:var(--muted);font-size:.85rem">${escHtml(t.label)} <span style="opacity:.6">(target ${escHtml(t.target)})</span></span>
        <span style="font-weight:700;font-size:.9rem">${escHtml(t.value)}${t.unit ? ' ' + escHtml(t.unit) : ''}</span>
        ${badge}</div>`;
    }).join('');
  }

  // ── Chemicals: used vs recommended (from this visit's readings) ──
  const used = detail.chemicals || [];
  const rec = _finRecommendedChems(tests, detail.gallons);
  html += sectionTitle('Chemicals');
  html += `<div style="display:grid;grid-template-columns:1fr 1fr;gap:1rem">
    <div><div style="font-size:.78rem;font-weight:600;color:var(--muted);margin-bottom:.3rem">Used</div>
      ${used.length ? used.map(c => `<div style="display:flex;justify-content:space-between;gap:.5rem;font-size:.84rem;padding:.2rem 0"><span>${escHtml(c.name)}</span><span style="font-weight:600">${c.qty}${c.unit ? ' ' + escHtml(c.unit) : ''}</span></div>`).join('') : `<div style="color:var(--muted);font-size:.82rem">None recorded</div>`}
    </div>
    <div><div style="font-size:.78rem;font-weight:600;color:var(--muted);margin-bottom:.3rem">Recommended <span style="opacity:.6">(from readings)</span></div>
      ${rec.length ? rec.map(c => `<div style="font-size:.84rem;padding:.2rem 0"><div style="display:flex;justify-content:space-between;gap:.5rem"><span>${escHtml(c.name)}</span><span style="font-weight:600">${escHtml(c.amt)}</span></div>${c.reason ? `<div style="font-size:.72rem;color:var(--muted)">↳ ${escHtml(c.reason)}</div>` : ''}</div>`).join('') : `<div style="color:var(--muted);font-size:.82rem">Readings in range — none needed</div>`}
    </div>
  </div>
  <div style="font-size:.72rem;color:var(--muted);margin-top:.4rem">Recommended amounts are estimated from the readings + ${detail.gallons ? detail.gallons.toLocaleString() + ' gal' : 'pool size'}, for sanity-checking only.</div>`;

  // ── Notes ──
  if (detail.notes) html += sectionTitle('Notes') + `<div style="font-size:.86rem;white-space:pre-wrap">${escHtml(detail.notes)}</div>`;

  // ── Pictures (buttons → full-quality lightbox) ──
  _finDetailPhotos = (detail.photos || []).map(u => _finDrivePhotoUrl(u, 2000));
  if (_finDetailPhotos.length) {
    html += sectionTitle('Pictures');
    html += `<div style="display:flex;gap:.5rem;flex-wrap:wrap">` +
      _finDetailPhotos.map((u, i) => `<button class="mvt-btn" style="font-size:.82rem" onclick="_finPhotoLightbox(_finDetailPhotos[${i}])">📷 Photo ${i + 1}</button>`).join('') +
      `</div>`;
  }

  return `<div style="max-height:65vh;overflow-y:auto;padding-right:.25rem">${html}</div>`;
}

// Port of the FormUI live dosing engine — recommended chemicals from FC/pH/TA/CH + gallons.
function _finRecommendedChems(tests, gallons) {
  const g = gallons || 12000;
  const v = k => { const t = (tests || []).find(x => x.key === k); const n = t ? parseFloat(t.value) : NaN; return isFinite(n) ? n : null; };
  const fc = v('fc'), ph = v('ph'), ta = v('ta'), ch = v('ch');
  const out = [];
  let poolSize = 'small';
  if (g > 15000 && g <= 20000) poolSize = 'medium'; else if (g > 20000) poolSize = 'large';

  if (fc !== null) {
    if (poolSize === 'small' || poolSize === 'medium') {
      if (fc <= 2) out.push({ name: 'Chlorine', amt: '2 gal', reason: 'FC low' });
      else if (fc <= 4) out.push({ name: 'Chlorine', amt: '1 gal', reason: 'FC maintaining' });
    } else {
      if (fc <= 2) out.push({ name: 'Chlorine', amt: '3 gal', reason: 'FC low' });
      else if (fc <= 4) out.push({ name: 'Chlorine', amt: '2 gal', reason: 'FC maintaining' });
    }
  }
  if (ph !== null) {
    if (ph >= 7.6) {
      const drop = ph - 7.4;
      let rate = 0.15;
      if (ta !== null) { if (ta < 90) rate = 0.20; else if (ta > 120) rate = 0.10; }
      let gal = ((drop / rate) * (g / 10000)) / 4;
      const maxGal = 0.25 * (g / 10000);
      let reason = 'Lower pH to 7.4 (factoring TA)';
      if (gal > maxGal) { gal = maxGal; reason = 'Max safe dose applied to avoid crash'; }
      let fl = Math.round(gal * 4) / 4; if (fl < 0.25) fl = 0.25;
      out.push({ name: 'Muriatic Acid', amt: fl.toFixed(2) + ' gal', reason });
    } else if (ph <= 7.0) {
      out.push({ name: 'Soda Ash', amt: 'As needed', reason: 'pH low' });
    }
  }
  if (ta !== null && ta < 90) out.push({ name: 'Baking Soda', amt: (1.4 * (g / 10000) * ((100 - ta) / 10)).toFixed(1) + ' lbs', reason: 'Raise TA to 100ppm' });
  if (ch !== null && ch < 200) out.push({ name: 'Calcium Chloride', amt: (1.2 * (g / 10000) * ((200 - ch) / 10)).toFixed(1) + ' lbs', reason: 'Raise CH to 200ppm' });
  return out;
}

// Google Drive photo helpers: extract the file id, build a high-res view URL.
function _finDrivePhotoId(url) {
  const s = String(url || '');
  const m = s.match(/[?&]id=([^&]+)/) || s.match(/\/d\/([^/]+)/);
  return m ? m[1] : '';
}
function _finDrivePhotoUrl(url, size) {
  const id = _finDrivePhotoId(url);
  return id ? `https://drive.google.com/thumbnail?id=${id}&sz=w${size || 2000}` : url;
}

// Full-quality photo lightbox — opens in-place as an overlay (same tab, no navigation).
function _finPhotoLightbox(url) {
  const ex = document.getElementById('fin-photo-lightbox');
  if (ex) ex.remove();
  const el = document.createElement('div');
  el.id = 'fin-photo-lightbox';
  el.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.92);z-index:10000;display:flex;align-items:center;justify-content:center;padding:1rem;cursor:zoom-out';
  el.innerHTML = `<img src="${url}" style="max-width:100%;max-height:100%;object-fit:contain;border-radius:6px;box-shadow:0 8px 40px rgba(0,0,0,.6)">
    <button style="position:absolute;top:1rem;right:1rem;background:rgba(255,255,255,.15);color:#fff;border:none;font-size:1.5rem;width:2.4rem;height:2.4rem;border-radius:50%;cursor:pointer">✕</button>`;
  el.addEventListener('click', () => el.remove());
  document.body.appendChild(el);
}

// Builds the paycheck payload from the live panel state. Shared by Record and Update so
// the two can never compute a period differently. Returns null if there's nothing to pay.
function _finEmpBuildPaycheck() {
  const emp = _finEmpSelectedObj();
  if (!emp) return null;
  const rate = parseFloat(emp.pay_rate) || 0;
  const start = _finEmpPeriodStart, end = _finPeriodEnd(start);
  const approved = _finEmpPayCompletions.filter(r => _finEmpApprovals[r.payroll_uid]);
  const bonus = parseFloat(_finEmpBonus) || 0;
  const gross = _finEmpPayForRows(approved, rate) + bonus;
  const verified = document.getElementById('emp-verified-date')?.value || '';
  const payDate  = document.getElementById('emp-pay-date')?.value || '';
  // Compute withholding with the actual pay date so cumulative YTD lands in the right tax year.
  const wh = _finEmpComputeWithholding(emp, gross, start, payDate);
  const et = _finEmpComputeEmployerTaxes(gross, start, payDate);
  return {
    emp, approved, bonus, gross, wh,
    paycheck: {
      username: _finEmpSelected, name: emp.name,
      period_start: start, period_end: end,
      verified_date: verified, pay_date: payDate,
      pool_count: approved.length, gross, fed: wh.fed, ss: wh.ss, med: wh.med, net: wh.net,
      er_ss: et.er_ss, er_med: et.er_med, futa: et.futa, suta: et.suta,
      bonus, bonus_note: _finEmpBonusNote || '',
      pool_uids: approved.map(r => r.payroll_uid), note: ''
    }
  };
}

async function _finEmpRecordPaycheck() {
  const built = _finEmpBuildPaycheck();
  if (!built) return;
  const { emp, approved, bonus, gross, wh, paycheck } = built;
  if (!approved.length && !bonus) { alert('No approved pools in this pay period. Approve submissions first, or enter a bonus.'); return; }
  const bonusLine = bonus ? ` · bonus ${_finFmtCurrency(bonus)}` : '';
  if (!confirm(`Record paycheck for ${emp.name}\n${_finPeriodLabel(paycheck.period_start)}\n${approved.length} pools${bonusLine} · gross ${_finFmtCurrency(gross)} · net ${_finFmtCurrency(wh.net)}`)) return;

  let saved;
  try {
    saved = await api({ action: 'save_employee_paycheck', token: _s.token, paycheck });
    if (!saved.ok) throw new Error(saved.error || 'failed');
  } catch (e) {
    alert('Could not record paycheck: ' + e.message);
    return;
  }
  _finEmpResetEdits(); // consumed by the saved check; fields now re-derive from it
  // Paycheck is saved (source of truth). Posting to QuickBooks is a best-effort
  // side effect — failure here never undoes the save; the row shows a Retry chip.
  const qb = await _finEmpPostToQbo(saved.paycheck_id, Object.assign({ paycheck_id: saved.paycheck_id }, paycheck));
  await _loadEmpPaychecks();
  if (qb && !qb.ok) alert('Paycheck saved. QuickBooks sync failed — you can retry from the history.\n\n' + qb.error);
}

// Rewrite an already-recorded paycheck to match the current approvals/rates/bonus.
// The pay period and employee are fixed — only the figures move.
async function _finEmpUpdatePaycheck(paycheckId) {
  if (!isAdmin() || !paycheckId) return;
  const prior = (_finEmpPaychecks || []).find(p => p.paycheck_id === paycheckId);
  if (!prior) return;
  const built = _finEmpBuildPaycheck();
  if (!built) return;
  const { emp, approved, bonus, gross, wh, paycheck } = built;
  if (gross <= 0) { alert("Gross is $0 — a paycheck can't be updated to nothing. Delete it instead."); return; }

  const wasSynced = String(prior.qbo_status || '').toLowerCase() === 'synced';
  const bonusLine = bonus ? ` · bonus ${_finFmtCurrency(bonus)}` : '';
  const msg = `Update paycheck for ${emp.name}\n${_finPeriodLabel(paycheck.period_start)}\n\n` +
              `Was: ${prior.pool_count} pools · gross ${_finFmtCurrency(prior.gross)} · net ${_finFmtCurrency(prior.net)}\n` +
              `Now: ${approved.length} pools${bonusLine} · gross ${_finFmtCurrency(gross)} · net ${_finFmtCurrency(wh.net)}` +
              (wasSynced ? '\n\nThe QuickBooks journal entry for this paycheck will be rewritten to match.' : '');
  if (!confirm(msg)) return;

  let saved;
  try {
    saved = await api({ action: 'update_employee_paycheck', token: _s.token, paycheck_id: paycheckId, paycheck });
    if (!saved.ok) throw new Error(saved.error || 'failed');
  } catch (e) {
    alert('Could not update paycheck: ' + e.message);
    return;
  }
  _finEmpResetEdits();
  // Re-post so QuickBooks matches the edited figures. The journal endpoint rewrites the
  // existing entry in place (same DocNumber), so this corrects rather than duplicates.
  const qb = await _finEmpPostToQbo(paycheckId, Object.assign({ paycheck_id: paycheckId }, paycheck));
  await _loadEmpPaychecks();
  if (qb && !qb.ok) alert('Paycheck updated. QuickBooks sync failed — the entry there is now out of date. Retry from the history.\n\n' + qb.error);
}

// ── QuickBooks Online sync ────────────────────────────────────────────────────
// Employer taxes for a period. FUTA/SUTA wage bases use the PAY-DATE year so they
// agree with federal withholding. This is the single source of truth used by both
// the live panel display and Record Paycheck, so shown == saved.
function _finEmpComputeEmployerTaxes(gross, periodStart, payDate) {
  const r = n => Math.round(n * 100) / 100;
  const payYear = String(payDate || _finFmtYmd(new Date())).slice(0, 4);
  const prior = (_finEmpPaychecks || []).filter(p =>
    String(p.pay_date || p.period_start || '').startsWith(payYear) && p.period_start !== periodStart);
  const prevYtd = prior.reduce((s, p) => s + (p.gross || 0), 0);
  const futaWages = Math.max(0, Math.min(gross, 7000 - prevYtd));
  const sutaWages = Math.max(0, Math.min(gross, 9000 - prevYtd));
  return {
    er_ss:  r(gross * 0.062),
    er_med: r(gross * 0.0145),
    futa:   r(futaWages * 0.006),
    suta:   r(sutaWages * 0.027),
    futaWages, sutaWages
  };
}

// Post a saved paycheck to QBO, then stamp the result back onto the Sheets row.
async function _finEmpPostToQbo(paycheckId, paycheckObj) {
  if (!paycheckId) return { ok: false, error: 'missing paycheck id' };
  let result;
  try {
    const res = await fetch('/api/qbo/journal', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: _s.token, paycheck_id: paycheckId, paycheck: paycheckObj })
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) {
      const msg = (json.missing && json.missing.length)
        ? 'QuickBooks accounts not mapped: ' + json.missing.join(', ')
        : (json.error || 'QuickBooks sync failed');
      result = { ok: false, error: msg };
    } else {
      result = { ok: true, je_id: json.je_id, doc_number: json.doc_number };
    }
  } catch (e) {
    result = { ok: false, error: String(e.message || e) };
  }
  // Best-effort status write; the UI treats a blank status as unsynced + retryable.
  await _finSetQboRef(paycheckId, result.ok
    ? { status: 'synced', je_id: result.je_id, doc_number: result.doc_number }
    : { status: 'failed', error: result.error });
  return result;
}

async function _finSetQboRef(paycheckId, fields) {
  try {
    await api(Object.assign({ action: 'set_paycheck_qbo_ref', token: _s.token, paycheck_id: paycheckId }, fields));
  } catch (e) { /* status write is best-effort */ }
}

// Retry / first-time post from the badge, history row, or detail modal.
async function _finEmpSyncPaycheckToQbo(paycheckId) {
  const p = (_finEmpPaychecks || []).find(x => x.paycheck_id === paycheckId);
  if (!p) return;
  const r = await _finEmpPostToQbo(paycheckId, p);
  await _loadEmpPaychecks();
  if (r && !r.ok) alert('QuickBooks sync failed: ' + r.error);
}

function _finJsStringArg(value) {
  return JSON.stringify(String(value || '')).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

// Inline status chip (+ Post/Retry button for admins) for a paycheck row.
function _finQboStatusHtml(p) {
  const st = String((p && p.qbo_status) || '').toLowerCase();
  if (st === 'synced') {
    return `<span style="background:#dcfce7;color:#166534;padding:.1rem .5rem;border-radius:99px;font-size:.72rem;font-weight:700">✓ Synced</span>`;
  }
  // 'stale' = the paycheck was edited after posting, so QBO still holds the old figures.
  const label = st === 'failed'
    ? `<span style="background:#fee2e2;color:#b91c1c;padding:.1rem .5rem;border-radius:99px;font-size:.72rem;font-weight:700" title="${escHtml(p.qbo_error || '')}">Failed</span>`
    : st === 'stale'
      ? `<span style="background:#fef3c7;color:#92400e;padding:.1rem .5rem;border-radius:99px;font-size:.72rem;font-weight:700" title="This paycheck changed after it was posted — QuickBooks still has the old amounts.">Out of date</span>`
      : `<span style="background:#f1f5f9;color:#64748b;padding:.1rem .5rem;border-radius:99px;font-size:.72rem;font-weight:700">Not synced</span>`;
  const btnLabel = st === 'failed' ? 'Retry' : (st === 'stale' ? 'Update in QuickBooks' : 'Post to QuickBooks');
  const btn = isAdmin()
    ? ` <button class="mvt-btn" style="font-size:.72rem;padding:.1rem .45rem" onclick="event.stopPropagation();_finEmpSyncPaycheckToQbo(${_finJsStringArg(p.paycheck_id)})">${btnLabel}</button>`
    : '';
  return label + btn;
}

let _finQboMapCache = null;

function _finQboCents(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function _finQboDocNumberFor(paycheckId) {
  return 'PR-' + String(paycheckId || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 18);
}

function _finQboManualLines(p, accountMap) {
  const gross = _finQboCents(p.gross);
  const fed = _finQboCents(p.fed);
  const ss = _finQboCents(p.ss);
  const med = _finQboCents(p.med);
  const erSs = _finQboCents(p.er_ss);
  const erMed = _finQboCents(p.er_med);
  const futa = _finQboCents(p.futa);
  const suta = _finQboCents(p.suta);
  const payrollTax = _finQboCents(erSs + erMed + futa + suta);
  const fica = _finQboCents(ss + med + erSs + erMed);
  const drift = _finQboCents(_finQboCents(gross + payrollTax) - _finQboCents(fed + fica + futa + suta + _finQboCents(p.net)));
  const net = _finQboCents(_finQboCents(p.net) + (Math.abs(drift) <= 0.02 ? drift : 0));
  const nameFor = (bucket, fallback) => {
    const mapped = accountMap && accountMap[bucket];
    return (mapped && mapped.account_name) || fallback;
  };
  return [
    { bucket: 'wages_expense', side: 'Debit', amount: gross, account: nameFor('wages_expense', 'Payroll Wages Expense'), description: 'Gross wages' },
    { bucket: 'payroll_tax_expense', side: 'Debit', amount: payrollTax, account: nameFor('payroll_tax_expense', 'Payroll Tax Expense'), description: 'Employer payroll taxes' },
    { bucket: 'federal_income_tax_payable', side: 'Credit', amount: fed, account: nameFor('federal_income_tax_payable', 'Federal Income Tax Payable'), description: 'Federal income tax withheld' },
    { bucket: 'fica_payable', side: 'Credit', amount: fica, account: nameFor('fica_payable', 'FICA Payable (SS + Medicare)'), description: 'FICA: SS + Medicare, employee + employer' },
    { bucket: 'futa_payable', side: 'Credit', amount: futa, account: nameFor('futa_payable', 'FUTA Payable'), description: 'FUTA' },
    { bucket: 'suta_payable', side: 'Credit', amount: suta, account: nameFor('suta_payable', 'SUTA TX Payable'), description: 'SUTA (TX)' },
    { bucket: 'bank_checking', side: 'Credit', amount: net, account: nameFor('bank_checking', 'Bank / Checking'), description: 'Net pay' }
  ].filter(l => l.amount > 0);
}

function _finQboManualGuideHtml(p, accountMap) {
  const lines = _finQboManualLines(p, accountMap);
  const debits = _finQboCents(lines.filter(l => l.side === 'Debit').reduce((sum, l) => sum + l.amount, 0));
  const credits = _finQboCents(lines.filter(l => l.side === 'Credit').reduce((sum, l) => sum + l.amount, 0));
  const rows = lines.map((l, idx) => `
    <tr>
      <td style="padding:.38rem .45rem;border-bottom:1px solid var(--border);color:var(--muted);text-align:center">${idx + 1}</td>
      <td style="padding:.38rem .45rem;border-bottom:1px solid var(--border);font-weight:600">${escHtml(l.account)}</td>
      <td style="padding:.38rem .45rem;border-bottom:1px solid var(--border);text-align:right">${l.side === 'Debit' ? _finFmtCurrency(l.amount) : ''}</td>
      <td style="padding:.38rem .45rem;border-bottom:1px solid var(--border);text-align:right">${l.side === 'Credit' ? _finFmtCurrency(l.amount) : ''}</td>
      <td style="padding:.38rem .45rem;border-bottom:1px solid var(--border);color:var(--muted)">${escHtml(l.description)}</td>
    </tr>`).join('');
  return `
    <div style="margin-top:1rem;border:1px solid var(--border);border-radius:8px;overflow:hidden;background:var(--surface)">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:.75rem;flex-wrap:wrap;padding:.7rem .8rem;border-bottom:1px solid var(--border)">
        <div>
          <div style="font-weight:700;color:var(--teal);font-size:.92rem">Manual QBO journal guide</div>
          <div style="color:var(--muted);font-size:.78rem">Date ${escHtml(p.pay_date || p.period_end || '')} · Doc ${escHtml(_finQboDocNumberFor(p.paycheck_id))}</div>
        </div>
        <button class="mvt-btn" style="font-size:.75rem;padding:.28rem .55rem" onclick="event.stopPropagation();_finCopyQboManualGuide(${_finJsStringArg(p.paycheck_id)})">Copy</button>
      </div>
      <div style="overflow-x:auto">
        <table style="width:100%;min-width:620px;border-collapse:collapse;font-size:.8rem">
          <thead>
            <tr style="color:var(--muted);text-align:left">
              <th style="padding:.35rem .45rem;text-align:center;width:2.5rem">#</th>
              <th style="padding:.35rem .45rem">Account</th>
              <th style="padding:.35rem .45rem;text-align:right">Debit</th>
              <th style="padding:.35rem .45rem;text-align:right">Credit</th>
              <th style="padding:.35rem .45rem">Description</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
          <tfoot>
            <tr style="font-weight:700">
              <td colspan="2" style="padding:.45rem;text-align:right">Total</td>
              <td style="padding:.45rem;text-align:right">${_finFmtCurrency(debits)}</td>
              <td style="padding:.45rem;text-align:right">${_finFmtCurrency(credits)}</td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div style="padding:.65rem .8rem;color:var(--muted);font-size:.76rem;border-top:1px solid var(--border)">
        Memo: MCPS payroll · ${escHtml(p.name || p.username || '')} · ${escHtml(p.period_start || '')} → ${escHtml(p.period_end || '')} · paycheck_id=${escHtml(p.paycheck_id || '')}
      </div>
    </div>`;
}

function _finQboManualGuideText(paycheckId) {
  const p = (_finEmpPaychecks || []).find(x => x.paycheck_id === paycheckId);
  if (!p) return '';
  const lines = _finQboManualLines(p, _finQboMapCache);
  const debits = _finQboCents(lines.filter(l => l.side === 'Debit').reduce((sum, l) => sum + l.amount, 0));
  const credits = _finQboCents(lines.filter(l => l.side === 'Credit').reduce((sum, l) => sum + l.amount, 0));
  return [
    `Manual QBO journal guide`,
    `Date\t${p.pay_date || p.period_end || ''}`,
    `Doc\t${_finQboDocNumberFor(p.paycheck_id)}`,
    `Memo\tMCPS payroll · ${p.name || p.username || ''} · ${p.period_start || ''} → ${p.period_end || ''} · paycheck_id=${p.paycheck_id || ''}`,
    '',
    '#\tAccount\tDebit\tCredit\tDescription',
    ...lines.map((l, i) => `${i + 1}\t${l.account}\t${l.side === 'Debit' ? l.amount.toFixed(2) : ''}\t${l.side === 'Credit' ? l.amount.toFixed(2) : ''}\t${l.description}`),
    `Total\t\t${debits.toFixed(2)}\t${credits.toFixed(2)}`
  ].join('\n');
}

async function _finLoadQboManualGuideMap(paycheckId) {
  if (!isAdmin() || _finQboMapCache) return;
  try {
    const res = await fetch(`/api/qbo/map?token=${encodeURIComponent(_s.token)}`);
    const json = await res.json();
    if (!res.ok || !json.ok) return;
    _finQboMapCache = json.map || {};
    const p = (_finEmpPaychecks || []).find(x => x.paycheck_id === paycheckId);
    const el = document.getElementById('emp-qbo-manual-guide');
    if (p && el) el.innerHTML = _finQboManualGuideHtml(p, _finQboMapCache);
  } catch (e) { /* guide still works with bucket labels */ }
}

async function _finCopyQboManualGuide(paycheckId) {
  const text = _finQboManualGuideText(paycheckId);
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    window.prompt('Copy the manual QuickBooks guide:', text);
  }
}

function _finEmpShowPaycheck(paycheckId) {
  const p = (_finEmpPaychecks || []).find(x => x.paycheck_id === paycheckId);
  if (!p) return;
  const line = (label, val) => `<div style="display:flex;justify-content:space-between;gap:1rem;padding:.3rem 0;border-bottom:1px solid var(--border)">
    <span style="color:var(--muted);font-size:.85rem">${label}</span><span style="font-weight:600;font-size:.85rem">${val}</span></div>`;
  _prlOpenModal(`Paycheck — ${escHtml(p.name || '')}`, `
    <div style="max-height:65vh;overflow-y:auto">
      ${line('Pay period', escHtml(_finPeriodLabel(p.period_start)))}
      ${line('Date verified', escHtml(p.verified_date || '—'))}
      ${line('Pay date', escHtml(p.pay_date || '—'))}
      ${line('Pools paid', String(p.pool_count))}
      ${p.bonus ? line('Bonus' + (p.bonus_note ? ` (${escHtml(p.bonus_note)})` : ''), _finFmtCurrency(p.bonus)) : ''}
      ${line('Gross wages', _finFmtCurrency(p.gross))}
      ${line('Federal income tax', '−' + _finFmtCurrency(p.fed))}
      ${line('Social Security', '−' + _finFmtCurrency(p.ss))}
      ${line('Medicare', '−' + _finFmtCurrency(p.med))}
      ${(p.er_ss || p.er_med || p.futa || p.suta)
        ? line('Employer taxes (EFTPS)', `SS ${_finFmtCurrency(p.er_ss)} · Medicare ${_finFmtCurrency(p.er_med)} · FUTA ${_finFmtCurrency(p.futa)} · SUTA ${_finFmtCurrency(p.suta)}`)
        : ''}
      ${line('Net take-home', _finFmtCurrency(p.net))}
      ${p.note ? line('Note', escHtml(p.note)) : ''}
      ${line('Recorded by', escHtml(p.logged_by || '—'))}
      ${line('QuickBooks', _finQboStatusHtml(p) + (p.qbo_je_id ? ` <span style="color:var(--muted);font-size:.78rem">JE #${escHtml(p.qbo_je_id)}</span>` : ''))}
      ${isAdmin() ? `<div id="emp-qbo-manual-guide">${_finQboManualGuideHtml(p, _finQboMapCache)}</div>` : ''}
      ${isAdmin() ? `<div style="display:flex;justify-content:flex-end;margin-top:1rem">
        <button class="adm-new-btn" style="background:var(--teal)" onclick="_finEmpGoToPeriod(${_finJsStringArg(p.period_start)})">Edit this pay period</button>
      </div>` : ''}
    </div>`);
  _finLoadQboManualGuideMap(paycheckId);
}

// ── QuickBooks setup modal (connect + account mapping) ────────────────────────
const _FIN_QBO_BUCKETS = [
  ['wages_expense',              'Wages Expense',                'Debit'],
  ['payroll_tax_expense',       'Payroll Tax Expense',          'Debit'],
  ['federal_income_tax_payable','Federal Income Tax Payable',   'Credit'],
  ['fica_payable',              'FICA Payable (SS + Medicare)',  'Credit'],
  ['futa_payable',              'FUTA Payable',                  'Credit'],
  ['suta_payable',              'SUTA TX Payable',               'Credit'],
  ['bank_checking',             'Bank / Checking (net pay)',     'Credit']
];

async function _finQboSetupModal() {
  if (!isAdmin()) return;
  _prlOpenModal('QuickBooks Online', `<div style="padding:1.5rem;text-align:center"><div class="spinner"></div></div>`);
  await _finQboRenderSetup();
}

async function _finQboRenderSetup() {
  const body = document.getElementById('prl-modal-body');
  if (!body) return;
  let status = {};
  try {
    const res = await fetch(`/api/qbo/status?token=${encodeURIComponent(_s.token)}`);
    status = await res.json();
  } catch (e) { status = { ok: false, error: String(e) }; }

  if (!status.ok) {
    body.innerHTML = `<div style="color:var(--error);padding:1rem">Could not reach QuickBooks status. ${escHtml(status.error || '')}</div>`;
    return;
  }

  if (!status.connected) {
    body.innerHTML = `
      <div style="font-size:.9rem;color:var(--muted);margin-bottom:1rem">Connect your QuickBooks Online company so recorded paychecks post as balanced journal entries.</div>
      <div style="display:flex;gap:.5rem;flex-wrap:wrap">
        <button class="adm-new-btn" style="background:var(--teal)" onclick="window.open('/api/qbo/connect?token=${encodeURIComponent(_s.token)}','_blank')">Connect QuickBooks</button>
        <button class="mvt-btn" onclick="_finQboRenderSetup()">I've connected — refresh</button>
      </div>`;
    return;
  }

  body.innerHTML = `<div style="padding:1rem;text-align:center"><div class="spinner"></div><div style="font-size:.82rem;color:var(--muted);margin-top:.5rem">Loading accounts…</div></div>`;
  let accounts = [], map = {};
  try {
    const [aRes, mRes] = await Promise.all([
      fetch(`/api/qbo/accounts?token=${encodeURIComponent(_s.token)}`).then(r => r.json()),
      fetch(`/api/qbo/map?token=${encodeURIComponent(_s.token)}`).then(r => r.json())
    ]);
    accounts = (aRes && aRes.accounts) || [];
    map = (mRes && mRes.map) || {};
  } catch (e) {
    body.innerHTML = `<div style="color:var(--error);padding:1rem">Could not load QuickBooks accounts. ${escHtml(String(e.message || e))}</div>`;
    return;
  }

  const optionsFor = (selId) => `<option value="">— choose account —</option>` + accounts.map(a =>
    `<option value="${escHtml(a.id)}" ${a.id === selId ? 'selected' : ''}>${escHtml(a.name)}${a.type ? ' · ' + escHtml(a.type) : ''}</option>`
  ).join('');

  const rows = _FIN_QBO_BUCKETS.map(([key, label, side]) => `
    <div style="display:flex;align-items:center;gap:.5rem;margin-bottom:.5rem;flex-wrap:wrap">
      <label style="flex:1 1 200px;font-size:.85rem;font-weight:600">${label}
        <span style="color:var(--muted);font-weight:400">(${side})</span></label>
      <select class="si" id="qbo-map-${key}" data-bucket="${key}" style="flex:1 1 240px">${optionsFor((map[key] || {}).account_id)}</select>
    </div>`).join('');

  body.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:.5rem;flex-wrap:wrap;margin-bottom:1rem">
      <div style="font-size:.9rem"><span style="color:var(--muted)">Connected:</span> <strong>${escHtml(status.companyName || 'QuickBooks company')}</strong></div>
      <button class="mvt-btn" style="font-size:.78rem" onclick="_finQboDisconnect()">Disconnect</button>
    </div>
    <div style="font-size:.82rem;color:var(--muted);margin-bottom:.75rem">Map each payroll bucket to a QuickBooks account. Buckets may share an account.</div>
    ${rows}
    <div id="qbo-map-err" style="color:var(--error);font-size:.85rem;display:none;margin:.5rem 0"></div>
    <div style="display:flex;gap:.5rem;justify-content:flex-end;margin-top:1rem">
      <button class="mvt-btn" onclick="_prlCloseModal()">Close</button>
      <button class="adm-new-btn" style="background:var(--teal)" onclick="_finQboSaveMap()">Save mapping</button>
    </div>`;
}

async function _finQboSaveMap() {
  const errEl = document.getElementById('qbo-map-err');
  const showErr = m => { if (errEl) { errEl.textContent = m; errEl.style.display = 'block'; } };
  const accNameById = {};
  document.querySelectorAll('#prl-modal-body select[data-bucket] option').forEach(o => {
    if (o.value) accNameById[o.value] = o.textContent.split(' · ')[0];
  });
  const map = {};
  let missing = [];
  _FIN_QBO_BUCKETS.forEach(([key]) => {
    const sel = document.getElementById(`qbo-map-${key}`);
    const id = sel ? sel.value : '';
    if (!id) missing.push(key);
    map[key] = { account_id: id, account_name: accNameById[id] || '' };
  });
  if (missing.length) { showErr('Map every bucket before saving.'); return; }
  const btn = document.querySelector('#prl-modal-body .adm-new-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const res = await fetch('/api/qbo/map', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: _s.token, map })
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || 'save failed');
    _finQboMapCache = json.map || map;
    _prlCloseModal();
  } catch (e) {
    showErr(String(e.message || e));
    if (btn) { btn.disabled = false; btn.textContent = 'Save mapping'; }
  }
}

async function _finQboDisconnect() {
  if (!confirm('Disconnect QuickBooks? New paychecks will stop posting until you reconnect.')) return;
  try {
    await fetch('/api/qbo/disconnect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: _s.token })
    });
  } catch (e) {}
  _finQboMapCache = null;
  _finQboRenderSetup();
}

// ── Manual pool entry (missed-form fallback) ──────────────────────────────────
async function _finEmpAddPoolModal() {
  if (!isAdmin() || !_finEmpSelected) return;
  _prlOpenModal('Add Pool Manually', `<div style="padding:1rem;text-align:center"><div class="spinner"></div></div>`);
  let pools = [];
  try {
    const res = await api({ action: 'get_pool_list', token: _s.token });
    pools = (res && res.pools) || [];
  } catch (e) {}
  const opts = pools.map(p => {
    const pid = p.pool_id || p.poolId || '';
    const label = pid + (p.last_name || p.name ? ' — ' + (p.last_name || p.name) : '');
    return `<option value="${escHtml(pid)}">${escHtml(label)}</option>`;
  }).join('');
  const body = document.getElementById('prl-modal-body');
  if (!body) return;
  body.innerHTML = `
    <div style="font-size:.82rem;color:var(--muted);margin-bottom:1rem">Use this only when a pool was serviced but no form was submitted. It counts toward pay once approved.</div>
    <div style="margin-bottom:.75rem">
      <label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Pool</label>
      ${opts ? `<select id="man-pool" class="si" style="width:100%">${opts}</select>`
             : `<input id="man-pool" class="si" type="text" placeholder="MCPS-0000" style="width:100%">`}
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:.5rem;margin-bottom:.75rem">
      <div><label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Date serviced</label>
        <input id="man-date" type="date" class="si" value="${_finFmtYmd(new Date())}" style="width:100%"></div>
    </div>
    <div style="margin-bottom:1rem">
      <label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Note (optional)</label>
      <input id="man-note" class="si" type="text" placeholder="why this was added manually" style="width:100%">
    </div>
    <div id="man-err" style="color:var(--error);font-size:.85rem;display:none;margin-bottom:.5rem"></div>
    <div style="display:flex;gap:.5rem;justify-content:flex-end">
      <button class="mvt-btn" onclick="_prlCloseModal()">Cancel</button>
      <button class="adm-new-btn" style="background:var(--teal)" onclick="_finEmpSaveManualPool()">Add Pool</button>
    </div>`;
}

async function _finEmpSaveManualPool() {
  const pool = document.getElementById('man-pool')?.value?.trim() || '';
  const date = document.getElementById('man-date')?.value || '';
  const note = document.getElementById('man-note')?.value?.trim() || '';
  const errEl = document.getElementById('man-err');
  const showErr = m => { if (errEl) { errEl.textContent = m; errEl.style.display = 'block'; } };
  if (!pool) { showErr('Select or enter a pool.'); return; }
  if (!date) { showErr('Pick the date serviced.'); return; }
  const btn = document.querySelector('#prl-modal-backdrop .adm-new-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Adding…'; }
  try {
    const res = await api({ action: 'add_manual_pool', token: _s.token, username: _finEmpSelected, pool_id: pool, date, note });
    if (!res.ok) throw new Error(res.error || 'failed');
    _prlCloseModal();
    _loadEmpCompletions();
    _loadEmpPayCompletions();
  } catch (e) {
    showErr(e.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Add Pool'; }
  }
}

// ── W2 employee W4 setup modal ────────────────────────────────────────────────
async function _finEmpSetupModal() {
  if (!isAdmin()) return;
  _prlOpenModal('W2 Employee Payroll Setup', `<div style="padding:1rem;text-align:center"><div class="spinner"></div></div>`);
  let users = [];
  try {
    const res = await api({ action: 'list_users', token: _s.token, secret: SEC });
    users = (res.users || []).filter(u => String(u.worker_type) === 'w2_employee'
      && (u.active === undefined || String(u.active).toUpperCase() === 'TRUE'));
  } catch (e) {}

  const editing = _finEmpSelectedObj();
  const cur = editing || {};

  if (!users.length) {
    const body = document.getElementById('prl-modal-body');
    if (body) body.innerHTML = `<div style="padding:1rem;color:var(--muted)">No active users with worker type <strong>W2 employee</strong> found. Set a user's worker type to "W2 Employee" in the Admin → Users page first.</div>`;
    return;
  }

  const defUser = users.find(u => u.username === cur.username) || users[0];
  const onboardingW4 = _finW4HasValues(cur.w4) ? null : await _finFetchOnboardingW4(defUser.username);
  const w4 = _finW4HasValues(cur.w4) ? cur.w4 : (onboardingW4 || {});

  const userOptions = users.map(u =>
    `<option value="${escHtml(u.username)}" data-name="${escHtml(u.name || '')}" data-rate="${escHtml(String(_finParsePayrollNumber(u.pay_rate)))}" ${u.username === defUser.username ? 'selected' : ''}>${escHtml(u.name || u.username)}</option>`
  ).join('');
  const sel = s => w4.filing_status === s ? 'selected' : '';
  const defRate = cur.pay_rate !== undefined ? _finParsePayrollNumber(cur.pay_rate) : _finParsePayrollNumber(defUser.pay_rate);

  const body = document.getElementById('prl-modal-body');
  if (!body) return;
  body.innerHTML = `
    <div style="font-size:.82rem;color:var(--muted);margin-bottom:1rem">Pay is per pool serviced. Withholding is estimated from the employee's W-4 (IRS Pub 15-T).</div>
    <div style="margin-bottom:.75rem">
      <label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Employee (W2)</label>
      <select id="emp-username" class="si" style="width:100%" onchange="_finEmpSetupUserChange(this)">${userOptions}</select>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:.5rem;margin-bottom:.75rem">
      <div><label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Pay per pool ($)</label><input id="emp-rate" class="si" type="number" min="0" step="0.01" value="${escHtml(String(defRate))}" style="width:100%"></div>
      <div><label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">Withholding method</label>
        <select id="emp-method" class="si" style="width:100%">
          <option value="standard" ${cur.withholding_method !== 'cumulative' ? 'selected' : ''}>Standard (per paycheck)</option>
          <option value="cumulative" ${cur.withholding_method === 'cumulative' ? 'selected' : ''}>Cumulative (year-to-date)</option>
        </select></div>
    </div>
    <div style="margin-bottom:.75rem">
      <label style="display:block;font-weight:600;font-size:.875rem;margin-bottom:.4rem">First counted week (a Thursday)</label>
      <input id="emp-anchor" class="si" type="date" value="${escHtml(String(cur.pay_anchor || ''))}" style="width:100%">
      <div style="font-size:.74rem;color:var(--muted);margin-top:.2rem">Pay periods run Thursday → Wednesday (weekly, 52/yr). This sets the earliest week to count from.</div>
    </div>
    <div style="font-weight:600;margin:.5rem 0;font-size:.9rem">W-4 (2020+)</div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:.5rem;margin-bottom:.6rem">
      <div><label style="display:block;font-weight:600;font-size:.82rem;margin-bottom:.3rem">Filing status (Step 1c)</label>
        <select id="emp-status" class="si" style="width:100%">
          <option value="single" ${sel('single')}>Single / MFS</option>
          <option value="mfj" ${sel('mfj')}>Married filing jointly</option>
          <option value="hoh" ${sel('hoh')}>Head of household</option>
        </select></div>
      <div><label style="display:block;font-weight:600;font-size:.82rem;margin-bottom:.3rem">Multiple jobs (Step 2 box)</label>
        <select id="emp-multi" class="si" style="width:100%"><option value="no" ${!w4.multiple_jobs ? 'selected' : ''}>No</option><option value="yes" ${w4.multiple_jobs ? 'selected' : ''}>Yes</option></select></div>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:.5rem;margin-bottom:.6rem">
      <div><label style="display:block;font-weight:600;font-size:.82rem;margin-bottom:.3rem">Dependents $ (Step 3)</label><input id="emp-dep" class="si" type="number" min="0" step="1" value="${escHtml(String(w4.dependents_amt || 0))}" style="width:100%"></div>
      <div><label style="display:block;font-weight:600;font-size:.82rem;margin-bottom:.3rem">Other income (4a)</label><input id="emp-other" class="si" type="number" min="0" step="1" value="${escHtml(String(w4.other_income || 0))}" style="width:100%"></div>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:.5rem;margin-bottom:.75rem">
      <div><label style="display:block;font-weight:600;font-size:.82rem;margin-bottom:.3rem">Deductions (4b)</label><input id="emp-deduct" class="si" type="number" min="0" step="1" value="${escHtml(String(w4.deductions || 0))}" style="width:100%"></div>
      <div><label style="display:block;font-weight:600;font-size:.82rem;margin-bottom:.3rem">Extra withholding (4c)</label><input id="emp-extra" class="si" type="number" min="0" step="0.01" value="${escHtml(String(w4.extra_withholding || 0))}" style="width:100%"></div>
    </div>
    <div id="emp-setup-err" style="color:var(--error);font-size:.85rem;display:none;margin-bottom:.5rem"></div>
    <div style="display:flex;gap:.5rem;justify-content:flex-end">
      <button class="mvt-btn" onclick="_prlCloseModal()">Cancel</button>
      <button class="adm-new-btn" style="background:var(--teal)" onclick="_finEmpSetupSave()">Save Employee</button>
    </div>`;
}

// Auto-fill pay rate from the selected user when none is set yet.
async function _finEmpSetupUserChange(selectEl) {
  const opt = selectEl.options[selectEl.selectedIndex];
  const rateEl = document.getElementById('emp-rate');
  const username = selectEl.value;
  const configured = _finEmpConfiguredObj(username);
  const configuredW4 = configured && _finW4HasValues(configured.w4) ? configured.w4 : null;
  if (rateEl) {
    const configuredRate = configured ? _finParsePayrollNumber(configured.pay_rate) : 0;
    rateEl.value = String(configuredRate || _finParsePayrollNumber(opt.getAttribute('data-rate')));
  }
  const anchorEl = document.getElementById('emp-anchor');
  if (anchorEl) anchorEl.value = (configured && configured.pay_anchor) || '';
  const methodEl = document.getElementById('emp-method');
  if (methodEl) methodEl.value = (configured && configured.withholding_method === 'cumulative') ? 'cumulative' : 'standard';
  _finApplyW4ToSetupForm(configuredW4 || await _finFetchOnboardingW4(username) || {});
}

function _finApplyW4ToSetupForm(w4) {
  w4 = w4 || {};
  const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = String(val ?? ''); };
  setVal('emp-status', w4.filing_status || 'single');
  setVal('emp-multi', w4.multiple_jobs ? 'yes' : 'no');
  setVal('emp-dep', _finParsePayrollNumber(w4.dependents_amt));
  setVal('emp-other', _finParsePayrollNumber(w4.other_income));
  setVal('emp-deduct', _finParsePayrollNumber(w4.deductions));
  setVal('emp-extra', _finParsePayrollNumber(w4.extra_withholding));
}

async function _finEmpSetupSave() {
  const usel = document.getElementById('emp-username');
  const username = usel ? usel.value : '';
  const name = usel ? usel.options[usel.selectedIndex].getAttribute('data-name') : '';
  const errEl = document.getElementById('emp-setup-err');
  const showErr = m => { if (errEl) { errEl.textContent = m; errEl.style.display = 'block'; } };
  if (!username) { showErr('Select an employee.'); return; }

  let anchor = document.getElementById('emp-anchor')?.value || '';
  // Snap the anchor to the Thursday on/before the chosen date (periods are Thu–Wed).
  if (anchor) anchor = _finFmtYmd(_finThursdayOf(new Date(anchor + 'T12:00:00')));

  const employee = {
    username, name,
    pay_rate: _finParsePayrollNumber(document.getElementById('emp-rate')?.value),
    pay_anchor: anchor,
    withholding_method: document.getElementById('emp-method')?.value === 'cumulative' ? 'cumulative' : 'standard',
    w4: {
      filing_status:        document.getElementById('emp-status')?.value || 'single',
      multiple_jobs:        document.getElementById('emp-multi')?.value === 'yes',
      dependents_amt:       _finParsePayrollNumber(document.getElementById('emp-dep')?.value),
      other_income:         _finParsePayrollNumber(document.getElementById('emp-other')?.value),
      deductions:           _finParsePayrollNumber(document.getElementById('emp-deduct')?.value),
      extra_withholding:    _finParsePayrollNumber(document.getElementById('emp-extra')?.value),
      pay_periods_per_year: 52, // weekly Thu–Wed schedule
    },
  };

  const btn = document.querySelector('#prl-modal-backdrop .adm-new-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const res = await api({ action: 'save_payroll_employee', token: _s.token, employee });
    if (!res.ok) throw new Error(res.error || 'Failed to save');
    _finEmpEmployees = res.employees || _finEmpEmployees;
    _finEmpSelected = username;
    if (employee.pay_anchor && _finEmpPeriodStart < employee.pay_anchor) _finEmpPeriodStart = employee.pay_anchor;
    _prlCloseModal();
    _renderEmpSection();
    _loadEmpCompletions();
    _loadEmpPayCompletions();
    _loadEmpPaychecks();
  } catch (e) {
    showErr(e.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Save Employee'; }
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// UNMATCHED SUBMISSIONS TAB
// ══════════════════════════════════════════════════════════════════════════════

let _unmatchedRows  = [];
let _unmatchedPools = [];

async function _loadAndRenderUnmatched() {
  const el = document.getElementById('unmatched-content');
  if (!el) return;
  el.innerHTML = '<div style="padding:2rem;text-align:center"><div class="spinner"></div></div>';

  try {
    const [umRes, poolsRes] = await Promise.all([
      apiGet({ action: 'get_unmatched_submissions', token: _s.token }),
      apiGet({ action: 'get_pools_for_matching',    token: _s.token })
    ]);

    _unmatchedRows  = (umRes.ok  && umRes.rows)  ? umRes.rows  : [];
    _unmatchedPools = (poolsRes.ok && poolsRes.pools) ? poolsRes.pools : [];
  } catch(e) {
    el.innerHTML = `<p style="color:var(--error);padding:1rem">Failed to load: ${escHtml(String(e))}</p>`;
    return;
  }

  _renderUnmatchedTab();
}

function _fmtUnmatchedDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  return d.toLocaleDateString([], { weekday:'short', month:'short', day:'numeric', year:'numeric' })
    + ' at ' + d.toLocaleTimeString([], { hour:'numeric', minute:'2-digit' });
}

function _fmtChemTags(chemsStr) {
  if (!chemsStr || chemsStr.trim() === 'none' || chemsStr.trim() === '') return '<em style="color:var(--text-muted)">none</em>';
  return chemsStr.split(',').map(c => c.trim()).filter(Boolean).map(c => {
    const parts = c.split(':');
    const name  = escHtml(parts[0].trim());
    const qty   = parts[1] ? escHtml(parts[1].trim()) : '';
    return `<span style="display:inline-block;background:var(--surface-2,#f1f5f9);border:1px solid var(--border);border-radius:12px;padding:2px 10px;font-size:0.8rem;margin:2px">${name}${qty ? ': <strong>' + qty + '</strong>' : ''}</span>`;
  }).join(' ');
}

function _renderUnmatchedTab() {
  const el = document.getElementById('unmatched-content');
  if (!el) return;

  if (!_unmatchedRows.length) {
    el.innerHTML = '<p style="padding:1.5rem;color:var(--text-muted)">No pending unmatched submissions.</p>';
    return;
  }

  const poolOpts = _unmatchedPools.map(p =>
    `<option value="${escHtml(p.poolId)}">${escHtml(p.label)}</option>`
  ).join('');

  const cards = _unmatchedRows.map(r => {
    const row       = Number(r.rowIndex || 0);
    const tech      = escHtml(r.technician       || '—');
    const visitDate = _fmtUnmatchedDate(r.timestamp);
    const flagDate  = _fmtUnmatchedDate(r.flagged_at);
    const desc      = escHtml(r.pool_description || '(none entered)');
    const notes     = escHtml(r.notes            || '—');
    const chemTags  = _fmtChemTags(r.chemicals_used || '');
    const logRow    = Number(r.log_row_index    || 0);
    const pricedRow = Number(r.priced_row_index || 0);

    return `
<div class="unmatched-card" id="unmatched-card-${row}" style="border:1px solid var(--border);border-radius:10px;margin-bottom:0.75rem;background:var(--surface);overflow:hidden">
  <div onclick="_unmatchedToggle(${row})" style="display:flex;justify-content:space-between;align-items:center;padding:0.85rem 1.1rem;cursor:pointer;gap:0.75rem;flex-wrap:wrap">
    <div style="display:flex;align-items:center;gap:0.75rem;flex-wrap:wrap">
      <strong style="font-size:1rem">${tech}</strong>
      <span style="color:var(--text-muted);font-size:0.85rem">${visitDate}</span>
      <span style="color:var(--text-muted);font-size:0.85rem;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${desc}">${desc}</span>
    </div>
    <div style="display:flex;align-items:center;gap:0.5rem;flex-shrink:0">
      <span style="font-size:0.72rem;background:#fef3c7;color:#92400e;padding:2px 9px;border-radius:12px;font-weight:600">PENDING</span>
      <span id="unmatched-chevron-${row}" style="font-size:0.85rem;color:var(--text-muted);transition:transform 0.2s">▼</span>
    </div>
  </div>
  <div id="unmatched-detail-${row}" style="display:none;padding:0 1.1rem 1rem;border-top:1px solid var(--border)">
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:0.6rem;margin:0.85rem 0">
      <div><span style="font-size:0.75rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.05em">Technician</span><div style="margin-top:2px;font-weight:600">${tech}</div></div>
      <div><span style="font-size:0.75rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.05em">Visit Date &amp; Time</span><div style="margin-top:2px">${visitDate}</div></div>
      <div><span style="font-size:0.75rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.05em">Flagged At</span><div style="margin-top:2px">${flagDate}</div></div>
      <div><span style="font-size:0.75rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.05em">Pool Description</span><div style="margin-top:2px">${desc}</div></div>
      <div><span style="font-size:0.75rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.05em">Notes</span><div style="margin-top:2px">${notes}</div></div>
      ${logRow ? `<div><span style="font-size:0.75rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.05em">Log / Priced Rows</span><div style="margin-top:2px;font-family:monospace;font-size:0.85rem">#${logRow} / #${pricedRow || '—'}</div></div>` : ''}
    </div>
    <div style="margin-bottom:0.85rem">
      <span style="font-size:0.75rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.05em">Chemicals Used</span>
      <div style="margin-top:6px">${chemTags}</div>
    </div>
    <div style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center;padding-top:0.5rem;border-top:1px solid var(--border)">
      <select id="unmatched-sel-${row}" style="flex:1;min-width:220px;padding:7px 10px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:0.95rem">
        <option value="">— Select pool to match —</option>
        ${poolOpts}
      </select>
      <button class="adm-new-btn" style="white-space:nowrap" onclick="_resolveUnmatched(${row}, this)">Resolve</button>
    </div>
    <div id="unmatched-err-${row}" style="color:var(--error);font-size:0.85rem;margin-top:0.4rem"></div>
  </div>
</div>`;
  }).join('');

  el.innerHTML = `
<div style="padding:0 0 1rem">
  <div style="display:flex;align-items:baseline;gap:0.5rem;margin-bottom:0.35rem">
    <h3 style="margin:0">Unmatched Submissions</h3>
    <span style="font-size:0.85rem;color:var(--text-muted)">${_unmatchedRows.length} pending</span>
  </div>
  <p style="margin:0 0 1rem;font-size:0.9rem;color:var(--text-muted)">Visits submitted with "Other / Pool not listed". Click a row to expand and match it to the correct pool.</p>
  ${cards}
</div>`;
}

function _unmatchedToggle(row) {
  const detail   = document.getElementById(`unmatched-detail-${row}`);
  const chevron  = document.getElementById(`unmatched-chevron-${row}`);
  if (!detail) return;
  const open = detail.style.display === 'none';
  detail.style.display  = open ? 'block' : 'none';
  if (chevron) chevron.style.transform = open ? 'rotate(180deg)' : '';
}

async function _resolveUnmatched(rowIndex, btn) {
  const sel = document.getElementById(`unmatched-sel-${rowIndex}`);
  const err = document.getElementById(`unmatched-err-${rowIndex}`);
  if (!sel || !sel.value) {
    if (err) err.textContent = 'Select a pool first.';
    return;
  }
  if (err) err.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Saving…';

  try {
    const res = await api({ action: 'resolve_unmatched', token: _s.token, row_index: rowIndex, pool_id: sel.value });
    if (!res.ok) throw new Error(res.error || 'Failed');
    const card = document.getElementById(`unmatched-card-${rowIndex}`);
    if (card) {
      card.style.opacity = '0.5';
      card.innerHTML = `<div style="padding:0.5rem;color:var(--text-muted)">✓ Resolved — matched to <strong>${escHtml(sel.options[sel.selectedIndex].text)}</strong></div>`;
    }
    _unmatchedRows = _unmatchedRows.filter(r => Number(r.rowIndex) !== rowIndex);
    if (!_unmatchedRows.length) {
      setTimeout(() => _renderUnmatchedTab(), 1200);
    }
  } catch(e) {
    if (err) err.textContent = 'Error: ' + String(e.message || e);
    btn.disabled = false;
    btn.textContent = 'Resolve';
  }
}

// ── Startup Companies Tab ────────────────────────────────────────────────────

let _companiesCache = null;
let _companiesSearch = '';

async function _loadAndRenderCompaniesTab() {
  const el = document.getElementById('companies-content');
  if (!el) return;
  el.innerHTML = '<div style="padding:2rem;text-align:center;color:var(--muted)"><div class="spinner"></div></div>';

  try {
    const res = await api({ action: 'get_startup_companies', token: _s.token });
    if (!res.ok) throw new Error(res.error || 'Failed to load companies');
    _companiesCache = res.companies || [];
  } catch(e) {
    el.innerHTML = `<div style="padding:2rem;text-align:center;color:#dc2626">Error: ${escHtml(String(e.message || e))}</div>`;
    return;
  }
  _renderCompaniesTab();
}

function _renderCompaniesTab() {
  const el = document.getElementById('companies-content');
  if (!el) return;

  const sharedFilters = document.getElementById('fin-shared-filters');
  if (sharedFilters) sharedFilters.innerHTML = '';

  const all = _companiesCache || [];
  const q = _companiesSearch.toLowerCase();
  let rows = q
    ? all.filter(c =>
        (c.company_name || '').toLowerCase().includes(q) ||
        (c.contact_name || '').toLowerCase().includes(q) ||
        (c.report_bcc_email || '').toLowerCase().includes(q)
      )
    : all;

  const activeCount = all.filter(c => String(c.active || 'TRUE').toUpperCase() !== 'FALSE').length;
  const withEmail   = all.filter(c => c.report_bcc_email && String(c.active || 'TRUE').toUpperCase() !== 'FALSE').length;

  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.75rem;margin-bottom:1rem">
      <div style="display:flex;gap:1rem;flex-wrap:wrap">
        <div class="clients-op-card clients-op-card--money" style="cursor:default;min-width:140px">
          <span>Active Companies</span><strong>${activeCount}</strong>
        </div>
        <div class="clients-op-card clients-op-card--money" style="cursor:default;min-width:140px">
          <span>With BCC Email</span><strong>${withEmail}</strong>
        </div>
      </div>
      <button class="adm-new-btn" style="background:var(--teal)" onclick="openCompanyModal()">+ Add Company</button>
    </div>
    <div style="margin-bottom:.75rem">
      <input class="si" style="max-width:320px" placeholder="Search companies…"
        value="${escHtml(_companiesSearch)}"
        oninput="_companiesSearch=this.value;_renderCompaniesTab()">
    </div>
    <table class="co-table">
      <thead>
        <tr>
          <th>Company</th>
          <th>Contact</th>
          <th>BCC Email</th>
          <th>Phone</th>
          <th>Status</th>
          <th style="text-align:right">Actions</th>
        </tr>
      </thead>
      <tbody>
        ${rows.length === 0
          ? `<tr><td colspan="6" data-label="" style="text-align:center;padding:2rem;color:var(--muted)">No companies found.</td></tr>`
          : rows.map(c => {
              const isActive = String(c.active || 'TRUE').toUpperCase() !== 'FALSE';
              const statusBadge = isActive
                ? `<span style="background:#d1fae5;color:#065f46;padding:.15rem .55rem;border-radius:99px;font-size:.78rem;font-weight:600">Active</span>`
                : `<span style="background:#f3f4f6;color:#6b7280;padding:.15rem .55rem;border-radius:99px;font-size:.78rem;font-weight:600">Inactive</span>`;
              const emailCell = c.report_bcc_email
                ? `<a href="mailto:${escHtml(c.report_bcc_email)}" style="color:var(--teal);word-break:break-all">${escHtml(c.report_bcc_email)}</a>`
                : `<span style="color:var(--muted)">—</span>`;
              return `<tr>
                <td data-label="Company" style="font-weight:600">
                  ${escHtml(c.company_name || '—')}
                  <span style="display:block;font-size:.72rem;color:var(--muted);font-weight:400">${escHtml(c.pool_company_id || '')}</span>
                </td>
                <td data-label="Contact">${escHtml(c.contact_name || '—')}</td>
                <td data-label="BCC Email">${emailCell}</td>
                <td data-label="Phone">${escHtml(c.phone || '—')}</td>
                <td data-label="Status">${statusBadge}</td>
                <td data-label="Actions" style="text-align:right">
                  <button class="adm-new-btn" style="background:var(--surface);color:var(--text);border:1.5px solid var(--border);font-size:.8rem;padding:.35rem .9rem"
                    onclick='openCompanyModal(${JSON.stringify(c)})'>Edit</button>
                </td>
              </tr>`;
            }).join('')
        }
      </tbody>
    </table>`;
}

function openCompanyModal(company) {
  document.getElementById('co-id').value      = company ? (company.pool_company_id || '') : '';
  document.getElementById('co-name').value    = company ? (company.company_name || '') : '';
  document.getElementById('co-contact').value = company ? (company.contact_name || '') : '';
  document.getElementById('co-email').value   = company ? (company.report_bcc_email || '') : '';
  document.getElementById('co-phone').value   = company ? (company.phone || '') : '';
  document.getElementById('co-notes').value   = company ? (company.notes || '') : '';
  document.getElementById('co-modal-title').textContent = company ? 'Edit Company' : 'Add Company';
  document.getElementById('co-error').style.display = 'none';
  document.getElementById('co-error').textContent = '';

  const deactivateBtn = document.getElementById('co-deactivate-btn');
  if (company && company.pool_company_id) {
    const isActive = String(company.active || 'TRUE').toUpperCase() !== 'FALSE';
    deactivateBtn.style.display = 'inline-flex';
    deactivateBtn.textContent = isActive ? 'Deactivate' : 'Reactivate';
    deactivateBtn.dataset.active = isActive ? 'TRUE' : 'FALSE';
    deactivateBtn.dataset.id = company.pool_company_id;
  } else {
    deactivateBtn.style.display = 'none';
  }

  document.getElementById('co-modal-backdrop').classList.add('open');
  document.getElementById('co-name').focus();
}

function closeCompanyModal(event) {
  if (event && event.target !== document.getElementById('co-modal-backdrop')) return;
  document.getElementById('co-modal-backdrop').classList.remove('open');
}

async function saveCompany() {
  const errEl  = document.getElementById('co-error');
  const saveBtn = document.getElementById('co-save-btn');
  const name   = document.getElementById('co-name').value.trim();
  if (!name) {
    errEl.textContent = 'Company name is required.';
    errEl.style.display = 'block';
    document.getElementById('co-name').focus();
    return;
  }

  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving…';
  errEl.style.display = 'none';

  const company = {
    pool_company_id:  document.getElementById('co-id').value.trim() || undefined,
    company_name:     name,
    contact_name:     document.getElementById('co-contact').value.trim(),
    report_bcc_email: document.getElementById('co-email').value.trim(),
    phone:            document.getElementById('co-phone').value.trim(),
    notes:            document.getElementById('co-notes').value.trim(),
    active:           'TRUE'
  };

  try {
    const res = await api({ action: 'upsert_startup_company', token: _s.token, company });
    if (!res.ok) throw new Error(res.error || 'Save failed');
    document.getElementById('co-modal-backdrop').classList.remove('open');
    _companiesCache = null;
    await _loadAndRenderCompaniesTab();
  } catch(e) {
    errEl.textContent = String(e.message || e);
    errEl.style.display = 'block';
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save';
  }
}

async function deactivateCompany() {
  const btn = document.getElementById('co-deactivate-btn');
  const id  = btn.dataset.id;
  const currentlyActive = btn.dataset.active === 'TRUE';
  const newActive = currentlyActive ? 'FALSE' : 'TRUE';
  const label = currentlyActive ? 'Deactivating…' : 'Reactivating…';
  const confirm_msg = currentlyActive
    ? 'Deactivate this company? They will no longer receive BCC emails for new service reports.'
    : 'Reactivate this company?';

  if (!confirm(confirm_msg)) return;

  btn.disabled = true;
  btn.textContent = label;

  const existing = (_companiesCache || []).find(c => c.pool_company_id === id) || {};
  try {
    const res = await api({ action: 'upsert_startup_company', token: _s.token, company: { ...existing, active: newActive } });
    if (!res.ok) throw new Error(res.error || 'Failed');
    document.getElementById('co-modal-backdrop').classList.remove('open');
    _companiesCache = null;
    await _loadAndRenderCompaniesTab();
  } catch(e) {
    alert('Error: ' + String(e.message || e));
    btn.disabled = false;
    btn.textContent = currentlyActive ? 'Deactivate' : 'Reactivate';
  }
}
