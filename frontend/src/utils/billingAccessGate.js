import { fetchSubscription } from '../services/billingService';

const ACTIVE = new Set(['active', 'ativa', 'ativo']);
const ACTIVE_ASAAS = new Set(['active', 'ativo']);

function accessFromConfecSubscription(data) {
  const assinatura = data?.assinatura;
  if (!assinatura || typeof assinatura !== 'object') return null;

  const status = String(assinatura.status || '').trim().toLowerCase();
  const stripeStatus = String(assinatura.stripe_status || '').trim().toLowerCase();
  const asaasStatus = String(assinatura.asaas_status || '').trim().toLowerCase();
  const modelo = String(assinatura.modelo_cobranca || '').trim().toLowerCase();
  const hasStripe = Boolean(assinatura.stripe_subscription_id);
  const hasAsaas = Boolean(assinatura.asaas_subscription_id);

  if (status === 'trial' || status === 'trialing' || stripeStatus === 'trialing') {
    return { allowed: false, reason: 'Trial não libera o e-commerce. Ative o plano Confec.' };
  }

  if (modelo === 'avulso') {
    if (ACTIVE.has(status) && ACTIVE_ASAAS.has(asaasStatus)) {
      return { allowed: true };
    }
    if (
      ACTIVE.has(status)
      && String(assinatura.ciclo_cobranca || '') === 'anual_parcelado'
      && asaasStatus !== 'overdue'
    ) {
      const ate = assinatura.acesso_ate ? new Date(assinatura.acesso_ate) : null;
      if (ate && !Number.isNaN(ate.getTime()) && ate.getTime() >= Date.now()) {
        return { allowed: true };
      }
    }
    return { allowed: false, reason: 'Assinatura Asaas inativa. Regularize o pagamento no Confec.' };
  }

  if (ACTIVE.has(status) && stripeStatus === 'active') {
    return { allowed: true };
  }
  if (ACTIVE.has(status) && hasStripe && stripeStatus && stripeStatus !== 'active') {
    return { allowed: false, reason: 'Assinatura Stripe inativa. Regularize o pagamento no Confec.' };
  }
  if (!hasStripe && !hasAsaas) return { allowed: true };
  if (['cancelado', 'cancelada', 'cancelled', 'canceled', 'expired', 'expirado'].includes(status)) {
    return { allowed: false, reason: 'Assinatura inativa ou cancelada' };
  }
  return { allowed: true };
}

export async function evaluateClienteBillingAccess(clienteId) {
  try {
    const data = await fetchSubscription(clienteId);
    if (typeof data?.allowed === 'boolean') {
      if (data.allowed) return { allowed: true };
      return { allowed: false, reason: data.reason || 'Assinatura inativa ou trial expirado' };
    }
    const fromConfec = accessFromConfecSubscription(data);
    if (fromConfec) return fromConfec;
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}
