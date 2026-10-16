const PRODUCTION_BACKEND_URL = 'https://apiconfec.azoup.com.br';

function isValidHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Base URL da API do e-commerce.
 * Em dev: string vazia (proxy do Vite → localhost:3001).
 * Em produção: VITE_BACKEND_URL (se for URL http/https) ou apiconfec.
 */
export function getBackendBaseUrl() {
  if (import.meta.env.DEV) {
    return '';
  }

  const configured = String(import.meta.env.VITE_BACKEND_URL || '').trim().replace(/\/$/, '');
  if (
    configured
    && isValidHttpUrl(configured)
    && !/localhost|127\.0\.0\.1/i.test(configured)
  ) {
    return configured;
  }

  return PRODUCTION_BACKEND_URL;
}

export function backendConnectionErrorMessage() {
  const base = getBackendBaseUrl() || 'http://localhost:3001';
  return `Não foi possível conectar ao servidor (${base}). Verifique VITE_BACKEND_URL na Vercel e se a API está no ar.`;
}
