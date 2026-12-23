import * as db from './db.js';
import {
  newProject, upgradeProject, newExpense, uid, today, money, totals, round, validNumber, validateReceipt,
  isBillable, byDateTime, monthBounds, shiftMonth, taxInvoiceDeadline, compact, STATUS
} from './model.js';
import { renderInvoice, presets, escapeHTML as e } from './invoice.js';
import { compressImage, readReceiptFile, isReceiptFile, parseReceipt, parseTollStatement, checkBalanceChain, matchCategory } from './receipt.js';
import { BUILTIN_FORMATS, findFormat, isSheetFormat, fillPattern, checklist, exportFormat, importFormat, receiptFileNames } from './formats.js';
import { mainCard, cardLabel } from './cards.js';
import { sitesOfService } from './places.js';
import { readCalendarFile, suggestShootDays, eventsInRange } from './schedule.js';
import { openBook, analyzeBook, fillWorkbook, renderBookHTML, renderBookPDF, loadTemplate, bytesToBase64, SHEET_CSS, splitRef } from './sheet.js';
import {
  download, receiptFiles, expenseLogCSV, invoiceLines, sheetRowsForPaste, copyRich, zip, fileNames,
  submissionManifest, readSubmission, SUBMISSION_FILE, strToU8
} from './exports.js';

const $ = s => document.querySelector(s);
let state, projects = [], formats = [], events = [], images = new Map();
let tab = 'details', filter = 'all', saveChain = Promise.resolve(), revision = 0, busy = false, messageTimer = null;
let openRows = new Set(), inspectingId = null, touchStartX = 0, touchStartY = 0;
const TABS = ['details', 'work', 'receipts', 'invoice'];

const style = document.createElement('style'); style.textContent = SHEET_CSS; document.head.append(style);

