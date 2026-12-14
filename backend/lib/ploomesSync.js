import { requireSupabaseAdmin } from './supabaseAdmin.js';
import { encryptToken } from './tokenCrypto.js';
import { getIntegrationById } from './marketplaceIntegrationRead.js';
import { logIntegracaoEvent } from './integracaoEventLog.js';
import { activateEcommerceStoreBilling } from './ecommerceBillingClient.js';
import {
  createPloomesProduct,
  listPloomesSafe,
  listPloomesProducts,
  normalizePloomesContact,
  validatePloomesKey,
} from './ploomesClient.js';

const MARKETPLACE = 'ploomes';

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function getDefaultFiscal(clienteId) {
  const supabase = requireSupabaseAdmin();
  const [{ data: grupo }, { data: origem }] = await Promise.all([
    supabase.from('grupos_fiscais').select('id').eq('cliente_id', clienteId).limit(1).maybeSingle(),
    supabase.from('origens_produtos').select('id').limit(1).maybeSingle(),
  ]);
  return {
    grupo_fiscal_id: grupo?.id || null,
    origem_id: origem?.id || null,
  };
}

export async function connectPloomes(clienteId, {
  nome,
  userKey,
  tabelaPrecoId,
  pontaEstoqueId,
  usuarioId = null,
}) {
  const trimmedNome = String(nome || '').trim();
  if (!trimmedNome) throw httpError(400, 'Informe um nome para a conta Ploomes.');
  if (!tabelaPrecoId) throw httpError(400, 'Selecione a tabela de preço.');

  const account = await validatePloomesKey(userKey);
  const supabase = requireSupabaseAdmin();
  const storeId = account.storeId;
  const row = {
    cliente_id: clienteId,
    marketplace: MARKETPLACE,
    store_id: storeId,
    nome: trimmedNome,
    access_token: encryptToken(userKey),
    scopes: '',
    store_name: account.storeName,
    tabela_preco_id: tabelaPrecoId,
    ponta_estoque_id: pontaEstoqueId || null,
    sync_estoque: false,
    status: 'connected',
    connected_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const { data: existing, error: findError } = await supabase
    .from('marketplace_integracao')
    .select('id')
    .eq('cliente_id', clienteId)
    .eq('marketplace', MARKETPLACE)
    .eq('store_id', storeId)
    .maybeSingle();
  if (findError) throw findError;

  const { data: otherClient, error: otherError } = await supabase
    .from('marketplace_integracao')
    .select('id')
    .eq('marketplace', MARKETPLACE)
    .eq('store_id', storeId)
    .eq('status', 'connected')
    .neq('cliente_id', clienteId)
    .limit(1)
    .maybeSingle();
  if (otherError) throw otherError;
  if (otherClient) {
    throw httpError(409, 'Esta conta Ploomes já está vinculada a outro cliente.');
  }

  let data;
  let error;
  if (existing?.id) {
    ({ data, error } = await supabase
      .from('marketplace_integracao')
      .update(row)
      .eq('id', existing.id)
      .select('id, store_id, store_name, nome, status, marketplace')
      .maybeSingle());
  } else {
    ({ data, error } = await supabase
      .from('marketplace_integracao')
      .insert(row)
      .select('id, store_id, store_name, nome, status, marketplace')
      .maybeSingle());
  }
  if (error) throw error;

  try {
    await activateEcommerceStoreBilling(clienteId, {
      nome: trimmedNome,
      marketplace: MARKETPLACE,
      storeExternalId: storeId,
      storeName: account.storeName,
      marketplaceIntegracaoId: data.id,
    });
  } catch (billingErr) {
    await supabase
      .from('marketplace_integracao')
      .update({ status: 'disconnected', updated_at: new Date().toISOString() })
      .eq('id', data.id)
      .eq('cliente_id', clienteId);
    const err = new Error(billingErr.message || 'A Confec recusou a cobrança desta loja. A conexão não foi mantida.');
    err.status = billingErr.status || 402;
    throw err;
  }

  await logIntegracaoEvent(clienteId, {
    categoria: 'conexao',
    nivel: 'success',
    acao: existing?.id ? 'store_reconnect' : 'store_connect',
    titulo: `Ploomes conectado: ${trimmedNome}`,
    integracaoId: data.id,
    lojaNome: trimmedNome,
    mensagem: 'Conta Ploomes vinculada. A cobrança da loja foi enviada ao Stripe ou ao Asaas.',
    usuarioId,
  });

  return data;
}

async function requirePloomesIntegration(clienteId, integracaoId) {
  const integration = await getIntegrationById(clienteId, integracaoId);
  if (!integration || integration.marketplace !== MARKETPLACE) {
    throw httpError(404, 'Conta Ploomes não encontrada.');
  }
  return integration;
}

async function loadConfecVariations(clienteId, integracaoId, tabelaPrecoId) {
  const supabase = requireSupabaseAdmin();
  const { data: produtos, error } = await supabase
    .from('produtos')
    .select('id, nome, sku, produto_cor_tamanho (id, cor, tamanho, sku_variacao)')
    .eq('cliente_id', clienteId)
    .order('nome');
  if (error) throw error;

  const { data: maps, error: mapError } = await supabase
    .from('marketplace_produto_map')
    .select('*')
    .eq('cliente_id', clienteId)
    .eq('marketplace', MARKETPLACE)
    .eq('integracao_id', integracaoId);
  if (mapError) throw mapError;

  const mapByVariation = new Map((maps || []).map((row) => [row.produto_cor_tamanho_id, row]));
  const mapByExternal = new Map((maps || []).map((row) => [String(row.external_variant_id), row]));

  const produtoIds = (produtos || []).map((produto) => produto.id);
  let priceByKey = new Map();
  if (tabelaPrecoId && produtoIds.length) {
    const { data: prices } = await supabase
      .from('produto_cor_tamanho_tabela_preco')
      .select('produto_id, cor, tamanho, preco')
      .eq('tabela_preco_id', tabelaPrecoId)
      .in('produto_id', produtoIds);
    priceByKey = new Map((prices || []).map((row) => [
      `${row.produto_id}|${row.cor}|${row.tamanho}`,
      row.preco,
    ]));
  }

  const rows = [];
  for (const produto of produtos || []) {
    for (const variation of produto.produto_cor_tamanho || []) {
      rows.push({
        produto_id: produto.id,
        produto_cor_tamanho_id: variation.id,
        nome: produto.nome,
        sku: variation.sku_variacao || produto.sku,
        cor: variation.cor || 'Único',
        tamanho: variation.tamanho || 'Único',
        preco: priceByKey.get(`${produto.id}|${variation.cor}|${variation.tamanho}`) ?? null,
        map: mapByVariation.get(variation.id) || null,
      });
    }
  }

  return { rows, mapByExternal };
}

function compareRow(status, map, azoup, ploomes) {
  return {
    status,
    conflict_reasons: [],
    map_id: map?.id || null,
    produto_id: azoup?.produto_id || map?.produto_id || null,
    produto_cor_tamanho_id: azoup?.produto_cor_tamanho_id || map?.produto_cor_tamanho_id || null,
    external_product_id: ploomes?.id || map?.external_product_id || null,
    external_variant_id: ploomes?.id || map?.external_variant_id || null,
    last_updated_at: map?.last_sync_at || null,
    azoup: azoup ? {
      nome: azoup.nome,
      sku: azoup.sku,
      cor: azoup.cor,
      tamanho: azoup.tamanho,
      estoque: null,
      preco: azoup.preco,
    } : null,
    external: ploomes ? {
      nome: ploomes.name,
      sku: ploomes.code || '',
      cor: null,
      tamanho: null,
      estoque: null,
      price: ploomes.price,
    } : null,
    nuvemshop: ploomes ? {
      nome: ploomes.name,
      sku: ploomes.code || '',
      cor: null,
      tamanho: null,
      estoque: null,
      price: ploomes.price,
    } : null,
  };
}

export async function comparePloomesCatalog(clienteId, options = {}) {
  const integration = await requirePloomesIntegration(clienteId, options.integracaoId);
  const [products, catalog] = await Promise.all([
    listPloomesProducts(integration.access_token),
    loadConfecVariations(
      clienteId,
      integration.id,
      integration.tabela_preco_id,
    ),
  ]);
  const ploomesRows = products.map((product) => ({
    id: String(product.Id),
    name: product.Name || `Produto ${product.Id}`,
    code: product.Code || '',
    price: product.UnitPrice ?? null,
  }));
  const ploomesById = new Map(ploomesRows.map((product) => [product.id, product]));
  const { rows, mapByExternal } = catalog;

  const usedConfec = new Set();
  const usedPloomes = new Set();
  const items = [];

  for (const row of rows) {
    if (!row.map) continue;
    const ploomes = ploomesById.get(String(row.map.external_variant_id)) || null;
    usedConfec.add(row.produto_cor_tamanho_id);
    if (ploomes) usedPloomes.add(ploomes.id);
    items.push(compareRow(ploomes ? 'linked' : 'only_azoup', row.map, row, ploomes || null));
  }

  for (const row of rows) {
    if (usedConfec.has(row.produto_cor_tamanho_id)) continue;
    items.push(compareRow('only_azoup', null, row, null));
  }

  for (const product of ploomesRows) {
    if (usedPloomes.has(product.id) || mapByExternal.has(product.id)) continue;
    items.push(compareRow('only_nuvemshop', null, null, product));
  }

  const summary = {
    total: items.length,
    linked: items.filter((item) => item.status === 'linked').length,
    conflict: 0,
    only_azoup: items.filter((item) => item.status === 'only_azoup').length,
    only_nuvemshop: items.filter((item) => item.status === 'only_nuvemshop').length,
    only_external: items.filter((item) => item.status === 'only_nuvemshop').length,
    stock_diff: 0,
    price_diff: 0,
  };

  return {
    integracao: {
      id: integration.id,
      nome: integration.nome,
      marketplace: integration.marketplace,
      store_name: integration.store_name,
      tabela_preco_id: integration.tabela_preco_id,
      ponta_estoque_id: integration.ponta_estoque_id,
      sync_estoque: false,
    },
    pontaEstoque: null,
    stockAutoResolve: null,
    summary,
    items,
  };
}

export async function importFromPloomes(clienteId, importRequests, options = {}) {
  const integration = await requirePloomesIntegration(clienteId, options.integracaoId);
  try {
    const { syncPloomesFornecedores } = await import('./ploomesFornecedor.js');
    await syncPloomesFornecedores(clienteId, integration.access_token);
  } catch (err) {
    console.warn('[ploomes] fornecedores:', err.message);
  }
  const products = await listPloomesProducts(integration.access_token);
  const byId = new Map(products.map((product) => [String(product.Id), product]));
  const fiscal = await getDefaultFiscal(clienteId);
  const supabase = requireSupabaseAdmin();
  const created = [];

  for (const request of importRequests || []) {
    const ids = request.externalVariantIds?.length
      ? request.externalVariantIds
      : [request.externalProductId];
    for (const externalId of ids) {
      const product = byId.get(String(externalId));
      if (!product) continue;

      const { data: existingMap } = await supabase
        .from('marketplace_produto_map')
        .select('id')
        .eq('integracao_id', integration.id)
        .eq('external_variant_id', String(product.Id))
        .maybeSingle();
      if (existingMap?.id) continue;

      const sku = product.Code || String(product.Id);
      const { data: produto, error: produtoError } = await supabase
        .from('produtos')
        .insert({
          cliente_id: clienteId,
          nome: product.Name || `Produto ${product.Id}`,
          sku,
          ncm: '00000000',
          unidade: 'UN',
          grupo_fiscal_id: fiscal.grupo_fiscal_id,
          origem_id: fiscal.origem_id,
          inativo: false,
        })
        .select('id')
        .single();
      if (produtoError) throw produtoError;

      const { data: variation, error: variationError } = await supabase
        .from('produto_cor_tamanho')
        .insert({
          produto_id: produto.id,
          cor: 'Único',
          tamanho: 'Único',
          sku_variacao: sku,
          ordem: 0,
        })
        .select('id')
        .single();
      if (variationError) throw variationError;

      if (integration.tabela_preco_id && product.UnitPrice != null) {
        await supabase.from('produto_cor_tamanho_tabela_preco').upsert({
          produto_id: produto.id,
          cor: 'Único',
          tamanho: 'Único',
          tabela_preco_id: integration.tabela_preco_id,
          preco: Number(product.UnitPrice) || 0,
        }, { onConflict: 'produto_id,cor,tamanho,tabela_preco_id' });
      }

      await supabase.from('marketplace_produto_map').upsert({
        cliente_id: clienteId,
        marketplace: MARKETPLACE,
        integracao_id: integration.id,
        produto_id: produto.id,
        produto_cor_tamanho_id: variation.id,
        external_product_id: String(product.Id),
        external_variant_id: String(product.Id),
        last_sync_at: new Date().toISOString(),
        last_sync_direction: 'import',
      }, { onConflict: 'integracao_id,external_variant_id' });

      created.push(produto.id);
    }
  }

  return { ok: true, count: created.length, produtoIds: created };
}

function variationLabel(nome, cor, tamanho) {
  const parts = [nome];
  if (cor && cor !== 'Único') parts.push(cor);
  if (tamanho && tamanho !== 'Único') parts.push(tamanho);
  return parts.join(' ');
}

export async function exportToPloomes(clienteId, exportRequests, options = {}) {
  const integration = await requirePloomesIntegration(clienteId, options.integracaoId);
  const { rows } = await loadConfecVariations(clienteId, integration.id, integration.tabela_preco_id);
  const byVariation = new Map(rows.map((row) => [row.produto_cor_tamanho_id, row]));
  const created = [];

  for (const request of exportRequests || []) {
    const ids = request.variationIds || [];
    for (const variationId of ids) {
      const row = byVariation.get(variationId);
      if (!row || row.map) continue;
      const createdProduct = await createPloomesProduct(integration.access_token, {
        name: variationLabel(row.nome, row.cor, row.tamanho),
        code: row.sku || variationId,
        price: row.preco,
      });
      const supabase = requireSupabaseAdmin();
      await supabase.from('marketplace_produto_map').upsert({
        cliente_id: clienteId,
        marketplace: MARKETPLACE,
        integracao_id: integration.id,
        produto_id: row.produto_id,
        produto_cor_tamanho_id: row.produto_cor_tamanho_id,
        external_product_id: String(createdProduct.Id),
        external_variant_id: String(createdProduct.Id),
        last_sync_at: new Date().toISOString(),
        last_sync_direction: 'export',
      }, { onConflict: 'integracao_id,external_variant_id' });
      created.push(createdProduct.Id);
    }
  }

  return { ok: true, count: created.length };
}

export async function findPloomesCustomerMap(clienteId, integracaoId, externalContactId) {
  if (!externalContactId) return null;
  const supabase = requireSupabaseAdmin();
  const { data, error } = await supabase
    .from('marketplace_cliente_map')
    .select('cadastro_id')
    .eq('cliente_id', clienteId)
    .eq('marketplace', MARKETPLACE)
    .eq('integracao_id', integracaoId)
    .eq('external_contact_id', String(externalContactId))
    .maybeSingle();
  if (error) {
    if (error.code === '42P01' || /does not exist/i.test(error.message || '')) return null;
    throw error;
  }
  return data?.cadastro_id || null;
}

export async function savePloomesCustomerMap({
  clienteId,
  integracaoId,
  cadastroId,
  externalContactId,
}) {
  if (!cadastroId || !externalContactId) return null;
  const supabase = requireSupabaseAdmin();
  const { error } = await supabase.from('marketplace_cliente_map').upsert({
    cliente_id: clienteId,
    marketplace: MARKETPLACE,
    integracao_id: integracaoId,
    cadastro_id: cadastroId,
    external_contact_id: String(externalContactId),
  }, { onConflict: 'integracao_id,external_contact_id' });
  if (error) {
    if (error.code === '42P01' || /does not exist/i.test(error.message || '')) {
      console.warn('[ploomes] Execute database/marketplace_cliente_map.sql para gravar o vínculo de cliente.');
      return cadastroId;
    }
    throw error;
  }
  return cadastroId;
}

function matchesQuery(query, ...fields) {
  if (!query) return true;
  const needle = query.trim().toLowerCase();
  return fields.some((field) => String(field || '').toLowerCase().includes(needle));
}

export async function listPloomesCustomerLinkOptions(clienteId, integracaoId, query = '') {
  const integration = await requirePloomesIntegration(clienteId, integracaoId);
  const supabase = requireSupabaseAdmin();
  const [{ data: cadastros, error: cadastroError }, { data: links, error: linkError }, contacts] = await Promise.all([
    supabase
      .from('clientes_cadastros')
      .select('id, nome, cpf, cnpj, cliente_contato (email, numero, principal)')
      .eq('cliente_id', clienteId)
      .order('nome')
      .limit(300),
    supabase
      .from('marketplace_cliente_map')
      .select('id, cadastro_id, external_contact_id')
      .eq('cliente_id', clienteId)
      .eq('integracao_id', integration.id),
    listPloomesSafe(integration.access_token, 'Contacts', {
      select: 'Id,Name,LegalName,Email,CNPJ,CPF,Register',
      orderby: 'Name',
      top: 50,
      maxPages: 4,
    }),
  ]);
  if (cadastroError) throw cadastroError;
  if (linkError && linkError.code !== '42P01') throw linkError;

  const confec = (cadastros || []).map((row) => {
    const contactsRows = Array.isArray(row.cliente_contato) ? row.cliente_contato : [];
    const primary = contactsRows.find((item) => item.principal) || contactsRows[0];
    return {
      id: row.id,
      nome: row.nome,
      documento: row.cnpj || row.cpf || '',
      email: primary?.email || '',
    };
  }).filter((row) => matchesQuery(query, row.nome, row.documento, row.email));

  const ploomes = contacts
    .map((contact) => normalizePloomesContact(contact))
    .filter(Boolean)
    .filter((row) => matchesQuery(query, row.name, row.document, row.email))
    .map((row) => ({
      id: row.id,
      nome: row.name,
      documento: row.document || '',
      email: row.email || '',
    }));

  const confecById = new Map((cadastros || []).map((row) => [row.id, row.nome]));
  const ploomesById = new Map(ploomes.map((row) => [row.id, row.nome]));
  const linkRows = (links || []).map((row) => ({
    id: row.id,
    cadastroId: row.cadastro_id,
    externalContactId: row.external_contact_id,
    confecNome: confecById.get(row.cadastro_id) || 'Cliente do Confec',
    ploomesNome: ploomesById.get(row.external_contact_id) || `Contato ${row.external_contact_id}`,
  }));

  return { confec, ploomes, links: linkRows };
}

export async function linkPloomesCustomer({
  clienteId,
  integracaoId,
  cadastroId,
  externalContactId,
}) {
  await requirePloomesIntegration(clienteId, integracaoId);
  if (!cadastroId || !externalContactId) {
    throw httpError(400, 'Escolha um cliente do Confec e um contato do Ploomes.');
  }
  const supabase = requireSupabaseAdmin();
  const { data: cadastro, error } = await supabase
    .from('clientes_cadastros')
    .select('id')
    .eq('id', cadastroId)
    .eq('cliente_id', clienteId)
    .maybeSingle();
  if (error) throw error;
  if (!cadastro) throw httpError(403, 'Cliente não pertence a esta conta.');

  const { data: existing } = await supabase
    .from('marketplace_cliente_map')
    .select('id, cadastro_id')
    .eq('integracao_id', integracaoId)
    .eq('external_contact_id', String(externalContactId))
    .maybeSingle();
  if (existing && existing.cadastro_id !== cadastroId) {
    throw httpError(409, 'Esse contato do Ploomes já está vinculado a outro cliente.');
  }

  await savePloomesCustomerMap({
    clienteId,
    integracaoId,
    cadastroId,
    externalContactId,
  });
  return { ok: true };
}

export async function unlinkPloomesCustomer({ clienteId, integracaoId, mapId }) {
  await requirePloomesIntegration(clienteId, integracaoId);
  if (!mapId) throw httpError(400, 'Informe o vínculo que deve ser desfeito.');
  const supabase = requireSupabaseAdmin();
  const { error } = await supabase
    .from('marketplace_cliente_map')
    .delete()
    .eq('id', mapId)
    .eq('cliente_id', clienteId)
    .eq('integracao_id', integracaoId);
  if (error) throw error;
  return { ok: true };
}
