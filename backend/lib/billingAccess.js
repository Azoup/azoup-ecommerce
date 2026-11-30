const ACTIVE_PAID_STATUSES = new Set(['active', 'ativa', 'ativo']);

const ACTIVE_LEGACY_STATUSES = new Set([
  'cortesia',
  'legado',
  'legacy',
  'gratuito',
  'free',
  'sem_pagamento',
  'isento',
]);

const BLOCKED_STATUSES = new Set([
  'cancelado',
  'cancelada',
  'cancelled',
  'canceled',
  'expired',
  'expirado',
  'unpaid',
  'inadimplente',
  'trial',
  'trialing',
]);

const ACTIVE_ASAAS_STATUSES = new Set(['active', 'ativo']);

function readStatus(assinatura) {
  const raw = assinatura?.status
    ?? assinatura?.situacao
    ?? assinatura?.status_assinatura
    ?? '';
  return String(raw).trim().toLowerCase();
}

function readStripeStatus(assinatura) {
  return String(assinatura?.stripe_status || '').trim().toLowerCase();
}

function readAsaasStatus(assinatura) {
  return String(assinatura?.asaas_status || '').trim().toLowerCase();
}

function readModeloCobranca(assinatura) {
  return String(assinatura?.modelo_cobranca || '').trim().toLowerCase();
}

function isModeloAvulso(assinatura) {
  return readModeloCobranca(assinatura) === 'avulso';
}

function readPlano(assinatura) {
  return assinatura?.planos_assinatura || assinatura?.plano || null;
}

function readPlanoId(assinatura) {
  const plano = readPlano(assinatura);
  return assinatura?.plano_id
    ?? assinatura?.plano_assinatura_id
    ?? plano?.id
    ?? null;
}

