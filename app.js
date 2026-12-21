/* ==========================================================================
   COLÓN · Finanzas personales para Costa Rica (Hardened Production Build)
   Estado, cálculos, tipo de cambio, interfaz reactiva, exportación y Supabase.
   Esquema V2 completo: profiles, categories, expenses, savings_deposits,
   subscription_catalog, subscriptions, accounts, budgets_monthly y delete_my_account().

   Nota de seguridad: Este archivo implementa todas las mejoras de seguridad
   aplicables en el cliente (JS) del checklist de 100 puntos (#3–#6, #8–#10,
   #16–#18, #20, #25, #35–#42, #55–#64, #78–#82, #90). Las reglas de servidor
   (RLS, constraints SQL, CSP/HSTS, rate limit de Auth, SMTP, MFA, respaldos y
   política de privacidad Ley 8968) deben configurarse en Supabase, Vercel y sw.js.
   ========================================================================== */
(() => {
  'use strict';

  /* ------------------------------------------------------------------------
     Constantes, allowlists y Supabase
     ------------------------------------------------------------------------ */
  const STORAGE_KEY = 'colon_app_state_v2';
  const GUEST_MODE_KEY = 'colon_guest_mode';
  const AUTH_THROTTLE_KEY = 'colon_auth_throttle_v1';
  const FALLBACK_RATE = 443.07;
  const RATE_TTL_MS = 12 * 60 * 60 * 1000;
  const MAX_AMOUNT = 1e10;
  const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
  const MIN_PASSWORD_LEN = 8;        // #3 (recomendado 15 si no hay MFA)
  const RECOMMENDED_PASSWORD_LEN = 15;
  const MAX_PASSWORD_LEN = 128;      // #4 permitir contraseñas largas (>= 64) y pegarlas
  const MAX_AUTH_FAILS = 5;          // #6 freno local UX (complementa rate limit de Supabase)
  const LOCKOUT_BASE_MS = 30 * 1000; // 30s -> 60s -> 120s (máx 10 min)
  const LOCKOUT_MAX_MS = 10 * 60 * 1000;

  const RATE_SOURCES = ['open.er-api', 'frankfurter', 'fallback', 'manual'];
  const BILLING_CYCLES = ['weekly', 'monthly', 'quarterly', 'yearly'];
  const CURRENCIES = ['CRC', 'USD'];
  const PAY_FREQUENCIES = ['monthly', 'biweekly'];
  const GOAL_TYPES = ['fixed', 'percent'];
  const ACCOUNT_KINDS = ['bank', 'card', 'cash', 'sinpe', 'other'];
  const ACCOUNT_KIND_LABEL = { bank: 'Cuenta bancaria', card: 'Tarjeta', cash: 'Efectivo', sinpe: 'Sinpe Móvil', other: 'Otra' };

  // #5 Lista compacta de contraseñas extremadamente comunes / filtradas frecuentes
  const COMMON_PASSWORDS = new Set([
    '12345678', '123456789', '1234567890', '0123456789', '87654321',
    'password', 'password1', 'password123', 'passw0rd', 'qwerty123',
    'qwertyui', 'qwertyuiop', 'admin123', 'welcome1', 'iloveyou',
    'letmein1', 'monkey123', 'dragon123', 'football', 'baseball',
    'sunshine', 'princess', 'abc12345', 'abcdef12', '1q2w3e4r',
    'contrasena', 'contraseña', 'contrasena1', 'contraseña1', 'clave123',
    'clave1234', 'costarica', 'costarica1', 'puravida', 'puravida1',
    'colones1', 'colon123', 'finanzas', 'finanzas1', 'dinero123'
  ]);

  // #66 En el cliente solo se expone la llave publicable (nunca service_role)
  const SUPABASE_URL = 'https://cuwwwnhnxkefrzytcdvr.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_eeWKMkNY1r24t-77DiLKjw_j3TPPak6';
  const sb = (window.supabase && typeof window.supabase.createClient === 'function')
    ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    })
    : null;

  let currentUser = null;
  let authMode = 'login';
  let subscriptionCatalog = [];
  let userSubscriptions = [];
  let editingSubId = null;
  let editingSubSlug = null;
  let subDeleteArmed = false;
  let deleteAccountArmed = false;
  let deleteAccountTimer = null;
  let isSyncing = false;

  const isUUID = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || ''));
  const isSafeKey = (k) => typeof k === 'string' && k !== '__proto__' && k !== 'constructor' && k !== 'prototype';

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
     Utilidades puras y helpers de seguridad
     ------------------------------------------------------------------------ */
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
  const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const pad2 = (n) => String(n).padStart(2, '0');
  const uid = (p) => {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return `${p}_${window.crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    }
    return `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  };
  const $ = (id) => document.getElementById(id);

  // #41 Solo permitir redirecciones/URLs del mismo origen o HTTPS explícito
  function isSafeUrl(url) {
    try {
      const u = new URL(String(url || ''), location.origin);
      return u.origin === location.origin || u.protocol === 'https:';
    } catch (e) {
      return false;
    }
  }

  // #20 Nunca dejar tokens ni parámetros de auth expuestos en la barra de URL
  function sanitizeUrlTokens() {
    try {
      const hash = location.hash || '';
      const search = location.search || '';
      const sensitiveHash = /(access_token|refresh_token|provider_token|provider_refresh_token|type=recovery|error_description)=/i.test(hash);
      const sensitiveQuery = /(code|access_token|refresh_token|error|error_description|token_hash)=/i.test(search);
      if (sensitiveHash || sensitiveQuery) {
        const cleanUrl = `${location.pathname}`;
        if (window.history && typeof window.history.replaceState === 'function') {
          window.history.replaceState(null, document.title, cleanUrl);
        }
      }
    } catch (e) { /* noop */ }
  }

  // #3, #4, #5 Validación de contraseña en registro
  function validateNewPassword(password, email) {
    const pw = String(password || '');
    if (pw.length < MIN_PASSWORD_LEN) {
      return { ok: false, message: `La contraseña debe tener al menos ${MIN_PASSWORD_LEN} caracteres (recomendado ${RECOMMENDED_PASSWORD_LEN}+).` };
    }
    if (pw.length > MAX_PASSWORD_LEN) {
      return { ok: false, message: `La contraseña no puede superar ${MAX_PASSWORD_LEN} caracteres.` };
    }
    const lower = pw.toLowerCase().trim();
    if (COMMON_PASSWORDS.has(lower)) {
      return { ok: false, message: 'Esa contraseña es muy común. Elige una frase o combinación más segura.' };
    }
    if (/^(.)\1+$/.test(pw)) {
      return { ok: false, message: 'La contraseña no puede repetir el mismo carácter.' };
    }
    const localPart = String(email || '').split('@')[0].toLowerCase().trim();
    if (localPart.length >= 4 && lower.includes(localPart)) {
      return { ok: false, message: 'Evita incluir tu correo dentro de la contraseña.' };
    }
    return { ok: true, weakWarning: pw.length < RECOMMENDED_PASSWORD_LEN };
  }

  // #6 Límite de intentos de autenticación en cliente (UX anti-fuerza bruta)
  function readAuthThrottle() {
    try {
      const raw = sessionStorage.getItem(AUTH_THROTTLE_KEY);
      if (!raw) return { fails: 0, lockedUntil: 0 };
      const parsed = JSON.parse(raw);
      return {
        fails: Math.max(0, Math.floor(num(parsed.fails, 0))),
        lockedUntil: Math.max(0, num(parsed.lockedUntil, 0))
      };
    } catch (e) {
      return { fails: 0, lockedUntil: 0 };
    }
  }
  function writeAuthThrottle(data) {
    try { sessionStorage.setItem(AUTH_THROTTLE_KEY, JSON.stringify(data)); } catch (e) { /* noop */ }
  }
  function resetAuthThrottle() {
    try { sessionStorage.removeItem(AUTH_THROTTLE_KEY); } catch (e) { /* noop */ }
  }
  function registerAuthFailure() {
    const t = readAuthThrottle();
    t.fails += 1;
    if (t.fails >= MAX_AUTH_FAILS) {
      const exp = t.fails - MAX_AUTH_FAILS;
      const waitMs = Math.min(LOCKOUT_MAX_MS, LOCKOUT_BASE_MS * Math.pow(2, exp));
      t.lockedUntil = Date.now() + waitMs;
    }
    writeAuthThrottle(t);
    return t;
  }
  function checkAuthLockout() {
    const t = readAuthThrottle();
    if (t.lockedUntil > Date.now()) {
      return Math.ceil((t.lockedUntil - Date.now()) / 1000);
    }
    return 0;
  }

  // #8 y #81 Mensajes de error genéricos (sin enumeración de correos ni detalles internos)
  function safeAuthError(err, mode) {
    const raw = String((err && (err.message || err.code)) || '').toLowerCase();
    if (raw.includes('rate limit') || raw.includes('too many requests') || raw.includes('over_email_send_rate_limit')) {
      return 'Demasiados intentos en poco tiempo. Espera unos minutos e intenta de nuevo.';
    }
    if (raw.includes('network') || raw.includes('failed to fetch') || raw.includes('timeout')) {
      return 'Sin conexión con el servidor. Revisa tu internet e intenta de nuevo.';
    }
    if (mode === 'register') {
      if (raw.includes('weak') || raw.includes('pwned') || raw.includes('password')) {
        return 'La contraseña no cumple los requisitos de seguridad. Usa una frase más larga y única.';
      }
      if (raw.includes('captcha')) {
        return 'Completa la verificación de seguridad e intenta de nuevo.';
      }
      // Mensaje neutro para no revelar si el correo ya existe (#8)
      return 'No se pudo completar el registro. Verifica tu correo y contraseña o intenta iniciar sesión.';
    }
    // En login nunca distinguir entre correo inexistente o contraseña incorrecta (#8)
    return 'Correo o contraseña incorrectos. Verifica tus datos e intenta de nuevo.';
  }

  // #81 Traducir errores de Supabase/Postgres sin filtrar detalles SQL ni nombres internos
  function safeDbError(err, fallback = 'No se pudo completar la operación en la nube. Intenta de nuevo.') {
    const code = String((err && err.code) || '');
    const msg = String((err && err.message) || '').toLowerCase();
    if (msg.includes('failed to fetch') || msg.includes('network')) {
      return 'Sin conexión con la nube. Revisa tu internet; no se guardaron cambios.';
    }
    if (code === '42501' || msg.includes('row-level security') || msg.includes('permission denied')) {
      return 'No tienes permiso para realizar esta acción.';
    }
    if (code === '23505') return 'Ya existe un registro con esos datos.';
    if (code === '23503') return 'La categoría o cuenta seleccionada no es válida.';
    if (code === '23514') return 'Alguno de los valores ingresados no es válido.';
    if (code === 'PGRST301' || msg.includes('jwt expired')) {
      return 'Tu sesión venció. Inicia sesión nuevamente.';
    }
    return fallback;
  }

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
     Limpieza de datos locales (#17, #55, #64, #78)
     ------------------------------------------------------------------------ */
  async function unsubscribePush() {
    try {
      if (!('serviceWorker' in navigator)) return;
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && reg.pushManager) {
        const sub = await reg.pushManager.getSubscription();
        if (sub) await sub.unsubscribe().catch(() => {});
      }
    } catch (e) { /* noop */ }
  }

  async function clearPrivateCaches() {
    try {
      if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_USER_CACHES' });
      }
      if (!('caches' in window)) return;
      const keys = await caches.keys();
      // Borrar cachés que puedan contener datos dinámicos o versiones anteriores (#55, #57)
      await Promise.all(keys
        .filter((k) => /supabase|api|data|private|dynamic|user/i.test(k))
        .map((k) => caches.delete(k)));
    } catch (e) { /* noop */ }
  }

  function clearSensitiveForms() {
    ['auth-password', 'auth-email', 'auth-name', 'expense-amount', 'expense-desc', 'deposit-amount', 'deposit-note', 'sub-amount', 'reset-input'].forEach((id) => {
      const el = $(id);
      if (el) el.value = '';
    });
  }

  async function clearLocalUserData() {
    const theme = state && state.theme ? state.theme : 'dark';
    // Borrar todas las llaves locales de la app (#17, #78)
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(`${STORAGE_KEY}_corrupt`);
      localStorage.removeItem(`${STORAGE_KEY}_before_import`);
      localStorage.removeItem(GUEST_MODE_KEY);
    } catch (e) { /* noop */ }
    resetAuthThrottle();
    // Limpiar estado en memoria
    state = defaultState();
    state.theme = theme;
    userSubscriptions = [];
    subscriptionCatalog = [];
    editingSubId = null;
    editingSubSlug = null;
    editingCategoryId = null;
    editingAccountId = null;
    subDeleteArmed = false;
    categoryDeleteArmed = false;
    accountDeleteArmed = false;
    clearSensitiveForms();
    applyPrivacy();
    populateBankSelects();
    renderAll();
    // Dar de baja push y limpiar cachés privadas (#64, #55)
    await Promise.all([unsubscribePush(), clearPrivateCaches()]);
  }

  /* ------------------------------------------------------------------------
     Estado y persistencia (#42 validación estricta + anti prototype pollution)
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
        selectedMonth: currentMonthStr(),
        notifySubscriptions: true,
        notifyBudget: true,
        privacyMode: false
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
      expenses: [],
      budgets: Object.create(null),
      accounts: []
    };
  }

  const cleanText = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, max) : '');
  const cleanIcon = (v) => {
    const chars = Array.from(typeof v === 'string' ? v.replace(/[\u0000-\u001F\u007F]/g, '').trim() : '').slice(0, 2).join('');
    return chars || '🏷';
  };
  const cleanId = (v, max = 64) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v.trim()) ? v.trim().slice(0, max) : '');

  function cleanAccount(a) {
    if (!a || typeof a !== 'object' || !a.id) return null;
    const id = cleanId(String(a.id));
    const name = cleanText(a.name, 40);
    if (!id || !name) return null;
    const rawBal = Math.round(num(a.initialBalance, 0));
    return {
      id,
      name,
      kind: ACCOUNT_KINDS.includes(a.kind) ? a.kind : 'bank',
      bankId: bankById(a.bankId) ? a.bankId : '',
      initialBalance: clamp(rawBal, -MAX_AMOUNT, MAX_AMOUNT)
    };
  }

  function sanitizeState(raw) {
    const s = defaultState();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return s;

    s.theme = raw.theme === 'light' ? 'light' : 'dark';
    s.onboarded = !!raw.onboarded;

    const p = raw.profile && typeof raw.profile === 'object' ? raw.profile : {};
    s.profile.userName = cleanText(p.userName, 30);
    s.profile.salaryCRC = clamp(Math.max(0, num(p.salaryCRC, s.profile.salaryCRC)), 0, MAX_AMOUNT);
    s.profile.payFrequency = PAY_FREQUENCIES.includes(p.payFrequency) ? p.payFrequency : 'monthly';
    s.profile.primaryBankId = bankById(p.primaryBankId) ? p.primaryBankId : s.profile.primaryBankId;
    s.profile.selectedMonth = currentMonthStr();
    s.profile.notifySubscriptions = p.notifySubscriptions !== false;
    s.profile.notifyBudget = p.notifyBudget !== false;
    s.profile.privacyMode = p.privacyMode === true;

    const e = raw.exchangeRate && typeof raw.exchangeRate === 'object' ? raw.exchangeRate : {};
    const usdRate = num(e.usdToCrc);
    s.exchangeRate.usdToCrc = (usdRate > 100 && usdRate < 5000) ? usdRate : FALLBACK_RATE;
    s.exchangeRate.lastUpdated = typeof e.lastUpdated === 'string' && Number.isFinite(Date.parse(e.lastUpdated)) ? e.lastUpdated : null;
    s.exchangeRate.source = RATE_SOURCES.includes(e.source) ? e.source : 'fallback';
    const manRate = num(e.manualOverride);
    s.exchangeRate.manualOverride = (manRate >= 100 && manRate <= 2000) ? manRate : null;

    const sv = raw.savings && typeof raw.savings === 'object' ? raw.savings : {};
    s.savings.goalType = GOAL_TYPES.includes(sv.goalType) ? sv.goalType : 'fixed';
    const maxGoal = s.savings.goalType === 'percent' ? 100 : MAX_AMOUNT;
    s.savings.goalValue = clamp(Math.max(0, num(sv.goalValue, s.savings.goalValue)), 0, maxGoal);

    if (Array.isArray(raw.accounts)) {
      s.accounts = raw.accounts.slice(0, 100).map(cleanAccount).filter(Boolean);
    }
    const validAccountIds = new Set(s.accounts.map((a) => a.id));

    if (Array.isArray(raw.categories)) {
      s.categories = raw.categories
        .slice(0, 200)
        .filter((c) => c && typeof c === 'object' && cleanId(String(c.id || '')) && cleanText(c.name, 40))
        .map((c) => ({
          id: cleanId(String(c.id)),
          name: cleanText(c.name, 40),
          icon: cleanIcon(c.icon),
          budgetCRC: clamp(Math.max(0, Math.round(num(c.budgetCRC))), 0, MAX_AMOUNT)
        }));
    }
    const validCategoryIds = new Set(s.categories.map((c) => c.id));

    if (Array.isArray(sv.deposits)) {
      s.savings.deposits = sv.deposits
        .slice(0, 5000)
        .filter((d) => d && typeof d === 'object' && Number.isFinite(Number(d.amountCRC)) && Number(d.amountCRC) > 0 && Number(d.amountCRC) <= MAX_AMOUNT)
        .map((d) => {
          const accId = typeof d.accountId === 'string' && validAccountIds.has(d.accountId) ? d.accountId : '';
          return {
            id: cleanId(d.id) || uid('dep'),
            amountCRC: Math.round(Number(d.amountCRC)),
            date: isValidDate(d.date) ? d.date : todayStr(),
            note: cleanText(d.note, 80),
            bankId: bankById(d.bankId) ? d.bankId : s.profile.primaryBankId,
            accountId: accId
          };
        });
    }

    if (raw.budgets && typeof raw.budgets === 'object' && !Array.isArray(raw.budgets)) {
      Object.keys(raw.budgets).forEach((m) => {
        if (!isSafeKey(m) || !isValidMonth(m)) return;
        const mObj = raw.budgets[m];
        if (!mObj || typeof mObj !== 'object' || Array.isArray(mObj)) return;
        Object.keys(mObj).forEach((cid) => {
          if (!isSafeKey(cid) || !validCategoryIds.has(cid)) return;
          const v = num(mObj[cid], NaN);
          if (Number.isFinite(v) && v >= 0 && v <= MAX_AMOUNT) {
            if (!s.budgets[m]) s.budgets[m] = Object.create(null);
            s.budgets[m][cid] = Math.round(v);
          }
        });
      });
    }

    if (Array.isArray(raw.expenses)) {
      s.expenses = raw.expenses
        .slice(0, 20000)
        .filter((x) => x && typeof x === 'object' && isValidDate(x.date) && Number.isFinite(Number(x.amountCRC)) && Number(x.amountCRC) >= 0 && Number(x.amountCRC) <= MAX_AMOUNT)
        .map((x) => {
          const catId = typeof x.categoryId === 'string' && validCategoryIds.has(x.categoryId) ? x.categoryId : '';
          const accId = typeof x.accountId === 'string' && validAccountIds.has(x.accountId) ? x.accountId : '';
          const cur = CURRENCIES.includes(x.currencyOriginal) ? x.currencyOriginal : 'CRC';
          const orig = clamp(Math.max(0, num(x.amountOriginal, num(x.amountCRC))), 0, MAX_AMOUNT);
          const rate = num(x.exchangeRateUsed);
          return {
            id: cleanId(x.id) || uid('exp'),
            categoryId: catId,
            amountOriginal: orig,
            currencyOriginal: cur,
            exchangeRateUsed: (rate > 100 && rate < 5000) ? rate : FALLBACK_RATE,
            amountCRC: Math.round(Number(x.amountCRC)),
            description: cleanText(x.description, 80),
            bankId: bankById(x.bankId) ? x.bankId : s.profile.primaryBankId,
            accountId: accId,
            date: x.date,
            createdAt: num(x.createdAt, Date.now())
          };
        });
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
      corruptNotice = !!raw;
      try { localStorage.removeItem(STORAGE_KEY); } catch (e2) { /* noop */ }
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

  // #25 Validar que referencias (categoría, cuenta) pertenecen al usuario actual
  function ownCategoryIdOrNull(id) {
    if (!id) return null;
    const cat = state.categories.find((c) => c.id === id);
    return (cat && isUUID(cat.id)) ? cat.id : null;
  }
  function ownAccountIdOrNull(id) {
    if (!id) return null;
    const acc = state.accounts.find((a) => a.id === id);
    return (acc && isUUID(acc.id)) ? acc.id : null;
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

  function budgetFor(categoryId, monthStr) {
    let bestMonth = '';
    Object.keys(state.budgets).forEach((m) => {
      if (isSafeKey(m) && m <= monthStr && m > bestMonth && state.budgets[m] && state.budgets[m][categoryId] != null) bestMonth = m;
    });
    if (bestMonth) return Math.max(0, num(state.budgets[bestMonth][categoryId]));
    const cat = state.categories.find((c) => c.id === categoryId);
    return cat ? Math.max(0, num(cat.budgetCRC)) : 0;
  }

  function getCategorySummary(categoryId, monthStr) {
    const budgetCRC = budgetFor(categoryId, monthStr);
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
    const totalBudgetedCRC = state.categories.reduce((a, c) => a + budgetFor(c.id, monthStr), 0);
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
     Toasts (#36 textContent)
     ------------------------------------------------------------------------ */
  function toast(msg, opts = {}) {
    const c = $('toast-container');
    if (!c) return;
    const el = document.createElement('div');
    el.className = `toast liquid-glass ${opts.type || ''}`;
    el.setAttribute('role', opts.type === 'danger' ? 'alert' : 'status');
    const span = document.createElement('span');
    span.textContent = String(msg || '');
    el.appendChild(span);
    const remove = () => {
      el.classList.remove('show');
      setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 300);
    };
    if (opts.action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'toast-action';
      b.textContent = String(opts.action.label || 'Deshacer');
      b.addEventListener('click', () => { try { opts.action.fn(); } catch (e) { /* noop */ } remove(); });
      el.appendChild(b);
    }
    c.appendChild(el);
    while (c.children.length > 3) c.removeChild(c.firstChild);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(remove, opts.duration || 3800);
  }

  /* ------------------------------------------------------------------------
     Notificaciones (#61, #62, #63)
     ------------------------------------------------------------------------ */
  async function requestNotificationPermissionFromUser() {
    if (!('Notification' in window)) return false;
    if (Notification.permission === 'granted') return true;
    if (Notification.permission === 'denied') return false;
    try {
      const res = await Notification.requestPermission();
      return res === 'granted';
    } catch (e) {
      return false;
    }
  }

  // #62 Notificación sin montos ni datos sensibles en pantalla bloqueada
  function sendPrivateNotification(title, body) {
    try {
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      const n = new Notification(String(title).slice(0, 60), {
        body: String(body).slice(0, 120),
        tag: 'colon-reminder',
        renotify: false,
        data: { url: '/' }
      });
      n.onclick = () => {
        try {
          if (isSafeUrl(n.data && n.data.url)) window.focus();
          n.close();
        } catch (e) { /* noop */ }
      };
    } catch (e) { /* noop */ }
  }

  /* ------------------------------------------------------------------------
     Tipo de cambio (solo HTTPS, orígenes confiables #43, #52)
     ------------------------------------------------------------------------ */
  let rateFetching = false;
  let lastFetchFailed = false;

  async function fetchJSON(url, timeoutMs = 6000) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error('HTTPS requerido');
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(parsed.href, {
        signal: ctrl.signal,
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer'
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  function applyRate(rate, source) {
    state.exchangeRate.usdToCrc = Math.round(rate * 100) / 100;
    state.exchangeRate.lastUpdated = new Date().toISOString();
    state.exchangeRate.source = RATE_SOURCES.includes(source) ? source : 'fallback';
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
        if (r > 100 && r < 5000) { applyRate(r, 'open.er-api'); ok = true; }
      } catch (e) { /* siguiente fuente */ }
      if (!ok) {
        try {
          const d = await fetchJSON('https://api.frankfurter.app/latest?from=USD&to=CRC');
          const r = num(d && d.rates && d.rates.CRC);
          if (r > 100 && r < 5000) { applyRate(r, 'frankfurter'); ok = true; }
        } catch (e) { /* queda tasa guardada */ }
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
     Renderizado (#35 escape estricto, #36 textContent donde aplica)
     ------------------------------------------------------------------------ */
  let activeView = 'dashboard';

  function setText(id, text) { const el = $(id); if (el) el.textContent = String(text == null ? '' : text); }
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
      const title = e.description || (cat ? cat.name : 'Sin categoría');
      const sub = [cat ? cat.name : 'Sin categoría', paymentLabel(e), shortDate(e.date)].filter(Boolean).join(' · ');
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
      const sub = [d.note, paymentLabel(d), shortDate(d.date)].filter(Boolean).join(' · ');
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

  /* ------------------------------------------------------------------------
     Suscripciones y catálogo (Supabase)
     ------------------------------------------------------------------------ */
  function monthlySubCRC(s) {
    const base = s.currency === 'USD' ? num(s.amount) * effectiveRate() : num(s.amount);
    if (s.billing_cycle === 'yearly') return base / 12;
    if (s.billing_cycle === 'quarterly') return base / 3;
    if (s.billing_cycle === 'weekly') return base * (52 / 12);
    return base;
  }

  /* Logos de suscripciones a color con doble fuente automática y fallback a emoji (CSP-safe):
     1) Simple Icons CDN (SVG vectorial oficial)
     2) Google Favicon API (cubre Disney+, Max, Prime, bancos/telecom de CR, etc.)
     3) Emoji original si no hay conexión o falla todo. */
  const SUB_SIMPLE_ICONS = Object.freeze({
    netflix: 'netflix',
    spotify: 'spotify',
    youtube: 'youtube',
    youtubepremium: 'youtube',
    youtubemusic: 'youtubemusic',
    apple: 'apple',
    applemusic: 'applemusic',
    appletv: 'appletv',
    appleone: 'apple',
    icloud: 'icloud',
    icloudplus: 'icloud',
    chatgpt: 'openai',
    openai: 'openai',
    claude: 'anthropic',
    anthropic: 'anthropic',
    gemini: 'googlegemini',
    googleone: 'google',
    google: 'google',
    googleworkspace: 'google',
    canva: 'canva',
    notion: 'notion',
    slack: 'slack',
    figma: 'figma',
    github: 'github',
    githubcopilot: 'githubcopilot',
    playstation: 'playstation',
    psplus: 'playstation',
    nintendo: 'nintendo',
    steam: 'steam',
    twitch: 'twitch',
    crunchyroll: 'crunchyroll',
    uber: 'uber',
    uberone: 'uber',
    duolingo: 'duolingo',
    dropbox: 'dropbox',
    telegram: 'telegram',
    zoom: 'zoom',
    deezer: 'deezer',
    tidal: 'tidal',
    patreon: 'patreon',
    discord: 'discord',
    discordnitro: 'discord',
    x: 'x',
    twitter: 'x',
    strava: 'strava',
    cloudflare: 'cloudflare',
    vercel: 'vercel',
    supabase: 'supabase',
    netlify: 'netlify',
    hbo: 'hbo',
    hbomax: 'hbo',
    max: 'hbo'
  });

  const SUB_DOMAINS = Object.freeze({
    netflix: 'netflix.com',
    spotify: 'spotify.com',
    youtube: 'youtube.com',
    youtubepremium: 'youtube.com',
    youtubemusic: 'music.youtube.com',
    disney: 'disneyplus.com',
    disneyplus: 'disneyplus.com',
    starplus: 'starplus.com',
    max: 'max.com',
    hbo: 'max.com',
    hbomax: 'max.com',
    prime: 'primevideo.com',
    primevideo: 'primevideo.com',
    amazonprime: 'primevideo.com',
    amazon: 'amazon.com',
    paramount: 'paramountplus.com',
    paramountplus: 'paramountplus.com',
    crunchyroll: 'crunchyroll.com',
    vix: 'vix.com',
    mubi: 'mubi.com',
    apple: 'apple.com',
    applemusic: 'music.apple.com',
    appletv: 'tv.apple.com',
    appleone: 'apple.com',
    icloud: 'icloud.com',
    icloudplus: 'icloud.com',
    chatgpt: 'chatgpt.com',
    openai: 'openai.com',
    claude: 'claude.ai',
    anthropic: 'anthropic.com',
    gemini: 'gemini.google.com',
    googleone: 'one.google.com',
    google: 'google.com',
    googleworkspace: 'workspace.google.com',
    perplexity: 'perplexity.ai',
    midjourney: 'midjourney.com',
    microsoft: 'microsoft.com',
    microsoft365: 'microsoft.com',
    office365: 'microsoft.com',
    adobe: 'adobe.com',
    creativecloud: 'adobe.com',
    photoshop: 'adobe.com',
    canva: 'canva.com',
    capcut: 'capcut.com',
    notion: 'notion.so',
    slack: 'slack.com',
    figma: 'figma.com',
    github: 'github.com',
    githubcopilot: 'github.com',
    zoom: 'zoom.us',
    linkedin: 'linkedin.com',
    dropbox: 'dropbox.com',
    onedrive: 'onedrive.com',
    discord: 'discord.com',
    discordnitro: 'discord.com',
    telegram: 'telegram.org',
    whatsapp: 'whatsapp.com',
    x: 'x.com',
    twitter: 'x.com',
    playstation: 'playstation.com',
    psplus: 'playstation.com',
    xbox: 'xbox.com',
    gamepass: 'xbox.com',
    nintendo: 'nintendo.com',
    steam: 'steampowered.com',
    twitch: 'twitch.tv',
    epicgames: 'epicgames.com',
    ea: 'ea.com',
    eaplay: 'ea.com',
    uber: 'uber.com',
    uberone: 'uber.com',
    pedidosya: 'pedidosya.com',
    rappi: 'rappi.com',
    didi: 'didiglobal.com',
    duolingo: 'duolingo.com',
    audible: 'audible.com',
    kindle: 'amazon.com',
    deezer: 'deezer.com',
    tidal: 'tidal.com',
    soundcloud: 'soundcloud.com',
    patreon: 'patreon.com',
    onlyfans: 'onlyfans.com',
    strava: 'strava.com',
    smartfit: 'smartfit.com',
    gym: 'smartfit.com',
    kolbi: 'kolbi.cr',
    ice: 'grupoice.com',
    claro: 'claro.cr',
    liberty: 'libertycr.com',
    movistar: 'libertycr.com',
    tigo: 'tigo.cr',
    telecable: 'telecablecr.com',
    cabletica: 'libertycr.com',
    metrocom: 'metrocom.cr',
    jasec: 'jasec.go.cr',
    cnfl: 'cnfl.go.cr',
    aya: 'aya.go.cr',
    cloudflare: 'cloudflare.com',
    vercel: 'vercel.com',
    supabase: 'supabase.com',
    netlify: 'netlify.com',
    shopify: 'shopify.com'
  });

  function normServiceKey(val) {
    return String(val || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
  }

  function lookupInMap(map, rawSlug, rawName) {
    const s = normServiceKey(rawSlug);
    const n = normServiceKey(rawName);
    if (s && map[s]) return map[s];
    if (n && map[n]) return map[n];
    for (const key of Object.keys(map)) {
      if (key.length >= 3 && ((n && n.includes(key)) || (s && s.includes(key)))) return map[key];
    }
    return '';
  }

  function resolveSubLogoSources(item) {
    if (!item || typeof item !== 'object') return { primary: '', fallbackUrl: '' };
    const rawSlug = item.simple_icon_slug || item.brand_slug || item.catalog_slug || item.slug || '';
    const rawName = item.name || '';
    const explicitSi = normServiceKey(item.simple_icon_slug || item.brand_slug || '');
    const siSlug = (explicitSi && /^[a-z0-9]{1,40}$/.test(explicitSi))
      ? explicitSi
      : lookupInMap(SUB_SIMPLE_ICONS, rawSlug, rawName);

    const explicitDomain = String(item.domain || '').toLowerCase().trim();
    const domain = /^[a-z0-9.-]+\.[a-z]{2,}$/.test(explicitDomain)
      ? explicitDomain
      : lookupInMap(SUB_DOMAINS, rawSlug, rawName);

    const siUrl = siSlug ? `https://cdn.simpleicons.org/${siSlug}` : '';
    const favUrl = domain ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128` : '';

    if (siUrl) return { primary: siUrl, fallbackUrl: favUrl };
    if (favUrl) return { primary: favUrl, fallbackUrl: '' };
    return { primary: '', fallbackUrl: '' };
  }

  function renderSubIcon(item, fallbackEmoji) {
    const emoji = esc(fallbackEmoji || '📦');
    const { primary, fallbackUrl } = resolveSubLogoSources(item);
    if (!primary) return emoji;
    const fbAttr = fallbackUrl ? ` data-fallback-url="${esc(fallbackUrl)}"` : '';
    return `<img class="sub-logo" src="${esc(primary)}" alt="" width="24" height="24" loading="lazy" decoding="async" referrerpolicy="no-referrer"${fbAttr} data-fallback="${emoji}">`;
  }

  function renderSubscriptions() {
    const active = userSubscriptions.filter((s) => s.status === 'active');
    const totalCRC = active.reduce((acc, s) => acc + monthlySubCRC(s), 0);
    setText('subs-total-crc', formatCRC(totalCRC));
    setText('subs-total-usd', `≈ ${formatUSD(crcToUsd(totalCRC))} USD`);
    setText('subs-count', String(active.length));
    const next = [...active].sort((a, b) => (a.next_charge_on < b.next_charge_on ? -1 : 1))[0];
    setText('subs-next-label', next ? `Próximo: ${next.name} (${shortDate(next.next_charge_on)})` : 'Sin cobros próximos');

    const ul = $('subs-list');
    if (ul) {
      if (!userSubscriptions.length) {
        ul.innerHTML = '<li class="empty">Aún no tienes suscripciones. Elige una del catálogo abajo.</li>';
      } else {
        ul.innerHTML = userSubscriptions.map((s) => {
          const amt = s.currency === 'USD' ? formatUSD(s.amount) : formatCRC(s.amount);
          const cycle = s.billing_cycle === 'yearly' ? 'Anual' : s.billing_cycle === 'quarterly' ? 'Trimestral' : s.billing_cycle === 'weekly' ? 'Semanal' : 'Mensual';
          const sub = `${cycle} · Próximo: ${shortDate(s.next_charge_on)}`;
          return `<li class="row" role="button" tabindex="0" data-action="edit-sub" data-id="${esc(s.id)}">
            <div class="row-icon" aria-hidden="true">${renderSubIcon(s, s.icon)}</div>
            <div class="row-main"><div class="row-title">${esc(s.name)}</div><div class="row-sub">${esc(sub)}</div></div>
            <div class="row-end"><div class="row-amount">${esc(amt)}</div></div>
          </li>`;
        }).join('');
      }
    }

    const grid = $('subs-catalog-grid');
    if (grid) {
      if (!subscriptionCatalog.length) {
        grid.innerHTML = '<p class="empty">Inicia sesión para cargar el catálogo de 33 servicios.</p>';
      } else {
        grid.innerHTML = subscriptionCatalog.map((item) => `
          <button type="button" class="cat-chip" data-action="pick-catalog" data-slug="${esc(item.slug)}">
            <span class="cat-chip-icon" aria-hidden="true">${renderSubIcon(item, item.icon)}</span><span>${esc(item.name)}</span>
          </button>`).join('');
      }
    }
  }

  function syncSubIconPreview() {
    const input = $('sub-icon');
    const nameInput = $('sub-name');
    if (!input) return;
    const field = input.parentElement;
    if (!field) return;

    let preview = $('sub-icon-preview');
    if (!preview) {
      preview = document.createElement('img');
      preview.id = 'sub-icon-preview';
      preview.className = 'sub-logo sub-logo-preview';
      preview.alt = '';
      preview.width = 24;
      preview.height = 24;
      preview.decoding = 'async';
      preview.referrerPolicy = 'no-referrer';
      preview.hidden = true;
      field.classList.add('has-sub-preview');
      field.appendChild(preview);
      preview.addEventListener('error', () => {
        const fbUrl = preview.getAttribute('data-fallback-url');
        if (fbUrl) {
          preview.removeAttribute('data-fallback-url');
          preview.setAttribute('src', fbUrl);
          return;
        }
        preview.hidden = true;
        input.classList.remove('has-logo-overlay');
      });
    }

    const { primary, fallbackUrl } = resolveSubLogoSources({
      catalog_slug: editingSubSlug,
      name: nameInput ? nameInput.value : ''
    });

    if (primary && document.activeElement !== input) {
      if (fallbackUrl) preview.setAttribute('data-fallback-url', fallbackUrl);
      else preview.removeAttribute('data-fallback-url');
      if (preview.getAttribute('src') !== primary) {
        preview.setAttribute('src', primary);
      }
      preview.hidden = false;
      input.classList.add('has-logo-overlay');
    } else {
      preview.hidden = true;
      input.classList.remove('has-logo-overlay');
    }
  }

  function openSubModal(sub = null, fromCatalog = null) {
    editingSubId = sub ? sub.id : null;
    editingSubSlug = sub ? sub.catalog_slug : (fromCatalog ? fromCatalog.slug : null);
    subDeleteArmed = false;
    setText('sub-title', sub ? 'Editar suscripción' : 'Nueva suscripción');
    $('sub-icon').value = sub ? sub.icon : (fromCatalog ? fromCatalog.icon : '📦');
    $('sub-name').value = sub ? sub.name : (fromCatalog ? fromCatalog.name : '');
    $('sub-amount').value = sub ? String(sub.amount) : '';
    $('sub-currency').value = sub ? sub.currency : (fromCatalog ? fromCatalog.default_currency : 'USD');
    $('sub-cycle').value = sub ? sub.billing_cycle : 'monthly';
    $('sub-next-date').value = sub ? sub.next_charge_on : todayStr();
    $('sub-bank').value = sub ? sub.bank_id : state.profile.primaryBankId;
    $('sub-remind').value = sub ? String(sub.remind_days_before) : '1';
    const del = $('btn-delete-sub');
    if (del) { del.hidden = !sub; del.textContent = 'Eliminar suscripción'; }
    showError('sub-error', '');
    openModal('modal-sub');
    syncSubIconPreview();
  }

  async function saveSub(ev) {
    ev.preventDefault();
    if (!sb || !currentUser) return showError('sub-error', 'Inicia sesión para guardar suscripciones.');
    const name = cleanText($('sub-name').value, 40);
    const amount = parseAmount($('sub-amount').value);
    const nextDate = $('sub-next-date').value;
    const cycle = BILLING_CYCLES.includes($('sub-cycle').value) ? $('sub-cycle').value : 'monthly';
    const currency = CURRENCIES.includes($('sub-currency').value) ? $('sub-currency').value : 'CRC';

    if (!name) return showError('sub-error', 'Escribe un nombre.');
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) return showError('sub-error', 'Ingresa un monto válido mayor a cero.');
    if (!isValidDate(nextDate)) return showError('sub-error', 'Elige una fecha válida.');

    const payload = {
      catalog_slug: editingSubSlug ? cleanId(editingSubSlug, 64) : null,
      name,
      icon: cleanIcon($('sub-icon').value),
      amount,
      currency,
      billing_cycle: cycle,
      next_charge_on: nextDate,
      bank_id: bankById($('sub-bank').value) ? $('sub-bank').value : state.profile.primaryBankId,
      remind_days_before: clamp(parseInt($('sub-remind').value, 10) || 1, 0, 30),
      status: 'active'
    };

    try {
      if (editingSubId) {
        if (!isUUID(editingSubId) || !userSubscriptions.some((x) => x.id === editingSubId)) {
          return showError('sub-error', 'La suscripción no existe o no te pertenece.');
        }
        const { error } = await sb.from('subscriptions')
          .update(payload)
          .eq('id', editingSubId)
          .eq('user_id', currentUser.id);
        if (error) return showError('sub-error', safeDbError(error, 'No se pudo actualizar la suscripción.'));
        const idx = userSubscriptions.findIndex((x) => x.id === editingSubId);
        if (idx >= 0) userSubscriptions[idx] = { ...userSubscriptions[idx], ...payload };
      } else {
        const { data, error } = await sb.from('subscriptions')
          .insert(payload)
          .select('*')
          .single();
        if (error || !data) return showError('sub-error', safeDbError(error, 'No se pudo guardar la suscripción.'));
        userSubscriptions.push(data);
      }
      closeModal();
      renderSubscriptions();
      toast('Suscripción guardada.', { type: 'success' });
    } catch (err) {
      showError('sub-error', safeDbError(err, 'Error de conexión al guardar la suscripción.'));
    }
  }

  async function deleteSub() {
    const btn = $('btn-delete-sub');
    if (!editingSubId || !sb || !currentUser) return;
    if (!subDeleteArmed) {
      subDeleteArmed = true;
      if (btn) btn.textContent = 'Toca de nuevo para confirmar';
      return;
    }
    if (!isUUID(editingSubId) || !userSubscriptions.some((x) => x.id === editingSubId)) {
      return showError('sub-error', 'No se pudo verificar la suscripción.');
    }
    try {
      // #82 Verificar error antes de modificar estado local o anunciar éxito
      const { error } = await sb.from('subscriptions')
        .delete()
        .eq('id', editingSubId)
        .eq('user_id', currentUser.id);
      if (error) {
        subDeleteArmed = false;
        if (btn) btn.textContent = 'Eliminar suscripción';
        return showError('sub-error', safeDbError(error, 'No se pudo eliminar la suscripción.'));
      }
      userSubscriptions = userSubscriptions.filter((x) => x.id !== editingSubId);
      closeModal();
      renderSubscriptions();
      toast('Suscripción eliminada.', { type: 'success' });
    } catch (err) {
      subDeleteArmed = false;
      if (btn) btn.textContent = 'Eliminar suscripción';
      showError('sub-error', safeDbError(err, 'Error de conexión al eliminar la suscripción.'));
    }
  }

  function renderAll() {
    renderHeader();
    renderDashboard();
    renderSavings();
    renderCurrency();
    renderSubscriptions();
  }

  /* ------------------------------------------------------------------------
     Autenticación y sincronización con Supabase (Esquema V2 completo)
     ------------------------------------------------------------------------ */
  function showAuthScreen(show) {
    const scr = $('auth-screen');
    const appEl = document.querySelector('.app');
    const dockEl = $('dock');
    if (scr) scr.hidden = !show;
    if (appEl) appEl.hidden = show;
    if (dockEl) dockEl.hidden = show;
  }

  function setAuthMode(mode) {
    authMode = mode === 'register' ? 'register' : 'login';
    document.querySelectorAll('#auth-tabs .seg-btn').forEach((b) => {
      const active = b.dataset.authMode === authMode;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    });
    const nameField = $('auth-name-field');
    const submitBtn = $('auth-submit');
    const subtitle = $('auth-subtitle');
    if (nameField) nameField.hidden = authMode !== 'register';
    if (submitBtn) submitBtn.textContent = authMode === 'register' ? 'Crear cuenta' : 'Entrar';
    if (subtitle) {
      subtitle.textContent = authMode === 'register'
        ? `Crea tu cuenta (contraseña de ${MIN_PASSWORD_LEN}+ caracteres; recomendado ${RECOMMENDED_PASSWORD_LEN}+).`
        : 'Inicia sesión para sincronizar tus finanzas en la nube.';
    }
    showError('auth-error', '');
  }

  function disarmDeleteAccount() {
    deleteAccountArmed = false;
    if (deleteAccountTimer) { clearTimeout(deleteAccountTimer); deleteAccountTimer = null; }
    const btnDelAcc = $('btn-delete-account');
    if (btnDelAcc) btnDelAcc.textContent = 'Eliminar mi cuenta en la nube';
  }

  function updateAccountUI() {
    const emailEl = $('settings-account-email');
    const btnLogout = $('btn-logout');
    const btnOpenAuth = $('btn-open-auth');
    const btnDelAcc = $('btn-delete-account');
    if (currentUser) {
      if (emailEl) emailEl.textContent = `Sesión iniciada: ${currentUser.email || ''}`;
      if (btnLogout) btnLogout.hidden = false;
      if (btnOpenAuth) btnOpenAuth.hidden = true;
      if (btnDelAcc) { btnDelAcc.hidden = false; btnDelAcc.textContent = 'Eliminar mi cuenta en la nube'; }
    } else {
      if (emailEl) emailEl.textContent = 'Modo local (solo guardado en este dispositivo).';
      if (btnLogout) btnLogout.hidden = true;
      if (btnOpenAuth) btnOpenAuth.hidden = false;
      if (btnDelAcc) btnDelAcc.hidden = true;
    }
    disarmDeleteAccount();
  }

  async function handleAuthSubmit(ev) {
    ev.preventDefault();
    if (!sb) return showError('auth-error', 'No se pudo cargar el servicio de acceso. Revisa tu conexión.');

    // #6 Comprobar bloqueo temporal por intentos fallidos
    const waitSec = checkAuthLockout();
    if (waitSec > 0) {
      return showError('auth-error', `Demasiados intentos. Espera ${waitSec} segundos para volver a intentar.`);
    }

    const email = ($('auth-email').value || '').trim().toLowerCase();
    const password = $('auth-password').value || ''; // #4 Nunca recortar ni truncar contraseñas
    const name = cleanText(($('auth-name').value || ''), 30);

    if (!email || !password) return showError('auth-error', 'Completa correo y contraseña.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showError('auth-error', 'Ingresa un correo electrónico válido.');

    if (authMode === 'register') {
      const pwCheck = validateNewPassword(password, email);
      if (!pwCheck.ok) return showError('auth-error', pwCheck.message);
    }

    const btn = $('auth-submit');
    if (btn) { btn.disabled = true; btn.textContent = 'Conectando…'; }
    showError('auth-error', '');

    try {
      if (authMode === 'register') {
        const { data, error } = await sb.auth.signUp({
          email,
          password,
          options: {
            data: { display_name: name },
            emailRedirectTo: `${location.origin}/`
          }
        });
        if (error) throw error;
        resetAuthThrottle();
        if (data && data.user && !data.session) {
          toast('Si el correo es válido, recibirás un enlace para confirmar tu cuenta.', { type: 'success', duration: 6000 });
          clearSensitiveForms();
          setAuthMode('login');
          return;
        }
        currentUser = data.user;
        if (name) { state.profile.userName = name; saveState(); }
        clearSensitiveForms();
        toast('¡Cuenta creada y conectada!', { type: 'success' });
      } else {
        const { data, error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
        resetAuthThrottle();
        currentUser = data.user;
        clearSensitiveForms();
        toast('Sesión iniciada.', { type: 'success' });
      }
      try { localStorage.removeItem(GUEST_MODE_KEY); } catch (e) { /* noop */ }
      updateAccountUI();
      showAuthScreen(false);
      await syncFromSupabase();
    } catch (err) {
      if (authMode === 'login') registerAuthFailure();
      showError('auth-error', safeAuthError(err, authMode));
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = authMode === 'register' ? 'Crear cuenta' : 'Entrar'; }
    }
  }

  async function handleLogout() {
    let serverErr = null;
    if (sb) {
      try {
        // No borrar el estado local si el servidor no confirmó el cierre.
        const { error } = await sb.auth.signOut({ scope: 'global' });
        if (error) serverErr = error;
      } catch (e) {
        serverErr = e;
      }
    }
    if (serverErr) {
      toast('No se pudo cerrar la sesión en el servidor. Tus datos locales se conservaron.', { type: 'warn', duration: 6000 });
      return;
    }
    currentUser = null;
    // #17 y #64 Borrar SIEMPRE datos locales, cachés privadas y suscripción push
    await clearLocalUserData();
    updateAccountUI();
    closeModal();
    showAuthScreen(true);
    toast('Sesión cerrada y datos del dispositivo limpiados.', { type: 'success' });
  }

  async function handleDeleteAccount() {
    const btn = $('btn-delete-account');
    if (!sb || !currentUser) return;
    if (!deleteAccountArmed) {
      deleteAccountArmed = true;
      if (btn) btn.textContent = 'Toca de nuevo para BORRAR tu cuenta';
      // Desarmar automáticamente después de 10 segundos para evitar toques accidentales
      deleteAccountTimer = setTimeout(disarmDeleteAccount, 10000);
      return;
    }
    disarmDeleteAccount();
    if (btn) { btn.disabled = true; btn.textContent = 'Eliminando…'; }

    try {
      const { error } = await sb.rpc('delete_my_account');
      if (error) {
        toast(safeDbError(error, 'No se pudo eliminar la cuenta en el servidor.'), { type: 'danger', duration: 6000 });
        return;
      }
      await sb.auth.signOut({ scope: 'global' }).catch(() => {});
      currentUser = null;
      // #78 Borrar todos los datos del dispositivo tras eliminar la cuenta en servidor
      await clearLocalUserData();
      updateAccountUI();
      closeModal();
      showAuthScreen(true);
      toast('Cuenta y datos locales eliminados.', { type: 'success', duration: 5000 });
    } catch (err) {
      toast(safeDbError(err, 'No se pudo eliminar la cuenta. Verifica tu conexión.'), { type: 'danger', duration: 6000 });
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Eliminar mi cuenta en la nube'; }
    }
  }

  // #82 Retornar boolean real y nunca tragar errores silenciosamente
  async function syncProfileToSupabase(patch) {
    if (!sb || !currentUser) return true;
    try {
      const { error } = await sb.from('profiles').update(patch).eq('id', currentUser.id);
      if (error) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  async function syncFromSupabase() {
    if (!sb || !currentUser || isSyncing) return;
    isSyncing = true;
    const uidUser = currentUser.id;
    try {
      const [profRes, catRes, expRes, depRes, catalogRes, subsRes, accRes, budRes] = await Promise.all([
        sb.from('profiles').select('*').eq('id', uidUser).maybeSingle(),
        sb.from('categories').select('*').eq('user_id', uidUser).order('sort_order', { ascending: true }),
        sb.from('expenses').select('*').eq('user_id', uidUser).order('spent_on', { ascending: false }),
        sb.from('savings_deposits').select('*').eq('user_id', uidUser).order('deposited_on', { ascending: false }),
        sb.from('subscription_catalog').select('*').order('sort_order', { ascending: true }),
        sb.from('subscriptions').select('*').eq('user_id', uidUser).order('next_charge_on', { ascending: true }),
        sb.from('accounts').select('*').eq('user_id', uidUser).eq('archived', false).order('sort_order', { ascending: true }),
        sb.from('budgets_monthly').select('category_id, month, budget_crc').eq('user_id', uidUser)
      ]);

      // Una respuesta fallida no debe convertirse en listas vacías ni sobrescribir
      // el estado local con una sincronización incompleta.
      const failedQuery = [profRes, catRes, expRes, depRes, catalogRes, subsRes, accRes, budRes]
        .find((result) => result && result.error);
      if (failedQuery) throw failedQuery.error;
      if (!currentUser || currentUser.id !== uidUser) return;

      if (profRes.data) {
        const p = profRes.data;
        state.profile.userName = cleanText(p.display_name, 30);
        if (p.salary_crc != null) state.profile.salaryCRC = clamp(Math.max(0, num(p.salary_crc, state.profile.salaryCRC)), 0, MAX_AMOUNT);
        state.profile.payFrequency = PAY_FREQUENCIES.includes(p.pay_frequency) ? p.pay_frequency : 'monthly';
        if (p.primary_bank_id && bankById(p.primary_bank_id)) state.profile.primaryBankId = p.primary_bank_id;
        state.theme = p.theme === 'light' ? 'light' : 'dark';
        applyTheme(state.theme);
        const mr = num(p.manual_rate);
        state.exchangeRate.manualOverride = (mr >= 100 && mr <= 2000) ? mr : null;
        state.savings.goalType = GOAL_TYPES.includes(p.savings_goal_type) ? p.savings_goal_type : 'fixed';
        if (p.savings_goal_value != null) {
          const maxG = state.savings.goalType === 'percent' ? 100 : MAX_AMOUNT;
          state.savings.goalValue = clamp(Math.max(0, num(p.savings_goal_value, state.savings.goalValue)), 0, maxG);
        }
        state.onboarded = !!p.onboarded;
        state.profile.notifySubscriptions = p.notify_subscriptions !== false;
        state.profile.notifyBudget = p.notify_budget !== false;
        state.profile.privacyMode = p.privacy_mode === true;
        applyPrivacy();
      }

      if (Array.isArray(accRes.data)) {
        state.accounts = accRes.data.map((a) => cleanAccount({
          id: a.id, name: a.name, kind: a.kind, bankId: a.bank_id, initialBalance: a.initial_balance
        })).filter(Boolean);
      }
      if (Array.isArray(budRes.data)) {
        const b = Object.create(null);
        budRes.data.forEach((r) => {
          const m = String(r.month || '').slice(0, 7);
          const cid = String(r.category_id || '');
          if (!isSafeKey(m) || !isValidMonth(m) || !isSafeKey(cid) || !cid) return;
          if (!b[m]) b[m] = Object.create(null);
          b[m][cid] = clamp(Math.max(0, Math.round(num(r.budget_crc))), 0, MAX_AMOUNT);
        });
        state.budgets = b;
      }

      if (Array.isArray(catRes.data)) {
        state.categories = catRes.data.map((c) => ({
          id: String(c.id),
          name: cleanText(c.name, 40),
          icon: cleanIcon(c.icon),
          budgetCRC: clamp(Math.max(0, Math.round(num(c.budget_crc))), 0, MAX_AMOUNT)
        }));
      }

      const validCatIds = new Set(state.categories.map((c) => c.id));
      const validAccIds = new Set(state.accounts.map((a) => a.id));

      if (Array.isArray(expRes.data)) {
        state.expenses = expRes.data.map((x) => {
          const cid = x.category_id ? String(x.category_id) : '';
          const aid = x.account_id ? String(x.account_id) : '';
          return {
            id: String(x.id),
            categoryId: validCatIds.has(cid) ? cid : '',
            amountOriginal: clamp(Math.max(0, num(x.amount_original, num(x.amount_crc))), 0, MAX_AMOUNT),
            currencyOriginal: CURRENCIES.includes(x.currency_original) ? x.currency_original : 'CRC',
            exchangeRateUsed: num(x.exchange_rate_used) > 100 ? num(x.exchange_rate_used) : FALLBACK_RATE,
            amountCRC: clamp(Math.max(0, Math.round(num(x.amount_crc))), 0, MAX_AMOUNT),
            description: cleanText(x.description, 80),
            bankId: bankById(x.bank_id) ? x.bank_id : state.profile.primaryBankId,
            accountId: validAccIds.has(aid) ? aid : '',
            date: isValidDate(x.spent_on) ? x.spent_on : todayStr(),
            createdAt: x.created_at ? Date.parse(x.created_at) : Date.now()
          };
        });
      }

      if (Array.isArray(depRes.data)) {
        state.savings.deposits = depRes.data.map((d) => {
          const aid = d.account_id ? String(d.account_id) : '';
          return {
            id: String(d.id),
            amountCRC: clamp(Math.max(0, Math.round(num(d.amount_crc))), 0, MAX_AMOUNT),
            date: isValidDate(d.deposited_on) ? d.deposited_on : todayStr(),
            note: cleanText(d.note, 80),
            bankId: bankById(d.bank_id) ? d.bank_id : state.profile.primaryBankId,
            accountId: validAccIds.has(aid) ? aid : ''
          };
        });
      }

      if (Array.isArray(catalogRes.data)) subscriptionCatalog = catalogRes.data;
      if (Array.isArray(subsRes.data)) userSubscriptions = subsRes.data;

      saveState();
      populateBankSelects();
      renderAll();
    } catch (e) {
      toast('No se pudo sincronizar con la nube. Usando datos locales.', { type: 'warn' });
    } finally {
      isSyncing = false;
    }
  }

  /* ------------------------------------------------------------------------
     Navegación y modales
     ------------------------------------------------------------------------ */
  function switchView(view) {
    if (!['dashboard', 'savings', 'currency', 'subscriptions'].includes(view)) return;
    activeView = view;
    ['dashboard', 'savings', 'currency', 'subscriptions'].forEach((v) => {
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
    subDeleteArmed = false;
    accountDeleteArmed = false;
    disarmDeleteAccount();
    resetReset();
    if (lastFocus && typeof lastFocus.focus === 'function') { try { lastFocus.focus({ preventScroll: true }); } catch (e) { /* noop */ } }
  }
  function showError(id, msg) {
    const el = $(id);
    if (!el) return;
    el.textContent = String(msg || '');
    el.hidden = !msg;
  }
  function defaultDateForMonth() {
    const m = state.profile.selectedMonth;
    return m === currentMonthStr() ? todayStr() : `${m}-01`;
  }

  /* ----- Gasto (#25 validar propiedad de referencias, #82 no anunciar éxito falso) ----- */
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

  async function saveExpense(ev) {
    ev.preventDefault();
    const { amount, crc } = currentExpenseCRC();
    const date = $('expense-date').value;
    if (!Number.isFinite(amount)) return showError('expense-error', 'Ingresa un monto mayor a cero.');
    if (amount > MAX_AMOUNT) return showError('expense-error', 'Ese monto es demasiado grande.');
    if (!state.categories.some((c) => c.id === expenseDraft.categoryId)) return showError('expense-error', 'Elige una categoría válida.');
    if (!isValidDate(date)) return showError('expense-error', 'Elige una fecha válida.');
    const { bankId, accountId } = readPayment('expense-bank');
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
      accountId,
      date,
      createdAt: Date.now()
    };

    if (sb && currentUser) {
      const validCatId = ownCategoryIdOrNull(expense.categoryId);
      const validAccId = ownAccountIdOrNull(expense.accountId);
      if (expense.accountId && !validAccId) {
        return showError('expense-error', 'La cuenta seleccionada no es válida.');
      }
      try {
        const { data, error } = await sb.from('expenses').insert({
          category_id: validCatId,
          amount_original: expense.amountOriginal,
          currency_original: expense.currencyOriginal,
          exchange_rate_used: expense.exchangeRateUsed,
          amount_crc: expense.amountCRC,
          description: expense.description,
          bank_id: expense.bankId,
          account_id: validAccId,
          spent_on: expense.date
        }).select('id, created_at').single();
        if (error || !data) {
          return showError('expense-error', safeDbError(error, 'No se pudo guardar el gasto en la nube.'));
        }
        expense.id = String(data.id);
        expense.createdAt = data.created_at ? Date.parse(data.created_at) : expense.createdAt;
      } catch (err) {
        return showError('expense-error', safeDbError(err, 'No se pudo guardar el gasto en la nube.'));
      }
    }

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

  async function deleteExpense(id) {
    const idx = state.expenses.findIndex((e) => e.id === id);
    if (idx < 0) return;
    const removed = state.expenses[idx];

    if (sb && currentUser && isUUID(id)) {
      try {
        const { error } = await sb.from('expenses').delete().eq('id', id).eq('user_id', currentUser.id);
        if (error) {
          toast(safeDbError(error, 'No se pudo eliminar el gasto en la nube.'), { type: 'danger' });
          return;
        }
      } catch (err) {
        toast(safeDbError(err, 'No se pudo eliminar el gasto en la nube.'), { type: 'danger' });
        return;
      }
    }

    state.expenses.splice(idx, 1);
    saveState();
    renderAll();

    toast('Gasto eliminado.', {
      action: {
        label: 'Deshacer',
        fn: async () => {
          const restored = { ...removed };
          if (sb && currentUser) {
            try {
              const { data, error } = await sb.from('expenses').insert({
                category_id: ownCategoryIdOrNull(restored.categoryId),
                amount_original: restored.amountOriginal,
                currency_original: restored.currencyOriginal,
                exchange_rate_used: restored.exchangeRateUsed,
                amount_crc: restored.amountCRC,
                description: restored.description,
                bank_id: restored.bankId,
                account_id: ownAccountIdOrNull(restored.accountId),
                spent_on: restored.date
              }).select('id').single();
              if (error || !data) {
                toast(safeDbError(error, 'No se pudo restaurar el gasto en la nube.'), { type: 'danger' });
                return;
              }
              restored.id = String(data.id);
            } catch (err) {
              toast(safeDbError(err, 'No se pudo restaurar el gasto en la nube.'), { type: 'danger' });
              return;
            }
          }
          state.expenses.splice(Math.min(idx, state.expenses.length), 0, restored);
          saveState();
          renderAll();
        }
      }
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
    $('cat-budget').value = cat ? String(budgetFor(cat.id, state.profile.selectedMonth)) : '';
    setText('cat-budget-hint', cat
      ? `Este monto aplica desde ${monthLabel(state.profile.selectedMonth)} en adelante. Los meses anteriores no cambian.`
      : 'Podrás ajustarlo mes a mes.');
    const del = $('btn-delete-category');
    if (del) { del.hidden = !cat; del.textContent = 'Eliminar categoría'; }
    showError('category-error', '');
    openModal('modal-category');
  }

  async function saveCategory(ev) {
    ev.preventDefault();
    const name = cleanText($('cat-name').value, 40);
    const budgetRaw = $('cat-budget').value.trim();
    const budget = budgetRaw === '' ? 0 : parseAmount(budgetRaw);
    if (!name) return showError('category-error', 'Escribe un nombre para la categoría.');
    if (!Number.isFinite(budget) || budget < 0 || budget > MAX_AMOUNT) return showError('category-error', 'El presupuesto debe ser un monto válido.');
    const icon = cleanIcon($('cat-icon').value);
    const dup = state.categories.some((c) => c.id !== editingCategoryId && c.name.toLowerCase() === name.toLowerCase());
    if (dup) return showError('category-error', 'Ya existe una categoría con ese nombre.');

    if (editingCategoryId) {
      const c = state.categories.find((x) => x.id === editingCategoryId);
      if (!c) return showError('category-error', 'La categoría no existe.');
      const month = state.profile.selectedMonth;
      const newBudget = Math.round(budget);
      const budgetChanged = newBudget !== budgetFor(c.id, month);

      if (sb && currentUser && isUUID(c.id)) {
        try {
          const { error: catErr } = await sb.from('categories')
            .update({ name, icon })
            .eq('id', c.id)
            .eq('user_id', currentUser.id);
          if (catErr) return showError('category-error', safeDbError(catErr, 'No se pudo actualizar la categoría.'));
          if (budgetChanged) {
            const { error: budErr } = await sb.from('budgets_monthly').upsert({
              user_id: currentUser.id,
              category_id: c.id,
              month: `${month}-01`,
              budget_crc: newBudget
            }, { onConflict: 'category_id,month' });
            if (budErr) return showError('category-error', safeDbError(budErr, 'No se pudo actualizar el presupuesto del mes.'));
          }
        } catch (err) {
          return showError('category-error', safeDbError(err, 'No se pudo guardar la categoría en la nube.'));
        }
      }

      c.name = name;
      c.icon = icon;
      if (budgetChanged) {
        if (!state.budgets[month]) state.budgets[month] = Object.create(null);
        state.budgets[month][c.id] = newBudget;
      }
    } else {
      const newCat = { id: uid('cat'), name, icon, budgetCRC: Math.round(budget) };
      if (sb && currentUser) {
        try {
          const { data, error } = await sb.from('categories').insert({
            name: newCat.name,
            icon: newCat.icon,
            budget_crc: newCat.budgetCRC,
            sort_order: state.categories.length + 1
          }).select('id').single();
          if (error || !data) return showError('category-error', safeDbError(error, 'No se pudo crear la categoría en la nube.'));
          newCat.id = String(data.id);
        } catch (err) {
          return showError('category-error', safeDbError(err, 'No se pudo crear la categoría en la nube.'));
        }
      }
      state.categories.push(newCat);
    }
    saveState();
    closeModal();
    renderAll();
    toast('Categoría guardada.', { type: 'success' });
  }

  async function deleteCategory() {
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
    const removed = state.categories[removedIdx];

    if (sb && currentUser && isUUID(removed.id)) {
      try {
        const { error } = await sb.from('categories').delete().eq('id', removed.id).eq('user_id', currentUser.id);
        if (error) {
          categoryDeleteArmed = false;
          if (btn) btn.textContent = 'Eliminar categoría';
          return showError('category-error', safeDbError(error, 'No se pudo eliminar la categoría en la nube.'));
        }
      } catch (err) {
        categoryDeleteArmed = false;
        if (btn) btn.textContent = 'Eliminar categoría';
        return showError('category-error', safeDbError(err, 'No se pudo eliminar la categoría en la nube.'));
      }
    }

    state.categories.splice(removedIdx, 1);
    Object.keys(state.budgets).forEach((m) => { if (state.budgets[m]) delete state.budgets[m][removed.id]; });
    saveState();
    closeModal();
    renderAll();

    toast('Categoría eliminada.', {
      action: {
        label: 'Deshacer',
        fn: async () => {
          const restored = { ...removed };
          if (sb && currentUser) {
            try {
              const { data, error } = await sb.from('categories').insert({
                name: restored.name,
                icon: restored.icon,
                budget_crc: restored.budgetCRC,
                sort_order: removedIdx + 1
              }).select('id').single();
              if (error || !data) {
                toast(safeDbError(error, 'No se pudo restaurar la categoría en la nube.'), { type: 'danger' });
                return;
              }
              restored.id = String(data.id);
            } catch (err) {
              toast(safeDbError(err, 'No se pudo restaurar la categoría en la nube.'), { type: 'danger' });
              return;
            }
          }
          state.categories.splice(Math.min(removedIdx, state.categories.length), 0, restored);
          saveState();
          renderAll();
        }
      }
    });
  }

  /* ----- Ahorro ----- */
  async function saveGoal(ev) {
    ev.preventDefault();
    const type = GOAL_TYPES.includes($('goal-type').value) ? $('goal-type').value : 'fixed';
    const v = parseAmount($('goal-value').value);
    if (!Number.isFinite(v) || v < 0) return toast('Ingresa una meta válida.', { type: 'danger' });
    if (type === 'percent' && v > 100) return toast('El porcentaje no puede superar 100.', { type: 'danger' });
    if (v > MAX_AMOUNT) return toast('Ese monto es demasiado grande.', { type: 'danger' });

    const ok = await syncProfileToSupabase({ savings_goal_type: type, savings_goal_value: v });
    if (sb && currentUser && !ok) {
      return toast('No se pudo guardar la meta en la nube. Intenta de nuevo.', { type: 'danger' });
    }
    state.savings.goalType = type;
    state.savings.goalValue = v;
    saveState();
    renderAll();
    toast('Meta de ahorro guardada.', { type: 'success' });
  }

  async function saveDeposit(ev) {
    ev.preventDefault();
    const amount = parseAmount($('deposit-amount').value);
    const date = $('deposit-date').value;
    if (!Number.isFinite(amount) || amount <= 0) return showError('deposit-error', 'Ingresa un monto mayor a cero.');
    if (amount > MAX_AMOUNT) return showError('deposit-error', 'Ese monto es demasiado grande.');
    if (!isValidDate(date)) return showError('deposit-error', 'Elige una fecha válida.');
    const dep = {
      id: uid('dep'),
      amountCRC: Math.round(amount),
      date,
      note: cleanText($('deposit-note').value, 80),
      ...readPayment('deposit-bank')
    };

    if (sb && currentUser) {
      const validAccId = ownAccountIdOrNull(dep.accountId);
      if (dep.accountId && !validAccId) return showError('deposit-error', 'La cuenta seleccionada no es válida.');
      try {
        const { data, error } = await sb.from('savings_deposits').insert({
          amount_crc: dep.amountCRC,
          deposited_on: dep.date,
          note: dep.note,
          bank_id: dep.bankId,
          account_id: validAccId
        }).select('id').single();
        if (error || !data) return showError('deposit-error', safeDbError(error, 'No se pudo registrar el aporte en la nube.'));
        dep.id = String(data.id);
      } catch (err) {
        return showError('deposit-error', safeDbError(err, 'No se pudo registrar el aporte en la nube.'));
      }
    }

    state.savings.deposits.push(dep);
    if (monthOf(date) !== state.profile.selectedMonth) state.profile.selectedMonth = monthOf(date);
    saveState();
    showError('deposit-error', '');
    $('deposit-amount').value = '';
    $('deposit-note').value = '';
    renderAll();
    toast('Aporte registrado.', { type: 'success' });
  }

  async function deleteDeposit(id) {
    const idx = state.savings.deposits.findIndex((d) => d.id === id);
    if (idx < 0) return;
    const removed = state.savings.deposits[idx];

    if (sb && currentUser && isUUID(id)) {
      try {
        const { error } = await sb.from('savings_deposits').delete().eq('id', id).eq('user_id', currentUser.id);
        if (error) {
          toast(safeDbError(error, 'No se pudo eliminar el aporte en la nube.'), { type: 'danger' });
          return;
        }
      } catch (err) {
        toast(safeDbError(err, 'No se pudo eliminar el aporte en la nube.'), { type: 'danger' });
        return;
      }
    }

    state.savings.deposits.splice(idx, 1);
    saveState();
    renderAll();

    toast('Aporte eliminado.', {
      action: {
        label: 'Deshacer',
        fn: async () => {
          const restored = { ...removed };
          if (sb && currentUser) {
            try {
              const { data, error } = await sb.from('savings_deposits').insert({
                amount_crc: restored.amountCRC,
                deposited_on: restored.date,
                note: restored.note,
                bank_id: restored.bankId,
                account_id: ownAccountIdOrNull(restored.accountId)
              }).select('id').single();
              if (error || !data) {
                toast(safeDbError(error, 'No se pudo restaurar el aporte en la nube.'), { type: 'danger' });
                return;
              }
              restored.id = String(data.id);
            } catch (err) {
              toast(safeDbError(err, 'No se pudo restaurar el aporte en la nube.'), { type: 'danger' });
              return;
            }
          }
          state.savings.deposits.splice(Math.min(idx, state.savings.deposits.length), 0, restored);
          saveState();
          renderAll();
        }
      }
    });
  }

  /* ----- Tasa manual ----- */
  async function saveManualRate(ev) {
    ev.preventDefault();
    const v = parseAmount($('manual-rate').value);
    if (!Number.isFinite(v) || v < 100 || v > 2000) return toast('Ingresa una tasa entre ₡100 y ₡2.000 por dólar.', { type: 'danger' });
    const rounded = Math.round(v * 100) / 100;
    const ok = await syncProfileToSupabase({ manual_rate: rounded });
    if (sb && currentUser && !ok) return toast('No se pudo guardar tu tasa en la nube.', { type: 'danger' });
    state.exchangeRate.manualOverride = rounded;
    saveState();
    renderAll();
    toast('Usando tu tasa manual.', { type: 'success' });
  }

  async function clearManualRate() {
    const ok = await syncProfileToSupabase({ manual_rate: null });
    if (sb && currentUser && !ok) return toast('No se pudo actualizar la tasa en la nube.', { type: 'danger' });
    state.exchangeRate.manualOverride = null;
    saveState();
    renderAll();
    toast('Tasa automática activada.', { type: 'success' });
    fetchDailyExchangeRate(false);
  }

  /* ----- Ajustes ----- */
  function applyPrivacy() {
    document.body.classList.toggle('privacy', !!state.profile.privacyMode);
  }

  function openSettings() {
    $('set-name').value = state.profile.userName;
    $('set-salary').value = String(state.profile.salaryCRC);
    $('set-frequency').value = state.profile.payFrequency;
    $('set-bank').value = state.profile.primaryBankId;
    if ($('toggle-notify-subs')) $('toggle-notify-subs').checked = state.profile.notifySubscriptions !== false;
    if ($('toggle-notify-budget')) $('toggle-notify-budget').checked = state.profile.notifyBudget !== false;
    if ($('toggle-privacy')) $('toggle-privacy').checked = state.profile.privacyMode === true;
    renderAccountList();
    showError('settings-error', '');
    resetReset();
    updateAccountUI();
    openModal('modal-settings');
  }

  async function saveSettings(ev) {
    ev.preventDefault();
    const salary = parseAmount($('set-salary').value);
    if (!Number.isFinite(salary) || salary < 0 || salary > MAX_AMOUNT) return showError('settings-error', 'Ingresa un salario válido.');
    const userName = cleanText($('set-name').value, 30);
    const salaryCRC = Math.round(salary);
    const payFrequency = PAY_FREQUENCIES.includes($('set-frequency').value) ? $('set-frequency').value : 'monthly';
    const primaryBankId = bankById($('set-bank').value) ? $('set-bank').value : state.profile.primaryBankId;
    const privacyMode = $('toggle-privacy') ? !!$('toggle-privacy').checked : state.profile.privacyMode;

    const ok = await syncProfileToSupabase({
      privacy_mode: privacyMode,
      display_name: userName,
      salary_crc: salaryCRC,
      pay_frequency: payFrequency,
      primary_bank_id: primaryBankId,
      onboarded: true
    });
    if (sb && currentUser && !ok) {
      return showError('settings-error', 'No se pudieron guardar los ajustes en la nube. Intenta de nuevo.');
    }

    state.profile.userName = userName;
    state.profile.salaryCRC = salaryCRC;
    state.profile.payFrequency = payFrequency;
    state.profile.primaryBankId = primaryBankId;
    state.profile.privacyMode = privacyMode;
    state.onboarded = true;
    applyPrivacy();
    saveState();
    showError('settings-error', '');
    closeModal();
    renderAll();
    toast('Ajustes guardados.', { type: 'success' });
  }

  /* ----- Cuentas ----- */
  let editingAccountId = null;
  let accountDeleteArmed = false;

  function accountBalance(a) {
    const out = sumBy(state.expenses.filter((e) => e.accountId === a.id), 'amountCRC');
    const inn = sumBy(state.savings.deposits.filter((d) => d.accountId === a.id), 'amountCRC');
    return a.initialBalance - out + inn;
  }

  function renderAccountList() {
    const ul = $('account-list');
    if (!ul) return;
    if (!state.accounts.length) {
      ul.innerHTML = '<li class="empty">Aún no tienes cuentas. Crea una para saber con qué pagas cada gasto.</li>';
      return;
    }
    ul.innerHTML = state.accounts.map((a) => {
      const bank = bankById(a.bankId);
      const sub = [ACCOUNT_KIND_LABEL[a.kind], bank ? bank.short : ''].filter(Boolean).join(' · ');
      const bal = accountBalance(a);
      return `<li class="row" role="button" tabindex="0" data-action="edit-account" data-id="${esc(a.id)}">
        <div class="row-main"><div class="row-title">${esc(a.name)}</div><div class="row-sub">${esc(sub)}</div></div>
        <div class="row-end"><div class="row-amount ${bal < 0 ? '' : 'positive'}">${esc(formatCRC(bal))}</div><div class="row-sub">saldo estimado</div></div>
      </li>`;
    }).join('');
  }

  function openAccountModal(id) {
    const a = id ? accountById(id) : null;
    editingAccountId = a ? a.id : null;
    accountDeleteArmed = false;
    setText('account-title', a ? 'Editar cuenta' : 'Nueva cuenta');
    $('acc-name').value = a ? a.name : '';
    $('acc-kind').value = a ? a.kind : 'bank';
    $('acc-bank').value = a && a.bankId ? a.bankId : '';
    $('acc-balance').value = a ? String(a.initialBalance) : '';
    const del = $('btn-delete-account-item');
    if (del) { del.hidden = !a; del.textContent = 'Eliminar cuenta'; }
    showError('account-error', '');
    openModal('modal-account');
  }

  async function saveAccount(ev) {
    ev.preventDefault();
    const name = cleanText($('acc-name').value, 40);
    const balRaw = $('acc-balance').value.trim();
    const balance = balRaw === '' ? 0 : parseAmount(balRaw);
    if (!name) return showError('account-error', 'Escribe un nombre para la cuenta.');
    if (!Number.isFinite(balance) || Math.abs(balance) > MAX_AMOUNT) return showError('account-error', 'El saldo inicial debe ser un monto válido.');
    if (state.accounts.some((a) => a.id !== editingAccountId && a.name.toLowerCase() === name.toLowerCase())) {
      return showError('account-error', 'Ya tienes una cuenta con ese nombre.');
    }
    const kind = ACCOUNT_KINDS.includes($('acc-kind').value) ? $('acc-kind').value : 'bank';
    const bankId = bankById($('acc-bank').value) ? $('acc-bank').value : '';
    const fields = { name, kind, bank_id: bankId || null, initial_balance: Math.round(balance) };

    if (editingAccountId) {
      const a = accountById(editingAccountId);
      if (!a) return showError('account-error', 'La cuenta no existe.');
      if (sb && currentUser && isUUID(a.id)) {
        try {
          const { error } = await sb.from('accounts').update(fields).eq('id', a.id).eq('user_id', currentUser.id);
          if (error) return showError('account-error', safeDbError(error, 'No se pudo actualizar la cuenta en la nube.'));
        } catch (err) {
          return showError('account-error', safeDbError(err, 'No se pudo actualizar la cuenta en la nube.'));
        }
      }
      a.name = name; a.kind = kind; a.bankId = bankId; a.initialBalance = Math.round(balance);
    } else {
      const acc = { id: uid('acc'), name, kind, bankId, initialBalance: Math.round(balance) };
      if (sb && currentUser) {
        try {
          const { data, error } = await sb.from('accounts')
            .insert({ ...fields, sort_order: state.accounts.length + 1 })
            .select('id')
            .single();
          if (error || !data) return showError('account-error', safeDbError(error, 'No se pudo crear la cuenta en la nube.'));
          acc.id = String(data.id);
        } catch (err) {
          return showError('account-error', safeDbError(err, 'No se pudo crear la cuenta en la nube.'));
        }
      }
      state.accounts.push(acc);
    }
    saveState();
    populateBankSelects();
    renderAccountList();
    closeModal();
    openModal('modal-settings');
    renderAll();
    toast('Cuenta guardada.', { type: 'success' });
  }

  async function deleteAccountItem() {
    const btn = $('btn-delete-account-item');
    if (!editingAccountId) return;
    if (!accountDeleteArmed) {
      accountDeleteArmed = true;
      if (btn) btn.textContent = 'Toca de nuevo: los movimientos conservarán su banco';
      return;
    }
    const id = editingAccountId;
    if (sb && currentUser && isUUID(id)) {
      try {
        const { error } = await sb.from('accounts').delete().eq('id', id).eq('user_id', currentUser.id);
        if (error) {
          accountDeleteArmed = false;
          if (btn) btn.textContent = 'Eliminar cuenta';
          return showError('account-error', safeDbError(error, 'No se pudo eliminar la cuenta en la nube.'));
        }
      } catch (err) {
        accountDeleteArmed = false;
        if (btn) btn.textContent = 'Eliminar cuenta';
        return showError('account-error', safeDbError(err, 'No se pudo eliminar la cuenta en la nube.'));
      }
    }
    state.accounts = state.accounts.filter((a) => a.id !== id);
    state.expenses.forEach((e) => { if (e.accountId === id) e.accountId = ''; });
    state.savings.deposits.forEach((d) => { if (d.accountId === id) d.accountId = ''; });
    saveState();
    populateBankSelects();
    renderAccountList();
    closeModal();
    openModal('modal-settings');
    renderAll();
    toast('Cuenta eliminada.', { type: 'success' });
  }

  /* ----- Reinicio local con doble confirmación ----- */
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
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(`${STORAGE_KEY}_corrupt`);
      localStorage.removeItem(`${STORAGE_KEY}_before_import`);
    } catch (e) { /* noop */ }
    saveState();
    applyPrivacy();
    populateBankSelects();
    closeModal();
    switchView('dashboard');
    toast('Datos locales reiniciados.', { type: 'success' });
  }

  /* ------------------------------------------------------------------------
     Exportar / importar (#39 CSV seguro, #40 validar tipo/tamaño, #42 sanitizar)
     ------------------------------------------------------------------------ */
  function downloadFile(filename, mime, content) {
    try {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener noreferrer';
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
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  function exportCSV() {
    const header = ['Tipo', 'Fecha', 'Categoría', 'Descripción', 'Banco', 'Moneda original', 'Monto original', 'Tasa usada', 'Monto CRC'];
    const rows = [header];
    const sorted = [...state.expenses].sort((a, b) => (a.date < b.date ? -1 : 1));
    sorted.forEach((e) => {
      const cat = state.categories.find((c) => c.id === e.categoryId);
      const bank = bankById(e.bankId);
      rows.push(['Gasto', e.date, cat ? cat.name : 'Sin categoría', e.description, accountById(e.accountId) ? accountById(e.accountId).name : (bank ? bank.name : ''), e.currencyOriginal, e.amountOriginal, e.currencyOriginal === 'USD' ? e.exchangeRateUsed : '', e.amountCRC]);
    });
    [...state.savings.deposits].sort((a, b) => (a.date < b.date ? -1 : 1)).forEach((d) => {
      const bank = bankById(d.bankId);
      rows.push(['Ahorro', d.date, 'Ahorro', d.note, accountById(d.accountId) ? accountById(d.accountId).name : (bank ? bank.name : ''), 'CRC', d.amountCRC, '', d.amountCRC]);
    });
    const csv = `\uFEFF${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}`;
    if (downloadFile(`colon-${todayStr()}.csv`, 'text/csv;charset=utf-8', csv)) toast('CSV exportado.', { type: 'success' });
  }
  function exportJSON() {
    if (downloadFile(`colon-respaldo-${todayStr()}.json`, 'application/json', JSON.stringify(state, null, 2))) toast('Respaldo exportado.', { type: 'success' });
  }
  function importJSON(file) {
    if (!file) return;
    // #40 Validar extensión, tipo MIME y tamaño antes de leer
    const extOk = /\.json$/i.test(file.name || '');
    const mimeOk = !file.type || file.type === 'application/json' || file.type === 'text/plain';
    if (!extOk || !mimeOk) return toast('Solo se permiten archivos .json válidos.', { type: 'danger' });
    if (file.size === 0 || file.size > MAX_IMPORT_BYTES) return toast('El archivo está vacío o supera el tamaño permitido (5 MB).', { type: 'danger' });

    const reader = new FileReader();
    reader.onerror = () => toast('No se pudo leer el archivo.', { type: 'danger' });
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.expenses) || !Array.isArray(parsed.categories)) {
          throw new Error('formato');
        }
        state = sanitizeState(parsed);
        applyTheme(state.theme);
        applyPrivacy();
        populateBankSelects();
        saveState();
        closeModal();
        switchView('dashboard');
        toast('Datos importados correctamente.', { type: 'success' });
      } catch (e) {
        toast('Ese archivo no parece un respaldo válido de Colón.', { type: 'danger' });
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
  async function toggleTheme() {
    const next = state.theme === 'light' ? 'dark' : 'light';
    state.theme = next;
    applyTheme(next);
    saveState();
    const ok = await syncProfileToSupabase({ theme: next });
    if (sb && currentUser && !ok) toast('Tema guardado solo en este dispositivo.', { type: 'warn' });
  }

  function accountById(id) { return state.accounts.find((a) => a.id === id) || null; }

  function paymentLabel(item) {
    const acc = item.accountId ? accountById(item.accountId) : null;
    if (acc) return acc.name;
    const bank = bankById(item.bankId);
    return bank ? bank.short : '';
  }

  function readPayment(selectId) {
    const v = $(selectId) ? $(selectId).value : '';
    if (v.startsWith('acc:')) {
      const acc = accountById(v.slice(4));
      if (acc) return { accountId: acc.id, bankId: acc.bankId || state.profile.primaryBankId };
    }
    return { accountId: '', bankId: bankById(v) ? v : state.profile.primaryBankId };
  }

  function populateBankSelects() {
    const bankHtml = CR_BANKS.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('');
    const accHtml = state.accounts.length
      ? `<optgroup label="Mis cuentas">${state.accounts.map((a) => `<option value="acc:${esc(a.id)}">${esc(a.name)}</option>`).join('')}</optgroup><optgroup label="Bancos">${bankHtml}</optgroup>`
      : bankHtml;
    const accBank = $('acc-bank');
    if (accBank) accBank.innerHTML = `<option value="">Ninguno</option>${bankHtml}`;
    ['set-bank', 'sub-bank'].forEach((id) => {
      const el = $(id);
      if (el) { el.innerHTML = bankHtml; el.value = state.profile.primaryBankId; }
    });
    ['expense-bank', 'deposit-bank'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      const prev = el.value;
      el.innerHTML = accHtml;
      el.value = Array.from(el.options).some((o) => o.value === prev) ? prev : state.profile.primaryBankId;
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
      case 'open-sub': openSubModal(null, null); break;
      case 'edit-sub': {
        const s = userSubscriptions.find((x) => x.id === el.dataset.id);
        if (s) openSubModal(s, null);
        break;
      }
      case 'pick-catalog': {
        const c = subscriptionCatalog.find((x) => x.slug === el.dataset.slug);
        if (c) openSubModal(null, c);
        break;
      }
      case 'delete-sub': deleteSub(); break;
      case 'close-modal': closeModal(); break;
      case 'prev-month': state.profile.selectedMonth = shiftMonth(state.profile.selectedMonth, -1); saveState(); renderAll(); break;
      case 'next-month': state.profile.selectedMonth = shiftMonth(state.profile.selectedMonth, 1); saveState(); renderAll(); break;
      case 'toggle-theme': toggleTheme(); break;
      case 'delete-expense': deleteExpense(el.dataset.id); break;
      case 'delete-deposit': deleteDeposit(el.dataset.id); break;
      case 'delete-category': deleteCategory(); break;
      case 'open-account': openAccountModal(null); break;
      case 'edit-account': openAccountModal(el.dataset.id); break;
      case 'delete-account-item': deleteAccountItem(); break;
      case 'refresh-rate': fetchDailyExchangeRate(true); break;
      case 'clear-manual-rate': clearManualRate(); break;
      case 'quick-convert': {
        const v = el.dataset.val;
        if (el.dataset.cur === 'USD') { $('conv-usd').value = v; updateConverterFromUsd(); } else { $('conv-crc').value = v; updateConverterFromCrc(); }
        break;
      }
      case 'set-currency': expenseDraft.currency = el.dataset.cur === 'USD' ? 'USD' : 'CRC'; syncCurrencySegment(); updateExpensePreview(); break;
      case 'pick-category': expenseDraft.categoryId = el.dataset.id; renderExpenseCategories(); updateExpensePreview(); break;
      case 'dismiss-onboarding':
        state.onboarded = true;
        saveState();
        syncProfileToSupabase({ onboarded: true });
        renderDashboard();
        break;
      case 'export-csv': exportCSV(); break;
      case 'export-json': exportJSON(); break;
      case 'import-json': { const f = $('import-file'); if (f) { f.value = ''; f.click(); } break; }
      case 'reset-arm': { const p = $('reset-panel'); if (p) { p.hidden = false; const i = $('reset-input'); if (i) i.focus({ preventScroll: false }); } break; }
      case 'reset-cancel': resetReset(); break;
      case 'reset-confirm': confirmReset(); break;
      case 'logout': handleLogout(); break;
      case 'open-auth': closeModal(); showAuthScreen(true); break;
      case 'delete-account': handleDeleteAccount(); break;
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
    on('form-account', 'submit', saveAccount);
    on('form-settings', 'submit', saveSettings);
    on('form-goal', 'submit', saveGoal);
    on('form-deposit', 'submit', saveDeposit);
    on('form-manual-rate', 'submit', saveManualRate);
    on('form-sub', 'submit', saveSub);
    on('form-auth', 'submit', handleAuthSubmit);

    // #61 Pedir permiso de notificaciones solo tras acción explícita del usuario
    on('toggle-notify-subs', 'change', async (ev) => {
      const enabled = !!ev.target.checked;
      if (enabled) await requestNotificationPermissionFromUser();
      const ok = await syncProfileToSupabase({ notify_subscriptions: enabled });
      if (sb && currentUser && !ok) {
        ev.target.checked = !enabled;
        toast('No se pudo guardar la preferencia en la nube.', { type: 'danger' });
        return;
      }
      state.profile.notifySubscriptions = enabled;
      saveState();
      toast('Preferencia de suscripciones guardada.', { type: 'success' });
    });
    on('toggle-notify-budget', 'change', async (ev) => {
      const enabled = !!ev.target.checked;
      if (enabled) await requestNotificationPermissionFromUser();
      const ok = await syncProfileToSupabase({ notify_budget: enabled });
      if (sb && currentUser && !ok) {
        ev.target.checked = !enabled;
        toast('No se pudo guardar la preferencia en la nube.', { type: 'danger' });
        return;
      }
      state.profile.notifyBudget = enabled;
      saveState();
      toast('Preferencia de presupuesto guardada.', { type: 'success' });
    });

    on('auth-guest-btn', 'click', () => {
      try { localStorage.setItem(GUEST_MODE_KEY, '1'); } catch (e) { /* noop */ }
      showAuthScreen(false);
    });
    document.querySelectorAll('#auth-tabs .seg-btn').forEach((b) => {
      b.addEventListener('click', () => setAuthMode(b.dataset.authMode));
    });

    on('expense-amount', 'input', updateExpensePreview);
    on('expense-date', 'change', updateExpensePreview);
    on('goal-type', 'change', updateGoalLabel);
    on('conv-usd', 'input', updateConverterFromUsd);
    on('conv-crc', 'input', updateConverterFromCrc);
    on('sub-name', 'input', syncSubIconPreview);
    on('sub-icon', 'focus', syncSubIconPreview);
    on('sub-icon', 'blur', syncSubIconPreview);
    on('reset-input', 'input', () => {
      const c = $('btn-reset-confirm');
      if (c) c.disabled = $('reset-input').value.trim().toUpperCase() !== 'BORRAR';
    });
    on('import-file', 'change', (ev) => importJSON(ev.target.files && ev.target.files[0]));

    window.addEventListener('online', () => { lastFetchFailed = false; renderCurrency(); fetchDailyExchangeRate(false); });
    // Fallback CSP-safe (sin inline onerror) si un logo de Simple Icons no carga
    document.addEventListener('error', (ev) => {
      const target = ev.target;
      if (target && target.tagName === 'IMG' && target.classList && target.classList.contains('sub-logo') && target.id !== 'sub-icon-preview') {
        const fbUrl = target.getAttribute('data-fallback-url');
        if (fbUrl) {
          target.removeAttribute('data-fallback-url');
          target.setAttribute('src', fbUrl);
          return;
        }
        const fb = target.getAttribute('data-fallback') || '📦';
        const span = document.createElement('span');
        span.textContent = fb;
        span.setAttribute('aria-hidden', 'true');
        if (target.parentNode) target.parentNode.replaceChild(span, target);
      }
    }, true);
    window.addEventListener('offline', () => renderCurrency());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) fetchDailyExchangeRate(false); });
  }

  // #58, #60 Registrar SW solo en HTTPS (o localhost), alcance controlado y sin caché HTTP para sw.js
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => { /* sin SW funciona igual */ });
    });
  }

  async function init() {
    applyTheme(state.theme);
    applyPrivacy();
    populateBankSelects();
    if ($('deposit-date')) $('deposit-date').value = todayStr();
    if ($('conv-usd')) $('conv-usd').value = '100';
    bindEvents();
    switchView('dashboard');
    registerServiceWorker();
    if (corruptNotice) toast('Los datos guardados estaban dañados. Empezamos de cero.', { type: 'warn', duration: 6000 });
    fetchDailyExchangeRate(false);

    if (sb) {
      try {
        const { data, error } = await sb.auth.getSession();
        if (error) throw error;
        // #20 Limpiar cualquier token residual en la URL tras leer la sesión
        sanitizeUrlTokens();
        if (data && data.session && data.session.user) {
          currentUser = data.session.user;
          updateAccountUI();
          showAuthScreen(false);
          await syncFromSupabase();
        } else {
          updateAccountUI();
          const isGuest = localStorage.getItem(GUEST_MODE_KEY) === '1';
          showAuthScreen(!isGuest);
        }
        sb.auth.onAuthStateChange((event) => {
          if (event === 'SIGNED_OUT' && currentUser) {
            currentUser = null;
            clearLocalUserData();
            updateAccountUI();
            showAuthScreen(true);
          }
        });
      } catch (e) {
        // No presentar una sesión como válida cuando getSession falló.
        currentUser = null;
        sanitizeUrlTokens();
        updateAccountUI();
        const isGuest = localStorage.getItem(GUEST_MODE_KEY) === '1';
        showAuthScreen(!isGuest);
        toast('No se pudo comprobar tu sesión en la nube. Puedes reintentar o continuar en modo local.', { type: 'warn', duration: 6000 });
      }
    } else {
      sanitizeUrlTokens();
      updateAccountUI();
      showAuthScreen(false);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();