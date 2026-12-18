import { requireSupabaseAdmin } from './supabaseAdmin.js';
import { getIntegrationById } from './marketplaceIntegrationRead.js';
import { importMarketplaceOrderFromWebhook } from './marketplaceOrderSync.js';
import { logIntegracaoEvent } from './integracaoEventLog.js';

function orderIdFromPayload(body) {
  const candidate = body?.New?.Id ?? body?.Old?.Id ?? body?.Id;
  const id = String(candidate ?? '').replace(/\D/g, '');
  return id || '';
}

export async function handlePloomesOrderWebhook(body, headers = {}) {
  const validationKey = headers['x-ploomes-validation-key'];
  if (!validationKey) {
    return { status: 401, body: { error: 'Unauthorized' } };
  }

  const action = String(body?.Action || '').trim().toLowerCase();
  if (action.includes('delete')) {
    return { status: 200, body: { skipped: true, reason: 'delete' } };
  }

  const entity = String(body?.Entity || 'Orders').trim().toLowerCase();
  if (entity && !entity.includes('order')) {
    return { status: 200, body: { skipped: true, reason: 'other_entity' } };
  }

  const orderId = orderIdFromPayload(body);
  const accountId = String(body?.AccountId ?? '').trim();
  if (!orderId || !accountId) {
    return { status: 200, body: { skipped: true, reason: 'missing_order' } };
  }

  const supabase = requireSupabaseAdmin();
  const { data, error } = await supabase
    .from('marketplace_integracao')
    .select('id, cliente_id, nome, store_name')
    .eq('marketplace', 'ploomes')
    .eq('status', 'connected')
    .eq('store_id', accountId);
  if (error) throw error;
  if (!data?.length) {
    return { status: 200, body: { skipped: true, reason: 'integration_not_found' } };
  }

  const results = [];
  for (const row of data) {
    const integration = await getIntegrationById(row.cliente_id, row.id);
    if (!integration) continue;
    try {
      const result = await importMarketplaceOrderFromWebhook(row.cliente_id, orderId, { integration });
      results.push({
        integracaoId: row.id,
        action: result.action,
        vendaId: result.vendaId || result.map?.venda_id || null,
      });
    } catch (err) {
      await logIntegracaoEvent(row.cliente_id, {
        categoria: 'pedido',
        nivel: 'error',
        acao: 'order_import',
        titulo: 'Erro ao importar pedido',
        integracaoId: row.id,
        lojaNome: row.nome || row.store_name,
        mensagem: err.message,
        payload: { external_order_id: orderId, source: 'ploomes_webhook' },
      });
      results.push({ integracaoId: row.id, error: err.message });
    }
  }

  return { status: 200, body: { ok: true, results } };
}
