import { requireSupabaseAdmin } from './supabaseAdmin.js';
import { logIntegracaoEvent } from './integracaoEventLog.js';

const MARKETPLACE = 'nuvemshop';

function buildAzoupIndexes(azoupRows = []) {
  const variationIds = new Set();
  const produtoIds = new Set();

  for (const row of azoupRows) {
    if (row.produto_id) produtoIds.add(row.produto_id);
    if (row.produto_cor_tamanho_id) variationIds.add(row.produto_cor_tamanho_id);
  }

  return { variationIds, produtoIds };
}

function buildNuvemIndexes(nuvemRows = []) {
  return new Set(nuvemRows.map((row) => String(row.external_variant_id)));
}

export function isMarketplaceMapAzoupSideMissing(map, azoupIndexes) {
  if (!map?.produto_id || !azoupIndexes.produtoIds.has(map.produto_id)) {
    return true;
  }
  if (!map.produto_cor_tamanho_id) {
    return true;
  }
  return !azoupIndexes.variationIds.has(map.produto_cor_tamanho_id);
}

export function isMarketplaceMapNuvemSideMissing(map, nuvemVariantIds) {
  return !nuvemVariantIds.has(String(map.external_variant_id));
}

export async function unlinkMarketplaceProductMapsByIds({
  clienteId,
  mapIds = [],
  reason,
  integracaoId = null,
  integracaoNome = null,
  usuarioId = null,
  payload = {},
}) {
  const ids = [...new Set(mapIds.filter(Boolean))];
  if (!ids.length) return { removed: 0 };

  const supabase = requireSupabaseAdmin();
  const { error } = await supabase
    .from('marketplace_produto_map')
    .delete()
    .eq('cliente_id', clienteId)
    .in('id', ids);

  if (error) throw error;

  await logIntegracaoEvent(clienteId, {
    categoria: 'produto',
    nivel: 'info',
    acao: 'unlink_maps',
    titulo: `Vínculo removido (${ids.length} variação(ões))`,
    integracaoId,
    lojaNome: integracaoNome,
    mensagem: reason,
    payload: { removed: ids.length, ...payload },
    usuarioId,
  });

  return { removed: ids.length };
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Grava só o mapa. Não altera nome, SKU, preço ou estoque de nenhum lado.
 */
export async function linkManualVariationPairs({
  clienteId,
  integracaoId,
  pairs = [],
  usuarioId = null,
  integracaoNome = null,
  marketplace = MARKETPLACE,
}) {
  const normalized = pairs.map((pair) => ({
    produtoCorTamanhoId: String(pair.produtoCorTamanhoId || pair.produto_cor_tamanho_id || '').trim(),
    externalVariantId: String(pair.externalVariantId || pair.external_variant_id || '').trim(),
    externalProductId: String(pair.externalProductId || pair.external_product_id || '').trim(),
  })).filter((pair) => pair.produtoCorTamanhoId && pair.externalVariantId && pair.externalProductId);

  if (!normalized.length) {
    throw httpError(400, 'Selecione ao menos um par de variações.');
  }

  const produtoIdsEsperados = new Set();
  const externalProducts = new Set(normalized.map((pair) => pair.externalProductId));
  if (externalProducts.size !== 1) {
    throw httpError(400, 'Todas as variações da loja precisam ser do mesmo produto.');
  }

  const seenAzoup = new Set();
  const seenExternal = new Set();
  for (const pair of normalized) {
    if (seenAzoup.has(pair.produtoCorTamanhoId) || seenExternal.has(pair.externalVariantId)) {
      throw httpError(400, 'Cada variação só pode entrar em um par.');
    }
    seenAzoup.add(pair.produtoCorTamanhoId);
    seenExternal.add(pair.externalVariantId);
  }

  const supabase = requireSupabaseAdmin();
  const variationIds = [...seenAzoup];
  const { data: variations, error: variationError } = await supabase
    .from('produto_cor_tamanho')
    .select('id, produto_id')
    .in('id', variationIds);

  if (variationError) throw variationError;
  if ((variations || []).length !== variationIds.length) {
    throw httpError(400, 'Uma das variações do Confec não foi encontrada.');
  }

  for (const variation of variations) {
    produtoIdsEsperados.add(variation.produto_id);
  }
  if (produtoIdsEsperados.size !== 1) {
    throw httpError(400, 'Todas as variações do Confec precisam ser do mesmo produto.');
  }

  const produtoId = [...produtoIdsEsperados][0];
  const { data: produto, error: produtoError } = await supabase
    .from('produtos')
    .select('id, cliente_id')
    .eq('id', produtoId)
    .eq('cliente_id', clienteId)
    .maybeSingle();

  if (produtoError) throw produtoError;
  if (!produto) {
    throw httpError(403, 'Produto não pertence a esta conta.');
  }

  const externalProductId = [...externalProducts][0];
  const { data: existing, error: mapError } = await supabase
    .from('marketplace_produto_map')
    .select('id, produto_id, produto_cor_tamanho_id, external_product_id, external_variant_id')
    .eq('cliente_id', clienteId)
    .eq('marketplace', marketplace)
    .eq('integracao_id', integracaoId);

  if (mapError) throw mapError;

  for (const pair of normalized) {
    const byExternal = (existing || []).find(
      (row) => String(row.external_variant_id) === pair.externalVariantId,
    );
    if (byExternal && byExternal.produto_cor_tamanho_id !== pair.produtoCorTamanhoId) {
      throw httpError(409, 'Uma variação da loja já está vinculada a outro produto.');
    }
    const byAzoup = (existing || []).find(
      (row) => row.produto_cor_tamanho_id === pair.produtoCorTamanhoId,
    );
    if (byAzoup && String(byAzoup.external_variant_id) !== pair.externalVariantId) {
      throw httpError(409, 'Uma variação do Confec já está vinculada a outra variação da loja.');
    }
  }

  const now = new Date().toISOString();
  const rows = normalized.map((pair) => ({
    cliente_id: clienteId,
    marketplace,
    integracao_id: integracaoId,
    produto_id: produtoId,
    produto_cor_tamanho_id: pair.produtoCorTamanhoId,
    external_product_id: externalProductId,
    external_variant_id: pair.externalVariantId,
    last_sync_at: now,
    last_sync_direction: 'manual',
  }));

  const { error: upsertError } = await supabase
    .from('marketplace_produto_map')
    .upsert(rows, { onConflict: 'integracao_id,external_variant_id' });

  if (upsertError) throw upsertError;

  await logIntegracaoEvent(clienteId, {
    categoria: 'produto',
    nivel: 'success',
    acao: 'manual_link',
    titulo: `Vínculo manual (${rows.length} variação(ões))`,
    integracaoId,
    lojaNome: integracaoNome,
    mensagem: 'Produtos marcados como iguais. Cadastro, nome, SKU, preço e estoque não foram alterados.',
    payload: {
      produto_id: produtoId,
      external_product_id: externalProductId,
      pairs: rows.length,
    },
    usuarioId,
  });

  return { linked: rows.length, produtoId, externalProductId };
}

export async function unlinkManualProductLink({
  clienteId,
  integracaoId,
  mapIds = [],
  produtoId = null,
  externalProductId = null,
  usuarioId = null,
  integracaoNome = null,
  marketplace = MARKETPLACE,
}) {
  const ids = [...new Set((mapIds || []).filter(Boolean))];
  if (ids.length) {
    return unlinkMarketplaceProductMapsByIds({
      clienteId,
      mapIds: ids,
      reason: 'Vínculo manual desfeito pela cliente.',
      integracaoId,
      integracaoNome,
      usuarioId,
    });
  }

  if (!produtoId && !externalProductId) {
    throw httpError(400, 'Informe o vínculo que deve ser desfeito.');
  }

  const supabase = requireSupabaseAdmin();
  let query = supabase
    .from('marketplace_produto_map')
    .select('id')
    .eq('cliente_id', clienteId)
    .eq('marketplace', marketplace)
    .eq('integracao_id', integracaoId);

  if (produtoId) query = query.eq('produto_id', produtoId);
  if (externalProductId) query = query.eq('external_product_id', String(externalProductId));

  const { data, error } = await query;
  if (error) throw error;

  return unlinkMarketplaceProductMapsByIds({
    clienteId,
    mapIds: (data || []).map((row) => row.id),
    reason: 'Vínculo manual desfeito pela cliente.',
    integracaoId,
    integracaoNome,
    usuarioId,
    payload: {
      produto_id: produtoId,
      external_product_id: externalProductId ? String(externalProductId) : null,
    },
  });
}

export async function unlinkMarketplaceMapsByExternalProduct({
  clienteId,
  integracaoId,
  externalProductId,
  reason = 'Produto removido do e-commerce.',
  integracaoNome = null,
  usuarioId = null,
}) {
  const supabase = requireSupabaseAdmin();
  const { data: maps, error } = await supabase
    .from('marketplace_produto_map')
    .select('id')
    .eq('cliente_id', clienteId)
    .eq('marketplace', MARKETPLACE)
    .eq('integracao_id', integracaoId)
    .eq('external_product_id', String(externalProductId));

  if (error) throw error;
  if (!maps?.length) return { removed: 0 };

  return unlinkMarketplaceProductMapsByIds({
    clienteId,
    mapIds: maps.map((map) => map.id),
    reason,
    integracaoId,
    integracaoNome,
    usuarioId,
    payload: { external_product_id: String(externalProductId) },
  });
}

export async function pruneStaleMarketplaceProductMaps({
  clienteId,
  integracaoId,
  azoupRows = [],
  nuvemRows = [],
  integracaoNome = null,
  usuarioId = null,
}) {
  const supabase = requireSupabaseAdmin();
  const { data: maps, error } = await supabase
    .from('marketplace_produto_map')
    .select('*')
    .eq('cliente_id', clienteId)
    .eq('marketplace', MARKETPLACE)
    .eq('integracao_id', integracaoId);

  if (error) throw error;
  if (!maps?.length) return { removed: 0, details: [] };

  const azoupIndexes = buildAzoupIndexes(azoupRows);
  const nuvemVariantIds = buildNuvemIndexes(nuvemRows);

  const staleIds = [];
  const details = [];

  for (const map of maps) {
    const azMissing = isMarketplaceMapAzoupSideMissing(map, azoupIndexes);
    const nvMissing = isMarketplaceMapNuvemSideMissing(map, nuvemVariantIds);
    if (!azMissing && !nvMissing) continue;

    staleIds.push(map.id);
    details.push({
      map_id: map.id,
      produto_id: map.produto_id,
      produto_cor_tamanho_id: map.produto_cor_tamanho_id,
      external_product_id: map.external_product_id,
      external_variant_id: map.external_variant_id,
      azoup_missing: azMissing,
      nuvemshop_missing: nvMissing,
    });
  }

  if (!staleIds.length) return { removed: 0, details: [] };

  await unlinkMarketplaceProductMapsByIds({
    clienteId,
    mapIds: staleIds,
    reason: 'Produto ou variação não existe mais em um dos lados; vínculo removido para permitir novo envio/importação.',
    integracaoId,
    integracaoNome,
    usuarioId,
    payload: { stale: details.slice(0, 50) },
  });

  return { removed: staleIds.length, details };
}
