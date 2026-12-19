/* ==========================================================================
   COLÓN · Finanzas personales para Costa Rica
   Estado, cálculos, tipo de cambio, interfaz reactiva y exportación.
   JavaScript ES6+ vanilla, sin dependencias.
   ========================================================================== */
(() => {
  'use strict';

  /* ------------------------------------------------------------------------
     Constantes
     ------------------------------------------------------------------------ */
  const STORAGE_KEY = 'colon_app_state_v2';
  const FALLBACK_RATE = 443.07;
  const RATE_TTL_MS = 12 * 60 * 60 * 1000;
  const RATE_SOURCES = ['open.er-api', 'frankfurter', 'fallback', 'manual'];

  const CR_BANKS = [
    { id: 'bncr', name: 'Banco Nacional de Costa Rica (BNCR)', short: 'BNCR', type: 'Estatal' },
    { id: 'bcr', name: 'Banco de Costa Rica (BCR)', short: 'BCR', type: 'Estatal' },
    { id: 'bpdc', name: 'Banco Popular (BPDC)', short: 'Banco Popular', type: 'Estatal' },
    { id: 'bac', name: 'BAC Credomatic', short: 'BAC', type: 'Privado' },
    { id: 'scotiabank', name: 'Scotiabank Costa Rica', short: 'Scotiabank', type: 'Privado' },
    { id: 'davivienda', name: 'Davivienda Costa Rica', short: 'Davivienda', type: 'Privado' },
    { id: 'promerica', name: 'Banco Promerica', short: 'Promerica', type: 'Privado' },
    { id: 'lafise', name: 'Banco Lafise', short: 'Lafise', type: 'Privado' },
    { id: 'grupo_mutual', name: 'Grupo Mutual', short: 'Grupo Mutual', type: 'Mutual' },
    { id: 'mucap', name: 'MUCAP', short: 'MUCAP', type: 'Mutual' },
    { id: 'coopealianza', name: 'Coopealianza', short: 'Coopealianza', type: 'Cooperativa' },
    { id: 'coopenae', name: 'Coopenae', short: 'Coopenae', type: 'Cooperativa' },
    { id: 'caja_ande', name: 'Caja de ANDE', short: 'Caja de ANDE', type: 'Institución' },
    { id: 'efectivo', name: 'Efectivo', short: 'Efectivo', type: 'Físico' }
  ];

  const MONTHS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Setiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  const MONTHS_SHORT = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'set', 'oct', 'nov', 'dic'];

  /* ------------------------------------------------------------------------
     Utilidades puras
     ------------------------------------------------------------------------ */
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
  const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const pad2 = (n) => String(n).padStart(2, '0');
  const uid = (p) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const $ = (id) => document.getElementById(id);

  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  function currentMonthStr() { return todayStr().slice(0, 7); }
  function monthOf(dateStr) { return String(dateStr || '').slice(0, 7); }
  function isValidMonth(s) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s)); }
  function isValidDate(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return false;
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }
  function shiftMonth(monthStr, delta) {
    const [y, m] = monthStr.split('-').map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
  }
  function monthLabel(monthStr) {
    if (!isValidMonth(monthStr)) return '—';
    const [y, m] = monthStr.split('-').map(Number);
    return `${MONTHS[m - 1]} ${y}`;
  }
  function shortDate(dateStr) {
    if (!isValidDate(dateStr)) return '—';
    const [, m, d] = dateStr.split('-').map(Number);
    return `${d} ${MONTHS_SHORT[m - 1]}`;
  }

  /* Interpreta "1.234,56", "1,234.56", "1234", "₡ 25 000", etc. */
  function parseAmount(input) {
    if (input == null) return NaN;
    let s = String(input).replace(/[\s₡$\u00A0]/g, '');
    if (!s) return NaN;
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    if (lastComma > -1 && lastDot > -1) {
      if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
      else s = s.replace(/,/g, '');
    } else if (lastComma > -1) {
      const decimals = s.length - lastComma - 1;
      const count = (s.match(/,/g) || []).length;
      s = (count === 1 && decimals <= 2) ? s.replace(',', '.') : s.replace(/,/g, '');
    } else if (lastDot > -1) {
      const decimals = s.length - lastDot - 1;
      const count = (s.match(/\./g) || []).length;
      if (!(count === 1 && decimals <= 2)) s = s.replace(/\./g, '');
    }
    if (!/^-?\d*\.?\d+$/.test(s)) return NaN;
    return Number(s);
  }

  const nfCRC = new Intl.NumberFormat('es-CR', { style: 'currency', currency: 'CRC', minimumFractionDigits: 0, maximumFractionDigits: 0 });
  const nfUSD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const nfRate = new Intl.NumberFormat('es-CR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const nfPct = new Intl.NumberFormat('es-CR', { minimumFractionDigits: 0, maximumFractionDigits: 1 });

  function formatCRC(amount) { return nfCRC.format(Math.round(num(amount))); }
  function formatUSD(amount) { return nfUSD.format(num(amount)); }
  function formatPct(p) { return `${nfPct.format(num(p))}%`; }
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function bankById(id) { return CR_BANKS.find((b) => b.id === id) || null; }

  /* ------------------------------------------------------------------------
     Estado y persistencia
     ------------------------------------------------------------------------ */
  function defaultState() {
    return {
      version: 2,
      theme: 'dark',
      onboarded: false,
      profile: {
        userName: '',
        salaryCRC: 1100000,
        payFrequency: 'monthly',
        primaryBankId: 'bncr',
        selectedMonth: currentMonthStr()
      },
      exchangeRate: {
        usdToCrc: FALLBACK_RATE,
        lastUpdated: null,
        source: 'fallback',
        manualOverride: null
      },
      savings: {
        goalType: 'fixed',
        goalValue: 150000,
        deposits: []
      },
      categories: [
        { id: 'cat_food', name: 'Comida', icon: '🍽', budgetCRC: 200000 },
        { id: 'cat_housing', name: 'Vivienda / Alquiler', icon: '🏠', budgetCRC: 300000 },
        { id: 'cat_transport', name: 'Transporte', icon: '🚗', budgetCRC: 80000 },
        { id: 'cat_services', name: 'Servicios', icon: '⚡', budgetCRC: 60000 },
        { id: 'cat_leisure', name: 'Ocio / Salidas', icon: '☕', budgetCRC: 60000 }
      ],
      expenses: []
    };
  }

  const cleanText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const cleanIcon = (v) => {
    const chars = Array.from(typeof v === 'string' ? v.trim() : '').slice(0, 2).join('');
    return chars || '🏷';
  };

  /* Fusiona de forma segura cualquier objeto con los valores por defecto. */
  function sanitizeState(raw) {
    const s = defaultState();
    if (!raw || typeof raw !== 'object') return s;

    s.theme = raw.theme === 'light' ? 'light' : 'dark';
    s.onboarded = !!raw.onboarded;

    const p = raw.profile && typeof raw.profile === 'object' ? raw.profile : {};
    s.profile.userName = cleanText(p.userName, 30);
    s.profile.salaryCRC = Math.max(0, num(p.salaryCRC, s.profile.salaryCRC));
    s.profile.payFrequency = p.payFrequency === 'biweekly' ? 'biweekly' : 'monthly';
    s.profile.primaryBankId = bankById(p.primaryBankId) ? p.primaryBankId : s.profile.primaryBankId;
    s.profile.selectedMonth = currentMonthStr(); // siempre se abre en el mes actual

    const e = raw.exchangeRate && typeof raw.exchangeRate === 'object' ? raw.exchangeRate : {};
    s.exchangeRate.usdToCrc = num(e.usdToCrc) > 100 ? num(e.usdToCrc) : FALLBACK_RATE;
    s.exchangeRate.lastUpdated = typeof e.lastUpdated === 'string' && Number.isFinite(Date.parse(e.lastUpdated)) ? e.lastUpdated : null;
    s.exchangeRate.source = RATE_SOURCES.includes(e.source) ? e.source : 'fallback';
    s.exchangeRate.manualOverride = num(e.manualOverride) > 100 ? num(e.manualOverride) : null;

    const sv = raw.savings && typeof raw.savings === 'object' ? raw.savings : {};
    s.savings.goalType = sv.goalType === 'percent' ? 'percent' : 'fixed';
    s.savings.goalValue = Math.max(0, num(sv.goalValue, s.savings.goalValue));
    if (Array.isArray(sv.deposits)) {
      s.savings.deposits = sv.deposits
        .filter((d) => d && typeof d === 'object' && Number.isFinite(Number(d.amountCRC)) && Number(d.amountCRC) > 0)
        .map((d) => ({
          id: typeof d.id === 'string' && d.id ? d.id : uid('dep'),
          amountCRC: Math.round(Number(d.amountCRC)),
          date: isValidDate(d.date) ? d.date : todayStr(),
          note: cleanText(d.note, 80),
          bankId: bankById(d.bankId) ? d.bankId : s.profile.primaryBankId
        }));
    }

    if (Array.isArray(raw.categories)) {
      s.categories = raw.categories
        .filter((c) => c && typeof c === 'object' && typeof c.id === 'string' && c.id && cleanText(c.name, 40))
        .map((c) => ({
          id: c.id,
          name: cleanText(c.name, 40),
          icon: cleanIcon(c.icon),
          budgetCRC: Math.max(0, Math.round(num(c.budgetCRC)))
        }));
    }

    if (Array.isArray(raw.expenses)) {
      s.expenses = raw.expenses
        .filter((x) => x && typeof x === 'object' && isValidDate(x.date) && Number.isFinite(Number(x.amountCRC)) && Number(x.amountCRC) >= 0)
        .map((x) => ({
          id: typeof x.id === 'string' && x.id ? x.id : uid('exp'),
          categoryId: typeof x.categoryId === 'string' ? x.categoryId : '',
          amountOriginal: num(x.amountOriginal, num(x.amountCRC)),
          currencyOriginal: x.currencyOriginal === 'USD' ? 'USD' : 'CRC',
          exchangeRateUsed: num(x.exchangeRateUsed) > 0 ? num(x.exchangeRateUsed) : FALLBACK_RATE,
          amountCRC: Math.round(Number(x.amountCRC)),
          description: cleanText(x.description, 80),
          bankId: bankById(x.bankId) ? x.bankId : s.profile.primaryBankId,
          date: x.date,
          createdAt: num(x.createdAt, Date.now())
        }));
    }
    return s;
  }

  let corruptNotice = false;
  let storageWarned = false;

  function loadState() {
    let raw = null;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      return sanitizeState(JSON.parse(raw));
    } catch (err) {
      try { if (raw) localStorage.setItem(`${STORAGE_KEY}_corrupt`, raw); } catch (e2) { /* sin espacio o sin acceso */ }
      corruptNotice = !!raw;
      return defaultState();
    }
  }

  let state = loadState();

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      return true;
    } catch (err) {
      if (!storageWarned) {
        storageWarned = true;
        toast('No se pudo guardar en este dispositivo. Revisa el espacio o el modo privado.', { type: 'danger', duration: 6000 });
      }
      return false;
    }
  }

  /* ------------------------------------------------------------------------
     Motor de cálculos
     ------------------------------------------------------------------------ */
  function effectiveRate() {
    const er = state.exchangeRate;
    const r = er.manualOverride || er.usdToCrc;
    return r > 0 ? r : FALLBACK_RATE;
  }
  function crcToUsd(crc) { return num(crc) / effectiveRate(); }
  function monthlyIncome() {
    const s = state.profile.salaryCRC;
    return state.profile.payFrequency === 'biweekly' ? s * 2 : s;
  }
  function monthExpenses(monthStr) { return state.expenses.filter((e) => monthOf(e.date) === monthStr); }
  function monthDeposits(monthStr) { return state.savings.deposits.filter((d) => monthOf(d.date) === monthStr); }
  const sumBy = (arr, key) => arr.reduce((a, x) => a + num(x[key]), 0);

  function getCategorySummary(categoryId, monthStr) {
    const cat = state.categories.find((c) => c.id === categoryId);
    const budgetCRC = cat ? Math.max(0, num(cat.budgetCRC)) : 0;
    const spentCRC = sumBy(monthExpenses(monthStr).filter((e) => e.categoryId === categoryId), 'amountCRC');
    const remainingCRC = budgetCRC - spentCRC;
    let percentUsed = 0;
    if (budgetCRC > 0) percentUsed = (spentCRC / budgetCRC) * 100;
    else if (spentCRC > 0) percentUsed = 100;
    let status = 'normal';
    if (spentCRC > 0 && (budgetCRC === 0 || spentCRC >= budgetCRC)) status = 'exceeded';
    else if (percentUsed >= 80) status = 'warn';
    return { budgetCRC, spentCRC, remainingCRC, percentUsed, status };
  }

  function daysRemainingIn(monthStr) {
    if (!isValidMonth(monthStr)) return 0;
    const [y, m] = monthStr.split('-').map(Number);
    const dim = new Date(y, m, 0).getDate();
    const cur = currentMonthStr();
    if (monthStr === cur) return Math.max(1, dim - new Date().getDate() + 1);
    return monthStr > cur ? dim : 0;
  }

  function goalAmountCRC() {
    const sv = state.savings;
    return sv.goalType === 'percent' ? Math.round(monthlyIncome() * clamp(sv.goalValue, 0, 100) / 100) : Math.round(sv.goalValue);
  }

  function getGlobalSummary(monthStr) {
    const salaryCRC = monthlyIncome();
    const totalBudgetedCRC = sumBy(state.categories, 'budgetCRC');
    const totalSpentCRC = sumBy(monthExpenses(monthStr), 'amountCRC');
    const totalSavedCRC = sumBy(monthDeposits(monthStr), 'amountCRC');
    const availableCRC = salaryCRC - totalSpentCRC - totalSavedCRC;
    const percentSalaryUsed = salaryCRC > 0 ? ((totalSpentCRC + totalSavedCRC) / salaryCRC) * 100 : (totalSpentCRC + totalSavedCRC > 0 ? 100 : 0);
    const daysRemaining = daysRemainingIn(monthStr);
    const dailySafeSpendCRC = daysRemaining > 0 && availableCRC > 0 ? availableCRC / daysRemaining : 0;
    return { salaryCRC, totalBudgetedCRC, totalSpentCRC, totalSavedCRC, availableCRC, percentSalaryUsed, daysRemaining, dailySafeSpendCRC };
  }

  const statusOfPct = (p) => (p >= 100 ? 'exceeded' : p >= 80 ? 'warn' : 'normal');

  /* ------------------------------------------------------------------------
     Toasts
     ------------------------------------------------------------------------ */
  function toast(msg, opts = {}) {
    const c = $('toast-container');
    if (!c) return;
    const el = document.createElement('div');
    el.className = `toast liquid-glass ${opts.type || ''}`;
    el.setAttribute('role', opts.type === 'danger' ? 'alert' : 'status');
    const span = document.createElement('span');
    span.textContent = msg;
    el.appendChild(span);
    const remove = () => {
      el.classList.remove('show');
      setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 300);
    };
    if (opts.action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'toast-action';
      b.textContent = opts.action.label;
      b.addEventListener('click', () => { try { opts.action.fn(); } catch (e) { /* noop */ } remove(); });
      el.appendChild(b);
    }
    c.appendChild(el);
    while (c.children.length > 3) c.removeChild(c.firstChild);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(remove, opts.duration || 3800);
  }

  /* ------------------------------------------------------------------------
     Tipo de cambio
     ------------------------------------------------------------------------ */
  let rateFetching = false;
  let lastFetchFailed = false;

  async function fetchJSON(url, timeoutMs = 6000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  function applyRate(rate, source) {
    state.exchangeRate.usdToCrc = Math.round(rate * 100) / 100;
    state.exchangeRate.lastUpdated = new Date().toISOString();
    state.exchangeRate.source = source;
    saveState();
  }

  async function fetchDailyExchangeRate(force = false) {
    const er = state.exchangeRate;
    if (!force) {
      if (er.manualOverride) return null;
      const last = er.lastUpdated ? Date.parse(er.lastUpdated) : NaN;
      if (Number.isFinite(last) && Date.now() - last < RATE_TTL_MS && er.source !== 'fallback') return null;
    }
    if (rateFetching) return null;
    rateFetching = true;
    setRateLoading(true);
    let ok = false;
    try {
      try {
        const d = await fetchJSON('https://open.er-api.com/v6/latest/USD');
        const r = num(d && d.rates && d.rates.CRC);
        if (r > 100) { applyRate(r, 'open.er-api'); ok = true; }
      } catch (e) { /* se intenta la siguiente fuente */ }
      if (!ok) {
        try {
          const d = await fetchJSON('https://api.frankfurter.app/latest?from=USD&to=CRC');
          const r = num(d && d.rates && d.rates.CRC);
          if (r > 100) { applyRate(r, 'frankfurter'); ok = true; }
        } catch (e) { /* queda la tasa guardada */ }
      }
    } finally {
      rateFetching = false;
      setRateLoading(false);
    }
    lastFetchFailed = !ok;
    renderAll();
    if (force) {
      if (!ok) toast('No se pudo actualizar. Se mantiene la tasa guardada.', { type: 'warn' });
      else if (state.exchangeRate.manualOverride) toast('Tasa automática actualizada. Sigues usando tu tasa manual.', { type: 'success' });
      else toast('Tipo de cambio actualizado.', { type: 'success' });
    }
    return ok;
  }

  function setRateLoading(on) {
    const b = $('btn-refresh-rate');
    if (!b) return;
    b.disabled = on;
    b.textContent = on ? 'Actualizando…' : 'Actualizar ahora';
  }

  /* ------------------------------------------------------------------------
     Renderizado
     ------------------------------------------------------------------------ */
  let activeView = 'dashboard';

  function setText(id, text) { const el = $(id); if (el) el.textContent = text; }
  function setBar(barId, fillId, pct, status) {
    const bar = $(barId); const fill = $(fillId);
    const w = clamp(num(pct), 0, 100);
    if (fill) {
      fill.style.width = `${w}%`;
      fill.className = `bar-fill ${status || ''}`.trim();
    }
    if (bar) bar.setAttribute('aria-valuenow', String(Math.round(w)));
  }

  function renderHeader() {
    setText('month-label', monthLabel(state.profile.selectedMonth));
    const b = bankById(state.profile.primaryBankId);
    setText('bank-chip', b ? b.short : '—');
  }

  function renderDashboard() {
    const m = state.profile.selectedMonth;
    const g = getGlobalSummary(m);

    const onb = $('onboarding-card');
    if (onb) onb.hidden = state.onboarded;

    const name = state.profile.userName;
    setText('hero-greeting', name ? `Hola, ${name}` : 'Resumen del mes');
    setText('hero-salary-label', state.profile.payFrequency === 'biweekly' ? 'Ingreso mensual (2 quincenas)' : 'Salario mensual');
    setText('hero-salary-crc', formatCRC(g.salaryCRC));
    setText('hero-salary-usd', `≈ ${formatUSD(crcToUsd(g.salaryCRC))} USD`);

    const av = $('hero-available');
    if (av) {
      av.textContent = formatCRC(g.availableCRC);
      av.classList.toggle('negative', g.availableCRC < 0);
    }
    const st = statusOfPct(g.percentSalaryUsed);
    setBar('hero-progress', 'hero-progress-fill', g.percentSalaryUsed, st === 'normal' ? '' : st);
    setText('hero-percent', formatPct(g.percentSalaryUsed));

    let daily;
    if (g.availableCRC <= 0) daily = 'Sin margen disponible';
    else if (g.daysRemaining === 0) daily = 'Mes cerrado';
    else daily = `${formatCRC(g.dailySafeSpendCRC)} por día · ${g.daysRemaining} ${g.daysRemaining === 1 ? 'día' : 'días'}`;
    setText('hero-daily', daily);

    setText('metric-budgeted', formatCRC(g.totalBudgetedCRC));
    setText('metric-spent', formatCRC(g.totalSpentCRC));
    setText('metric-saved', formatCRC(g.totalSavedCRC));

    renderCategoryList(m);
    renderExpenseList(m);
  }

  function renderCategoryList(m) {
    const list = $('category-list');
    if (!list) return;
    if (!state.categories.length) {
      list.innerHTML = '<div class="empty liquid-glass card">Aún no tienes categorías. Crea la primera con «+ Nueva».</div>';
      return;
    }
    list.innerHTML = state.categories.map((c) => {
      const s = getCategorySummary(c.id, m);
      let badge = '';
      if (s.status === 'warn') badge = '<span class="badge warn">CERCA</span>';
      else if (s.status === 'exceeded') {
        const over = Math.max(0, s.spentCRC - s.budgetCRC);
        badge = `<span class="badge exceeded">${over > 0 ? `EXCEDIDO +${esc(formatCRC(over))}` : 'LÍMITE'}</span>`;
      }
      const pctText = s.budgetCRC > 0 ? formatPct(s.percentUsed) : (s.spentCRC > 0 ? 'Sin presupuesto' : '0%');
      const fillClass = s.status === 'normal' ? '' : s.status;
      const sub = s.budgetCRC > 0
        ? (s.remainingCRC >= 0 ? `Quedan ${esc(formatCRC(s.remainingCRC))}` : `Te pasaste ${esc(formatCRC(-s.remainingCRC))}`)
        : 'Define un presupuesto';
      return `<article class="cat-card liquid-glass" role="button" tabindex="0" data-action="edit-category" data-id="${esc(c.id)}" aria-label="Editar ${esc(c.name)}">
        <div class="cat-top">
          <div class="cat-name"><span class="cat-emoji" aria-hidden="true">${esc(c.icon)}</span><span>${esc(c.name)}</span></div>
          ${badge}
        </div>
        <div class="bar" role="progressbar" aria-label="Uso de ${esc(c.name)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(clamp(s.percentUsed, 0, 100))}">
          <div class="bar-fill ${fillClass}" style="width:${clamp(s.percentUsed, 0, 100)}%"></div>
        </div>
        <div class="cat-amounts"><span><strong>${esc(formatCRC(s.spentCRC))}</strong> de ${esc(formatCRC(s.budgetCRC))}</span><span>${esc(pctText)}</span></div>
        <div class="cat-amounts"><span>${sub}</span></div>
      </article>`;
    }).join('');
  }

  function renderExpenseList(m) {
    const ul = $('expense-list');
    if (!ul) return;
    const items = monthExpenses(m).sort((a, b) => (a.date === b.date ? num(b.createdAt) - num(a.createdAt) : (a.date < b.date ? 1 : -1)));
    if (!items.length) {
      ul.innerHTML = '<li class="empty">Sin gastos en este mes. Toca + para agregar el primero.</li>';
      return;
    }
    const shown = items.slice(0, 40);
    ul.innerHTML = shown.map((e) => {
      const cat = state.categories.find((c) => c.id === e.categoryId);
      const bank = bankById(e.bankId);
      const title = e.description || (cat ? cat.name : 'Sin categoría');
      const sub = [cat ? cat.name : 'Sin categoría', bank ? bank.short : '', shortDate(e.date)].filter(Boolean).join(' · ');
      const usdLine = e.currencyOriginal === 'USD' ? `<div class="row-sub">${esc(formatUSD(e.amountOriginal))}</div>` : '';
      return `<li class="row">
        <div class="row-icon" aria-hidden="true">${esc(cat ? cat.icon : '❔')}</div>
        <div class="row-main"><div class="row-title">${esc(title)}</div><div class="row-sub">${esc(sub)}</div></div>
        <div class="row-end"><div class="row-amount">−${esc(formatCRC(e.amountCRC))}</div>${usdLine}</div>
        <button type="button" class="icon-btn small" data-action="delete-expense" data-id="${esc(e.id)}" aria-label="Eliminar gasto ${esc(title)}">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
        </button>
      </li>`;
    }).join('') + (items.length > shown.length ? `<li class="empty">Mostrando los ${shown.length} más recientes de ${items.length}.</li>` : '');
  }

  function renderSavings() {
    const m = state.profile.selectedMonth;
    const goal = goalAmountCRC();
    const saved = sumBy(monthDeposits(m), 'amountCRC');
    const pct = goal > 0 ? (saved / goal) * 100 : 0;

    setText('savings-goal-amount', formatCRC(goal));
    setText('savings-goal-usd', `≈ ${formatUSD(crcToUsd(goal))} USD`);
    setText('savings-saved', formatCRC(saved));
    setText('savings-percent', formatPct(pct));
    setBar('savings-progress', 'savings-progress-fill', pct, 'safe');
    let note;
    if (goal <= 0) note = 'Define una meta para medir tu avance';
    else if (saved >= goal) note = '¡Meta cumplida!';
    else note = `Faltan ${formatCRC(goal - saved)}`;
    setText('savings-note', note);

    // Rellena el formulario de meta solo si el usuario no lo está editando
    const form = $('form-goal');
    if (form && !form.contains(document.activeElement)) {
      $('goal-type').value = state.savings.goalType;
      $('goal-value').value = String(state.savings.goalValue);
      updateGoalLabel();
    }

    const ul = $('deposit-list');
    if (!ul) return;
    const items = monthDeposits(m).sort((a, b) => (a.date < b.date ? 1 : -1));
    if (!items.length) {
      ul.innerHTML = '<li class="empty">Aún no registras aportes en este mes.</li>';
      return;
    }
    ul.innerHTML = items.map((d) => {
      const bank = bankById(d.bankId);
      const sub = [d.note, bank ? bank.short : '', shortDate(d.date)].filter(Boolean).join(' · ');
      return `<li class="row">
        <div class="row-icon" aria-hidden="true">💰</div>
        <div class="row-main"><div class="row-title">${esc(d.note || 'Aporte de ahorro')}</div><div class="row-sub">${esc(sub)}</div></div>
        <div class="row-end"><div class="row-amount positive">+${esc(formatCRC(d.amountCRC))}</div><div class="row-sub">${esc(formatUSD(crcToUsd(d.amountCRC)))}</div></div>
        <button type="button" class="icon-btn small" data-action="delete-deposit" data-id="${esc(d.id)}" aria-label="Eliminar aporte">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
        </button>
      </li>`;
    }).join('');
  }

  function updateGoalLabel() {
    const t = $('goal-type');
    const label = $('goal-value-label');
    if (t && label) label.textContent = t.value === 'percent' ? 'Porcentaje del salario (%)' : 'Monto (₡)';
  }

  const SOURCE_LABELS = { 'open.er-api': 'ExchangeRate-API', frankfurter: 'Frankfurter', fallback: 'Valor de respaldo', manual: 'Manual' };

  function renderCurrency() {
    const er = state.exchangeRate;
    const manual = !!er.manualOverride;
    setText('rate-value', `₡${nfRate.format(effectiveRate())}`);

    let chip;
    if (manual) {
      chip = `Manual · tu tasa (automática: ₡${nfRate.format(er.usdToCrc)})`;
    } else {
      const label = SOURCE_LABELS[er.source] || 'Valor de respaldo';
      let when = 'sin actualizar aún';
      if (er.lastUpdated) {
        const d = new Date(er.lastUpdated);
        if (!Number.isNaN(d.getTime())) {
          when = d.toLocaleString('es-CR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
        }
      }
      chip = `${label} · ${when}`;
    }
    setText('rate-chip', chip);

    const off = $('offline-chip');
    if (off) off.hidden = !(!navigator.onLine || lastFetchFailed);
    const clr = $('btn-clear-manual');
    if (clr) clr.hidden = !manual;
    const mi = $('manual-rate');
    if (mi && document.activeElement !== mi) mi.value = manual ? String(er.manualOverride).replace('.', ',') : '';

    updateConverterFromUsd();
  }

  /* Conversor bidireccional */
  function updateConverterFromUsd() {
    const usdEl = $('conv-usd'); const crcEl = $('conv-crc');
    if (!usdEl || !crcEl) return;
    const usd = parseAmount(usdEl.value);
    if (Number.isFinite(usd) && usd >= 0) {
      if (document.activeElement !== crcEl) crcEl.value = String(Math.round(usd * effectiveRate()));
      setText('conv-result', `${formatUSD(usd)} = ${formatCRC(usd * effectiveRate())} · tasa ₡${nfRate.format(effectiveRate())}`);
    } else {
      setText('conv-result', usdEl.value.trim() ? 'Escribe un monto válido' : '—');
    }
  }
  function updateConverterFromCrc() {
    const usdEl = $('conv-usd'); const crcEl = $('conv-crc');
    if (!usdEl || !crcEl) return;
    const crc = parseAmount(crcEl.value);
    if (Number.isFinite(crc) && crc >= 0) {
      if (document.activeElement !== usdEl) usdEl.value = (crc / effectiveRate()).toFixed(2);
      setText('conv-result', `${formatCRC(crc)} = ${formatUSD(crc / effectiveRate())} · tasa ₡${nfRate.format(effectiveRate())}`);
    } else {
      setText('conv-result', crcEl.value.trim() ? 'Escribe un monto válido' : '—');
    }
  }

  function renderAll() {
    renderHeader();
    renderDashboard();
    renderSavings();
    renderCurrency();
  }

  /* ------------------------------------------------------------------------
     Navegación y modales
     ------------------------------------------------------------------------ */
  function switchView(view) {
    if (!['dashboard', 'savings', 'currency'].includes(view)) return;
    activeView = view;
    ['dashboard', 'savings', 'currency'].forEach((v) => {
      const el = $(`view-${v}`);
      if (el) el.hidden = v !== view;
    });
    document.querySelectorAll('.dock-item').forEach((b) => {
      const on = b.dataset.view === view;
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    window.scrollTo(0, 0);
    renderAll();
  }

  let openModalId = null;
  let lastFocus = null;

  function openModal(id) {
    const el = $(id);
    if (!el) return;
    if (openModalId) closeModal();
    lastFocus = document.activeElement;
    el.classList.add('open');
    el.setAttribute('aria-hidden', 'false');
    document.body.classList.add('modal-open');
    openModalId = id;
  }
  function closeModal() {
    if (!openModalId) return;
    const el = $(openModalId);
    if (el) { el.classList.remove('open'); el.setAttribute('aria-hidden', 'true'); }
    document.body.classList.remove('modal-open');
    openModalId = null;
    categoryDeleteArmed = false;
    resetReset();
    if (lastFocus && typeof lastFocus.focus === 'function') { try { lastFocus.focus({ preventScroll: true }); } catch (e) { /* noop */ } }
  }
  function showError(id, msg) {
    const el = $(id);
    if (!el) return;
    el.textContent = msg;
    el.hidden = !msg;
  }
  function defaultDateForMonth() {
    const m = state.profile.selectedMonth;
    return m === currentMonthStr() ? todayStr() : `${m}-01`;
  }

  /* ----- Gasto ----- */
  const expenseDraft = { currency: 'CRC', categoryId: '' };

  function openExpenseModal() {
    expenseDraft.currency = 'CRC';
    if (!state.categories.some((c) => c.id === expenseDraft.categoryId)) {
      expenseDraft.categoryId = state.categories.length ? state.categories[0].id : '';
    }
    $('expense-amount').value = '';
    $('expense-desc').value = '';
    $('expense-bank').value = state.profile.primaryBankId;
    $('expense-date').value = defaultDateForMonth();
    showError('expense-error', '');
    syncCurrencySegment();
    renderExpenseCategories();
    updateExpensePreview();
    openModal('modal-expense');
    setTimeout(() => { const a = $('expense-amount'); if (a && openModalId === 'modal-expense') a.focus({ preventScroll: true }); }, 380);
  }
  function syncCurrencySegment() {
    document.querySelectorAll('#seg-currency .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.cur === expenseDraft.currency);
      b.setAttribute('aria-pressed', String(b.dataset.cur === expenseDraft.currency));
    });
    const a = $('expense-amount');
    if (a) a.setAttribute('aria-label', expenseDraft.currency === 'USD' ? 'Monto del gasto en dólares' : 'Monto del gasto en colones');
  }
  function renderExpenseCategories() {
    const grid = $('expense-categories');
    if (!grid) return;
    if (!state.categories.length) {
      grid.innerHTML = '<p class="empty">Crea una categoría primero desde Inicio.</p>';
      return;
    }
    grid.innerHTML = state.categories.map((c) => `
      <button type="button" class="cat-chip ${c.id === expenseDraft.categoryId ? 'selected' : ''}" data-action="pick-category" data-id="${esc(c.id)}" aria-pressed="${c.id === expenseDraft.categoryId}">
        <span class="cat-chip-icon" aria-hidden="true">${esc(c.icon)}</span><span>${esc(c.name)}</span>
      </button>`).join('');
  }
  function currentExpenseCRC() {
    const amount = parseAmount($('expense-amount').value);
    if (!Number.isFinite(amount) || amount <= 0) return { amount: NaN, crc: 0 };
    const crc = expenseDraft.currency === 'USD' ? amount * effectiveRate() : amount;
    return { amount, crc };
  }
  function updateExpensePreview() {
    const { amount, crc } = currentExpenseCRC();
    const conv = $('expense-conv');
    if (conv) {
      if (!Number.isFinite(amount)) conv.textContent = '';
      else if (expenseDraft.currency === 'USD') conv.textContent = `≈ ${formatCRC(crc)} · tasa ₡${nfRate.format(effectiveRate())}`;
      else conv.textContent = `≈ ${formatUSD(crc / effectiveRate())}`;
    }
    const pv = $('expense-preview');
    if (!pv) return;
    pv.className = 'preview';
    const cat = state.categories.find((c) => c.id === expenseDraft.categoryId);
    if (!cat) { pv.textContent = ''; return; }
    const dateVal = $('expense-date').value;
    const month = isValidDate(dateVal) ? monthOf(dateVal) : state.profile.selectedMonth;
    const s = getCategorySummary(cat.id, month);
    const after = s.remainingCRC - crc;
    if (!Number.isFinite(amount)) {
      pv.textContent = `${cat.name}: quedan ${formatCRC(s.remainingCRC)} de ${formatCRC(s.budgetCRC)} en ${monthLabel(month)}`;
      return;
    }
    if (after >= 0) {
      const pctAfter = s.budgetCRC > 0 ? ((s.spentCRC + crc) / s.budgetCRC) * 100 : 100;
      pv.classList.add(pctAfter >= 80 ? 'warn' : 'safe');
      pv.textContent = `Después de este gasto quedarán ${formatCRC(after)} en ${cat.name}`;
    } else {
      pv.classList.add('danger');
      pv.textContent = `Te pasarías ${formatCRC(-after)} del presupuesto de ${cat.name}`;
    }
  }

  function saveExpense(ev) {
    ev.preventDefault();
    const { amount, crc } = currentExpenseCRC();
    const date = $('expense-date').value;
    if (!Number.isFinite(amount)) return showError('expense-error', 'Ingresa un monto mayor a cero.');
    if (amount > 1e10) return showError('expense-error', 'Ese monto es demasiado grande.');
    if (!state.categories.some((c) => c.id === expenseDraft.categoryId)) return showError('expense-error', 'Elige una categoría.');
    if (!isValidDate(date)) return showError('expense-error', 'Elige una fecha válida.');
    const bankId = bankById($('expense-bank').value) ? $('expense-bank').value : state.profile.primaryBankId;
    const rate = effectiveRate();
    const expense = {
      id: uid('exp'),
      categoryId: expenseDraft.categoryId,
      amountOriginal: amount,
      currencyOriginal: expenseDraft.currency,
      exchangeRateUsed: rate,
      amountCRC: Math.round(crc),
      description: cleanText($('expense-desc').value, 80),
      bankId,
      date,
      createdAt: Date.now()
    };
    state.expenses.push(expense);
    if (monthOf(date) !== state.profile.selectedMonth) state.profile.selectedMonth = monthOf(date);
    saveState();
    showError('expense-error', '');
    closeModal();
    switchView('dashboard');
    const s = getCategorySummary(expense.categoryId, monthOf(date));
    const cat = state.categories.find((c) => c.id === expense.categoryId);
    if (s.status === 'exceeded') toast(`Gasto guardado. Excediste ${cat ? cat.name : 'el presupuesto'}.`, { type: 'danger' });
    else if (s.status === 'warn') toast(`Gasto guardado. Vas cerca del límite en ${cat ? cat.name : 'la categoría'}.`, { type: 'warn' });
    else toast('Gasto guardado.', { type: 'success' });
  }

  function deleteExpense(id) {
    const idx = state.expenses.findIndex((e) => e.id === id);
    if (idx < 0) return;
    const [removed] = state.expenses.splice(idx, 1);
    saveState();
    renderAll();
    toast('Gasto eliminado.', {
      action: { label: 'Deshacer', fn: () => { state.expenses.splice(Math.min(idx, state.expenses.length), 0, removed); saveState(); renderAll(); } }
    });
  }

  /* ----- Categorías ----- */
  let editingCategoryId = null;
  let categoryDeleteArmed = false;

  function openCategoryModal(id) {
    const cat = id ? state.categories.find((c) => c.id === id) : null;
    editingCategoryId = cat ? cat.id : null;
    categoryDeleteArmed = false;
    setText('category-title', cat ? 'Editar categoría' : 'Nueva categoría');
    $('cat-name').value = cat ? cat.name : '';
    $('cat-icon').value = cat ? cat.icon : '🏷';
    $('cat-budget').value = cat ? String(cat.budgetCRC) : '';
    const del = $('btn-delete-category');
    if (del) { del.hidden = !cat; del.textContent = 'Eliminar categoría'; }
    showError('category-error', '');
    openModal('modal-category');
  }
  function saveCategory(ev) {
    ev.preventDefault();
    const name = cleanText($('cat-name').value, 40);
    const budgetRaw = $('cat-budget').value.trim();
    const budget = budgetRaw === '' ? 0 : parseAmount(budgetRaw);
    if (!name) return showError('category-error', 'Escribe un nombre para la categoría.');
    if (!Number.isFinite(budget) || budget < 0 || budget > 1e10) return showError('category-error', 'El presupuesto debe ser un monto válido.');
    const icon = cleanIcon($('cat-icon').value);
    const dup = state.categories.some((c) => c.id !== editingCategoryId && c.name.toLowerCase() === name.toLowerCase());
    if (dup) return showError('category-error', 'Ya existe una categoría con ese nombre.');
    if (editingCategoryId) {
      const c = state.categories.find((x) => x.id === editingCategoryId);
      if (c) { c.name = name; c.icon = icon; c.budgetCRC = Math.round(budget); }
    } else {
      state.categories.push({ id: uid('cat'), name, icon, budgetCRC: Math.round(budget) });
    }
    saveState();
    closeModal();
    renderAll();
    toast('Categoría guardada.', { type: 'success' });
  }
  function deleteCategory() {
    const btn = $('btn-delete-category');
    if (!editingCategoryId) return;
    const used = state.expenses.filter((e) => e.categoryId === editingCategoryId).length;
    if (!categoryDeleteArmed) {
      categoryDeleteArmed = true;
      if (btn) btn.textContent = used ? `Toca de nuevo: ${used} gasto${used === 1 ? '' : 's'} quedará${used === 1 ? '' : 'n'} sin categoría` : 'Toca de nuevo para confirmar';
      return;
    }
    const removedIdx = state.categories.findIndex((c) => c.id === editingCategoryId);
    if (removedIdx < 0) return;
    const [removed] = state.categories.splice(removedIdx, 1);
    saveState();
    closeModal();
    renderAll();
    toast('Categoría eliminada.', {
      action: { label: 'Deshacer', fn: () => { state.categories.splice(Math.min(removedIdx, state.categories.length), 0, removed); saveState(); renderAll(); } }
    });
  }

  /* ----- Ahorro ----- */
  function saveGoal(ev) {
    ev.preventDefault();
    const type = $('goal-type').value === 'percent' ? 'percent' : 'fixed';
    const v = parseAmount($('goal-value').value);
    if (!Number.isFinite(v) || v < 0) return toast('Ingresa una meta válida.', { type: 'danger' });
    if (type === 'percent' && v > 100) return toast('El porcentaje no puede superar 100.', { type: 'danger' });
    if (v > 1e10) return toast('Ese monto es demasiado grande.', { type: 'danger' });
    state.savings.goalType = type;
    state.savings.goalValue = v;
    saveState();
    renderAll();
    toast('Meta de ahorro guardada.', { type: 'success' });
  }
  function saveDeposit(ev) {
    ev.preventDefault();
    const amount = parseAmount($('deposit-amount').value);
    const date = $('deposit-date').value;
    if (!Number.isFinite(amount) || amount <= 0) return showError('deposit-error', 'Ingresa un monto mayor a cero.');
    if (amount > 1e10) return showError('deposit-error', 'Ese monto es demasiado grande.');
    if (!isValidDate(date)) return showError('deposit-error', 'Elige una fecha válida.');
    state.savings.deposits.push({
      id: uid('dep'),
      amountCRC: Math.round(amount),
      date,
      note: cleanText($('deposit-note').value, 80),
      bankId: bankById($('deposit-bank').value) ? $('deposit-bank').value : state.profile.primaryBankId
    });
    if (monthOf(date) !== state.profile.selectedMonth) state.profile.selectedMonth = monthOf(date);
    saveState();
    showError('deposit-error', '');
    $('deposit-amount').value = '';
    $('deposit-note').value = '';
    renderAll();
    toast('Aporte registrado.', { type: 'success' });
  }
  function deleteDeposit(id) {
    const idx = state.savings.deposits.findIndex((d) => d.id === id);
    if (idx < 0) return;
    const [removed] = state.savings.deposits.splice(idx, 1);
    saveState();
    renderAll();
    toast('Aporte eliminado.', {
      action: { label: 'Deshacer', fn: () => { state.savings.deposits.splice(Math.min(idx, state.savings.deposits.length), 0, removed); saveState(); renderAll(); } }
    });
  }

  /* ----- Tasa manual ----- */
  function saveManualRate(ev) {
    ev.preventDefault();
    const v = parseAmount($('manual-rate').value);
    if (!Number.isFinite(v) || v < 100 || v > 2000) return toast('Ingresa una tasa entre ₡100 y ₡2.000 por dólar.', { type: 'danger' });
    state.exchangeRate.manualOverride = Math.round(v * 100) / 100;
    saveState();
    renderAll();
    toast('Usando tu tasa manual.', { type: 'success' });
  }
  function clearManualRate() {
    state.exchangeRate.manualOverride = null;
    saveState();
    renderAll();
    toast('Tasa automática activada.', { type: 'success' });
    fetchDailyExchangeRate(false);
  }

  /* ----- Ajustes ----- */
  function openSettings() {
    $('set-name').value = state.profile.userName;
    $('set-salary').value = String(state.profile.salaryCRC);
    $('set-frequency').value = state.profile.payFrequency;
    $('set-bank').value = state.profile.primaryBankId;
    showError('settings-error', '');
    resetReset();
    openModal('modal-settings');
  }
  function saveSettings(ev) {
    ev.preventDefault();
    const salary = parseAmount($('set-salary').value);
    if (!Number.isFinite(salary) || salary < 0 || salary > 1e10) return showError('settings-error', 'Ingresa un salario válido.');
    state.profile.userName = cleanText($('set-name').value, 30);
    state.profile.salaryCRC = Math.round(salary);
    state.profile.payFrequency = $('set-frequency').value === 'biweekly' ? 'biweekly' : 'monthly';
    if (bankById($('set-bank').value)) state.profile.primaryBankId = $('set-bank').value;
    state.onboarded = true;
    saveState();
    showError('settings-error', '');
    closeModal();
    renderAll();
    toast('Ajustes guardados.', { type: 'success' });
  }

  /* ----- Reinicio con doble confirmación ----- */
  function resetReset() {
    const p = $('reset-panel'); const i = $('reset-input'); const c = $('btn-reset-confirm');
    if (p) p.hidden = true;
    if (i) i.value = '';
    if (c) c.disabled = true;
  }
  function confirmReset() {
    const i = $('reset-input');
    if (!i || i.value.trim().toUpperCase() !== 'BORRAR') return;
    const theme = state.theme;
    state = defaultState();
    state.theme = theme;
    try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* noop */ }
    saveState();
    closeModal();
    switchView('dashboard');
    toast('Datos reiniciados.', { type: 'success' });
  }

  /* ------------------------------------------------------------------------
     Exportar / importar
     ------------------------------------------------------------------------ */
  function downloadFile(filename, mime, content) {
    try {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      return true;
    } catch (e) {
      toast('No se pudo generar el archivo en este dispositivo.', { type: 'danger' });
      return false;
    }
  }
  const csvCell = (v) => {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@]/.test(s)) s = `'${s}`; // evita inyección de fórmulas en Excel
    return `"${s.replace(/"/g, '""')}"`;
  };
  function exportCSV() {
    const header = ['Tipo', 'Fecha', 'Categoría', 'Descripción', 'Banco', 'Moneda original', 'Monto original', 'Tasa usada', 'Monto CRC'];
    const rows = [header];
    const sorted = [...state.expenses].sort((a, b) => (a.date < b.date ? -1 : 1));
    sorted.forEach((e) => {
      const cat = state.categories.find((c) => c.id === e.categoryId);
      const bank = bankById(e.bankId);
      rows.push(['Gasto', e.date, cat ? cat.name : 'Sin categoría', e.description, bank ? bank.name : '', e.currencyOriginal, e.amountOriginal, e.currencyOriginal === 'USD' ? e.exchangeRateUsed : '', e.amountCRC]);
    });
    [...state.savings.deposits].sort((a, b) => (a.date < b.date ? -1 : 1)).forEach((d) => {
      const bank = bankById(d.bankId);
      rows.push(['Ahorro', d.date, 'Ahorro', d.note, bank ? bank.name : '', 'CRC', d.amountCRC, '', d.amountCRC]);
    });
    const csv = `\uFEFF${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}`;
    if (downloadFile(`colon-${todayStr()}.csv`, 'text/csv;charset=utf-8', csv)) toast('CSV exportado.', { type: 'success' });
  }
  function exportJSON() {
    if (downloadFile(`colon-respaldo-${todayStr()}.json`, 'application/json', JSON.stringify(state, null, 2))) toast('Respaldo exportado.', { type: 'success' });
  }
  function importJSON(file) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) return toast('El archivo es demasiado grande.', { type: 'danger' });
    const reader = new FileReader();
    reader.onerror = () => toast('No se pudo leer el archivo.', { type: 'danger' });
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.expenses) || !Array.isArray(parsed.categories)) {
          throw new Error('formato');
        }
        try { const prev = localStorage.getItem(STORAGE_KEY); if (prev) localStorage.setItem(`${STORAGE_KEY}_before_import`, prev); } catch (e) { /* noop */ }
        state = sanitizeState(parsed);
        applyTheme(state.theme);
        saveState();
        closeModal();
        switchView('dashboard');
        toast('Datos importados correctamente.', { type: 'success' });
      } catch (e) {
        toast('Ese archivo no parece un respaldo de Colón.', { type: 'danger' });
      }
    };
    reader.readAsText(file);
  }

  /* ------------------------------------------------------------------------
     Tema, red y arranque
     ------------------------------------------------------------------------ */
  function applyTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', t);
    const meta = $('meta-theme-color');
    if (meta) meta.setAttribute('content', t === 'light' ? '#F2F2F7' : '#050507');
  }
  function toggleTheme() {
    state.theme = state.theme === 'light' ? 'dark' : 'light';
    applyTheme(state.theme);
    saveState();
  }

  function populateBankSelects() {
    const html = CR_BANKS.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('');
    ['expense-bank', 'deposit-bank', 'set-bank'].forEach((id) => {
      const el = $(id);
      if (el) { el.innerHTML = html; el.value = state.profile.primaryBankId; }
    });
  }

  function handleAction(el, ev) {
    const action = el.dataset.action;
    switch (action) {
      case 'nav': switchView(el.dataset.view); break;
      case 'open-expense': openExpenseModal(); break;
      case 'open-settings': openSettings(); break;
      case 'open-category': openCategoryModal(null); break;
      case 'edit-category': openCategoryModal(el.dataset.id); break;
      case 'close-modal': closeModal(); break;
      case 'prev-month': state.profile.selectedMonth = shiftMonth(state.profile.selectedMonth, -1); saveState(); renderAll(); break;
      case 'next-month': state.profile.selectedMonth = shiftMonth(state.profile.selectedMonth, 1); saveState(); renderAll(); break;
      case 'toggle-theme': toggleTheme(); break;
      case 'delete-expense': deleteExpense(el.dataset.id); break;
      case 'delete-deposit': deleteDeposit(el.dataset.id); break;
      case 'delete-category': deleteCategory(); break;
      case 'refresh-rate': fetchDailyExchangeRate(true); break;
      case 'clear-manual-rate': clearManualRate(); break;
      case 'quick-convert': {
        const v = el.dataset.val;
        if (el.dataset.cur === 'USD') { $('conv-usd').value = v; updateConverterFromUsd(); } else { $('conv-crc').value = v; updateConverterFromCrc(); }
        break;
      }
      case 'set-currency': expenseDraft.currency = el.dataset.cur === 'USD' ? 'USD' : 'CRC'; syncCurrencySegment(); updateExpensePreview(); break;
      case 'pick-category': expenseDraft.categoryId = el.dataset.id; renderExpenseCategories(); updateExpensePreview(); break;
      case 'dismiss-onboarding': state.onboarded = true; saveState(); renderDashboard(); break;
      case 'export-csv': exportCSV(); break;
      case 'export-json': exportJSON(); break;
      case 'import-json': { const f = $('import-file'); if (f) { f.value = ''; f.click(); } break; }
      case 'reset-arm': { const p = $('reset-panel'); if (p) { p.hidden = false; const i = $('reset-input'); if (i) i.focus({ preventScroll: false }); } break; }
      case 'reset-cancel': resetReset(); break;
      case 'reset-confirm': confirmReset(); break;
      default: break;
    }
    if (ev && action !== 'nav') ev.stopPropagation();
  }

  function bindEvents() {
    document.addEventListener('click', (ev) => {
      const overlay = ev.target.classList && ev.target.classList.contains('sheet-overlay') ? ev.target : null;
      if (overlay) { closeModal(); return; }
      const el = ev.target.closest ? ev.target.closest('[data-action]') : null;
      if (el) handleAction(el, ev);
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && openModalId) { closeModal(); return; }
      if ((ev.key === 'Enter' || ev.key === ' ') && ev.target && ev.target.getAttribute && ev.target.getAttribute('role') === 'button' && ev.target.dataset.action) {
        ev.preventDefault();
        handleAction(ev.target, ev);
      }
    });

    const on = (id, evt, fn) => { const el = $(id); if (el) el.addEventListener(evt, fn); };
    on('form-expense', 'submit', saveExpense);
    on('form-category', 'submit', saveCategory);
    on('form-settings', 'submit', saveSettings);
    on('form-goal', 'submit', saveGoal);
    on('form-deposit', 'submit', saveDeposit);
    on('form-manual-rate', 'submit', saveManualRate);

    on('expense-amount', 'input', updateExpensePreview);
    on('expense-date', 'change', updateExpensePreview);
    on('goal-type', 'change', updateGoalLabel);
    on('conv-usd', 'input', updateConverterFromUsd);
    on('conv-crc', 'input', updateConverterFromCrc);
    on('reset-input', 'input', () => {
      const c = $('btn-reset-confirm');
      if (c) c.disabled = $('reset-input').value.trim().toUpperCase() !== 'BORRAR';
    });
    on('import-file', 'change', (ev) => importJSON(ev.target.files && ev.target.files[0]));

    window.addEventListener('online', () => { lastFetchFailed = false; renderCurrency(); fetchDailyExchangeRate(false); });
    window.addEventListener('offline', () => renderCurrency());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) fetchDailyExchangeRate(false); });
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => { /* la app funciona igual sin SW */ });
    });
  }

  function init() {
    applyTheme(state.theme);
    populateBankSelects();
    $('deposit-date').value = todayStr();
    $('conv-usd').value = '100';
    bindEvents();
    switchView('dashboard');
    registerServiceWorker();
    if (corruptNotice) toast('Los datos guardados estaban dañados. Empezamos de cero (se conservó una copia).', { type: 'warn', duration: 6000 });
    fetchDailyExchangeRate(false);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