function readPlanoValor(plano) {
  if (!plano) return null;
  const raw = plano.valor ?? plano.preco ?? plano.valor_mensal ?? plano.price;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function isFreeOrLegacyPlan(plano) {
  if (!plano) return false;
  const valor = readPlanoValor(plano);
  if (valor === 0) return true;
  const nome = String(plano.nome ?? plano.descricao ?? plano.titulo ?? '').toLowerCase();
  return nome.includes('legado')
    || nome.includes('legacy')
    || nome.includes('cortesia')
    || nome.includes('gratuito');
}

function hasStripeSubscription(assinatura, cliente) {
  return Boolean(
    assinatura?.stripe_subscription_id
    || assinatura?.stripe_sub_id
    || assinatura?.subscription_id
    || assinatura?.id_assinatura_stripe
    || cliente?.stripe_customer_id,
  );
}

function hasAsaasSubscription(assinatura) {
  return Boolean(assinatura?.asaas_subscription_id);
}

function isAsaasAvulsoActive(assinatura) {
  if (!isModeloAvulso(assinatura)) return false;
  const status = readStatus(assinatura);
  const asaasStatus = readAsaasStatus(assinatura);
  if (!ACTIVE_PAID_STATUSES.has(status)) return false;
  if (ACTIVE_ASAAS_STATUSES.has(asaasStatus)) return true;
  // Carência anual parcelada (mesmo critério do PDV/Confec)
  if (String(assinatura?.ciclo_cobranca || '') === 'anual_parcelado' && asaasStatus !== 'overdue') {
    const ate = assinatura.acesso_ate ? new Date(assinatura.acesso_ate) : null;
    if (ate && !Number.isNaN(ate.getTime()) && ate.getTime() >= Date.now()) return true;
  }
  return false;
}

function isLegacyTenant(assinatura, cliente) {
  if (isModeloAvulso(assinatura)) return false;
  const plano = readPlano(assinatura);
  if (isFreeOrLegacyPlan(plano)) return true;
  if (!hasStripeSubscription(assinatura, cliente) && (readPlanoId(assinatura) != null || plano)) {
    return true;
  }
  return false;
}

/**
 * Acesso ao app e-commerce:
 * - modelo_cobranca=avulso: Asaas ACTIVE (não usa stripe_status)
 * - legado / Stripe: status Ativo + stripe_status active
 * - Trial: bloqueado
 * - Legacy sem Stripe: entra, sem adicionar loja
 */
export function evaluateAssinaturaAccess(assinatura, cliente = null) {
  if (!assinatura) {
    return { allowed: true, reason: 'legacy_no_subscription', canAddStore: false };
  }

  const status = readStatus(assinatura);
  const stripeStatus = readStripeStatus(assinatura);
  const asaasStatus = readAsaasStatus(assinatura);
  const modeloCobranca = readModeloCobranca(assinatura) || 'legado';
  const planoId = readPlanoId(assinatura);
  const legacy = isLegacyTenant(assinatura, cliente);
  const hasStripe = hasStripeSubscription(assinatura, cliente);
  const avulso = isModeloAvulso(assinatura);

  if (status === 'trial' || status === 'trialing' || stripeStatus === 'trialing') {
    return {
      allowed: false,
      reason: 'Trial não libera o e-commerce. Ative o plano Confec.',
      status,
      stripeStatus,
      asaasStatus,
      modeloCobranca,
      planoId,
      canAddStore: false,
    };
  }

  if (avulso) {
    if (isAsaasAvulsoActive(assinatura)) {
      return {
        allowed: true,
        reason: 'active_asaas_avulso',
        status,
        asaasStatus,
        modeloCobranca,
        planoId,
        canAddStore: true,
      };
    }
    return {
      allowed: false,
      reason: 'Assinatura Asaas inativa. Regularize o pagamento no Confec.',
      status,
      asaasStatus,
      modeloCobranca,
      planoId,
      canAddStore: false,
    };
  }

  if (ACTIVE_PAID_STATUSES.has(status) && stripeStatus === 'active') {
    return {
      allowed: true,
      reason: 'active',
      status,
      stripeStatus,
      modeloCobranca,
      planoId,
      canAddStore: true,
    };
  }

  if (ACTIVE_PAID_STATUSES.has(status) && hasStripe && stripeStatus && stripeStatus !== 'active') {
    return {
      allowed: false,
      reason: 'Assinatura Stripe inativa. Regularize o pagamento no Confec.',
      status,
      stripeStatus,
      modeloCobranca,
      planoId,
      canAddStore: false,
    };
  }

  if (legacy || ACTIVE_LEGACY_STATUSES.has(status)) {
    return {
      allowed: true,
      reason: 'legacy_plan',
      status,
      stripeStatus,
      modeloCobranca,
      planoId,
      canAddStore: false,
    };
  }

  if (BLOCKED_STATUSES.has(status)) {
    return {
      allowed: false,
      reason: 'Assinatura inativa ou cancelada',
      status,
      stripeStatus,
      modeloCobranca,
      planoId,
      canAddStore: false,
    };
  }

  if (status === 'inativa' || status === 'inativo' || status === 'inactive') {
    if (!hasStripe && !hasAsaasSubscription(assinatura)) {
      return {
        allowed: true,
        reason: 'legacy_inactive_status_no_stripe',
        status,
        planoId,
        modeloCobranca,
        canAddStore: false,
      };
    }
    return {
      allowed: false,
      reason: 'Assinatura inativa ou cancelada',
      status,
      stripeStatus,
      asaasStatus,
      modeloCobranca,
      planoId,
      canAddStore: false,
    };
  }

  if (!status && (planoId != null || readPlano(assinatura))) {
    return {
      allowed: true,
      reason: 'legacy_no_status',
      planoId,
      modeloCobranca,
      canAddStore: false,
    };
  }

  if (planoId != null || readPlano(assinatura)) {
    return {
      allowed: true,
      reason: 'legacy_unknown_status',
      status,
      planoId,
      modeloCobranca,
      canAddStore: false,
    };
  }

  return {
    allowed: false,
    reason: 'Assinatura inativa ou cancelada',
    status,
    stripeStatus,
    asaasStatus,
    modeloCobranca,
    canAddStore: false,
  };
}
