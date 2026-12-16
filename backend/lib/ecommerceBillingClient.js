/**
 * Cobrança da loja no mesmo processo do Confec, quando o módulo local existe.
 * Sem isso, usa CONFEC_BILLING_URL + CONFEC_BILLING_API_KEY.
 */
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

async function localBilling(method, arg) {
  let service;
  try {
    service = require('../../ecommerceStoreBillingService.js');
  } catch (err) {
    const missing = err?.code === 'MODULE_NOT_FOUND' || /Cannot find module/.test(String(err?.message || ''));
    if (missing) return undefined;
    throw err;
  }
  if (typeof service?.[method] !== 'function') return undefined;
  return service[method](arg);
}
const CONFEC_BILLING_URL = (
  process.env.CONFEC_BILLING_URL
  || process.env.APICONFEC_URL
  || process.env.EXPO_PUBLIC_BACKEND_URL
  || ''
).replace(/\/$/, '');

const CONFEC_BILLING_API_KEY = (
  process.env.CONFEC_BILLING_API_KEY
  || process.env.ECOMMERCE_BILLING_API_KEY
  || ''
).trim();

function confecBillingConfigured() {
  return Boolean(CONFEC_BILLING_URL);
}

function authHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (CONFEC_BILLING_API_KEY) {
    headers.Authorization = `Bearer ${CONFEC_BILLING_API_KEY}`;
  }
  return headers;
}

async function confecFetch(path, options = {}) {
  if (!CONFEC_BILLING_URL) {
    const err = new Error(
      'CONFEC_BILLING_URL não configurada. Defina a URL do apiconfec no backend/.env.',
    );
    err.code = 'confec_billing_url_missing';
    throw err;
  }

  const res = await fetch(`${CONFEC_BILLING_URL}${path}`, {
    ...options,
    headers: {
      ...authHeaders(),
      ...(options.headers || {}),
    },
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text || res.statusText };
  }

  if (!res.ok) {
    const err = new Error(data?.error || `Confec billing HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }

  return data;
}

function billingUrlMissingError() {
  const err = new Error(
    'CONFEC_BILLING_URL não configurada. A loja não pode ficar conectada sem entrar na assinatura.',
  );
  err.code = 'confec_billing_url_missing';
  err.status = 503;
  return err;
}

function unwrapSeat(result) {
  if (!result) return result;
  if (result._status && result._status >= 400) {
    const err = new Error(result.error || 'Erro ao cobrar a loja.');
    err.status = result._status;
    throw err;
  }
  const { _status, ...payload } = result;
  return payload;
}

export async function fetchEcommerceBillingStatus(clienteId) {
  const local = await localBilling('buildEcommerceStoreStatus', clienteId);
  if (local) return local;
  if (!confecBillingConfigured()) {
    return {
      skipped: true,
      reason: 'confec_billing_url_missing',
      ativoConfec: false,
      podeAdicionar: false,
      lojasContratadas: 0,
      unitPriceBrl: 97,
    };
  }
  return confecFetch(`/api/billing/ecommerce-status?clienteId=${encodeURIComponent(clienteId)}`);
}

export async function activateEcommerceStoreBilling(clienteId, payload = {}) {
  const local = await localBilling('applyEcommerceSeat', {
    clienteId,
    action: 'activate',
    ...payload,
  });
  if (local) return unwrapSeat(local);
  if (!confecBillingConfigured()) {
    throw billingUrlMissingError();
  }
  return confecFetch('/api/billing/ecommerce-seat', {
    method: 'POST',
    body: JSON.stringify({
      clienteId,
      action: 'activate',
      ...payload,
    }),
  });
}

export async function deactivateEcommerceStoreBilling(clienteId, payload = {}) {
  const local = await localBilling('applyEcommerceSeat', {
    clienteId,
    action: 'deactivate',
    ...payload,
  });
  if (local) return unwrapSeat(local);
  if (!confecBillingConfigured()) {
    throw billingUrlMissingError();
  }
  return confecFetch('/api/billing/ecommerce-seat', {
    method: 'POST',
    body: JSON.stringify({
      clienteId,
      action: 'deactivate',
      ...payload,
    }),
  });
}

export { confecBillingConfigured };