// ---- Small helpers --------------------------------------------------------------------------------
function message(text, persistent = false) {
  const toast = $('#hud-toast'), textEl = $('#hud-toast-text');
  clearTimeout(messageTimer);
  if (!text) { toast.classList.remove('is-visible', 'is-error'); return; }
  textEl.textContent = text;
  toast.classList.remove('is-error', 'is-visible');
  void toast.offsetWidth;                       // restart the animation so a repeated message still shows
  toast.classList.add('is-visible');
  if (!persistent) messageTimer = setTimeout(() => toast.classList.remove('is-visible'), 2800);
}
function fail(error) {
  console.error(error);
  const toast = $('#hud-toast');
  clearTimeout(messageTimer);
  $('#hud-toast-text').textContent = error.message || String(error);
  toast.classList.add('is-visible', 'is-error');
  messageTimer = setTimeout(() => toast.classList.remove('is-visible', 'is-error'), 5000);
}
const setting = key => { try { return localStorage.getItem(`wrapsheet.${key}`) || ''; } catch { return ''; } };
const setSetting = (key, value) => { try { value ? localStorage.setItem(`wrapsheet.${key}`, value) : localStorage.removeItem(`wrapsheet.${key}`); } catch { message('Settings could not be saved.'); } };
const getPath = path => path.split('.').reduce((o, k) => o?.[k], state);
function setPath(path, value) { const parts = path.split('.'); let o = state; for (const p of parts.slice(0, -1)) o = o[p]; o[parts.at(-1)] = value; }
const fmt = () => findFormat(formats, state.formatId);
const cur = () => state.project.currency;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const shortDate = iso => iso ? new Date(iso + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';
function addDays(iso, days) { if (!iso) return ''; const d = new Date(iso + 'T00:00:00'); d.setDate(d.getDate() + Number(days)); return d.toLocaleDateString('en-CA'); }
const TERMS = { due_receipt: 0, net_15: 15, net_30: 30, net_60: 60 };
const dueFrom = (invoiceDate, preset) => preset in TERMS ? addDays(invoiceDate, TERMS[preset]) : null;

// ---- Profile: one per device, shared by every invoice ---------------------------------------------
function loadProfile() {
  try { return JSON.parse(setting('profile') || setting('defaultContractor') || '{}'); } catch { return {}; }
}
function saveProfile(contractor) {
  const { logo, ...rest } = contractor;
  setSetting('profile', JSON.stringify(rest));
  if (logo !== undefined) setSetting('profileLogo', logo);
}
function applyProfile(s) {
  if (s.review) return s;                    // a crew submission keeps the sender's details
  s.contractor = { ...s.contractor, ...loadProfile(), logo: setting('profileLogo') || s.contractor.logo || '' };
  return s;
}

// ---- Saving ---------------------------------------------------------------------------------------
function setSaveStatus(text, color = 'var(--muted)') { const el = $('#save-status'); if (el) { el.textContent = text; el.style.color = color; } }
// Keeps the location filled until you type your own. Clearing the field turns this back on.
function fillLocation() {
  const p = state.project;
  if (state.review || (p.location && !p.locationAuto)) return;
  p.location = sitesOfService(state.expenses, events, fmt().returnLabel || 'return').slice(0, 200);
  p.locationAuto = true;
}
function save() {
  fillLocation();
  const snapshot = structuredClone(state), rev = ++revision;
  snapshot.updatedAt = Date.now();
  setSaveStatus('Saving…');
  saveChain = saveChain.catch(() => { }).then(() => db.put('projects', snapshot)).then(() => {
    if (rev === revision) setSaveStatus('Saved', 'var(--green)');
    const i = projects.findIndex(p => p.id === snapshot.id);
    if (i < 0) projects.push(snapshot); else projects[i] = snapshot;
    updatePicker();
  }).catch(error => { setSaveStatus('Not saved', '#f07c74'); fail(new Error(`Could not save: ${error.message}`)); });
  return saveChain;
}
const projectLabel = p => [p.project.invoiceNumber || p.project.defaultInvoiceNumber, p.project.projectTitle || 'Untitled', p.review ? (p.review.kind === 'share' ? `(shared by ${p.review.from || '—'})` : '(crew submission)') : ''].filter(Boolean).join(' · ');
function updatePicker() {
  const picker = $('#project-picker');
  if (!picker || !state) return;
  const sorted = [...projects].sort((a, b) => (b.project.shootEnd || '').localeCompare(a.project.shootEnd || '') || b.updatedAt - a.updatedAt);
  picker.innerHTML = sorted.map(p => `<option value="${p.id}" ${p.id === state.id ? 'selected' : ''}>${e(projectLabel(p.id === state.id ? state : p))}</option>`).join('');
}

// ---- Format, period and numbering ----------------------------------------------------------------
function invoiceNumberFromPattern() {
  const pattern = fmt().numbering?.pattern;
  if (pattern) state.project.invoiceNumber = fillPattern(pattern, state, fmt());
}
function setMonth(month) {
  if (!/^\d{4}-\d{2}$/.test(month)) return;
  const { start, end } = monthBounds(month);
  Object.assign(state.project, { month, shootStart: start, shootEnd: end, invoiceDate: end });
  const due = dueFrom(end, state.project.termsPreset); if (due) state.project.dueDate = due;
  invoiceNumberFromPattern();
}
// full: switching to this format (take all its defaults). Otherwise only the rules it controls are refreshed.
function applyFormat(format, { full = false } = {}) {
  const p = state.project, d = format.defaults || {};
  state.formatId = format.id;
  for (const [k, v] of Object.entries(d)) if (k !== 'labor' && v !== undefined && (full || ['periodMode', 'taxType', 'taxRate', 'vatOnExpenses'].includes(k))) p[k] = v;
  if (format.crew) {
    const et = format.entityTypes?.[state.contractor.entityType] || format.entityTypes?.freelancer;
    if (et) Object.assign(p, { taxType: et.taxType, taxRate: et.taxRate });
  }
  // Lines a format filled in (and nobody edited) belong to that format; swap them when the format changes.
  if (full && state.labor.every(l => l.auto)) state.labor = (d.labor || []).map(l => ({ id: uid(), ...l, auto: true }));
  if (full && !p.projectTitle && format.kind === 'sheet') p.projectTitle = `${format.name.replace(/\s*\(.*\)$/, '')} ${p.month || ''}`.trim();
  if (p.periodMode === 'month') setMonth(p.month || today().slice(0, 7)); else invoiceNumberFromPattern();
  if (format.timeZone) p.timeZone = format.timeZone;
}

// ---- Summary sidebar ------------------------------------------------------------------------------
function summary() {
  if (!state) return;
  const t = totals(state), c = cur(), f = fmt();
  $('#summary-format').textContent = state.review ? `Reviewing · ${f.name}` : f.name;
  $('#summary-name').textContent = state.project.invoiceNumber || state.project.projectTitle || 'Untitled invoice';
  $('#labor-total').textContent = money(t.labor, c);
  $('#expense-label').textContent = `Expenses (${t.count})`;
  $('#expense-total').textContent = money(t.expenses, c);
  const mode = state.project.taxType;
  $('#tax-label').textContent = mode === 'withholding' ? `Withholding ${state.project.taxRate}%` : mode === 'none' ? 'No tax' : `VAT ${state.project.taxRate}%${state.project.vatOnExpenses ? ' (incl. expenses)' : ''}`;
  $('#tax-total').textContent = mode === 'none' ? '—' : `${t.isWithholding ? '−' : '+'}${money(t.tax, c)}`;
  $('#grand-total').textContent = money(t.total, c);

  const pending = state.expenses.filter(r => r.status === 'pending').length, check = state.expenses.filter(r => r.status === 'check').length;
  const pill = $('#receipt-status-pill');
  if (!state.expenses.length) pill.hidden = true;
  else {
    pill.hidden = false;
    pill.className = `status-indicator-pill ${pending || check ? 'pending' : 'verified'}`;
    pill.textContent = pending || check ? [pending && `${pending} to review`, check && `${check} flagged`].filter(Boolean).join(' · ') : 'All receipts reviewed';
    pill.onclick = pending || check ? () => { filter = pending ? 'pending' : 'check'; go('receipts'); } : null;
  }
  const btn = $('#primary-action-btn');
  btn.textContent = { details: 'Next: work', work: 'Next: receipts', receipts: 'Next: invoice', invoice: matchMedia('(max-width: 760px)').matches ? 'Download .zip' : f.crew && !state.review ? 'Download submission .zip' : 'Download all files .zip' }[tab];
}

// ---- Form building blocks -------------------------------------------------------------------------
const val = path => e(getPath(path) ?? '');
const field = (label, path, type = 'text', extra = '') => `<label>${label}<input data-field="${path}" type="${type}" value="${val(path)}" ${extra}></label>`;
const area = (label, path, extra = '') => `<label class="full">${label}<textarea data-field="${path}" ${extra}>${val(path)}</textarea></label>`;
const select = (label, path, options, extra = '') => `<label>${label}<select data-field="${path}" ${extra}>${options.map(o => {
  const [v, t] = Array.isArray(o) ? o : [o, o];
  return `<option value="${e(v)}" ${String(getPath(path)) === String(v) ? 'selected' : ''}>${e(t)}</option>`;
}).join('')}</select></label>`;
const panel = (title, description, content, extraClass = '', action = '') => `<div class="panel ${extraClass}"><div class="section-head"><div><h2>${title}</h2>${description ? `<p>${description}</p>` : ''}</div>${action}</div>${content}</div>`;

// ---- 1. Details ------------------------------------------------------------------------------------
function detailsView() {
  const f = fmt(), p = state.project, sheet = isSheetFormat(f);
  const userFormats = formats.filter(x => x.kind === 'sheet');
  const formatPanel = panel(`Billing format${f.crew ? note('How you invoice', [['Tax', e(f.entityTypes[state.contractor.entityType]?.note || '')]]) : ''}`, '',
    `<div class="form-grid">
      <label class="full">Format
        <select data-field="formatId">
          <optgroup label="Built in">${BUILTIN_FORMATS.map(x => `<option value="${x.id}" ${x.id === f.id ? 'selected' : ''}>${e(x.name)}</option>`).join('')}</optgroup>
          ${userFormats.length ? `<optgroup label="Client formats">${userFormats.map(x => `<option value="${x.id}" ${x.id === f.id ? 'selected' : ''}>${e(x.name)}</option>`).join('')}</optgroup>` : ''}
        </select>
      </label>
    </div>
    <div class="button-row">
      <label class="file-button" title="A past invoice from the client (.xlsx) or a .wrapformat.json file">Upload client format<input id="format-input" type="file" accept=".xlsx,.json,application/json,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label>
      ${sheet ? `<button data-action="edit-format">Edit format</button>` : ''}
    </div>

    ${f.crew ? `<div class="form-grid" style="margin-top:16px">
      ${select('You invoice as', 'contractor.entityType', Object.entries(f.entityTypes).map(([k, v]) => [k, v.label]))}
      </div>` : ''}`);

  const periodFields = p.periodMode === 'month'
    ? `<label>Month<input data-field="project.month" type="month" value="${e(p.month)}"></label>`
    : `${field('Start date', 'project.shootStart', 'date')}${field('End date', 'project.shootEnd', 'date')}`;
  const hasPattern = Boolean(f.numbering?.pattern);
  const numberHelp = hasPattern && f.numbering.pattern.includes('{num}') ? field('Invoice sequence no.', 'project.sequence', 'number', 'min="1" max="9999" step="1"') : '';
  const detailsPanel = panel('Invoice details', '',
    `<div class="form-grid">
      ${field(f.crew ? 'Production / job' : 'Project title', 'project.projectTitle', 'text', 'maxlength="200" placeholder="e.g. Solo Leveling — November"')}
      ${sheet ? '' : field(f.crew ? 'Billed to' : 'Client', 'project.clientName', 'text', 'maxlength="200"')}
      ${select('Billing period', 'project.periodMode', [['month', 'Calendar month'], ['range', 'Dates']])}
      ${periodFields}
      ${field('Invoice number', 'project.invoiceNumber', 'text', `maxlength="100" placeholder="${e(p.defaultInvoiceNumber)}"`)}
      ${numberHelp}
      ${field('Invoice date', 'project.invoiceDate', 'date')}
      <label>Payment terms
        <span class="split-row">
          <select data-field="project.termsPreset">${[['due_receipt', 'Due on receipt'], ['net_15', 'Net 15'], ['net_30', 'Net 30'], ['net_60', 'Net 60'], ['custom', 'Custom date']].map(([v, t]) => `<option value="${v}" ${p.termsPreset === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
          <input data-field="project.dueDate" type="date" value="${e(p.dueDate)}" aria-label="Due date">
        </span>
      </label>
      ${!sheet || f.sheet.mapping.fields.location ? field('Location / site of services', 'project.location', 'text', 'maxlength="200" placeholder="Automatic"') : ''}
      ${sheet ? '' : select('Currency', 'project.currency', [['KRW', 'KRW'], ['USD', 'USD'], ['EUR', 'EUR']])}
      ${sheet ? '' : area(f.crew ? 'Address of the studio' : 'Client address', 'project.clientAddress')}
      ${sheet || f.crew ? '' : area('Notes on the invoice', 'project.notes')}
    </div>

    ${!state.contractor.name ? `<p class="notice">Add your name and bank details in <a data-action="open-profile">Profile</a>.</p>` : ''}`, '',
    p.periodMode === 'month' && !state.review ? '<button data-action="next-period" title="New invoice for the following month: same client and fee, next number">Start next month →</button>' : '');

  return formatPanel + detailsPanel;
}

// ---- 2. Work --------------------------------------------------------------------------------------
const laborTypes = ['Shoot day', 'Prep day', 'Travel day', 'Half day', 'Overtime (hours)', 'Monthly fee', 'Weekly rate', 'Flat fee', 'Kit & equipment rental', 'Assistant', 'Post-production', 'Other'];
function workView() {
  const step = cur() === 'KRW' ? '1000' : 'any', f = fmt(), mode = state.project.taxType;
  const rows = state.labor.length ? state.labor.map((r, i) => `
      <div class="row-card">
        <div class="row-top">
          <strong>${String(i + 1).padStart(2, '0')} · <span data-row-total="${i}">${money(round(r.rate * r.quantity, cur()), cur())}</span></strong>
          <button class="remove" data-action="remove-labor" data-id="${r.id}">Delete line</button>
        </div>
        <div class="form-grid">
          ${field('Description', `labor.${i}.description`)}
          ${state.project.periodMode === 'month' ? '' : field('Date', `labor.${i}.date`, 'date')}
          ${select('Unit', `labor.${i}.unit`, ['day', 'hour', 'week', 'month', 'flat', 'item', 'km'])}
          ${field('Quantity', `labor.${i}.quantity`, 'number', 'min="0" max="1000000" step="0.5"')}
          ${field(`Rate (${cur()})`, `labor.${i}.rate`, 'number', `min="0" step="${step}"`)}
        </div>
        ${mode === 'none' ? '' : `<label class="check-pill"><input type="checkbox" data-field="labor.${i}.taxable" ${r.taxable ? 'checked' : ''}><span>${mode === 'withholding' ? 'Withholding applies' : 'VAT applies'}</span></label>`}
      </div>`).join('') : '<p class="empty">No work lines yet.</p>';
  const taxLocked = f.crew;
  return panel('Work', '',
    `<div class="inline-action-row">
      <label>Add a line<select id="labor-kind">${laborTypes.map(t => `<option>${t}</option>`).join('')}</select></label>
      <button class="primary" data-action="add-labor">Add line</button>
    </div>
    ${rows}`) +
    panel(`Tax${taxLocked ? note('Tax is set for you', [['Change it', 'Details tab → “You invoice as”.']]) : ''}`, '',
      `<div class="form-grid">
        ${select('Tax', 'project.taxType', [['vat', 'VAT added to the total'], ['withholding', 'Withholding deducted (원천징수)'], ['none', 'No tax']], taxLocked ? 'disabled' : '')}
        ${mode === 'none' ? '' : field('Rate (%)', 'project.taxRate', 'number', `min="0" max="100" step="0.1" ${taxLocked ? 'disabled' : ''}`)}
      </div>
      ${mode === 'vat' ? `<label class="check-pill"><input type="checkbox" data-field="project.vatOnExpenses" ${state.project.vatOnExpenses ? 'checked' : ''} ${taxLocked ? 'disabled' : ''}><span>Also charge VAT on reimbursed expenses</span></label>` : ''}
`);
}

// ---- 3. Receipts ---------------------------------------------------------------------------------
const sortedExpenses = () => state.expenses.map((r, i) => ({ r, i })).sort((a, b) => byDateTime(a.r, b.r));
const shootSuggestions = r => suggestShootDays(events, r.date, r.time, fmt().returnLabel || 'return');

// One status control for every expense row. Clicking the active state again sets it back to "To review".
function statusSeg(r) {
  const b = (s, icon, label) => `<button class="seg-btn seg-${s} ${r.status === s ? 'on' : ''}" data-action="set-status" data-id="${r.id}" data-value="${r.status === s ? 'pending' : s}" title="${label}" aria-label="${label}" aria-pressed="${r.status === s}">${icon}</button>`;
  return `<span class="seg">${b('verified', '✓', 'Looks right')}${b('check', '⚑', 'Flag')}${b('excluded', '✕', "Don't bill")}</span>`;
}
const isToll = r => r.source === 'hipass';
const dayLabel = iso => iso ? new Date(iso + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : 'No date';

function expenseDetail(r, i, names) {
  const suggestions = shootSuggestions(r);
  const shootInput = `<label>Shoot day<input data-field="expenses.${i}.shootDay" list="sd-${r.id}" value="${e(r.shootDay)}">
      <datalist id="sd-${r.id}">${suggestions.map(s => `<option value="${e(s.label)}">`).join('')}</datalist></label>`;
  const chips = !r.shootDay && suggestions.length ? `<div class="chip-row">${suggestions.map(s => `<button class="chip" data-action="apply-shootday" data-id="${r.id}" data-value="${e(s.label)}">${e(s.label)}</button>`).join('')}</div>` : '';
  const notes = field('Notes', `expenses.${i}.notes`, 'text', `placeholder="${r.status === 'check' ? 'What needs confirming?' : ''}"`);
  const extra = `${r.warning ? `<p class="notice">${e(r.warning)}</p>` : ''}${state.review ? reviewLine(r) : ''}`;
  if (isToll(r)) return `<div class="xrow-detail">
      <div class="form-grid three">
        ${field('Date', `expenses.${i}.date`, 'date')}${field('Time', `expenses.${i}.time`, 'time')}${field(`Toll (${cur()})`, `expenses.${i}.total`, 'number', 'min="0" step="any"')}
        ${field('Route', `expenses.${i}.route`)}${shootInput}${notes}
      </div>${chips}${extra}
      <div class="actions">${r.balanceAfter === '' ? '' : `<span class="hint inline">Balance after ${Number(r.balanceAfter).toLocaleString()}</span>`}<button class="remove" data-action="remove-receipt" data-id="${r.id}">Delete trip</button></div>
    </div>`;
  const img = r.receiptId ? images.get(r.receiptId) : null;
  const fileName = r.receiptId ? (names.get(r.receiptId) || img?.name || '') : '';
  return `<div class="xrow-detail receipt-card">
      <div class="thumb-col">
        ${img ? `<img class="receipt-image" src="${e(img.imageThumbnail)}" alt="Receipt" data-inspect-id="${r.id}" title="Open full size">` : '<div class="thumb-empty">No file</div>'}
        ${fileName && isBillable(r) ? `<small class="file-name" title="File name in the receipts folder">${e(fileName)}</small>` : ''}
      </div>
      <div>
        <div class="form-grid three">
          ${field('Date', `expenses.${i}.date`, 'date')}${field('Time', `expenses.${i}.time`, 'time')}${field(`Amount (${cur()})`, `expenses.${i}.total`, 'number', 'min="0" step="any"')}
          ${field('Vendor', `expenses.${i}.vendor`)}
          <label>Category<input data-field="expenses.${i}.category" list="category-list" value="${e(r.category)}"></label>
          <label>Paid by<input data-field="expenses.${i}.paidBy" list="card-list" value="${e(r.paidBy)}" placeholder="e.g. 현대카드 4448"></label>
          ${field('Location', `expenses.${i}.location`)}${shootInput}${notes}
        </div>${chips}${extra}
        <div class="actions">${r.receiptId && setting('apiKey') ? `<button data-action="scan" data-id="${r.id}">Scan again</button>` : ''}${replaceButton(r)}<button class="remove" data-action="remove-receipt" data-id="${r.id}">Delete receipt</button></div>
      </div>
    </div>`;
}

const replaceButton = r => `<label class="file-button">Upload again<input type="file" data-replace="${r.id}" accept="image/*,.pdf" hidden></label>`;
function expenseRow({ r, i }, names) {
  const open = openRows.has(r.id), toll = isToll(r);
  const reading = scanning.has(r.id);
  const unread = !toll && r.source === 'receipt' && r.status !== 'excluded' && (!r.date || !Number(r.total));
  const act = `data-id="${r.id}"`;
  const fix = reading ? '<div class="xrow-fix"><span>Reading…</span></div>'
    : open || toll ? ''
    : unread ? `<div class="xrow-fix"><span>${e(r.warning || 'Date or amount is missing.')}</span>${r.receiptId ? `<button data-inspect-id="${r.id}">Type it in</button>${setting('apiKey') ? `<button data-action="scan" ${act}>Scan again</button>` : ''}` : `<button data-action="toggle-row" ${act}>Type it in</button>`}${replaceButton(r)}</div>`
    : r.warning ? `<div class="xrow-fix"><span>${e(r.warning)}</span>${r.receiptId ? `<button data-inspect-id="${r.id}">View receipt</button>` : ''}</div>` : '';
  const desc = toll ? (r.route || r.vendor) : r.vendor;
  return `<div class="xrow status-${r.status} ${open ? 'open' : ''}" id="exp-${r.id}">
    <div class="xrow-line">
      <button class="xrow-main" data-action="toggle-row" data-id="${r.id}" aria-expanded="${open}">
        <span class="x-time">${e(r.time || '—')}</span>
        <span class="x-kind ${toll ? 'is-toll' : ''}">${toll ? 'Hi-pass' : e(r.category || 'Receipt')}</span>
        <span class="x-desc">${desc ? e(desc) : '<em>No vendor</em>'}</span>
        <span class="x-shoot">${r.shootDay ? e(r.shootDay) : ''}</span>
        <span class="x-amt">${money(Number(r.total) || 0, cur())}</span>
        <span class="x-chev" aria-hidden="true">›</span>
      </button>
      ${statusSeg(r)}
    </div>
    ${fix}
    ${open ? expenseDetail(r, i, names) : ''}
  </div>`;
}

function hipassBar(trips) {
  if (!trips.length) return '';
  const chain = checkBalanceChain(trips.map(({ r }) => ({ date: r.date, time: r.time, amount: Number(r.total), balanceAfter: r.balanceAfter === '' ? '' : Number(r.balanceAfter) })));
  const billed = trips.filter(({ r }) => isBillable(r));
  const notShoot = trips.filter(({ r }) => events.length && !shootSuggestions(r).length);
  const when = x => `${shortDate(x.date)} ${e(x.time)}`;
  const gaps = chain.notes.filter(n => n.kind === 'gap'), topups = chain.notes.filter(n => n.kind === 'topup');
  const chips = [
    chain.checked < 2 ? '<span class="pill">Balance not readable</span>'
      : gaps.length ? `<span class="pill warn">${plural(gaps.length, 'gap')} in balance</span>` : '<span class="pill ok">✓ Balance adds up</span>',
    notShoot.length ? `<span class="pill warn">${plural(notShoot.length, 'trip')} on a no-shoot day</span>` : '',
    topups.length ? `<span class="pill">${plural(topups.length, 'top-up')}</span>` : ''
  ].join('');
  const gapList = gaps.map(n => `<li>${when(n.after)} → ${when(n.at)} · <strong>${n.amount < 0 ? `${money(-n.amount, cur())} missing` : `+${money(n.amount, cur())} unexplained`}</strong></li>`).join('');
  return `<div class="check-row">
      <span class="check-label">Hi-pass</span>
      <span class="check-body">${plural(trips.length, 'trip')} · ${billed.length} billed · ${money(billed.reduce((n, { r }) => n + Number(r.total || 0), 0), cur())}</span>
      <div class="check-strip">${chips}${note('Hi-pass checks', [['Gap', 'The balance jumps, so a trip is missing. Fine if you unticked it on the Hi-pass site.'], ['No-shoot day', 'Not work? Mark it ✕, or untick it on the Hi-pass site and upload the new PDF.'], ['Top-up', 'Automatic recharge. Nothing to do.']])}</div>
      <span class="check-actions"><button class="small" data-action="verify-toll-shootdays" title="Mark every trip on a shoot day as Looks right">✓ Shoot-day trips</button><button class="small remove" data-action="remove-toll">Delete Hi-pass</button></span>
      ${gapList ? `<ul class="gap-list">${gapList}</ul>` : ''}
    </div>`;
}

function receiptsView() {
  const f = fmt(), hasKey = Boolean(setting('apiKey'));
  const all = sortedExpenses();
  const tolls = all.filter(x => isToll(x.r));
  const shown = all.filter(x => filter === 'all' || x.r.status === filter);
  const t = totals(state);
  const periodEvents = eventsInRange(events, state.project.shootStart, state.project.shootEnd);
  const names = receiptFileNames(state, f);
  const usedCards = [...new Set(projects.flatMap(p => p.expenses.map(r => r.paidBy)).concat(state.expenses.map(r => r.paidBy)).filter(Boolean))];

  const days = new Map();
  for (const x of shown) { const k = x.r.date || ''; if (!days.has(k)) days.set(k, []); days.get(k).push(x); }
  const groups = [...days.entries()].sort(([a], [b]) => (a || '0').localeCompare(b || '0')).map(([date, rows]) => {
    const shoots = [...new Set(date ? rows.flatMap(({ r }) => shootSuggestions(r).map(x => x.label)) : [])];
    const billed = rows.filter(({ r }) => isBillable(r)).reduce((n, { r }) => n + Number(r.total || 0), 0);
    return `<section class="day-group">
      <header class="day-head">
        <strong>${e(dayLabel(date))}</strong>
        <span class="day-shoot">${shoots.length ? e(shoots.join(' · ')) : date && events.length ? '<span class="pill warn small">No shoot</span>' : ''}</span>
        <span class="day-sum">${money(billed, cur())}</span>
      </header>
      ${rows.map(x => expenseRow(x, names)).join('')}
    </section>`;
  }).join('') || `<p class="empty">${state.expenses.length ? 'Nothing in this view.' : 'No receipts yet.'}</p>`;

  const count = k => k === 'all' ? all.length : all.filter(x => x.r.status === k).length;
  const filters = [['all', 'All'], ['pending', 'To review'], ['verified', '✓ Looks right'], ['check', '⚑ Flagged'], ['excluded', '✕ Not billed']]
    .map(([k, label]) => `<button class="chip ${filter === k ? 'active' : ''}" data-action="filter" data-value="${k}">${label} <span>${count(k)}</span></button>`).join('');
  const cats = Object.entries(t.categories).map(([k, v]) => `${e(k)} ${v.count} · ${money(v.total, cur())}`).join('<span class="sep">|</span>');

  return panel(`Receipts${note('Receipts', [['Files', 'PDF or photo, including Hi-pass statements. Upload or drop them here.'], ['Billed', '✓ Looks right and ⚑ Flagged. ✕ is left out.'], ['Calendar', 'Add your shoot calendar (.ics) to match expenses to shoot days.']])}`, '',
    `${hasKey ? '' : `<p class="notice">Add a Gemini key in <a data-action="open-settings">Settings</a> to read receipts automatically.</p>`}
    <div class="upload-box" id="receipt-dropzone">
      <div class="button-row">
        <label class="file-button primary">Upload receipts<input id="receipt-input" type="file" accept="image/*,application/pdf,.pdf" multiple></label>
        <label class="file-button mobile-only">Take photo<input id="camera-input" type="file" accept="image/*" capture="environment"></label>
        <button data-action="manual-receipt">Add manually</button>
      </div>
    </div>
    <div class="check-bar">
      <div class="check-row">
        <span class="check-label">Calendar</span>
        <span class="check-body">${events.length ? `${plural(periodEvents.length, 'shoot day')} this period` : 'Not added'}</span>
        <span class="check-actions"><label class="file-button small">${events.length ? 'Replace calendar' : 'Upload calendar'}<input id="ics-input" type="file" accept=".ics,text/calendar,.zip"></label>
        ${events.length ? `<button class="small remove" data-action="clear-calendar">Delete calendar</button>` : ''}</span>
      </div>
      ${hipassBar(tolls)}
    </div>
    <datalist id="category-list">${f.categories.map(c => `<option value="${e(c)}">`).join('')}</datalist>
    <datalist id="card-list">${usedCards.map(c => `<option value="${e(c)}">`).join('')}</datalist>`) +
    `<div class="panel">
      <div class="filter-row">${filters}</div>
      ${cats ? `<p class="category-line">${cats}</p>` : ''}
      <div class="day-list">${groups}</div>
    </div>`;
}

// ---- 4. Invoice -----------------------------------------------------------------------------------
function invoiceView() {
  const f = fmt(), sheet = isSheetFormat(f), p = state.project, t = totals(state);
  const issues = checklist(state, f, { hasFile: id => images.has(id) });
  const blocks = issues.filter(i => i.level === 'block');
  const crewSubmit = f.crew && !state.review;
  const btn = (action, label, ext, primary = false, extra = '') => `<button class="${primary ? 'primary ' : ''}dl-btn" data-action="${action}" ${extra}>${label ? `${label} ` : ''}<span class="ext">${ext}</span></button>`;
  const deliver = sheet
    ? btn('download-all', 'All files', '.zip', true) + btn('download-xlsx', '', '.xlsx') + btn('download-pdf', '', '.pdf') +
      btn('download-receipts', 'Receipts', '.zip') + btn('download-log', 'Expense log', '.csv') + `<button data-action="copy-rows">Copy expense rows</button>`
    : crewSubmit
      ? btn('download-package', 'Submission', '.zip', true, blocks.length ? 'disabled' : '') + btn('download-pdf', '', '.pdf') + btn('download-receipts', 'Receipts', '.zip')
      : btn('download-all', 'All files', '.zip', true) + btn('download-pdf', '', '.pdf') + btn('download-receipts', 'Receipts', '.zip') + btn('download-log', 'Expense log', '.csv');
  const names = fileNames(state, f);
  const issueList = issues.length ? `<ul class="issue-list">${issues.map(i => `<li class="${i.level}">${e(i.text)}</li>`).join('')}</ul>` : '<p class="ok-line">✓ Ready to send</p>';

  const reviewPanel = state.review ? reviewPanelHTML() : '';
  const fileList = [...(sheet ? [['Invoice', e(names.xlsx)]] : []), ['PDF', e(names.pdf)], ['Receipts', `${e(names.folder)}/`], ['Expense log', e(names.log)]];
  const deliverPanel = panel(crewSubmit ? 'Submit to arki pictures' : `Deliverables${note('Files you get', fileList, sheet ? ['Press <em>Copy expense rows</em>.', 'In Google Sheets, click the first expense row.', 'Press ⌘⇧V, then check the totals.'] : [])}`, '',
    `${issueList}<div class="deliver-grid">${deliver}</div>`);

  const taxPanel = (f.taxInvoice?.enabled !== false && sheet && p.taxType === 'vat') ? taxInvoicePanel(t) : '';
  const stylePanel = sheet ? '' : `<details class="panel style-panel"><summary>Invoice style</summary>
      <div class="form-grid" style="margin-top:16px">
        ${select('Layout', 'invoice.templateId', presets.map(x => [x.id, x.name]))}
        <label>Accent<span class="swatch-group">${['#a8c3d0', '#d4a373', '#9aa899', '#c97a7e', '#c8c8c4'].map(c => `<button type="button" class="swatch-btn ${state.invoice.accent === c ? 'active' : ''}" style="background:${c}" data-set-color="${c}" aria-label="Accent ${c}"></button>`).join('')}</span></label>
      </div>
      <label class="check-pill"><input type="checkbox" data-field="invoice.options.showReceiptGallery" ${state.invoice.options.showReceiptGallery ? 'checked' : ''}><span>Add receipt images to the PDF</span></label>
      <label class="check-pill"><input type="checkbox" data-field="invoice.options.showBankInfo" ${state.invoice.options.showBankInfo ? 'checked' : ''}><span>Show bank details</span></label>

    </details>`;
  const previewBlock = `<div class="panel preview-panel">
      <div class="section-head"><div><h2>Preview</h2></div><button data-action="open-preview">Full size</button></div>
      <div class="preview-viewport-box" id="scaler-viewport"><div class="preview-scaler-stage" id="scaler-stage"><div id="invoice-preview"></div></div></div>
    </div>`;
  return reviewPanel + deliverPanel + previewBlock + taxPanel + stylePanel;
}

function taxInvoicePanel(t) {
  const f = fmt(), p = state.project, c = cur();
  const items = f.taxInvoice?.items || ['{labor} ({yyyy}.{mm})', 'Reimbursed Expenses ({yyyy}.{mm})'];
  const rows = [[fillPattern(items[0], state, f), t.labor, t.laborTax]];
  if (p.vatOnExpenses && t.expenses) rows.push([fillPattern(items[1] || 'Reimbursed Expenses', state, f), t.expenses, t.expenseTax]);
  const deadline = taxInvoiceDeadline(p.shootEnd || p.invoiceDate);
  const daysLeft = Math.round((new Date(deadline + 'T23:59:00') - new Date()) / 86400000);
  const cell = (shown, value) => `<button class="copy-cell" data-action="copy-text" data-value="${e(value)}" title="Click to copy">${e(shown)}</button>`;
  return panel(`Tax invoice (Hometax)${note('Hometax', [['When', 'After the invoice is approved.'], ['Copy', 'Click any value.'], ['Amount changed', 'Issue a 수정세금계산서.']])}`, `Dated ${e(p.invoiceDate)} · due ${e(deadline)}${daysLeft >= 0 ? ` (${plural(daysLeft, 'day')} left)` : ' (passed)'}`,
    `<div class="table-scroll"><table class="data-table"><thead><tr><th>Item</th><th class="num">Supply amount</th><th class="num">VAT</th></tr></thead><tbody>
      ${rows.map(([item, supply, vat]) => `<tr><td>${cell(item, item)}</td><td class="num">${cell(money(supply, c), supply)}</td><td class="num">${cell(money(vat, c), vat)}</td></tr>`).join('')}
    </tbody></table></div>
    ${f.taxInvoice?.note ? `<p class="hint pre">${e(f.taxInvoice.note)}</p>` : ''}`);
}

// ---- Review mode (arki checking a crew submission) ---------------------------------------------
function reviewLine(r) {
  return `<div class="review-line"><span>Review:</span>
    <button class="chip ${r.reviewStatus === 'ok' ? 'active' : ''}" data-action="review-mark" data-id="${r.id}" data-value="ok">OK</button>
    <button class="chip ${r.reviewStatus === 'query' ? 'active warn' : ''}" data-action="review-mark" data-id="${r.id}" data-value="query">Query</button>
    <input data-review-note="${r.id}" value="${e(r.reviewNote || '')}" placeholder="Question for the crew member"></div>`;
}
function reviewPanelHTML() {
  const t = totals(state), cl = state.review.claimed || {}, c = cur();
  const row = (label, claimed, actual) => `<tr><td>${label}</td><td class="num">${money(claimed ?? 0, c)}</td><td class="num">${money(actual, c)}</td><td>${Math.abs((claimed ?? 0) - actual) < 1 ? '✓' : '<strong class="warn">Differs</strong>'}</td></tr>`;
  const queries = state.expenses.filter(r => r.reviewStatus === 'query').length, oks = state.expenses.filter(r => r.reviewStatus === 'ok').length;
  const shared = state.review.kind === 'share', who = state.review.from || state.contractor.name || 'them';
  const approved = state.review.approvedAt;
  return panel(shared ? `Shared by ${e(who)}` : `Reviewing ${e(who)}`, `${plural(oks, 'line')} OK · ${queries} ${queries === 1 ? 'query' : 'queries'}${approved ? ` · approved ${e(shortDate(approved.slice(0, 10)))}` : ''}`,
    `<div class="table-scroll"><table class="data-table"><thead><tr><th></th><th class="num">Claimed</th><th class="num">Recalculated</th><th></th></tr></thead><tbody>
      ${row('Work', cl.labor, t.labor)}${row('Expenses', cl.expenses, t.expenses)}${row('Tax', cl.tax, t.tax)}${row('Total', cl.total, t.total)}
    </tbody></table></div>
    <p class="hint">${e(state.contractor.role || '')} · ${e(fmt().entityTypes?.[state.contractor.entityType]?.label || '')} · Business no. ${e(state.contractor.taxId || '—')} · ${e(state.contractor.bankName)} ${e(state.contractor.accountNumber)} (${e(state.contractor.accountHolder || '')})</p>
    <label class="full">Note to ${e(who)}<textarea data-field="review.note">${e(state.review.note || '')}</textarea></label>
    <div class="button-row">
      <button class="${approved ? '' : 'primary'}" data-action="review-approve">${approved ? 'Approved ✓ · Undo' : 'Approve'}</button>
      <button data-action="copy-review">Copy feedback</button>
      <button data-action="go-receipts">Open receipts</button>
    </div>`, approved ? 'approved-panel' : '');
}

// ---- Preview ---------------------------------------------------------------------------------------
let previewCache = { key: '', html: '' };
function invoiceHTML() {
  const f = fmt();
  if (isSheetFormat(f)) {
    const key = JSON.stringify([state.project, state.labor, state.expenses.map(r => [r.date, r.time, r.total, r.category, r.vendor, r.status]), f.id, f.updatedAt]);
    if (previewCache.key === key) return previewCache.html;
    const book = openBook(buildWorkbook(), f.sheet.mapping.sheet);
    previewCache = { key, html: `<div class="sheet-paper">${renderBookHTML(book, { maxCol: f.sheet.mapping.maxCol })}</div>` };
    return previewCache.html;
  }
  return `<div class="invoice-paper" style="--invoice-accent:${e(state.invoice.accent)}">${renderInvoice(state.invoice.templateId, enrichedState())}</div>`;
}
function preview() {
  const el = $('#invoice-preview');
  if (!el) return;
  try { el.innerHTML = invoiceHTML(); } catch (err) { el.innerHTML = `<p class="notice">Preview failed: ${e(err.message)}</p>`; return; }
  requestAnimationFrame(() => {
    const viewport = $('#scaler-viewport'), stage = $('#scaler-stage');
    if (!viewport || !stage) return;
    const natural = el.firstElementChild?.scrollWidth || 680, available = viewport.clientWidth - 24;
    const scale = Math.min(1, available / natural);
    stage.style.width = `${natural}px`;
    stage.style.transform = `scale(${scale})`;
    stage.style.marginBottom = `-${stage.offsetHeight * (1 - scale)}px`;
  });
}
window.addEventListener('resize', () => { if (tab === 'invoice') preview(); });

function enrichedState() {
  return {
    ...state,
    project: { ...state.project, invoiceNumber: state.project.invoiceNumber?.trim() || state.project.defaultInvoiceNumber },
    expenses: state.expenses.map((r, i) => ({ ...r, _i: i, imageThumbnail: images.get(r.receiptId)?.imageThumbnail || '' }))
  };
}

// ---- Rendering -------------------------------------------------------------------------------------
function render() {
  if (!state) return;
  const scroll = window.scrollY;
  $('#view').innerHTML = { details: detailsView, work: workView, receipts: receiptsView, invoice: invoiceView }[tab]();
  document.querySelectorAll('[data-tab]').forEach(b => { b.classList.toggle('active', b.dataset.tab === tab); b.setAttribute('aria-current', b.dataset.tab === tab ? 'step' : 'false'); });
  summary();
  if (tab === 'invoice') preview();
  if (tab === 'receipts') initDropzone();
  window.scrollTo(0, scroll);
}
async function go(next) {
  if (busy) return;
  await saveChain;
  tab = next; location.hash = next; message('');
  render(); window.scrollTo(0, 0);
}

function updateField(path, value, el) {
  const old = getPath(path);
  if (el?.type === 'number') {
    const max = path === 'project.taxRate' ? 100 : path.endsWith('.quantity') ? 1e6 : 1e12;
    if (value === '' && /^expenses\./.test(path)) { setPath(path, ''); save(); summary(); return; }
    if (!validNumber(value, max)) throw new Error('Enter a valid number.');
    value = Number(value);
    if (path.endsWith('.rate') || /^expenses\.\d+\.total$/.test(path)) value = round(value, cur());
  }
  if (path.startsWith('contractor.')) {          // the profile is shared by every invoice
    setPath(path, value);
    if (!state.review) saveProfile(state.contractor);
  } else setPath(path, value);
  if (/^expenses\.\d+\.route$/.test(path)) state.expenses[Number(path.split('.')[1])].vendor = `하이패스 ${value}`.trim();
  const typed = /^expenses\.(\d+)\.(date|total)$/.exec(path);
  if (typed) { const x = state.expenses[Number(typed[1])]; if (x.date && Number(x.total) && /^(Not read|Could not read)/.test(x.warning || '')) x.warning = ''; }
  if (/^expenses\.\d+\.paidBy$/.test(path)) state.expenses[Number(path.split('.')[1])].cardTyped = true;
  if (path.startsWith('labor.')) delete state.labor[Number(path.split('.')[1])].auto;

  const p = state.project;
  if (path === 'project.location') p.locationAuto = !value;
  if (path === 'project.month') setMonth(value);
  if (path === 'project.sequence') invoiceNumberFromPattern();
  if (path === 'project.periodMode' && value === 'month') setMonth(p.month || (p.shootStart || today()).slice(0, 7));
  if (path === 'project.taxType' && old !== value) p.taxRate = value === 'withholding' ? 3.3 : value === 'vat' ? 10 : 0;
  if (path === 'project.termsPreset' && value !== 'custom') { const due = dueFrom(p.invoiceDate, value); if (due) p.dueDate = due; }
  if (path === 'project.invoiceDate' && p.termsPreset !== 'custom') { const due = dueFrom(value, p.termsPreset); if (due) p.dueDate = due; }
  if (path === 'project.dueDate' && value !== dueFrom(p.invoiceDate, p.termsPreset)) p.termsPreset = 'custom';
  if (path === 'contractor.entityType') applyFormat(fmt());
  save(); summary();
  if (path.startsWith('labor.')) {
    const i = Number(path.split('.')[1]), r = state.labor[i], cell = document.querySelector(`[data-row-total="${i}"]`);
    if (cell && r) cell.textContent = money(round(r.rate * r.quantity, cur()), cur());
  }
}
// Fields whose change reshapes the page.
const RERENDER = /^(formatId|project\.(month|periodMode|taxType|termsPreset|invoiceDate|sequence|shootStart|shootEnd|vatOnExpenses)|contractor\.entityType|expenses\.\d+\.(date|time|category|total|shootDay)|invoice\.)/;

// ---- Receipts: upload, read, statuses --------------------------------------------------------------
async function storeReceiptFile(file, invoiceId) {
  const rec = await readReceiptFile(file);
  rec.id = uid(); rec.projectId = invoiceId;
  await db.put('receipts', rec);
  return rec;
}
function autoShootDay(x, format = fmt()) {
  const s = suggestShootDays(events, x.date, x.time, format.returnLabel || 'return');
  // Before 06:00 it is usually the trip home from the previous day's shoot; otherwise that day's shoot.
  const early = x.time && x.time < '06:00';
  const pick = (early && s.find(o => o.kind === 'return')) || s.find(o => o.kind === 'same') || s[0];
  return pick ? pick.label : '';
}
/** A new calendar replaces old matches: all of the open invoice, and other invoices' receipts on dates it covers. */
async function rematchShootDays() {
  const first = events.reduce((d, x) => x.date < d ? x.date : d, '9999'), last = events.reduce((d, x) => x.endDate > d ? x.endDate : d, '');
  const openId = state.id;
  let changed = 0;
  for (const invoiceId of new Set([openId, ...projects.map(p => p.id)])) {
    const doc = invoiceId === openId ? state : projects.find(p => p.id === invoiceId);
    if (!doc || doc.review) continue;                    // someone else's shared invoice keeps their matches
    const format = findFormat(formats, doc.formatId);
    const applies = r => invoiceId === openId || (r.date >= first && r.date <= last);
    if (invoiceId !== openId && !doc.expenses.some(r => applies(r) && autoShootDay(r, format) !== r.shootDay)) continue;
    await editInvoice(invoiceId, d => {
      for (const r of d.expenses.filter(applies)) { const next = autoShootDay(r, format); if (next !== r.shootDay) { r.shootDay = next; changed++; } }
    });
  }
  return changed;
}
/** Write every card the same way, using the card you use most for lines that lack its digits. */
async function tidyCards() {
  const openId = state.id, docs = [state, ...projects.filter(p => p.id !== openId)].filter(p => !p.review);
  const main = mainCard(docs.flatMap(p => p.expenses));
  for (const doc of docs) {
    if (!doc.expenses.some(r => cardLabel(r, main) !== String(r.paidBy || '').trim())) continue;
    await editInvoice(doc.id, d => { for (const r of d.expenses) r.paidBy = cardLabel(r, main); });
  }
}
const looksLikeToll = name => /hipass|hi-pass|하이패스/i.test(name);
// Redraw without interrupting whatever is being typed.
function renderKeepingFocus() {
  const el = document.activeElement, key = el?.dataset?.field, value = el?.value;
  const at = key && el.type === 'text' ? [el.selectionStart, el.selectionEnd] : null;
  render();
  const next = key && document.querySelector(`[data-field="${key}"]`);
  if (!next) return;
  next.value = value; next.focus({ preventScroll: true });
  if (at) next.setSelectionRange(...at);
}
// Receipts are read in the background, a few at a time, so every step stays usable.
// Each job remembers its invoice, so results land there even if another one is open by then.
const READERS = 3;
const readQueue = [], batches = new Map();     // invoiceId -> { total, done, read, failed }
let readers = 0;

// One change to stored invoices at a time, so opening an invoice never races a finished receipt.
let gate = Promise.resolve();
const locked = fn => { const run = gate.then(fn); gate = run.catch(() => { }); return run; };

/** Apply a change to an invoice, whether it is the open one or not. False if it was deleted. */
const editInvoice = (invoiceId, mutate) => locked(async () => {
  if (state.id === invoiceId) {
    mutate(state);
    await save();
    if (tab === 'receipts' || tab === 'invoice') renderKeepingFocus(); else summary();
    return true;
  }
  await saveChain;
  const doc = projects.some(p => p.id === invoiceId) && await db.get('projects', invoiceId);
  if (!doc) return false;
  mutate(doc); doc.updatedAt = Date.now();
  await db.put('projects', doc);
  projects[projects.findIndex(p => p.id === invoiceId)] = doc;
  updatePicker();
  return true;
});

async function handleUpload(files) {
  files = [...files].filter(isReceiptFile);
  if (!files.length) return message('Choose PDF or image files.');
  const f = fmt(), invoiceId = state.id;
  const batch = batches.get(invoiceId) || { total: 0, done: 0, read: 0, failed: 0 };
  batch.total += files.length; batches.set(invoiceId, batch);
  readQueue.push(...files.map(file => ({ file, invoiceId, format: f, currency: cur() })));
  filter = 'all'; message(''); render(); showProgress();
  while (readers < Math.min(READERS, readQueue.length)) runReader();
}

async function runReader() {
  readers++;
  try {
    while (readQueue.length) {
      const job = readQueue.shift(), batch = batches.get(job.invoiceId);
      if (!batch) continue;                                    // its invoice was deleted
      try { await readOne(job, batch); } catch (err) { batch.failed++; fail(err); }
      batch.done++;
      if (batch.done === batch.total && batches.get(job.invoiceId) === batch) {
        batches.delete(job.invoiceId);
        message(setting('apiKey') ? `${plural(batch.total, 'file')} added · ${batch.read} read${batch.failed ? ` · ${batch.failed} need typing` : ''}.` : `${plural(batch.total, 'file')} added. Type in the details.`);
      }
      showProgress();
      if (!batches.has(job.invoiceId)) await tidyCards();
    }
  } finally { readers--; }
}

// The free Gemini tier limits requests per minute, so a refused read waits and tries once more.
async function withRetry(fn, waits = [15000, 30000, 60000]) {
  for (let n = 0; ; n++) {
    try { return await fn(); } catch (err) {
      if (n >= waits.length || !/429|503|RESOURCE_EXHAUSTED|overloaded/i.test(err.message)) throw err;
      await new Promise(done => setTimeout(done, waits[n]));
    }
  }
}

async function readOne({ file, invoiceId, format, currency }, batch) {
  const apiKey = setting('apiKey');
  const rec = await storeReceiptFile(file, invoiceId);
  if (looksLikeToll(file.name)) { await tollFromRecord(rec, invoiceId, format, currency); batch.read++; return; }
  let items = [{}], ok = false;
  if (apiKey && navigator.onLine) {
    try { items = await withRetry(() => parseReceipt(rec, apiKey, { currency, categories: format.categories })); ok = true; }
    catch (err) { items = [{ warning: unreadNote(err) }]; batch.failed++; }
  }
  if (items[0]?.documentType === 'toll_statement') { await tollFromRecord(rec, invoiceId, format, currency); batch.read++; return; }
  if (ok) batch.read++;
  const added = await editInvoice(invoiceId, doc => {
    if (state.id === doc.id) images.set(rec.id, rec);
    for (const item of items) {
      const x = newExpense({ ...item, receiptId: rec.id, source: 'receipt', currency, status: 'pending' });
      x.shootDay = autoShootDay(x, format);
      doc.expenses.push(x);
    }
  });
  if (!added) await db.remove('receipts', rec.id);
}

async function tollFromRecord(rec, invoiceId, format, currency) {
  const apiKey = setting('apiKey');
  if (!apiKey) throw new Error('Hi-pass statements need a Gemini key (Settings).');
  const { cardLast4, trips } = await withRetry(() => parseTollStatement(rec, apiKey));
  if (!trips.length) throw new Error('No trips found. Is this the 사용내역 확인증?');
  const target = state.id === invoiceId ? state : projects.find(p => p.id === invoiceId);
  if (!target) return db.remove('receipts', rec.id);
  if (target.expenses.some(r => r.source === 'hipass') && !confirm(`Replace the Hi-pass statement on "${projectLabel(target)}" with ${rec.name}?`)) return db.remove('receipts', rec.id);
  const category = matchCategory('Toll', format.categories) || 'Toll';
  const added = await editInvoice(invoiceId, doc => {
    const existing = doc.expenses.filter(r => r.source === 'hipass');
    for (const old of existing) if (old.receiptId && !doc.expenses.some(r => r.receiptId === old.receiptId && r.source !== 'hipass')) { if (state.id === doc.id) images.delete(old.receiptId); db.remove('receipts', old.receiptId).catch(() => { }); }
    if (existing.length && state.id === doc.id && $('#receipt-inspect-modal').open) $('#receipt-inspect-modal').close();
    doc.expenses = doc.expenses.filter(r => r.source !== 'hipass');
    if (state.id === doc.id) images.set(rec.id, rec);
    for (const t of trips) {
      const route = [t.entry, t.exit].filter(Boolean).join(' → ');
      const x = newExpense({ receiptId: rec.id, source: 'hipass', date: t.date, time: t.time, vendor: `하이패스 ${route}`.trim(), route, total: t.amount, vat: 0, category, paidBy: cardLast4 ? `하이패스 ${cardLast4}` : '하이패스', balanceAfter: t.balanceAfter, currency, status: 'pending' });
      x.shootDay = autoShootDay(x, format);
      doc.expenses.push(x);
    }
  });
  if (!added) await db.remove('receipts', rec.id);
}

/** A small bar that follows you to every step while receipts are being read. */
function showProgress() {
  const chip = $('#read-progress'), all = [...batches.values()];
  chip.hidden = !all.length;
  if (!all.length) return;
  const total = all.reduce((n, b) => n + b.total, 0), done = all.reduce((n, b) => n + b.done, 0);
  $('#read-progress-text').textContent = `Reading receipts · ${done} of ${total}`;
  $('#read-progress-bar').style.width = `${Math.round(done / total * 100)}%`;
}
$('#read-progress').addEventListener('click', () => (async () => {
  const [invoiceId] = batches.keys();
  if (!invoiceId || busy) return;
  if (state.id !== invoiceId) await loadProject(invoiceId);
  await go('receipts');
})().catch(fail));
// Files still waiting to be read are lost if the page closes.
window.addEventListener('beforeunload', ev => { if (batches.size) { ev.preventDefault(); ev.returnValue = ''; } });

const scanning = new Set();   // receipt lines being read again
const unreadNote = err => `Not read: ${/429|RESOURCE_EXHAUSTED/i.test(err.message) ? 'Gemini’s limit was reached. Try again in a minute.'
  : /API.?key|\((401|403)\)/i.test(err.message) ? 'check your Gemini key in Settings.'
  : /fetch|network/i.test(err.message) ? 'no internet connection.'
  : 'Gemini couldn’t read this file.'}`;

async function rescan(id) {
  const invoiceId = state.id, apiKey = setting('apiKey'), format = fmt(), currency = cur();
  const receiptId = state.expenses.find(x => x.id === id)?.receiptId;
  if (!apiKey) throw new Error('Add a Gemini key in Settings first.');
  const rec = images.get(receiptId);
  if (!rec || scanning.has(id)) return;
  scanning.add(id); render();
  let item, problem;
  try { [item] = await withRetry(() => parseReceipt(rec, apiKey, { currency, categories: format.categories, fresh: true })); }
  catch (err) { problem = err; }
  finally { scanning.delete(id); }
  if (item?.documentType === 'toll_statement') {
    await editInvoice(invoiceId, doc => { doc.expenses = doc.expenses.filter(x => x.id !== id); });
    return tollFromRecord(rec, invoiceId, format, currency);
  }
  await editInvoice(invoiceId, doc => {
    const r = doc.expenses.find(x => x.id === id);
    if (!r || r.receiptId !== receiptId) return;          // deleted or given another file meanwhile
    if (problem) { r.warning = unreadNote(problem); return; }
    Object.assign(r, Object.fromEntries(Object.entries(item).filter(([, v]) => v !== '' && v !== undefined)), { status: 'pending', warning: item.warning || '' });
    if (!r.shootDay) r.shootDay = autoShootDay(r, format);
  });
  await tidyCards();
  message(problem ? unreadNote(problem) : 'Read again.');
}

/** Swap one line's file for a new upload, then read it. */
async function replaceReceipt(id, file) {
  if (!isReceiptFile(file)) throw new Error('Choose a PDF or image file.');
  const invoiceId = state.id;
  const rec = await storeReceiptFile(file, invoiceId);
  await editInvoice(invoiceId, doc => {
    const r = doc.expenses.find(x => x.id === id);
    if (!r) return;
    const old = r.receiptId;
    r.receiptId = rec.id; r.warning = '';
    if (state.id === doc.id) images.set(rec.id, rec);
    if (old && !doc.expenses.some(x => x.receiptId === old)) { images.delete(old); db.remove('receipts', old).catch(() => { }); }
  });
  if (state.id === invoiceId && setting('apiKey') && navigator.onLine) await rescan(id);
  else message('File replaced.');
}
async function setStatus(id, status) {
  const r = state.expenses.find(x => x.id === id);
  if (!r) return;
  if (status === 'verified' || status === 'check') validateReceipt(r, cur());
  if (status === 'check' && !r.notes.trim()) r.notes = 'Confirm this is a work expense';
  r.status = status;
  await save();
}

// ---- Building deliverables -------------------------------------------------------------------------
function buildWorkbook() {
  const f = fmt(), p = state.project, t = totals(state);
  const lines = invoiceLines(state, f);
  return fillWorkbook(loadTemplate(f.sheet.base64), f.sheet.mapping, {
    fields: { invoiceDate: p.invoiceDate, invoiceNumber: p.invoiceNumber || p.defaultInvoiceNumber, location: p.location || '', dueDate: f.sheet.mapping.fields.dueDate ? p.dueDate : undefined },
    lines, roundTax: f.roundTax !== false, alignMoney: f.alignMoney !== false,
    results: { labor: t.labor, expenses: t.expenses, tax: t.tax, total: t.total, count: lines.reduce((n, l) => n + Number(l.qty || 0), 0) }
  });
}
async function invoicePdfBytes() {
  if (!window.html2pdf) throw new Error('The PDF engine is still loading. Try again in a moment.');
  if (isSheetFormat(fmt())) return sheetPdfBytes();
  const root = document.createElement('div');
  root.className = 'pdf-export-root';
  root.innerHTML = invoiceHTML();
  document.body.append(root);
  try {
    await document.fonts.ready;
    await Promise.all([...root.querySelectorAll('img')].map(img => img.decode().catch(() => { })));
    const width = root.firstElementChild.scrollWidth;
    return await window.html2pdf().set({
      margin: isSheetFormat(fmt()) ? [8, 6, 8, 6] : [12, 10, 14, 10],
      image: { type: 'jpeg', quality: 0.96 },
      html2canvas: { scale: 2, backgroundColor: '#ffffff', scrollX: 0, scrollY: 0, x: 0, y: 0, windowWidth: width + 40 },
      jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
      pagebreak: { mode: ['css', 'legacy'], avoid: ['tr', 'h2', 'figure', '.invoice-totals'] }
    }).from(root.firstElementChild).outputPdf('arraybuffer');
  } finally { root.remove(); }
}
/** Spreadsheet formats: write the sheet onto A4 pages as text and lines. */
async function sheetPdfBytes() {
  const f = fmt();
  const dummy = document.createElement('div'); dummy.style.height = '1px'; document.body.append(dummy);
  const pdf = await window.html2pdf().set({ margin: 0, jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait', compress: true } }).from(dummy).toPdf().get('pdf');
  dummy.remove();
  await renderBookPDF(openBook(buildWorkbook(), f.sheet.mapping.sheet), pdf, { maxCol: f.sheet.mapping.maxCol });
  pdf.deletePage(1);
  return pdf.output('arraybuffer');
}
const getRecord = async id => images.get(id) || db.get('receipts', id);
function requireBasics() {
  const f = fmt();
  if (!state.contractor.name?.trim() && !isSheetFormat(f)) throw new Error('Add your name in Profile before exporting.');
  if (!state.labor.length && !state.expenses.some(isBillable)) throw new Error('Add work or receipts first.');
}
async function withBusy(label, fn) {
  if (busy) return; busy = true; message(label, true);
  try { await fn(); } finally { busy = false; }
}

// ---- Actions -----------------------------------------------------------------------------------------
const actions = {
  'add-labor': async () => {
    const kind = $('#labor-kind').value;
    const unit = /month/i.test(kind) ? 'month' : /week/i.test(kind) ? 'week' : /flat/i.test(kind) ? 'flat' : /hour/i.test(kind) ? 'hour' : /rental/i.test(kind) ? 'item' : 'day';
    state.labor.push({ id: uid(), type: kind, description: kind, date: state.project.shootStart || today(), quantity: 1, rate: 0, unit, taxable: state.project.taxType !== 'none' });
    await save(); render();
  },
  'remove-labor': async id => { state.labor = state.labor.filter(r => r.id !== id); await save(); render(); },
  'manual-receipt': async () => {
    const x = newExpense({ date: state.project.periodMode === 'month' ? '' : today(), currency: cur(), source: 'manual', status: 'pending' });
    state.expenses.push(x); openRows.add(x.id);
    filter = 'all'; await save(); render();
    document.getElementById(`exp-${x.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  },
  'set-status': async (id, value) => {
    const viewing = $('#receipt-inspect-modal').open, expanded = openRows.has(id);
    // Note the next one before marking, since marking can move this one out of the current filter.
    const order = (viewing ? inspectable() : sortedExpenses().filter(x => filter === 'all' || x.r.status === filter)).map(x => x.r.id);
    const next = order[order.indexOf(id) + 1];
    await setStatus(id, value);
    const advance = value !== 'pending';          // unmarking stays put
    if (advance && !viewing && expanded) { openRows.delete(id); if (next) openRows.add(next); }
    render();
    if (viewing) {
      if (advance && next) openInspector(next);
      else if (advance) { $('#receipt-inspect-modal').close(); message('That was the last one.'); }
      else openInspector(id);
    } else if (advance && expanded && next) document.getElementById(`exp-${next}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  },
  'remove-receipt': async id => {
    const r = state.expenses.find(x => x.id === id);
    if (!r || !confirm(r.source === 'hipass' ? 'Delete this Hi-pass trip?' : 'Delete this receipt and its file?')) return;
    state.expenses = state.expenses.filter(x => x.id !== id);
    if (r.receiptId && !state.expenses.some(x => x.receiptId === r.receiptId)) { images.delete(r.receiptId); db.remove('receipts', r.receiptId).catch(() => { }); }
    await save(); render();
  },
  'apply-shootday': async (id, value) => { const r = state.expenses.find(x => x.id === id); r.shootDay = value; await save(); render(); },
  'filter': async (_, value) => { filter = value; render(); },
  'toggle-row': async id => { openRows.has(id) ? openRows.delete(id) : openRows.add(id); render(); },
  'scan': rescan,
  'verify-toll-shootdays': async () => {
    let n = 0, skipped = 0;
    for (const r of state.expenses.filter(r => r.source === 'hipass' && r.status === 'pending')) {
      if (!events.length || shootSuggestions(r).length) { r.status = 'verified'; if (!r.shootDay) r.shootDay = autoShootDay(r); n++; } else skipped++;
    }
    await save(); render(); message(`${plural(n, 'trip')} marked ✓${skipped ? ` · ${skipped} on no-shoot days left to you` : ''}.`);
  },
  'remove-toll': async () => {
    if (!confirm('Delete all Hi-pass trips from this invoice?')) return;
    for (const r of state.expenses.filter(r => r.source === 'hipass')) if (r.receiptId) { images.delete(r.receiptId); db.remove('receipts', r.receiptId).catch(() => { }); }
    state.expenses = state.expenses.filter(r => r.source !== 'hipass'); await save(); render();
  },
  'clear-calendar': async () => { if (!confirm('Delete the shoot calendar from this device?')) return; await db.clear('schedule'); events = []; render(); if ($('#settings').open) openSettings(); },
  'open-settings': () => openSettings(),
  'open-profile': () => openProfile(),
  'go-receipts': () => go('receipts'),
  'open-preview': () => { $('#preview-modal-content').innerHTML = invoiceHTML(); $('#preview-modal').showModal(); },
  'copy-text': async (_, value, btn) => {
    await navigator.clipboard.writeText(value);
    message(`Copied: ${value}`);
    document.querySelectorAll('.copy-cell.copied').forEach(x => x.classList.remove('copied'));
    btn?.classList.add('copied');
  },

  'download-xlsx': () => withBusy('Building spreadsheet…', async () => { requireBasics(); download(buildWorkbook(), fileNames(state, fmt()).xlsx); message('Spreadsheet downloaded.'); }),
  'download-pdf': () => withBusy('Rendering PDF…', async () => { requireBasics(); download(await invoicePdfBytes(), fileNames(state, fmt()).pdf, 'application/pdf'); message('PDF downloaded.'); }),
  'download-log': async () => { download(new Blob([expenseLogCSV(state, fmt(), images)], { type: 'text/csv;charset=utf-8' }), fileNames(state, fmt()).log); },
  'download-receipts': () => withBusy('Collecting receipts…', async () => {
    const files = await receiptFiles(state, fmt(), getRecord), folder = fileNames(state, fmt()).folder;
    if (!files.length) throw new Error('No verified receipts with files yet.');
    download(zip(files.map(f => ({ path: `${folder}/${f.name}`, bytes: f.bytes }))), `${folder}.zip`, 'application/zip');
    message(`${plural(files.length, 'receipt file')} in ${folder}.zip.`);
  }),
  'copy-rows': async () => { const rows = sheetRowsForPaste(state, fmt()); await copyRich(rows); message(`${plural(rows.count, 'row')} copied (${rows.columns.length} columns).`); },
  'download-all': () => withBusy('Preparing files…', async () => {
    requireBasics();
    const f = fmt(), n = fileNames(state, f), base = (state.project.invoiceNumber || 'invoice').replace(/[\\/:*?"<>|]/g, '_');
    const entries = [{ path: `${base}/${n.pdf}`, bytes: new Uint8Array(await invoicePdfBytes()) }, { path: `${base}/${n.log}`, bytes: strToU8(expenseLogCSV(state, f, images)) }];
    if (isSheetFormat(f)) entries.unshift({ path: `${base}/${n.xlsx}`, bytes: buildWorkbook() });
    const billed = new Set(receiptFileNames(state, f).keys());
    const files = await receiptFiles(state, f, getRecord, { all: true });
    // Unbilled receipts stay out of the receipts folder you hand in, but are kept so the invoice reopens complete.
    for (const file of files) entries.push({ path: `${base}/${billed.has(file.receiptId) ? n.folder : '_not_billed'}/${file.name}`, bytes: file.bytes });
    entries.push({ path: `${base}/${SUBMISSION_FILE}`, bytes: strToU8(JSON.stringify(submissionManifest(state, f, files, { kind: 'archive', includeFormat: true }))) });
    download(zip(entries), `${base}.zip`, 'application/zip');
    message('Everything downloaded as one zip.');
  }),
  'share-invoice': () => withBusy('Preparing the shared file…', async () => {
    requireBasics();
    const f = fmt(), n = fileNames(state, f);
    const base = `wrapsheet_${(state.project.invoiceNumber || state.project.defaultInvoiceNumber).replace(/[\\/:*?"<>|]/g, '_')}`;
    const files = await receiptFiles(state, f, getRecord, { all: true });
    const entries = [
      { path: `${base}/${n.pdf}`, bytes: new Uint8Array(await invoicePdfBytes()) },
      ...files.map(x => ({ path: `${base}/receipts/${x.name}`, bytes: x.bytes })),
      { path: `${base}/${SUBMISSION_FILE}`, bytes: strToU8(JSON.stringify(submissionManifest(state, f, files, { kind: 'share', includeFormat: true }))) }
    ];
    download(zip(entries), `${base}.zip`, 'application/zip');
    message('Shared file saved. Send it any way you like.');
  }),
  'review-approve': async () => { state.review.approvedAt = state.review.approvedAt ? null : new Date().toISOString(); await save(); render(); },
  'download-package': () => withBusy('Building submission…', async () => {
    const f = fmt(), blocks = checklist(state, f, { hasFile: id => images.has(id) }).filter(i => i.level === 'block');
    if (blocks.length) throw new Error(blocks[0].text);
    const n = fileNames(state, f), base = n.package.replace(/\.zip$/, '');
    const files = await receiptFiles(state, f, getRecord);
    const entries = [
      { path: `${base}/${n.pdf}`, bytes: new Uint8Array(await invoicePdfBytes()) },
      { path: `${base}/${n.log}`, bytes: strToU8(expenseLogCSV(state, f, images)) },
      ...files.map(x => ({ path: `${base}/receipts/${x.name}`, bytes: x.bytes })),
      { path: `${base}/${SUBMISSION_FILE}`, bytes: strToU8(JSON.stringify(submissionManifest(state, f, files), null, 1)) }
    ];
    download(zip(entries), n.package, 'application/zip');
    message('Submission package downloaded. Send it to arki pictures.');
  }),
  'next-period': async () => { await saveChain; await startNextMonth(state); },
  'delete-project': async () => {
    if (!confirm(`Delete "${projectLabel(state)}"?\nThis can't be undone.\n\nTo keep a copy, cancel and use "Download all files" first.`)) return;
    batches.delete(state.id); showProgress();
    for (const r of state.expenses) if (r.receiptId) await db.remove('receipts', r.receiptId).catch(() => { });
    await db.remove('projects', state.id);
    projects = projects.filter(p => p.id !== state.id);
    if (projects.length) await loadProject(projects.sort((a, b) => b.updatedAt - a.updatedAt)[0].id); else await createProject(fmt());
    message('Invoice deleted.');
  },
  'edit-format': async () => { const out = await openFormatEditor(fmt()); if (out) { await saveFormat(out); message('Format saved.'); } },
  'settings-edit-format': async id => {
    $('#settings').close();
    const out = await openFormatEditor(formats.find(x => x.id === id));
    if (out) { await saveFormat(out, { use: state.formatId === id }); message('Format saved.'); }
    openSettings('formats');
  },
  'open-review': async id => { $('#settings').close(); await loadProject(id); tab = 'invoice'; render(); },
  'settings-export-format': async id => { const f = formats.find(x => x.id === id); download(new Blob([exportFormat(f)], { type: 'application/json' }), `${f.name.replace(/[^\p{L}\p{N}_-]+/gu, '_')}.wrapformat.json`); },
  'settings-delete-format': async id => { if (await deleteFormat(id)) { openSettings(); message('Format deleted.'); } },
  'new-delete-format': async id => { if (await deleteFormat(id)) { openNewInvoice(); message('Format deleted.'); } },
  'test-key': testKey,
  'backup': downloadBackup,
  'review-mark': async (id, value) => { const r = state.expenses.find(x => x.id === id); r.reviewStatus = r.reviewStatus === value ? '' : value; await save(); render(); },
  'copy-review': async () => {
    const lines = state.expenses.filter(r => r.reviewStatus === 'query').sort(byDateTime).map(r => `- ${r.date} ${r.vendor} ${money(Number(r.total) || 0, cur())}: ${r.reviewNote || 'please check'}`);
    const text = [`Hi ${state.contractor.name || ''},`, '', state.review.note || 'Thanks for your invoice. A few questions before we approve it:', '', ...lines, '', 'Please send an updated package when ready.'].join('\n');
    await navigator.clipboard.writeText(text); message('Feedback copied.');
  }
};

// ---- Dialogs ---------------------------------------------------------------------------------------
function openProfile() {
  const c = { ...state.contractor };
  const f = (label, key, type = 'text', extra = '') => `<label>${label}<input name="${key}" type="${type}" value="${e(c[key] || '')}" ${extra}></label>`;
  $('#profile-form').innerHTML = `
    <div class="section-head"><div><h2>Profile${note('Where this is used', [['Used on', 'Freelance and arki crew invoices.'], ['Client formats', 'Keep the details already in their spreadsheet.'], ['Logo', 'Built-in layouts only.']])}</h2></div><button type="button" class="dialog-close" data-close="profile-dialog" aria-label="Close">×</button></div>
    ${formats.some(x => x.kind === 'sheet') ? `<div class="settings-row"><span class="grow status-text">Copy your details from a client spreadsheet you already use:</span>${formats.filter(x => x.kind === 'sheet').map(x => `<button type="button" data-fill-profile="${x.id}">${e(x.name.replace(/\s*\(.*\)$/, ''))}</button>`).join('')}</div>` : ''}
    <div class="form-grid">
      ${f('Name or company', 'name')}${f('Role / position', 'role', 'text', 'placeholder="e.g. Data wrangler"')}
      ${f('Email', 'email', 'email')}${f('Phone', 'phone', 'tel')}
      ${f('Business registration no. (if registered)', 'taxId')}
      <label class="full">Address<textarea name="address">${e(c.address || '')}</textarea></label>
      ${f('Bank', 'bankName')}${f('Account number', 'accountNumber')}${f('Account holder', 'accountHolder')}
      <label class="full">Payment instructions<textarea name="paymentTerms">${e(c.paymentTerms || '')}</textarea></label>
    </div>
    <div class="button-row"><label class="file-button">${c.logo ? 'Replace logo' : 'Upload logo'}<input id="logo-input" type="file" accept="image/*"></label>${c.logo ? '<button type="button" id="remove-logo">Delete logo</button>' : ''}</div>
    <div class="dialog-actions"><button type="button" data-close="profile-dialog">Cancel</button><button class="primary" type="submit">Save</button></div>`;
  $('#profile-dialog').showModal();
}

/** Read the contractor's own block (NAME …) and the payment block from a client spreadsheet. */
function profileFromSheet(format) {
  const book = openBook(loadTemplate(format.sheet.base64), format.sheet.mapping.sheet);
  const cells = [...book.cells.values()], text = c => String(c?.value ?? '').trim();
  const at = (col, row) => text(book.cells.get(`${col}${row}`));
  const out = {};
  const nameLabel = cells.find(c => /^name:?$/i.test(text(c)) && splitRef(c.ref).row < format.sheet.mapping.headerRow);
  if (nameLabel) {
    const { col, row } = splitRef(nameLabel.ref), lines = [];
    for (let r = row + 1; r < row + 10 && at(col, r); r++) lines.push(at(col, r));
    const email = lines.find(l => /@/.test(l)), phone = lines.find(l => /^\+?[\d\s()-]{8,}$/.test(l));
    const rest = lines.filter(l => l !== email && l !== phone);
    if (rest[0]) { const inner = rest[0].match(/\(([^/()]+)/); out.name = (inner ? inner[1] : rest[0]).trim(); }
    if (rest.length > 1) out.address = rest.slice(1).join(', ');
    if (email) out.email = email; if (phone) out.phone = phone;
  }
  const valueRight = re => { const c = cells.find(x => re.test(text(x))); if (!c) return ''; const { col, row } = splitRef(c.ref); return at(String.fromCharCode(col.charCodeAt(0) + 1), row); };
  const holder = valueRight(/^account\s*name/i), bank = valueRight(/^bank\s*name/i), acct = valueRight(/^account\s*(no|number)/i);
  if (holder) out.accountHolder = holder; if (bank) out.bankName = bank; if (acct) out.accountNumber = acct;
  return out;
}

function patternFromExample(example) {
  const m = String(example || '').match(/^(.*?)(\d+)(\D*)$/);
  return m ? { pattern: `${m[1]}{num}${m[3]}`, digits: m[2].length, sequence: Number(m[2]) } : { pattern: '', digits: 3, sequence: 1 };
}

async function formatFromSpreadsheet(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const book = openBook(bytes), mapping = analyzeBook(book), g = mapping.guess;
  const num = patternFromExample(g.invoiceNumber);
  const fileBase = file.name.replace(/\.xlsx$/i, '');
  const fileNum = patternFromExample(fileBase);
  const memos = [...new Set([...book.cells.values()].filter(c => { const r = splitRef(c.ref); return r.col === mapping.cols.memo && r.row > mapping.firstRow && r.row <= mapping.lastRow; }).map(c => String(c.value).trim()).filter(Boolean))];
  const looksMonthly = /\d{8}\s*-\s*\d{8}/.test(String(book.cells.get(`${mapping.cols.date}${mapping.firstRow}`)?.value || ''));
  return {
    id: `fmt-${uid()}`, kind: 'sheet', updatedAt: Date.now(),
    name: g.clientName ? `${g.clientName}${g.po ? ` (${g.po})` : ''}` : fileBase,
    description: '',
    categories: memos.length >= 2 ? [...new Set([...memos, 'Parking', 'Supplies', 'Other'])] : ['Gas', 'Meal', 'Toll', 'Parking', 'Supplies', 'Other'],
    defaults: {
      clientName: g.clientName, periodMode: looksMonthly ? 'month' : 'range', currency: mapping.fixed.currency || 'KRW',
      termsPreset: /15/.test(g.terms) ? 'net_15' : /30/.test(g.terms) ? 'net_30' : /60/.test(g.terms) ? 'net_60' : 'due_receipt',
      taxType: 'vat', taxRate: g.taxRate || 10, vatOnExpenses: g.vatOnExpenses, sequence: num.sequence + 1,
      labor: g.laborMemo ? [{ type: 'Monthly fee', description: g.laborMemo, date: '', quantity: 1, rate: g.laborRate, unit: looksMonthly ? 'month' : 'day', taxable: true }] : []
    },
    numbering: { pattern: num.pattern, digits: num.digits },
    files: { receipt: '{yyyymmdd}_{category}', folder: '{yymmdd}_{name}', xlsx: fileNum.pattern || '{invoiceNumber}', pdf: '{invoiceNumber}_Invoice', log: '{yyyymm}_expense_log' },
    memo: 'category', returnLabel: 'return', timeZone: 'Asia/Seoul', roundTax: true, strict: false,
    taxInvoice: { enabled: true, items: [`${g.laborMemo ? g.laborMemo.split(' - ')[0] : 'Service'} ({yyyy}.{mm})${g.po ? ` ${g.po}` : ''}`, `Reimbursed Expenses ({yyyy}.{mm})${g.po ? ` ${g.po}` : ''}`], note: '' },
    sheet: { fileName: file.name, base64: bytesToBase64(bytes), mapping }
  };
}

function openFormatEditor(format, { isNew = false } = {}) {
  return new Promise(resolve => {
    const m = format.sheet.mapping, dlg = $('#format-dialog'), form = $('#format-form');
    const inp = (label, name, value, extra = '') => `<label>${label}<input name="${name}" value="${e(value ?? '')}" ${extra}></label>`;
    form.innerHTML = `
      <div class="section-head"><div><h2>${isNew ? 'New client format' : 'Edit format'}</h2><p>${e(format.sheet.fileName)}</p></div><button type="button" class="dialog-close" data-close="format-dialog" aria-label="Close">×</button></div>
      <h3 class="sub">Spreadsheet</h3>
      <div class="form-grid three">
        ${inp('Format name', 'name', format.name, 'required class="full"')}
        ${inp('Line table header row', 'headerRow', m.headerRow, 'type="number" min="1"')}
        ${inp('First line row', 'firstRow', m.firstRow, 'type="number" min="1"')}
        ${inp('Last line row (template)', 'lastRow', m.lastRow, 'type="number" min="1"')}
        ${inp('Invoice date cell', 'f_invoiceDate', m.fields.invoiceDate)}
        ${inp('Invoice number cell', 'f_invoiceNumber', m.fields.invoiceNumber)}
        ${inp('Location cell', 'f_location', m.fields.location)}
        ${inp('Due date cell (optional)', 'f_dueDate', m.fields.dueDate)}
        ${inp('Project code (every line)', 'fx_project', m.fixed.project)}
        ${inp('Cost centre (every line)', 'fx_costCentre', m.fixed.costCentre)}
      </div>
      <h3 class="sub">Rules ${note('Spreadsheet cells', [...Object.entries(m.cols).map(([k, v]) => [e(k), `Column ${e(v)}`]), ...Object.entries(m.totals).map(([k, v]) => [`${e(k)} total`, `Cell ${e(v)}`]), ...(m.table ? [['Table', e(m.table)]] : [])])}</h3>
      <div class="form-grid three">
        ${inp('Invoice number pattern', 'numbering', format.numbering.pattern, 'placeholder="e.g. arki_NHL_#{num}"')}
        ${inp('Number digits', 'digits', format.numbering.digits, 'type="number" min="1" max="6"')}
        <label>Billing period<select name="periodMode"><option value="month" ${format.defaults.periodMode === 'month' ? 'selected' : ''}>Calendar month</option><option value="range" ${format.defaults.periodMode === 'range' ? 'selected' : ''}>Dates</option></select></label>
        <label class="full">Expense categories (comma separated)<input name="categories" value="${e(format.categories.join(', '))}"></label>
        <label>Line description<select name="memo">${[['category', 'Category only'], ['category-vendor', 'Category — vendor'], ['vendor', 'Vendor only']].map(([v, t]) => `<option value="${v}" ${format.memo === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        ${inp('VAT rate (%)', 'taxRate', format.defaults.taxRate, 'type="number" min="0" max="100" step="0.1"')}
        <label class="check-pill"><input type="checkbox" name="vatOnExpenses" ${format.defaults.vatOnExpenses ? 'checked' : ''}><span>VAT on expenses</span></label>
        <label class="check-pill"><input type="checkbox" name="roundTax" ${format.roundTax !== false ? 'checked' : ''}><span>Round VAT to whole won</span></label>
        ${inp('Return-trip label', 'returnLabel', format.returnLabel, 'placeholder="e.g. 복귀"')}
      </div>
      <h3 class="sub">File names ${note('Words you can use', [['{num}', 'Invoice sequence number'], ['{invoiceNumber}', 'Full invoice number'], ['{name}', 'Your name'], ['{category}', 'Receipt category'], ['{yyyymm} {yyyy} {mm}', 'Billing month'], ['{yymmdd}', 'Today'], ['{yyyymmdd}', 'Receipt date']])}</h3>
      <div class="form-grid three">
        ${inp('Receipts', 'f_receipt', format.files.receipt)}
        ${inp('Receipts folder', 'f_folder', format.files.folder)}
        ${inp('Spreadsheet', 'f_xlsx', format.files.xlsx)}
        ${inp('PDF', 'f_pdf', format.files.pdf)}
        ${inp('Expense log', 'f_log', format.files.log)}
      </div>
      <h3 class="sub">Tax invoice (Hometax)</h3>
      <div class="form-grid">
        ${inp('Item text — fees', 'ti_0', format.taxInvoice?.items?.[0])}
        ${inp('Item text — expenses', 'ti_1', format.taxInvoice?.items?.[1])}
        <label class="full">Notes shown with the values (recipients, remarks…)<textarea name="ti_note">${e(format.taxInvoice?.note || '')}</textarea></label>
      </div>
      <div class="dialog-actions">
        ${isNew ? '' : '<button type="button" class="link-danger" data-format-delete>Delete format</button>'}
        <label class="file-button">Replace spreadsheet<input type="file" data-format-replace accept=".xlsx"></label>
        <button type="button" data-close="format-dialog">Cancel</button>
        <button class="primary" type="submit">Save</button>
      </div>`;
    let replaced = null;
    form.querySelector('[data-format-replace]').onchange = async ev => {
      try { replaced = await formatFromSpreadsheet(ev.target.files[0]); message('Spreadsheet replaced. Check the cells, then save.'); }
      catch (err) { fail(err); }
    };
    const delBtn = form.querySelector('[data-format-delete]');
    if (delBtn) delBtn.onclick = async () => {
      if (!await deleteFormat(format.id)) return;
      resolve(null); dlg.close(); message('Format deleted.');
    };
    form.onsubmit = ev => {
      ev.preventDefault();
      const d = Object.fromEntries(new FormData(form));
      const out = structuredClone(format);
      if (replaced) { out.sheet = replaced.sheet; }
      const mm = out.sheet.mapping;
      Object.assign(mm, { headerRow: Number(d.headerRow), firstRow: Number(d.firstRow), lastRow: Number(d.lastRow) });
      mm.laborStyleRow = mm.firstRow; mm.expenseStyleRow = mm.lastRow > mm.firstRow ? mm.firstRow + 1 : mm.firstRow;
      for (const k of ['invoiceDate', 'invoiceNumber', 'location', 'dueDate']) mm.fields[k] = (d[`f_${k}`] || '').trim().toUpperCase() || undefined;
      mm.fixed.project = d.fx_project; mm.fixed.costCentre = d.fx_costCentre;
      out.name = d.name.trim() || out.name;
      out.numbering = { pattern: d.numbering.trim(), digits: Number(d.digits) || 3 };
      out.defaults = { ...out.defaults, periodMode: d.periodMode, taxRate: Number(d.taxRate), vatOnExpenses: Boolean(d.vatOnExpenses) };
      out.roundTax = Boolean(d.roundTax);
      out.categories = d.categories.split(',').map(s => s.trim()).filter(Boolean);
      out.memo = d.memo; out.returnLabel = d.returnLabel.trim() || 'return';
      out.files = { ...out.files, receipt: d.f_receipt, folder: d.f_folder, xlsx: d.f_xlsx, pdf: d.f_pdf, log: d.f_log };
      out.taxInvoice = { enabled: true, items: [d.ti_0, d.ti_1], note: d.ti_note };
      out.updatedAt = Date.now();
      dlg.close(); resolve(out);
    };
    dlg.onclose = () => resolve(null);
    dlg.showModal();
  });
}

async function saveFormat(format, { use = true } = {}) {
  await db.put('formats', format);
  const i = formats.findIndex(x => x.id === format.id);
  if (i < 0) formats.push(format); else formats[i] = format;
  previewCache.key = '';
  if (use) {
    applyFormat(format, { full: state.formatId !== format.id });
    await save();
  }
  render();
}

// ---- Settings ----------------------------------------------------------------------------------------
const TIME_ZONES = [['Asia/Seoul', 'Korea (Seoul)'], ['Asia/Shanghai', 'China (Shanghai)'], ['Asia/Tokyo', 'Japan (Tokyo)'], ['America/Los_Angeles', 'US Pacific'], ['America/New_York', 'US Eastern'], ['Europe/London', 'UK (London)']];
let settingsTab = 'general';
const help = text => `<button type="button" class="help-btn" aria-label="What is this?" aria-expanded="false">?</button><span class="help-text" hidden>${text}</span>`;
// Structured "?" note: a title, then label / explanation rows (or numbered steps).
const note = (title, rows = [], steps = []) => help(`<span class="help-title">${title}</span>${rows.map(([k, v]) => `<span class="help-row"><b>${k}</b><span>${v}</span></span>`).join('')}${steps.length ? `<span class="help-steps">${steps.map((x, i) => `<span class="help-step"><i>${i + 1}</i><span>${x}</span></span>`).join('')}</span>` : ''}`);
const ago = iso => { if (!iso) return 'never'; const d = Math.floor((Date.now() - new Date(iso)) / 86400000); return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`; };

function settingsGeneral() {
  const tz = setting('timeZone') || 'Asia/Seoul', key = setting('apiKey');
  return `
    <section class="settings-section">
      <h3>Receipt reading ${note('Reading with Gemini', [['Key', 'Free from aistudio.google.com.'], ['Reads', 'Dates, amounts, cards and Hi-pass trips.'], ['Privacy', 'A file is sent to Google only when it is read.'], ['No key', 'Upload receipts and type the details.']])}</h3>
      <form id="key-form" class="settings-row">
        <input id="api-key" class="grow" type="password" autocomplete="off" value="${e(key)}" placeholder="Gemini API key" aria-label="Gemini API key">
        <button type="button" data-action="test-key">Test</button>
        <button class="primary" type="submit">Save</button>
      </form>
    </section>
    <section class="settings-section">
      <h3>Time zone ${note('Time zone', [['Used for', 'Matching receipt times to your shoot calendar.'], ['Choose', 'Where you shoot, not where you are now.']])}</h3>
      <div class="settings-row">
        <select id="tz-select" class="grow" aria-label="Time zone">${TIME_ZONES.map(([v, t]) => `<option value="${v}" ${tz === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
      </div>
    </section>`;
}
function settingsFormats() {
  const list = formats.filter(f => f.kind === 'sheet');
  return `
    <section class="settings-section">
      <h3>Client formats ${note('Client formats', [['What', 'A company’s own invoice layout, made from a past invoice spreadsheet.'], ['Add', 'Details tab → Upload client format.'], ['Download', 'Saves the format to use on another device.']])}</h3>
      ${list.length ? `<ul class="settings-list">${list.map(f => `<li><span>${e(f.name)}</span>
        <button data-action="settings-edit-format" data-id="${f.id}">Edit</button>
        <button data-action="settings-export-format" data-id="${f.id}">Download</button>
        <button class="danger-quiet" data-action="settings-delete-format" data-id="${f.id}">Delete</button></li>`).join('')}</ul>` : '<p class="status-text">No client formats yet.</p>'}
    </section>`;
}
function settingsBackup() {
  const last = setting('lastBackup'), stale = !last || Date.now() - new Date(last) > 14 * 86400000;
  return `
    <section class="settings-section">
      <h3>Backup ${note('Backup', [['Stored', 'Only in this browser. Clearing browser data deletes it.'], ['Back up', 'One .zip with everything.'], ['Restore', 'Brings it back here or on another device.']])}</h3>
      <div class="settings-row">
        <span class="grow status-text ${stale ? 'warn-text' : ''}">Last backup: ${ago(last)} · ${plural(projects.length, 'invoice')}</span>
        <label class="file-button">Restore backup<input id="backup-input" type="file" accept=".zip"></label>
        <button data-action="backup">Download backup</button>
      </div>
    </section>`;
}
function settingsStudio() {
  const reviews = projects.filter(p => p.review).sort((a, b) => (b.review.importedAt || '').localeCompare(a.review.importedAt || ''));
  return `
    <section class="settings-section">
      <h3>Crew submissions ${note('Crew submissions', [['Crew', 'Use the “arki pictures — crew invoice” format and send you a .zip.'], ['You', 'Open it here, check totals and receipts, mark each line OK or Query.']])}</h3>
      <label class="drop-target">Open a submission package (.zip)<input id="review-input" type="file" accept=".zip,application/zip"></label>
      ${reviews.length ? `<ul class="settings-list">${reviews.map(p => {
        const q = p.expenses.filter(r => r.reviewStatus === 'query').length;
        return `<li><span>${e(p.contractor.name || 'Crew')} · ${e(p.project.projectTitle || '')}<small>${e(money(totals(p).total, p.project.currency))}${q ? ` · ${q} ${q === 1 ? 'query' : 'queries'}` : ''}</small></span>
          <button data-action="open-review" data-id="${p.id}">Open</button></li>`;
      }).join('')}</ul>` : '<p class="status-text">No submissions opened yet.</p>'}
    </section>`;
}
function openSettings(tabName) {
  if (tabName) settingsTab = tabName;
  const tabs = [['general', 'General'], ['formats', 'Client formats'], ['backup', 'Backup'], ['studio', 'arki studio']];
  $('#settings-body').innerHTML = `
    <div class="section-head"><div><h2>Settings</h2></div><button type="button" class="dialog-close" data-close="settings" aria-label="Close">×</button></div>
    <nav class="settings-tabs">${tabs.map(([k, t]) => `<button class="${settingsTab === k ? 'active' : ''}" data-settings-tab="${k}">${t}</button>`).join('')}</nav>
    ${{ general: settingsGeneral, formats: settingsFormats, backup: settingsBackup, studio: settingsStudio }[settingsTab]()}`;
  const keyForm = $('#key-form');
  if (keyForm) keyForm.onsubmit = ev => { ev.preventDefault(); setSetting('apiKey', $('#api-key').value.replace(/\s+/g, '')); message($('#api-key').value ? 'Key saved.' : 'Key removed.'); render(); };
  const tzSel = $('#tz-select');
  if (tzSel) tzSel.onchange = ev => { setSetting('timeZone', ev.target.value); message('Time zone saved. Import the calendar again to apply it.'); };
  if (!$('#settings').open) $('#settings').showModal();
}

const toB64 = buf => bytesToBase64(new Uint8Array(buf));
async function downloadBackup() {
  const receipts = await db.all('receipts');
  const data = {
    wrapsheetBackup: 1, createdAt: new Date().toISOString(),
    projects: await db.all('projects'), formats, events,
    receipts: receipts.map(r => ({ ...r, original: r.original ? toB64(r.original) : undefined })),
    settings: { profile: setting('profile'), profileLogo: setting('profileLogo'), timeZone: setting('timeZone') }
  };
  download(zip([{ path: 'wrapsheet-backup.json', bytes: strToU8(JSON.stringify(data)) }]), `wrapsheet-backup-${today()}.zip`, 'application/zip');
  setSetting('lastBackup', new Date().toISOString());
  if ($('#settings').open) openSettings();
}
async function restoreBackup(file) {
  const { unzipSync, strFromU8 } = await import('./vendor/fflate.js');
  const entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
  const raw = entries['wrapsheet-backup.json'];
  if (!raw) throw new Error('This is not a WrapSheet backup.');
  const data = JSON.parse(strFromU8(raw));
  if (!confirm(`Restore ${plural(data.projects.length, 'invoice')} from ${data.createdAt.slice(0, 10)}?`)) return;
  await db.putMany('projects', data.projects);
  if (data.formats?.length) await db.putMany('formats', data.formats);
  if (data.events?.length) { await db.clear('schedule'); await db.putMany('schedule', data.events); }
  for (const r of data.receipts || []) await db.put('receipts', { ...r, original: r.original ? loadTemplate(r.original).buffer : undefined });
  for (const k of ['profile', 'profileLogo', 'timeZone']) if (data.settings?.[k]) setSetting(k, data.settings[k]);
  projects = (await db.all('projects')).map(upgradeProject); formats = await db.all('formats'); events = await db.all('schedule');
  await loadProject(data.projects[0]?.id || state.id);
  $('#settings').close(); message('Backup restored.');
}
async function testKey() {
  const key = $('#api-key').value.replace(/\s+/g, '');
  if (!key) throw new Error('Paste a key first.');
  message('Testing the key…', true);
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`);
  if (res.ok) message('The key works.'); else throw new Error(res.status === 400 || res.status === 403 ? 'Google rejected this key. Copy it again from aistudio.google.com.' : `Could not reach Google (${res.status}).`);
}

// ---- Inspector ---------------------------------------------------------------------------------------
const inspectable = () => sortedExpenses().filter(x => x.r.source !== 'hipass' && (filter === 'all' || x.r.status === filter));
function openInspector(id) {
  const list = inspectable(), idx = list.findIndex(x => x.r.id === id);
  if (idx < 0) return;
  inspectingId = id;
  const { r, i } = list[idx], rec = r.receiptId ? images.get(r.receiptId) : null;
  $('#inspect-counter').textContent = `${idx + 1} of ${list.length}`;
  $('#inspect-prev-btn').disabled = idx === 0; $('#inspect-next-btn').disabled = idx === list.length - 1;
  $('#inspect-img-target').src = rec?.imageFull || '';
  const dis = '';
  $('#inspect-form-target').innerHTML = `
    <div class="inspect-status"><span class="badge status-${r.status}">${STATUS[r.status]}</span>${events.length && r.date && !shootSuggestions(r).length ? '<span class="pill warn small">No shoot</span>' : ''}${statusSeg(r)}</div>
    ${r.warning ? `<p class="notice">${e(r.warning)}</p>` : !r.date || !Number(r.total) ? '<p class="notice">Date or amount is missing.</p>' : ''}
    <div class="form-grid" style="grid-template-columns:1fr 1fr; gap:12px; margin-top:12px">
      ${field('Date', `expenses.${i}.date`, 'date', dis)}${field('Time', `expenses.${i}.time`, 'time', dis)}
      ${field('Vendor', `expenses.${i}.vendor`, 'text', dis)}${field(`Amount (${cur()})`, `expenses.${i}.total`, 'number', `step="any" ${dis}`)}
      <label>Category<input data-field="expenses.${i}.category" list="category-list" value="${e(r.category)}" ${dis}></label>
      <label>Paid by<input data-field="expenses.${i}.paidBy" list="card-list" value="${e(r.paidBy)}" ${dis}></label>
      <label class="full">Shoot day<input data-field="expenses.${i}.shootDay" list="sd-${r.id}" value="${e(r.shootDay)}" ${dis}></label>
      <label class="full">Notes<input data-field="expenses.${i}.notes" value="${e(r.notes)}" ${dis}></label>
    </div>
`;
  if (!$('#receipt-inspect-modal').open) $('#receipt-inspect-modal').showModal();
}
function stepInspector(delta) {
  const list = inspectable(), idx = list.findIndex(x => x.r.id === inspectingId);
  const next = list[idx + delta]; if (next) openInspector(next.r.id);
}

// ---- Projects ----------------------------------------------------------------------------------------
const loadProject = id => locked(async () => {
  await saveChain;
  const loaded = await db.get('projects', id);
  if (!loaded) throw new Error('Invoice not found.');
  state = applyProfile(upgradeProject(loaded));
  if (state.invoice.labels.invoiceTitle === 'WRAP SHEET / INVOICE') state.invoice.labels.invoiceTitle = 'INVOICE';
  images = new Map();
  for (const rid of new Set(state.expenses.map(r => r.receiptId).filter(Boolean))) { const rec = await db.get('receipts', rid); if (rec) images.set(rid, rec); }
  setSetting('currentProjectId', id);
  filter = 'all'; previewCache.key = '';
  fillLocation();
  updatePicker(); render();
});
/** The latest invoice made with a format (by month, then by edit time). */
const latestFor = formatId => projects.filter(p => p.formatId === formatId && !p.review)
  .sort((a, b) => (b.project.month || '').localeCompare(a.project.month || '') || b.updatedAt - a.updatedAt)[0];

async function startNextMonth(source) {
  const next = upgradeProject(structuredClone(source));
  Object.assign(next, { id: uid(), expenses: [], review: null, updatedAt: Date.now() });
  const prevMonth = next.project.month;
  const highest = Math.max(...projects.filter(p => p.formatId === source.formatId).map(p => Number(p.project.sequence) || 0), Number(source.project.sequence) || 0);
  next.project.sequence = highest + 1;
  next.project.location = '';
  delete next.project.locationAuto;
  next.project.projectTitle = (next.project.projectTitle || '').replace(prevMonth, shiftMonth(prevMonth, 1));
  state = applyProfile(next); images = new Map();
  setMonth(shiftMonth(prevMonth, 1));
  if (!fmt().numbering?.pattern) next.project.invoiceNumber = '';
  await save(); setSetting('currentProjectId', state.id); tab = 'details'; location.hash = 'details'; render();
  message(`Started ${state.project.invoiceNumber || 'the next invoice'} for ${state.project.month}.`);
}

async function addClientFormat(file) {
  if (/\.json$/i.test(file.name)) {
    const f = importFormat(await file.text());
    await saveFormat(f); message(`Format "${f.name}" added and in use.`); return;
  }
  message('Reading the spreadsheet…', true);
  const draft = await formatFromSpreadsheet(file);
  message('');
  const saved = await openFormatEditor(draft, { isNew: true });
  if (saved) { await saveFormat(saved); message(`Format "${saved.name}" saved and in use.`); }
}
/** Remove a client format. Its invoices move to another copy of the same client's format if there is one. */
async function deleteFormat(id) {
  const f = formats.find(x => x.id === id);
  if (!f) return false;
  const twin = formats.find(x => x.id !== id && x.kind === 'sheet' && (x.name === f.name || (f.numbering?.pattern && x.numbering?.pattern === f.numbering.pattern)));
  const used = projects.filter(p => p.formatId === id).length;
  const where = twin ? `"${twin.name}"` : 'the freelance format';
  if (!confirm(`Delete the format "${f.name}"?${used ? `\n\n${plural(used, 'invoice')} will move to ${where}.` : ''}`)) return false;
  await saveChain;
  const to = twin?.id || 'generic';
  await db.remove('formats', id); formats = formats.filter(x => x.id !== id);
  for (const p of projects) if (p.formatId === id) { p.formatId = to; await db.put('projects', p); }
  if (state.formatId === id) { state.formatId = to; await save(); }
  previewCache.key = '';
  render();
  return true;
}

function openNewInvoice() {
  const monthName = m => new Date(m + '-01T00:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const clients = formats.filter(x => x.kind === 'sheet').map(f => {
    const last = latestFor(f.id);
    if (last && last.project.periodMode === 'month') {
      const seq = Math.max(...projects.filter(p => p.formatId === f.id).map(p => Number(p.project.sequence) || 0)) + 1;
      const num = f.numbering?.pattern ? fillPattern(f.numbering.pattern, { ...last, project: { ...last.project, sequence: seq } }, f) : '';
      return { kind: 'next', id: last.id, formatId: f.id, title: f.name, sub: `${num ? num + ' · ' : ''}${monthName(shiftMonth(last.project.month, 1))}`, go: 'Next month' };
    }
    return { kind: 'format', id: f.id, formatId: f.id, title: f.name, go: 'New' };
  });
  const card = (o, cls = '') => `<button class="choice ${cls}" data-new-kind="${o.kind}" data-new-id="${o.id}">
      <span class="choice-text"><strong>${e(o.title)}</strong>${o.sub ? `<span>${e(o.sub)}</span>` : ''}</span>${o.go ? `<span class="choice-go">${o.go} →</span>` : ''}</button>`;
  const fileCard = (id, accept, title) => `<label class="choice choice-file"><span class="choice-text"><strong>${title}</strong></span><input id="${id}" type="file" accept="${accept}" hidden></label>`;
  $('#new-body').innerHTML = `
    <div class="section-head"><div><h2>New invoice</h2></div><button type="button" class="dialog-close" data-close="new-dialog" aria-label="Close">×</button></div>
    <div class="choice-list">
      ${clients.map(o => `<div class="choice-row">${card(o, 'client')}<button type="button" class="choice-delete danger-quiet" data-action="new-delete-format" data-id="${o.formatId}" aria-label="Delete format ${e(o.title)}">Delete</button></div>`).join('')}
      ${fileCard('new-format-input', '.xlsx,.json,application/json', '+ Upload client format (.xlsx)')}
    </div>
    <div class="choice-list">
      ${card({ kind: 'format', id: 'generic', title: 'Freelance invoice' })}
      ${card({ kind: 'format', id: 'arki-crew', title: 'arki pictures crew invoice' })}
    </div>
    <div class="choice-list">
      ${fileCard('shared-input', '.zip,application/zip', 'Open from file (.zip)')}
    </div>`;
  $('#new-dialog').showModal();
}

async function createProject(format) {
  state = applyProfile(newProject());
  images = new Map();
  applyFormat(format, { full: true });
  // Never repeat a number already used in this format.
  const used = projects.filter(p => p.formatId === format.id).map(p => Number(p.project.sequence) || 0);
  if (used.length) { state.project.sequence = Math.max(...used, Number(state.project.sequence) - 1) + 1; invoiceNumberFromPattern(); }
  await save(); setSetting('currentProjectId', state.id);
  tab = 'details'; location.hash = 'details'; render();
}

/** Open a shared invoice or a crew submission (.zip) as its own invoice on this device. */
async function importReview(file) {
  const { manifest, files } = readSubmission(await file.arrayBuffer());
  const s = upgradeProject(manifest.state);
  const kind = manifest.kind || 'crew';
  s.id = uid();
  s.updatedAt = Date.now();
  // Your own download comes back as a normal invoice. Anyone else's opens for review.
  const me = loadProfile().name || '';
  const mine = s.contractor.name?.trim().toLowerCase() || '', my = me.trim().toLowerCase();
  const own = kind === 'archive' && (!my || !mine || mine.includes(my) || my.includes(mine));
  const number = s.project.invoiceNumber || s.project.defaultInvoiceNumber;
  if (own && projects.some(p => !p.review && (p.project.invoiceNumber || p.project.defaultInvoiceNumber) === number)
    && !confirm(`You already have ${number}. Open a second copy?`)) return;
  // The file brings its client format (spreadsheet included), so the same invoice comes out here.
  // An identical format already on this device is reused; otherwise the file's copy is added.
  let format = null;
  if (manifest.format) {
    const same = f => JSON.stringify([f.sheet?.base64, f.sheet?.mapping]) === JSON.stringify([manifest.format.sheet?.base64, manifest.format.sheet?.mapping]);
    format = formats.find(x => x.id === manifest.format.id && same(x)) || formats.find(same);
    if (!format) {
      format = structuredClone(manifest.format);
      if (formats.some(x => x.id === format.id)) format.id = `fmt-${uid()}`;
      await db.put('formats', format); formats.push(format);
    }
  } else {
    format = [...formats, ...BUILTIN_FORMATS].find(x => x.id === manifest.formatId) || formats.find(x => x.name === manifest.formatName);
    // Never fall back to another layout without saying so.
    if (!format) throw new Error(`This file needs the client format “${manifest.formatName || 'unknown'}”. Add it from the Details tab, then open the file again.`);
  }
  s.formatId = format.id;
  if (own) {
    s.review = null;
    if (!loadProfile().name && s.contractor.name) saveProfile(s.contractor);   // a new device learns your details from the file
    applyProfile(s);
  }
  else s.review = { kind, from: manifest.from || s.contractor.name || '', sharedAt: manifest.createdAt, importedAt: new Date().toISOString(), fileName: file.name, claimed: manifest.claimed, note: '', approvedAt: null };
  for (const r of s.expenses) { r.reviewStatus = ''; r.reviewNote = ''; }
  // New receipt IDs, so opening your own shared file never overwrites the originals.
  const idMap = new Map(), missing = [];
  for (const [rid, name] of Object.entries(manifest.files || {})) {
    const bytes = files.get(name);
    if (!bytes) { missing.push(name); continue; }
    const rec = await readReceiptFile(new File([bytes], name, { type: 'application/pdf' }));
    rec.id = uid(); rec.projectId = s.id; rec.name = name;
    idMap.set(rid, rec.id);
    await db.put('receipts', rec);
  }
  for (const r of s.expenses) if (r.receiptId) r.receiptId = idMap.get(r.receiptId) || null;
  await db.put('projects', s); projects.push(s);
  // Drop the blank invoice a first visit creates, if nothing was ever entered in it.
  const blank = state && !state.review && !state.labor.length && !state.expenses.length && !state.project.projectTitle;
  if (blank) { await db.remove('projects', state.id); projects = projects.filter(p => p.id !== state.id); }
  await loadProject(s.id);
  tab = 'invoice'; render();
  const who = s.review?.from || (kind === 'crew' ? 'crew' : 'someone');
  message(own ? `${number} reopened${missing.length ? ` · ${missing.length} receipt file(s) missing` : ''}.` : `${kind === 'crew' ? 'Submission' : 'Shared invoice'} from ${who} opened${missing.length ? ` · ${missing.length} receipt file(s) missing` : ''}.`);
}

// ---- Events --------------------------------------------------------------------------------------------
function initDropzone() {
  const zone = $('#receipt-dropzone');
  if (!zone) return;
  ['dragenter', 'dragover'].forEach(n => zone.addEventListener(n, ev => { ev.preventDefault(); zone.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach(n => zone.addEventListener(n, ev => { ev.preventDefault(); zone.classList.remove('dragover'); }));
  zone.addEventListener('drop', ev => handleUpload(ev.dataTransfer.files).catch(fail));
}
const swipe = $('#inspect-swipe-area');
swipe.addEventListener('touchstart', ev => { touchStartX = ev.changedTouches[0].screenX; touchStartY = ev.changedTouches[0].screenY; }, { passive: true });
swipe.addEventListener('touchend', ev => {
  const dx = ev.changedTouches[0].screenX - touchStartX, dy = ev.changedTouches[0].screenY - touchStartY;
  if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) stepInspector(dx < 0 ? 1 : -1);
}, { passive: true });
window.addEventListener('keydown', ev => {
  if (!$('#receipt-inspect-modal').open || ev.target.matches('input, textarea, select')) return;
  if (ev.key === 'ArrowLeft') stepInspector(-1); if (ev.key === 'ArrowRight') stepInspector(1);
});

document.addEventListener('click', async ev => {
  const t = ev.target;
  const helpBtn = t.closest('.help-btn');
  if (helpBtn) {
    const txt = helpBtn.nextElementSibling, open = txt.hidden;
    document.querySelectorAll('.help-text').forEach(x => { x.hidden = true; x.previousElementSibling?.setAttribute('aria-expanded', 'false'); });
    txt.hidden = !open; helpBtn.setAttribute('aria-expanded', String(open)); return;
  }
  if (!t.closest('.help-text')) document.querySelectorAll('.help-text:not([hidden])').forEach(x => { x.hidden = true; x.previousElementSibling?.setAttribute('aria-expanded', 'false'); });
  const choice = t.closest('[data-new-kind]');
  if (choice) {
    $('#new-dialog').close();
    try {
      await saveChain;
      if (choice.dataset.newKind === 'next') await startNextMonth(projects.find(p => p.id === choice.dataset.newId));
      else { await createProject(findFormat(formats, choice.dataset.newId)); message('New invoice started.'); }
    } catch (error) { fail(error); }
    return;
  }
  const stab = t.closest('[data-settings-tab]');
  if (stab) { openSettings(stab.dataset.settingsTab); return; }
  const closeBtn = t.closest('[data-close]');
  if (closeBtn) { $(`#${closeBtn.dataset.close}`).close(); return; }
  const inspect = t.closest('[data-inspect-id]');
  if (inspect) { openInspector(inspect.dataset.inspectId); return; }
  if (t.closest('#inspect-prev-btn')) return stepInspector(-1);
  if (t.closest('#inspect-next-btn')) return stepInspector(1);
  if (t.closest('#close-inspect-modal')) { $('#receipt-inspect-modal').close(); render(); return; }
  if (t.closest('#close-preview-modal')) { $('#preview-modal').close(); return; }
  const fill = t.closest('[data-fill-profile]');
  if (fill) {
    const got = profileFromSheet(formats.find(x => x.id === fill.dataset.fillProfile));
    for (const [k, v] of Object.entries(got)) { const input = $(`#profile-form [name=${k}]`); if (input && v) input.value = v; }
    message(Object.keys(got).length ? 'Details copied. Check them, then Save.' : 'No details found in that spreadsheet.');
    return;
  }
  if (t.id === 'remove-logo') { state.contractor.logo = ''; setSetting('profileLogo', ''); await save(); openProfile(); return; }
  const b = t.closest('button, a[data-action]');
  if (!b) return;
  try {
    if (b.dataset.setColor) { state.invoice.accent = b.dataset.setColor; await save(); render(); return; }
    if (b.id === 'primary-action-btn') {
      const next = { details: 'work', work: 'receipts', receipts: 'invoice' }[tab];
      if (next) return go(next);
      const f = fmt();
      return actions[f.crew && !state.review ? 'download-package' : 'download-all']();
    }
    if (b.dataset.tab) return go(b.dataset.tab);
    if (b.dataset.action && actions[b.dataset.action]) {
      if (busy && !['filter', 'copy-text'].includes(b.dataset.action)) return;
      b.disabled = true;
      try { await actions[b.dataset.action](b.dataset.id, b.dataset.value, b); } finally { if (b.isConnected) b.disabled = false; }
    }
  } catch (error) { fail(error); }
});

document.addEventListener('input', ev => {
  const el = ev.target;
  if (el.dataset.reviewNote) { const r = state.expenses.find(x => x.id === el.dataset.reviewNote); r.reviewNote = el.value; save(); return; }
  if (!el.dataset.field || el.type === 'checkbox' || el.tagName === 'SELECT' || ['date', 'time', 'month'].includes(el.type)) return;
  try {
    if (el.dataset.field === 'formatId') return;
    updateField(el.dataset.field, el.value, el);
    if (tab === 'invoice') preview();
  } catch (error) { fail(error); }
});

// Ask before making files while receipts are still being read.
document.addEventListener('click', ev => {
  const b = ev.target.closest('[data-action^="download-"], [data-action="copy-rows"], #share-project, #primary-action-btn');
  const left = b && batches.get(state.id);
  if (!left || (b.id === 'primary-action-btn' && tab !== 'invoice')) return;
  if (!confirm(`${plural(left.total - left.done, 'receipt')} still being read and will be left out. Continue anyway?`)) { ev.preventDefault(); ev.stopImmediatePropagation(); }
}, true);

document.addEventListener('change', async ev => {
  const el = ev.target;
  try {
    if (el.dataset.actionChange) { await actions[el.dataset.actionChange](el.dataset.id, el.value); return; }
    if (el.dataset.field === 'formatId') {
      const f = findFormat(formats, el.value);
      applyFormat(f, { full: true });
      await save(); render(); return;
    }
    if (el.dataset.field) {
      updateField(el.dataset.field, el.type === 'checkbox' ? el.checked : el.value, el);
      if (RERENDER.test(el.dataset.field) && !$('#receipt-inspect-modal').open) render();
      else if (tab === 'invoice') preview();
      return;
    }
    const files = [...(el.files || [])];
    if (!files.length) return;
    if (el.dataset.replace) { await replaceReceipt(el.dataset.replace, files[0]); return; }
    if (el.id === 'receipt-input' || el.id === 'camera-input') await handleUpload(files);
    else if (el.id === 'ics-input') {
      const list = await readCalendarFile(files[0], { timeZone: setting('timeZone') || 'Asia/Seoul' });
      if (!list.length) throw new Error('No events found in that file.');
      await db.clear('schedule'); await db.putMany('schedule', list); events = list;
      const changed = await rematchShootDays();
      render(); if ($('#settings').open) openSettings(); message(`${plural(list.length, 'calendar event')} imported · ${plural(changed, 'receipt')} rematched.`);
    }
    else if (el.id === 'new-format-input') {
      $('#new-dialog').close(); await saveChain;
      await createProject(findFormat(formats, 'generic'));
      await addClientFormat(files[0]);
    }
    else if (el.id === 'format-input') await addClientFormat(files[0]);
    else if (el.id === 'backup-input') await restoreBackup(files[0]);
    else if (el.id === 'review-input' || el.id === 'shared-input') { $('#settings').close(); $('#new-dialog').close(); await importReview(files[0]); }
    else if (el.id === 'logo-input') { const logo = await compressImage(files[0], 500, 0.9); state.contractor.logo = logo; setSetting('profileLogo', logo); await save(); openProfile(); }
    el.value = '';
  } catch (error) { el.value = ''; fail(error); }
});

// Dashed file boxes take dropped files too: the file is handed to the box's own file picker.
const DROP_BOXES = '.choice-file, .drop-target';
const accepts = (input, file) => input.accept.split(',').some(a => a.startsWith('.') ? file.name.toLowerCase().endsWith(a) : file.type === a);
const hasFiles = ev => [...(ev.dataTransfer?.types || [])].includes('Files');
const clearDrop = () => document.querySelectorAll('.dragover').forEach(x => x.classList.remove('dragover'));
for (const dlg of [$('#new-dialog'), $('#settings')]) {
  dlg.addEventListener('dragover', ev => {
    if (!hasFiles(ev)) return;
    ev.preventDefault(); clearDrop();
    ev.target.closest(DROP_BOXES)?.classList.add('dragover');
  });
  dlg.addEventListener('dragleave', ev => { if (!dlg.contains(ev.relatedTarget)) clearDrop(); });
  dlg.addEventListener('drop', ev => {
    if (!hasFiles(ev)) return;
    ev.preventDefault(); clearDrop();
    const file = ev.dataTransfer.files[0];
    if (!file) return;
    // Dropped beside a box: pick the box that takes this kind of file.
    const over = ev.target.closest(DROP_BOXES)?.querySelector('input[type=file]');
    const input = over && accepts(over, file) ? over : [...dlg.querySelectorAll('input[type=file]')].find(x => x.closest(DROP_BOXES) && accepts(x, file));
    if (!input) return message('That file type does not go here.');
    const list = new DataTransfer(); list.items.add(file);
    input.files = list.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
// A file dropped anywhere else must not replace the page with the file.
for (const n of ['dragover', 'drop']) window.addEventListener(n, ev => { if (hasFiles(ev)) ev.preventDefault(); });

$('#receipt-inspect-modal').addEventListener('close', () => { if (tab === 'receipts') render(); });

$('#profile-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const d = Object.fromEntries(new FormData(ev.target));
  Object.assign(state.contractor, d);
  saveProfile(state.contractor);
  $('#profile-dialog').close(); await save(); render(); message('Profile saved.');
});
$('#project-picker').addEventListener('change', async ev => { try { await saveChain; await loadProject(ev.target.value); } catch (error) { fail(error); } });
$('#new-project').addEventListener('click', openNewInvoice);
$('#settings-button').addEventListener('click', () => openSettings());
$('#profile-button').addEventListener('click', openProfile);
$('#delete-project').addEventListener('click', () => actions['delete-project']().catch(fail));
$('#share-project').addEventListener('click', () => actions['share-invoice']().catch(fail));
window.addEventListener('hashchange', () => { const next = location.hash.slice(1); if (TABS.includes(next) && !busy && next !== tab) { tab = next; render(); } });

async function boot() {
  try {
    await db.openDB();
    projects = (await db.all('projects')).map(upgradeProject);
    formats = await db.all('formats');
    events = await db.all('schedule');
    const current = setting('currentProjectId');
    const existing = projects.find(p => p.id === current) || [...projects].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    tab = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'details';
    if (existing) await loadProject(existing.id); else await createProject(BUILTIN_FORMATS[0]);
    await tidyCards();
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => { });
  } catch (error) { fail(error); }
}
boot();
