import { requireSupabaseAdmin } from './supabaseAdmin.js';
import { requireNuvemshopCredentials } from './marketplaceConfig.js';
import { getOrder, listAllOrders } from './nuvemshopClient.js';
import { shouldImportMarketplaceOrder } from './trayOrderStatuses.js';
import { isTrayIntegrationEnabled } from './trayConfig.js';
import { getIntegrationById } from './marketplaceIntegrationRead.js';
import {
  listConnectedIntegrationsRows,
  normalizeIntegrationStockSyncFlag,
} from './marketplaceIntegration.js';
import { logLegacyMarketplaceSync, logIntegracaoEvent } from './integracaoEventLog.js';

const DEFAULT_MARKETPLACE = 'nuvemshop';

async function listIntegrations(clienteId) {
  const supabase = requireSupabaseAdmin();
  const rows = await listConnectedIntegrationsRows(supabase, clienteId);
  const mapped = rows.map((row) => ({
    ...row,
    sync_estoque: normalizeIntegrationStockSyncFlag(row.sync_estoque),
  }));
  if (isTrayIntegrationEnabled()) return mapped;
  return mapped.filter((row) => row.marketplace !== 'tray');
}
const PEDIDO_APROVADO = 'Pedido Aprovado';
const PLACEHOLDER_EMAILS = new Set([
  'email@naoinformado.com',
  'email@noinformado.com',
]);

function parseMoney(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function clipText(value, max) {
  const text = String(value || '').trim();
  if (!text) return null;
  return text.slice(0, max);
}

function formatCnpj(digits) {
  const raw = String(digits || '').replace(/\D/g, '');
  if (raw.length !== 14) return raw;
  return `${raw.slice(0, 2)}.${raw.slice(2, 5)}.${raw.slice(5, 8)}/${raw.slice(8, 12)}-${raw.slice(12)}`;
}

async function loadActiveCarriers(supabase, clienteId, ctx) {
  if (ctx.carriersLoaded) return ctx.carriers || [];
  ctx.carriersLoaded = true;
  const { data, error } = await supabase
    .from('venda_transportadoras')
    .select('transportadora_cnpj, transportadora_razao_social, transportadora_ie, transportadora_uf, ativo')
    .eq('cliente_id', clienteId)
    .eq('ativo', true);
  if (error) {
    if (/venda_transportadoras|does not exist|relation|schema cache/i.test(String(error.message || ''))) {
      ctx.carriers = [];
      return ctx.carriers;
    }
    throw error;
  }
  ctx.carriers = data || [];
  return ctx.carriers;
}

function matchCarrierByCnpj(carriers, cnpj) {
  const target = String(cnpj || '').replace(/\D/g, '');
  if (target.length !== 14) return null;
  return (carriers || []).find((row) => String(row.transportadora_cnpj || '').replace(/\D/g, '') === target) || null;
}

function parseOrderDate(order) {
  const raw = order.created_at || order.updated_at;
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function logOrderSync(clienteId, action, status, extra = {}) {
  await logLegacyMarketplaceSync(clienteId, action, status, extra);
}

async function loadProductMaps(clienteId, integracaoId = null, marketplace = DEFAULT_MARKETPLACE) {
  const supabase = requireSupabaseAdmin();
  const { data, error } = await supabase
    .from('marketplace_produto_map')
    .select(`
      id, produto_id, produto_cor_tamanho_id, external_variant_id, external_product_id, integracao_id,
      produto_cor_tamanho ( id, cor, tamanho, sku_variacao ),
      produtos ( id, nome, sku )
    `)
    .eq('cliente_id', clienteId)
    .eq('marketplace', marketplace);

  if (error) throw error;

  let rows = data || [];
  if (integracaoId) {
    const integrationKey = String(integracaoId);
    rows = rows.filter(
      (row) => row.integracao_id == null || String(row.integracao_id) === integrationKey,
    );
  }

  rows = await enrichProductMapRows(supabase, rows);
  return buildProductMapIndexes(rows);
}

async function enrichProductMapRows(supabase, rows) {
  if (!rows.length) return rows;

  const variacaoIds = [...new Set(rows.map((row) => row.produto_cor_tamanho_id).filter(Boolean))];
  const produtoIds = [...new Set(rows.map((row) => row.produto_id).filter(Boolean))];

  const [{ data: variacoes }, { data: produtos }] = await Promise.all([
    variacaoIds.length
      ? supabase
        .from('produto_cor_tamanho')
        .select('id, cor, tamanho, sku_variacao')
        .in('id', variacaoIds)
      : Promise.resolve({ data: [] }),
    produtoIds.length
      ? supabase
        .from('produtos')
        .select('id, nome, sku')
        .in('id', produtoIds)
      : Promise.resolve({ data: [] }),
  ]);

  const variacaoById = new Map((variacoes || []).map((row) => [row.id, row]));
  const produtoById = new Map((produtos || []).map((row) => [row.id, row]));

  return rows.map((row) => ({
    ...row,
    produto_cor_tamanho: row.produto_cor_tamanho
      || (row.produto_cor_tamanho_id ? variacaoById.get(row.produto_cor_tamanho_id) || null : null),
    produtos: row.produtos || (row.produto_id ? produtoById.get(row.produto_id) || null : null),
  }));
}

function normalizeMapAttr(value) {
  return String(value ?? 'Único').trim().toLowerCase();
}

function buildProductMapIndexes(rows) {
  const byVariant = new Map();
  const bySku = new Map();
  const byProductVariacao = new Map();
  const byProductNameVariacao = new Map();
  const byExternalProduct = new Map();

  for (const row of rows) {
    if (!row.produto_cor_tamanho_id) continue;

    if (row.external_variant_id) {
      byVariant.set(String(row.external_variant_id), row);
    }

    if (row.external_product_id) {
      const productKey = String(row.external_product_id);
      if (!byExternalProduct.has(productKey)) byExternalProduct.set(productKey, []);
      byExternalProduct.get(productKey).push(row);
    }

    const pct = row.produto_cor_tamanho;
    if (row.external_product_id && pct) {
      const key = `${String(row.external_product_id)}|${normalizeMapAttr(pct.cor)}|${normalizeMapAttr(pct.tamanho)}`;
      byProductVariacao.set(key, row);
    }

    const productName = String(row.produtos?.nome || '').trim().toLowerCase();
    if (productName && pct) {
      const nameKey = `${productName}|${normalizeMapAttr(pct.cor)}|${normalizeMapAttr(pct.tamanho)}`;
      byProductNameVariacao.set(nameKey, row);
    }

    for (const sku of [pct?.sku_variacao, row.produtos?.sku]) {
      const normalized = String(sku || '').trim().toLowerCase();
      if (!normalized) continue;
      if (!bySku.has(normalized)) bySku.set(normalized, []);
      bySku.get(normalized).push(row);
    }
  }

  return {
    byVariant,
    bySku,
    byProductVariacao,
    byProductNameVariacao,
    byExternalProduct,
    rows,
  };
}

function parseParentheticalLineName(rawName) {
  const name = String(rawName || '').trim();
  if (!name) return null;

  const match = name.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
  if (!match) {
    return { productName: name.toLowerCase(), cor: 'Único', tamanho: 'Único' };
  }

  const productName = match[1].trim().toLowerCase();
  const label = match[2].trim();
  if (label.includes('/')) {
    const [cor, tamanho] = label.split('/').map((part) => part.trim());
    return {
      productName,
      cor: cor || 'Único',
      tamanho: tamanho || 'Único',
    };
  }

  return {
    productName,
    cor: label,
    tamanho: 'Único',
  };
}

function resolveLineProductName(line) {
  const fromField = String(line.name_without_variants || '').trim().toLowerCase();
  if (fromField) return fromField;
  return parseParentheticalLineName(line.name)?.productName || null;
}

function extractLineVariantValues(line) {
  const parsedName = parseParentheticalLineName(line.name);
  const productName = resolveLineProductName(line);

  if (Array.isArray(line.variant_values) && line.variant_values.length) {
    const rawValues = line.variant_values.map((value) => (
      typeof value === 'object'
        ? String(value.pt || value.es || value.en || '').trim()
        : String(value || '').trim()
    )).filter(Boolean);

    if (rawValues.length === 1) {
      return {
        cor: rawValues[0] || parsedName?.cor || 'Único',
        tamanho: 'Único',
        productName,
      };
    }

    if (rawValues.length >= 2) {
      return {
        cor: rawValues[0] || 'Único',
        tamanho: rawValues[1] || 'Único',
        productName,
      };
    }
  }

  if (parsedName) return parsedName;

  if (productName) {
    return { cor: 'Único', tamanho: 'Único', productName };
  }

  return null;
}

function resolveOrderLineIds(line) {
  const variantId = line.variant_id != null
    ? String(line.variant_id)
    : (line.variant?.id != null ? String(line.variant.id) : null);
  const productId = line.product_id != null
    ? String(line.product_id)
    : (line.product?.id != null ? String(line.product.id) : null);

  return { variantId, productId };
}

function variationMatchesLabel(pct, cor, tamanho) {
  if (!pct) return false;

  const nCor = normalizeMapAttr(pct.cor);
  const nTam = normalizeMapAttr(pct.tamanho);
  const nLineCor = normalizeMapAttr(cor);
  const nLineTam = normalizeMapAttr(tamanho);

  if (nCor === nLineCor && (nTam === nLineTam || nLineTam === 'único')) return true;
  if (nTam === nLineCor && nLineTam === 'único') return true;
  if (nCor === nLineCor && nTam === 'único' && nLineTam === 'único') return true;
  return false;
}

function findMapAmongCandidates(candidates, variant) {
  const valid = (candidates || []).filter((row) => row?.produto_cor_tamanho_id);
  if (!valid.length) return null;
  if (!variant) return valid.length === 1 ? valid[0] : null;
  if (valid.length === 1) return valid[0];

  for (const row of valid) {
    if (variationMatchesLabel(row.produto_cor_tamanho, variant.cor, variant.tamanho)) {
      return row;
    }
  }

  return null;
}

function findMapByProductNameAndAttrs(line, mapCatalog, variant = null) {
  const resolvedVariant = variant || extractLineVariantValues(line);
  if (!resolvedVariant) return null;

  const productName = resolvedVariant.productName || resolveLineProductName(line);
  if (!productName) return null;

  const candidates = mapCatalog.rows.filter((row) => {
    if (!row.produto_cor_tamanho_id || !row.produtos?.nome) return false;
    const nome = String(row.produtos.nome).trim().toLowerCase();
    return nome === productName
      || nome.startsWith(`${productName} `)
      || productName.startsWith(`${nome} `)
      || nome.startsWith(productName)
      || productName.startsWith(nome);
  });

  return findMapAmongCandidates(candidates, {
    ...resolvedVariant,
    productName,
  });
}

function resolveMapForOrderLine(line, mapCatalog) {
  const {
    byVariant,
    bySku,
    byProductVariacao,
    byProductNameVariacao,
    byExternalProduct,
  } = mapCatalog;
  const { variantId, productId } = resolveOrderLineIds(line);
  const sku = String(line.sku || '').trim().toLowerCase();
  const variant = extractLineVariantValues(line);

  if (variantId && byVariant.has(variantId)) {
    return byVariant.get(variantId);
  }

  if (productId && byExternalProduct.has(productId)) {
    const matched = findMapAmongCandidates(byExternalProduct.get(productId), variant);
    if (matched) return matched;
  }

  if (productId && variant) {
    const keys = [
      `${productId}|${normalizeMapAttr(variant.cor)}|${normalizeMapAttr(variant.tamanho)}`,
      `${productId}|${normalizeMapAttr(variant.cor)}|único`,
      `${productId}|único|${normalizeMapAttr(variant.tamanho)}`,
    ];
    for (const key of keys) {
      if (byProductVariacao.has(key)) {
        return byProductVariacao.get(key);
      }
    }
  }

  if (variant?.productName) {
    const nameKeys = [
      `${variant.productName}|${normalizeMapAttr(variant.cor)}|${normalizeMapAttr(variant.tamanho)}`,
      `${variant.productName}|${normalizeMapAttr(variant.cor)}|único`,
      `${variant.productName}|único|${normalizeMapAttr(variant.tamanho)}`,
    ];
    for (const key of nameKeys) {
      if (byProductNameVariacao.has(key)) {
        return byProductNameVariacao.get(key);
      }
    }
  }

  const byName = findMapByProductNameAndAttrs(line, mapCatalog, variant);
  if (byName) return byName;

  if (sku && bySku.has(sku)) {
    const skuCandidates = bySku.get(sku);
    const matched = findMapAmongCandidates(skuCandidates, variant);
    if (matched) return matched;
    if (productId) {
      const scoped = skuCandidates.filter(
        (row) => String(row.external_product_id) === productId,
      );
      const scopedMatch = findMapAmongCandidates(scoped, variant);
      if (scopedMatch) return scopedMatch;
    }
    if (skuCandidates.length === 1) return skuCandidates[0];
  }

  return null;
}

async function resolveEmpresaId(clienteId) {
  const supabase = requireSupabaseAdmin();
  const { data } = await supabase
    .from('empresas')
    .select('id')
    .eq('cliente_id', clienteId)
    .limit(1)
    .maybeSingle();
  return data?.id || null;
}

function normalizeEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!email || !email.includes('@') || PLACEHOLDER_EMAILS.has(email)) return null;
  return email;
}

function normalizeDocument(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 11 || digits.length === 14) return digits;
  return null;
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  return digits;
}

function extractOrderBuyer(order) {
  const customer = order.customer || {};
  const name = (
    order.contact_name
    || customer.name
    || order.billing_name
    || order.billing_business_name
    || order.billing_trade_name
    || ''
  ).trim();

  const email = normalizeEmail(order.contact_email || customer.email);
  const phone = normalizePhone(
    order.contact_phone || order.billing_phone || customer.phone,
  );
  const document = normalizeDocument(
    order.contact_identification
    || order.billing_identification
    || customer.identification
    || order.billing_tax_id,
  );

  return {
    name,
    email,
    phone,
    document,
    externalCustomerId: customer.id != null ? String(customer.id) : null,
    billingCity: order.billing_city || order.shipping_city || null,
    billingState: order.billing_province || order.shipping_province || null,
  };
}

function extractOrderAddress(order) {
  const cepRaw = order.billing_zipcode || order.shipping_zipcode || '';
  const cep = String(cepRaw).replace(/\D/g, '');
  const rua = String(order.billing_address || order.shipping_address || '').trim();
  if (!cep || !rua) return null;

  return {
    cep,
    rua,
    numero: order.billing_number || order.shipping_number || null,
    complemento: order.billing_floor || order.shipping_floor || null,
    bairro: order.billing_locality || order.shipping_locality || null,
    estado: order.billing_province || order.shipping_province || null,
  };
}

function buildBuyerObservacao(order, buyer) {
  const originLabel = order.marketplace === 'ploomes' ? 'Ploomes' : 'Nuvemshop';
  const parts = [`Importado do ${originLabel} — pedido #${order.number || order.id}`];
  if (buyer.externalCustomerId) {
    parts.push(`cliente ${originLabel} ${buyer.externalCustomerId}`);
  }
  return parts.join(' · ');
}

function cadastrosForTenantQuery(supabase, tenantId, columns = 'id') {
  return supabase
    .from('clientes_cadastros')
    .select(columns)
    .eq('cliente_id', tenantId);
}

async function findCadastroByContact(supabase, tenantId, { email, phone }) {
  const { data: cadastros, error: cadastrosError } = await supabase
    .from('clientes_cadastros')
    .select('id')
    .eq('cliente_id', tenantId);

  if (cadastrosError) throw cadastrosError;

  const cadastroIds = (cadastros || []).map((row) => row.id);
  if (!cadastroIds.length) return null;

  if (email) {
    const { data, error } = await supabase
      .from('cliente_contato')
      .select('cadastro_id')
      .in('cadastro_id', cadastroIds)
      .ilike('email', email)
      .limit(1)
      .maybeSingle();

    if (!error && data?.cadastro_id) return data.cadastro_id;
  }

  if (phone) {
    const { data: contacts, error } = await supabase
      .from('cliente_contato')
      .select('cadastro_id, numero')
      .in('cadastro_id', cadastroIds)
      .not('numero', 'is', null)
      .limit(500);

    if (!error && contacts?.length) {
      const match = contacts.find(
        (row) => normalizePhone(row.numero) === phone,
      );
      if (match?.cadastro_id) return match.cadastro_id;
    }
  }

  return null;
}

async function findExistingBuyerClient(supabase, tenantId, buyer) {
  if (buyer.document) {
    const docFields = buyer.document.length === 14
      ? ['cnpj', 'cpf']
      : ['cpf', 'cnpj'];

    for (const field of docFields) {
      const { data, error } = await cadastrosForTenantQuery(supabase, tenantId, 'id')
        .eq(field, buyer.document)
        .limit(1)
        .maybeSingle();
      if (!error && data?.id) return data.id;
    }

    const { data: rows, error: rowsError } = await cadastrosForTenantQuery(
      supabase,
      tenantId,
      'id, cpf, cnpj',
    )
      .or('cpf.not.is.null,cnpj.not.is.null')
      .limit(1000);

    if (!rowsError && rows?.length) {
      const match = rows.find((row) =>
        normalizeDocument(row.cpf) === buyer.document
        || normalizeDocument(row.cnpj) === buyer.document,
      );
      if (match?.id) return match.id;
    }
  }

  return findCadastroByContact(supabase, tenantId, buyer);
}

async function createBuyerClient(supabase, tenantId, buyer, order) {
  const originLabel = order.marketplace === 'ploomes' ? 'Ploomes' : 'Nuvemshop';
  const displayName = buyer.name || `Cliente ${originLabel} #${order.number || order.id}`;
  const tipoPessoa = buyer.document?.length === 14 ? 'Juridica' : 'Fisica';
  const emailPrefix = order.marketplace === 'ploomes' ? 'pl' : 'nv';
  const email = buyer.email || `${emailPrefix}-${order.id}@importado.azoup.local`;

  const cadastroPayload = {
    cliente_id: tenantId,
    nome: displayName,
    tipo_pessoa: tipoPessoa,
    observacoes: buildBuyerObservacao(order, buyer),
    ativo: true,
  };

  if (buyer.document?.length === 11) cadastroPayload.cpf = buyer.document;
  if (buyer.document?.length === 14) cadastroPayload.cnpj = buyer.document;

  const { data: cadastro, error: cadastroError } = await supabase
    .from('clientes_cadastros')
    .insert(cadastroPayload)
    .select('id')
    .single();

  if (cadastroError || !cadastro?.id) {
    throw new Error(
      `Não foi possível cadastrar o cliente do pedido: ${cadastroError?.message || 'erro desconhecido'}`,
    );
  }

  const cadastroId = cadastro.id;

  const { error: contatoError } = await supabase
    .from('cliente_contato')
    .insert({
      cadastro_id: cadastroId,
      contato: displayName,
      email,
      numero: buyer.phone || null,
      principal: true,
    });

  if (contatoError) {
    throw new Error(
      `Não foi possível cadastrar o contato do cliente: ${contatoError.message}`,
    );
  }

  const address = extractOrderAddress(order);
  if (address) {
    const { error: enderecoError } = await supabase
      .from('cliente_endereco')
      .insert({
        cadastro_id: cadastroId,
        cep: address.cep,
        rua: address.rua,
        numero: address.numero,
        complemento: address.complemento,
        bairro: address.bairro,
        estado: address.estado,
        principal: true,
      });

    if (enderecoError) {
      console.warn(
        `[marketplaceOrderSync] Endereço não cadastrado para cliente ${cadastroId}:`,
        enderecoError.message,
      );
    }
  }

  return cadastroId;
}

async function resolveBuyerClientId(clienteId, order, ctx = null) {
  const supabase = requireSupabaseAdmin();
  const buyer = extractOrderBuyer(order);
  const integration = ctx?.integration;
  const isPloomes = integration?.marketplace === 'ploomes' && buyer.externalCustomerId;

  if (isPloomes) {
    const { findPloomesCustomerMap, savePloomesCustomerMap } = await import('./ploomesSync.js');
    const mappedId = await findPloomesCustomerMap(clienteId, integration.id, buyer.externalCustomerId);
    if (mappedId) return mappedId;

    const existingId = await findExistingBuyerClient(supabase, clienteId, buyer);
    if (existingId) {
      await savePloomesCustomerMap({
        clienteId,
        integracaoId: integration.id,
        cadastroId: existingId,
        externalContactId: buyer.externalCustomerId,
      });
      return existingId;
    }

    const createdId = await createBuyerClient(supabase, clienteId, buyer, order);
    await savePloomesCustomerMap({
      clienteId,
      integracaoId: integration.id,
      cadastroId: createdId,
      externalContactId: buyer.externalCustomerId,
    });
    return createdId;
  }

  const existingId = await findExistingBuyerClient(supabase, clienteId, buyer);
  if (existingId) return existingId;

  return createBuyerClient(supabase, clienteId, buyer, order);
}

function getOrderCustomerFields(order) {
  const buyer = extractOrderBuyer(order);
  return {
    customerName: buyer.name || order.contact_name || order.billing_name || null,
    customerEmail: buyer.email || order.contact_email || null,
  };
}

function shouldImportOrder(order, integration) {
  return shouldImportMarketplaceOrder(order, integration);
}

async function fetchExternalOrder(integration, externalOrderId) {
  if (integration.marketplace === 'ploomes') {
    const { getNormalizedPloomesOrder } = await import('./ploomesClient.js');
    return getNormalizedPloomesOrder(integration.access_token, externalOrderId);
  }
  if (integration.marketplace === 'tray') {
    if (!isTrayIntegrationEnabled()) {
      throw new Error('Integração Tray temporariamente desabilitada.');
    }
    const {
      getTrayOrder,
      normalizeTrayOrder,
      resolveTrayIntegration,
    } = await import('./trayClient.js');
    const trayIntegration = await resolveTrayIntegration(integration);
    const raw = await getTrayOrder(
      trayIntegration.api_address,
      trayIntegration.access_token,
      externalOrderId,
    );
    return normalizeTrayOrder(raw);
  }

  const creds = requireNuvemshopCredentials();
  return getOrder(
    integration.store_id,
    integration.access_token,
    externalOrderId,
    creds,
  );
}

async function listExternalOrders(integration) {
  if (integration.marketplace === 'ploomes') {
    const { listNormalizedPloomesOrders } = await import('./ploomesClient.js');
    return listNormalizedPloomesOrders(integration.access_token);
  }
  if (integration.marketplace === 'tray') {
    if (!isTrayIntegrationEnabled()) {
      return [];
    }
    const {
      listAllTrayOrders,
      normalizeTrayOrder,
      resolveTrayIntegration,
    } = await import('./trayClient.js');
    const trayIntegration = await resolveTrayIntegration(integration);
    const orders = await listAllTrayOrders(
      trayIntegration.api_address,
      trayIntegration.access_token,
      { maxPages: 10 },
    );
    return orders.map((order) => normalizeTrayOrder(order));
  }

  const creds = requireNuvemshopCredentials();
  return listAllOrders(
    integration.store_id,
    integration.access_token,
    { payment_status: 'any', per_page: 50, maxPages: 10 },
    creds,
  );
}

function getOrderMarketplaceMeta(integration) {
  const marketplace = integration?.marketplace || DEFAULT_MARKETPLACE;
  if (marketplace === 'tray') return { marketplace, label: 'Tray', prefix: 'TR' };
  if (marketplace === 'ploomes') return { marketplace, label: 'Ploomes', prefix: 'PL' };
  return { marketplace, label: 'Nuvemshop', prefix: 'NV' };
}

async function buildVendaItems(order, mapCatalog, supabase) {
  const grouped = new Map();
  const unmapped = [];

  for (const line of order.products || []) {
    const map = resolveMapForOrderLine(line, mapCatalog);
    const quantity = parseMoney(line.quantity) || 1;
    const unitPrice = parseMoney(line.price);

    if (!map?.produto_id || !map?.produto_cor_tamanho_id) {
      unmapped.push(line.name || line.sku || line.variant_id || 'Item');
      continue;
    }

    const note = String(line.item_note || '').trim();
    const splitPloomesLine = line.item_note != null || line.ploomes_part || line.ploomes_sem_grade;
    const key = splitPloomesLine
      ? `${map.produto_cor_tamanho_id}|${unitPrice}|${note}`
      : map.produto_cor_tamanho_id;
    if (grouped.has(key)) {
      const prev = grouped.get(key);
      prev.quantidade += quantity;
      prev.valor_total += unitPrice * quantity;
    } else {
      grouped.set(key, {
        produto_id: map.produto_id,
        produto_cor_tamanho_id: map.produto_cor_tamanho_id,
        quantidade: quantity,
        valor_unitario: unitPrice,
        valor_total: unitPrice * quantity,
        observacao: note || null,
      });
    }
  }

  if (grouped.size === 0) {
    throw new Error(
      unmapped.length
        ? `Nenhum item vinculado ao catálogo Azoup. Produtos: ${unmapped.slice(0, 3).join(', ')}`
        : 'Pedido sem itens.',
    );
  }

  const variacaoIds = [...new Set([...grouped.values()].map((item) => item.produto_cor_tamanho_id))];
  const { data: variacoes } = await supabase
    .from('produto_cor_tamanho')
    .select('id, cor, tamanho')
    .in('id', variacaoIds);

  const variacaoById = new Map((variacoes || []).map((v) => [v.id, v]));

  const items = [...grouped.values()].map((item) => {
    const variacao = variacaoById.get(item.produto_cor_tamanho_id);
    return {
      ...item,
      cor: variacao?.cor || 'Único',
      tamanho: variacao?.tamanho || 'Único',
      valor_unitario_base: item.valor_unitario,
      quantidade_expedicao: 0,
    };
  });

  return { items, unmapped };
}

async function findVendaByCodigo(supabase, clienteId, codigoPedido) {
  if (!codigoPedido) return null;
  const { data, error } = await supabase
    .from('venda')
    .select('id, codigo_pedido, valor_total, created_at')
    .eq('cliente_id_tenant', clienteId)
    .eq('codigo_pedido', codigoPedido)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

function isPloomesPedidoDuplicado(error) {
  return String(error?.message || error || '').includes('idx_venda_codigo_pedido_tenant_unique');
}

async function upsertOrderMap(clienteId, payload) {
  const supabase = requireSupabaseAdmin();
  const marketplace = payload.marketplace || DEFAULT_MARKETPLACE;
  const { data, error } = await supabase
    .from('marketplace_pedido_map')
    .upsert({
      ...payload,
      cliente_id: clienteId,
      marketplace,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'cliente_id,marketplace,external_order_id' })
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

function foldCatalogName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function ploomesSaleTotal(order, itemsTotal, frete, desconto) {
  const base = parseMoney(order.total) || itemsTotal;
  const geral = parseMoney(order.total_geral);
  if (geral > 0 && Math.abs(geral - (base + frete)) < 0.05) return Math.round(geral * 100) / 100;
  if (geral > 0 && Math.abs(geral - base) < 0.05) return Math.round(geral * 100) / 100;
  return Math.round((base + frete - (parseMoney(order.total) ? 0 : desconto)) * 100) / 100;
}

function combineProductNotes(notes) {
  const unique = [];
  for (const note of notes) {
    const text = String(note || '').trim();
    if (text && !unique.includes(text)) unique.push(text);
  }
  return unique.join('\n\n') || null;
}

function parseIntervalosPagamento(condicao) {
  const raw = condicao?.intervalos_dias != null && String(condicao.intervalos_dias).trim() !== ''
    ? String(condicao.intervalos_dias).trim()
    : condicao?.intervalo_dias;
  if (raw == null || raw === '') return [0];
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return [raw];
  const parts = String(raw).split('/').map((part) => part.trim());
  if (!parts.length || parts.some((part) => !/^\d+$/.test(part))) return [0];
  return parts.map((part) => Number(part));
}

function isoFromDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parcelasDaForma(valor, quantidade, intervalos, dataBase) {
  const n = Math.max(1, parseInt(quantidade, 10) || 1);
  const total = Number(valor) || 0;
  if (total <= 0) return [];
  const base = Math.floor((total * 100) / n) / 100;
  const start = dataBase instanceof Date && !Number.isNaN(dataBase.getTime()) ? dataBase : new Date();
  let cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const rows = [];
  for (let i = 1; i <= n; i += 1) {
    const dias = intervalos[Math.min(i - 1, intervalos.length - 1)] || 0;
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + dias);
    const valorParcela = i < n ? base : Math.round((total - base * (n - 1)) * 100) / 100;
    rows.push({
      numero_parcela: i,
      valor_parcela: valorParcela,
      percentual: total > 0 ? Math.round((valorParcela / total) * 10000) / 100 : 0,
      data_vencimento: isoFromDate(cursor),
    });
  }
  return rows;
}

async function loadPloomesSaleCatalogs(supabase, clienteId, ctx) {
  if (ctx.ploomesCatalogs) return ctx.ploomesCatalogs;
  const [vendedores, tipos, condicoes] = await Promise.all([
    supabase
      .from('vendedor_pdv')
      .select('id, nome, email, usuario_id, ativo')
      .eq('cliente_id', clienteId),
    supabase
      .from('tipo_pagamento')
      .select('id, descricao')
      .eq('cliente_id', clienteId)
      .eq('ativo', true),
    supabase
      .from('condicao_pagamento')
      .select('id, descricao, intervalo_dias, intervalos_dias, parcelas_padrao')
      .eq('cliente_id', clienteId)
      .eq('ativo', true),
  ]);
  let condRows = condicoes.data || [];
  if (condicoes.error && /intervalos_dias/i.test(String(condicoes.error.message || ''))) {
    const retry = await supabase
      .from('condicao_pagamento')
      .select('id, descricao, intervalo_dias, parcelas_padrao')
      .eq('cliente_id', clienteId)
      .eq('ativo', true);
    if (retry.error) throw retry.error;
    condRows = retry.data || [];
  } else if (condicoes.error) {
    throw condicoes.error;
  }
  if (vendedores.error) throw vendedores.error;
  if (tipos.error) throw tipos.error;
  ctx.ploomesCatalogs = {
    vendedores: vendedores.data || [],
    tipos: tipos.data || [],
    condicoes: condRows,
  };
  return ctx.ploomesCatalogs;
}

function catalogKey(value) {
  return foldCatalogName(value)
    .replace(/[%/.,;:()\-]/g, ' ')
    .replace(/\be\b/g, ' ')
    .replace(/(\d)\s+([a-z])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchCatalogRow(rows, label, field = 'descricao') {
  const target = foldCatalogName(label);
  if (!target) return null;
  const exact = (rows || []).filter((row) => foldCatalogName(row[field]) === target);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return exact.find((row) => row.ativo !== false) || exact[0];
  const loose = catalogKey(label);
  const near = (rows || []).filter((row) => catalogKey(row[field]) === loose);
  if (near.length === 1) return near[0];
  if (near.length > 1) return near.find((row) => row.ativo !== false) || near[0];
  return null;
}

function parcelasDoTexto(text) {
  const vezes = String(text || '').match(/(\d+)\s*(?:vezes|x)\b/i);
  if (vezes) return Math.max(1, Number(vezes[1]) || 1);
  const pcts = String(text || '').match(/\d+(?:[.,]\d+)?\s*%/g) || [];
  if (pcts.length >= 2) return pcts.length;
  return 1;
}

function intervaloDoTexto(text) {
  const ddl = String(text || '').match(/(\d+)\s*ddl/i);
  if (ddl) return Number(ddl[1]) || 0;
  const dias = String(text || '').match(/(\d+)\s*dias/i);
  if (dias && parcelasDoTexto(text) === 1) return Number(dias[1]) || 0;
  return 0;
}

async function ensureCatalogRow(supabase, table, clienteId, rows, label, extra) {
  const found = matchCatalogRow(rows, label);
  if (found || !String(label || '').trim()) return found;
  const payload = {
    cliente_id: clienteId,
    descricao: String(label).trim().slice(0, 180),
    ativo: true,
    ...extra,
  };
  const { data, error } = await supabase.from(table).insert(payload).select('*').single();
  if (error) {
    const { data: again } = await supabase
      .from(table)
      .select('*')
      .eq('cliente_id', clienteId)
      .eq('ativo', true);
    const retry = matchCatalogRow(again || [], label);
    if (retry) {
      rows.push(retry);
      return retry;
    }
    console.warn(`[ploomes] ${table}:`, error.message);
    return null;
  }
  rows.push(data);
  return data;
}

export async function applyPloomesSaleFields(clienteId, vendaId, order, ctx) {
  const supabase = requireSupabaseAdmin();
  const { data: venda, error } = await supabase
    .from('venda')
    .select('id, frete, prazo_entrega, vendedor_id, vendedor_pdv_id, modalidade_frete, valor_total, desconto_valor, observacao')
    .eq('id', vendaId)
    .maybeSingle();
  if (error) throw error;
  if (!venda) return;

  const catalogs = await loadPloomesSaleCatalogs(supabase, clienteId, ctx);
  const patch = {};
  const frete = parseMoney(order.shipping);
  if (frete > 0 && !(parseMoney(venda.frete) > 0)) patch.frete = frete;
  if (order.delivery_date && !String(venda.prazo_entrega || '').trim()) {
    patch.prazo_entrega = String(order.delivery_date).slice(0, 80);
  }
  if (order.freight_mode && !String(venda.modalidade_frete || '').trim()) {
    patch.modalidade_frete = order.freight_mode;
  }

  const seller = matchCatalogRow(catalogs.vendedores, order.owner_name, 'nome')
    || (order.owner_email
      ? (catalogs.vendedores || []).find((row) => foldCatalogName(row.email) === foldCatalogName(order.owner_email))
      : null);
  if (seller && !venda.vendedor_pdv_id) {
    patch.vendedor_pdv_id = seller.id;
    if (seller.usuario_id) patch.vendedor_id = seller.usuario_id;
  } else if (!seller && order.owner_name && !venda.vendedor_pdv_id) {
    const sellerNote = `Vendedor Ploomes: ${String(order.owner_name).trim()}`;
    if (!String(venda.observacao || '').includes(sellerNote)) {
      patch.observacao = `${String(patch.observacao || venda.observacao || '').trim()}\n${sellerNote}`.trim();
    }
  }

  const notes = String(order.notes_text || '').trim();
  const observacaoAtual = String(patch.observacao || venda.observacao || '');
  if (notes && !observacaoAtual.includes(notes.slice(0, 80))) {
    patch.observacao = `${observacaoAtual.trim()}\n${notes}`.trim();
  }

  if (patch.frete != null) {
    const { data: itens } = await supabase
      .from('venda_itens')
      .select('valor_total')
      .eq('venda_id', vendaId);
    const itemsTotal = (itens || []).reduce((sum, item) => sum + parseMoney(item.valor_total), 0);
    const desconto = parseMoney(venda.desconto_valor);
    patch.valor_total = Math.round((itemsTotal - desconto + patch.frete) * 100) / 100;
  }

  if (Object.keys(patch).length) {
    const { error: updateError } = await supabase.from('venda').update(patch).eq('id', vendaId);
    if (updateError) throw updateError;
  }

  await applyPloomesItemNotes(supabase, vendaId, order);
  await applyPloomesPayment(
    supabase,
    clienteId,
    vendaId,
    order,
    catalogs,
    patch.valor_total || parseMoney(venda.valor_total),
  );
}

async function applyPloomesItemNotes(supabase, vendaId, order) {
  const lines = (order.products || []).filter((line) => String(line.item_note || '').trim());
  if (!lines.length) return;

  const { data: itens, error } = await supabase
    .from('venda_itens')
    .select('id, produto_id, quantidade, valor_unitario, observacao, quantidade_expedicao')
    .eq('venda_id', vendaId);
  if (error) throw error;
  if (!itens?.length) return;

  const produtoIds = [...new Set(itens.map((item) => item.produto_id).filter(Boolean))];
  const { data: produtos } = await supabase.from('produtos').select('id, sku').in('id', produtoIds);
  const skuByProduto = new Map((produtos || []).map((row) => [String(row.id), String(row.sku || '').trim().toUpperCase()]));

  const unused = lines.map((line) => ({ line, used: false }));
  const notesByProduto = new Map();
  for (const item of itens) {
    const sku = skuByProduto.get(String(item.produto_id)) || '';
    const match = unused.find((entry) => {
      if (entry.used) return false;
      const lineSku = String(entry.line.sku || '').trim().toUpperCase();
      if (sku && lineSku && sku !== lineSku) return false;
      return Math.abs(parseMoney(entry.line.quantity) - parseMoney(item.quantidade)) < 0.001
        && Math.abs(parseMoney(entry.line.price) - parseMoney(item.valor_unitario)) < 0.02;
    }) || unused.find((entry) => !entry.used && String(entry.line.sku || '').trim().toUpperCase() === sku);
    if (!match) continue;
    match.used = true;
    const key = String(item.produto_id);
    if (!notesByProduto.has(key)) notesByProduto.set(key, []);
    notesByProduto.get(key).push(match.line.item_note);
  }

  for (const item of itens) {
    if (Number(item.quantidade_expedicao) > 0) continue;
    if (String(item.observacao || '').trim()) continue;
    const note = combineProductNotes(notesByProduto.get(String(item.produto_id)) || []);
    if (!note) continue;
    const { error: noteError } = await supabase.from('venda_itens').update({ observacao: note }).eq('id', item.id);
    if (noteError && !/observacao/i.test(String(noteError.message || ''))) throw noteError;
  }
}

async function applyPloomesPayment(supabase, clienteId, vendaId, order, catalogs, valorTotal) {
  if (!order.payment_type && !order.payment_terms) return;
  const tipo = await ensureCatalogRow(supabase, 'tipo_pagamento', clienteId, catalogs.tipos, order.payment_type, {});
  const condicaoLabel = order.payment_terms || order.payment_type;
  const condicao = await ensureCatalogRow(
    supabase,
    'condicao_pagamento',
    clienteId,
    catalogs.condicoes,
    condicaoLabel,
    {
      tipo_calculo: 'fixo',
      intervalo_dias: intervaloDoTexto(condicaoLabel),
      parcelas_padrao: parcelasDoTexto(condicaoLabel),
    },
  );

  const { data: existing, error } = await supabase
    .from('venda_forma_pagamento')
    .select('id, tipo_pagamento_id, condicao_pagamento_id')
    .eq('venda_id', vendaId)
    .limit(1);
  if (error) throw error;
  if (existing?.length) {
    const current = existing[0];
    const formaPatch = {};
    if (!current.tipo_pagamento_id && tipo?.id) formaPatch.tipo_pagamento_id = tipo.id;
    if (!current.condicao_pagamento_id && condicao?.id) formaPatch.condicao_pagamento_id = condicao.id;
    if (Object.keys(formaPatch).length) {
      await supabase.from('venda_forma_pagamento').update(formaPatch).eq('id', current.id);
    }
    return;
  }

  if (!condicao?.id) return;

  const valor = parseMoney(valorTotal);
  if (!(valor > 0)) return;
  const parcelasQtd = Math.max(
    1,
    parseInt(condicao.parcelas_padrao, 10) || parcelasDoTexto(condicaoLabel),
  );
  const descricao = [order.payment_type, order.payment_terms].filter(Boolean).join(' · ') || null;

  const { data: forma, error: formaError } = await supabase
    .from('venda_forma_pagamento')
    .insert({
      venda_id: vendaId,
      condicao_pagamento_id: condicao.id,
      tipo_pagamento_id: tipo?.id || null,
      valor,
      descricao,
      quantidade_parcelas: parcelasQtd,
    })
    .select('id')
    .single();
  if (formaError) {
    console.warn('[ploomes] forma de pagamento:', formaError.message);
    return;
  }

  const baseDate = order.created_at ? new Date(order.created_at) : new Date();
  const parcelas = parcelasDaForma(valor, parcelasQtd, parseIntervalosPagamento(condicao), baseDate);
  if (!parcelas.length) return;
  const payload = parcelas.map((parcela) => ({
    venda_forma_pagamento_id: forma.id,
    ...parcela,
  }));
  const inserted = await supabase.from('venda_parcela').insert(payload);
  if (inserted.error && /percentual/i.test(String(inserted.error.message || ''))) {
    const retry = await supabase.from('venda_parcela').insert(payload.map(({ percentual, ...rest }) => rest));
    if (retry.error) console.warn('[ploomes] parcelas:', retry.error.message);
  } else if (inserted.error) {
    console.warn('[ploomes] parcelas:', inserted.error.message);
  }
}

async function importOrderToVenda(clienteId, order, ctx) {
  const supabase = requireSupabaseAdmin();
  const externalOrderId = String(order.id);
  const existing = ctx.existingMaps.get(externalOrderId);

  if (existing?.venda_id) {
    if ((ctx.integration?.marketplace || DEFAULT_MARKETPLACE) === 'ploomes') {
      await applyPloomesSaleFields(clienteId, existing.venda_id, order, ctx);
    }
    return { skipped: true, map: existing, reason: 'already_imported' };
  }

  const { items, unmapped } = await buildVendaItems(order, ctx.mapCatalog, supabase);
  const itemsTotal = items.reduce((sum, item) => sum + item.valor_total, 0);
  const isPloomes = (ctx.integration?.marketplace || DEFAULT_MARKETPLACE) === 'ploomes';
  const frete = isPloomes
    ? parseMoney(order.shipping)
    : parseMoney(order.shipping_cost_customer ?? order.shipping_cost ?? order.shipping);
  const desconto = isPloomes ? parseMoney(order.discount) : 0;
  const orderTotal = isPloomes
    ? ploomesSaleTotal(order, itemsTotal, frete, desconto)
    : (parseMoney(order.total) || itemsTotal);

  const buyerClientId = await resolveBuyerClientId(clienteId, order, ctx);
  const buyer = extractOrderBuyer(order);
  const { customerName, customerEmail } = getOrderCustomerFields(order);
  const externalOrderNumber = String(order.number ?? '');
  const { label: marketplaceLabel, prefix: orderPrefix, marketplace } = getOrderMarketplaceMeta(ctx.integration);

  let observacao = [
    `Marketplace ${marketplaceLabel} · Pedido #${externalOrderNumber}`,
    `(ID ${externalOrderId})`,
  ].join(' ');
  if (customerName || customerEmail) {
    observacao += ` · Cliente: ${customerName}${customerEmail ? ` <${customerEmail}>` : ''}`;
  }
  if (buyer.document) {
    observacao += ` · ${buyer.document.length === 14 ? 'CNPJ' : 'CPF'}: ${buyer.document}`;
  }
  if (unmapped.length) {
    observacao += ` · Itens não vinculados: ${unmapped.join(', ')}`;
  }
  if (isPloomes && (order.products || []).some((line) => line.ploomes_sem_grade)) {
    observacao += '\nO Ploomes não informou a grade deste item. A quantidade entrou na cor da peça, no tamanho Único.';
  }
  if (isPloomes) {
    const notes = [order.description, order.internal_comments, order.notes_text]
      .map((text) => String(text || '').trim())
      .filter(Boolean);
    if (notes.length) observacao += `\n${notes.join('\n')}`;
  }

  let carrierFields = {};
  if (isPloomes && order.carrier_document) {
    const carriers = await loadActiveCarriers(supabase, clienteId, ctx);
    const carrier = matchCarrierByCnpj(carriers, order.carrier_document);
    if (carrier) {
      carrierFields = {
        transportadora_cnpj: clipText(carrier.transportadora_cnpj, 18),
        transportadora_razao_social: clipText(carrier.transportadora_razao_social, 120),
        transportadora_ie: clipText(carrier.transportadora_ie, 20),
        transportadora_uf: clipText(String(carrier.transportadora_uf || '').toUpperCase(), 2),
      };
    } else {
      observacao += `\nTransportadora CNPJ ${formatCnpj(order.carrier_document)} não está cadastrada no Azoup.`;
    }
  } else if (isPloomes && String(order.carrier_name || '').trim()) {
    observacao += `\nA transportadora "${String(order.carrier_name).trim()}" veio sem CNPJ no Ploomes.`;
  }

  const codigoPedido = `${orderPrefix}-${externalOrderNumber || externalOrderId}`;
  if (isPloomes) {
    const existingVenda = await findVendaByCodigo(supabase, clienteId, codigoPedido);
    if (existingVenda) {
      await applyPloomesSaleFields(clienteId, existingVenda.id, order, ctx);
      const map = await upsertOrderMap(clienteId, {
        marketplace,
        integracao_id: ctx.integration?.id || null,
        external_order_id: externalOrderId,
        external_order_number: externalOrderNumber,
        venda_id: existingVenda.id,
        payment_status: order.payment_status || null,
        order_status: order.status || null,
        sync_status: 'imported',
        error_message: null,
        order_total: orderTotal,
        customer_name: customerName || null,
        customer_email: customerEmail || null,
        customer_document: buyer.document || null,
        order_created_at: parseOrderDate(order),
        imported_at: new Date().toISOString(),
      });
      return { skipped: true, map, venda: existingVenda };
    }
  }

  const vendaPayload = {
    cliente_id_tenant: clienteId,
    empresa_id: ctx.empresaId,
    cliente_id: buyerClientId,
    tipo: PEDIDO_APROVADO,
    etapa: PEDIDO_APROVADO,
    codigo_pedido: codigoPedido,
    valor_total: orderTotal,
    frete,
    desconto_valor: desconto,
    ...(desconto > 0 ? { desconto_tipo: 'valor' } : {}),
    ...(isPloomes && order.delivery_date ? { prazo_entrega: order.delivery_date } : {}),
    ...(isPloomes && order.freight_mode ? { modalidade_frete: order.freight_mode } : {}),
    ...carrierFields,
    observacao,
    vendedor_id: ctx.usuarioId || null,
    tabela_preco_id: ctx.integration?.tabela_preco_id || null,
  };

  const { data: venda, error: vendaError } = await supabase
    .from('venda')
    .insert(vendaPayload)
    .select('id, codigo_pedido, valor_total, created_at')
    .single();

  if (vendaError) throw vendaError;

  const vendaItems = items.map((item) => ({
    venda_id: venda.id,
    produto_id: item.produto_id,
    produto_cor_tamanho_id: item.produto_cor_tamanho_id,
    cor: item.cor,
    tamanho: item.tamanho,
    quantidade: item.quantidade,
    valor_unitario: item.valor_unitario,
    valor_unitario_base: item.valor_unitario_base,
    valor_total: item.valor_total,
    quantidade_expedicao: 0,
    ...(item.observacao ? { observacao: item.observacao } : {}),
  }));

  const { error: itemsError } = await supabase.from('venda_itens').insert(vendaItems);
  if (itemsError) {
    await supabase.from('venda').delete().eq('id', venda.id);
    throw itemsError;
  }

  if (isPloomes) {
    await applyPloomesSaleFields(clienteId, venda.id, order, ctx);
  }

  if (isPloomes && order.image_urls?.length) {
    const { attachPloomesSaleImages } = await import('./ploomesSaleImages.js');
    const images = await attachPloomesSaleImages({
      clienteId,
      vendaId: venda.id,
      urls: order.image_urls,
    });
    if (images.failed > 0) {
      observacao += `\n${images.failed} imagem(ns) das observações não foram anexadas.`;
      await supabase.from('venda').update({ observacao }).eq('id', venda.id);
    }
  }

  const map = await upsertOrderMap(clienteId, {
    marketplace,
    integracao_id: ctx.integration?.id || null,
    external_order_id: externalOrderId,
    external_order_number: externalOrderNumber,
    venda_id: venda.id,
    payment_status: order.payment_status || null,
    order_status: order.status || null,
    sync_status: unmapped.length ? 'partial' : 'imported',
    error_message: unmapped.length
      ? `Importado parcialmente. Itens não vinculados: ${unmapped.join(', ')}`
      : null,
    order_total: orderTotal,
    customer_name: customerName || null,
    customer_email: customerEmail || null,
    customer_document: buyer.document || null,
    order_created_at: parseOrderDate(order),
    imported_at: new Date().toISOString(),
  });

  await logOrderSync(clienteId, 'import_order', 'success', {
    integracao_id: ctx.integration?.id || null,
    loja_nome: ctx.integration?.nome || ctx.integration?.store_name || null,
    payload: {
      external_order_id: externalOrderId,
      venda_id: venda.id,
      cliente_cadastro_id: buyerClientId,
    },
  });

  return { skipped: false, map, venda };
}

function formatOrderRow(order, mapRow, integrationMeta = null) {
  const externalOrderId = String(order.id);
  const buyer = extractOrderBuyer(order);
  const { customerName, customerEmail } = getOrderCustomerFields(order);
  const imported = Boolean(mapRow?.venda_id);
  let syncStatus = 'pending';

  if (imported) {
    syncStatus = mapRow.sync_status === 'partial' ? 'partial' : 'imported';
  } else if (mapRow?.sync_status === 'error') {
    syncStatus = 'error';
  } else if (!shouldImportOrder(order, integrationMeta)) {
    syncStatus = 'waiting_import';
  }

  return {
    externalOrderId,
    integracaoId: mapRow?.integracao_id || integrationMeta?.id || null,
    storeName: integrationMeta?.nome || integrationMeta?.store_name || null,
    externalOrderNumber: String(order.number ?? mapRow?.external_order_number ?? ''),
    customerName: customerName || mapRow?.customer_name || '—',
    customerEmail: customerEmail || mapRow?.customer_email || '',
    customerDocument: buyer.document || mapRow?.customer_document || '',
    total: parseMoney(order.total) || parseMoney(mapRow?.order_total),
    paymentStatus: order.payment_status || mapRow?.payment_status || '',
    orderStatus: order.status || mapRow?.order_status || '',
    createdAt: parseOrderDate(order) || mapRow?.order_created_at || null,
    syncStatus,
    vendaId: mapRow?.venda_id || null,
    codigoPedido: mapRow?.venda_id
      ? (mapRow?.venda?.codigo_pedido || `${getOrderMarketplaceMeta(integrationMeta).prefix}-${order.number ?? mapRow.external_order_number}`)
      : null,
    errorMessage: mapRow?.error_message || null,
    itemsCount: (order.products || []).length,
  };
}

function formatStoredOrderRow(row) {
  return {
    externalOrderId: row.external_order_id,
    integracaoId: row.integracao_id || null,
    storeName: row.integracao?.nome || row.integracao?.store_name || null,
    externalOrderNumber: row.external_order_number || '',
    customerName: row.customer_name || '—',
    customerEmail: row.customer_email || '',
    customerDocument: row.customer_document || '',
    total: parseMoney(row.order_total),
    paymentStatus: row.payment_status || '',
    orderStatus: row.order_status || '',
    createdAt: row.order_created_at,
    syncStatus: row.venda_id
      ? (row.sync_status === 'partial' ? 'partial' : 'imported')
      : (row.sync_status === 'pending' ? 'waiting_import' : (row.sync_status || 'error')),
    vendaId: row.venda_id,
    codigoPedido: row.venda?.codigo_pedido || (row.venda_id
      ? `${getOrderMarketplaceMeta(row.integracao || { marketplace: row.marketplace }).prefix}-${row.external_order_number}`
      : null),
    errorMessage: row.error_message,
    itemsCount: null,
  };
}

async function buildOrderSyncContext(clienteId, integration, options = {}) {
  const supabase = requireSupabaseAdmin();
  const marketplace = integration?.marketplace || DEFAULT_MARKETPLACE;
  const [mapCatalog, existingMapsList, empresaId] = await Promise.all([
    loadProductMaps(clienteId, integration?.id, marketplace),
    supabase
      .from('marketplace_pedido_map')
      .select('*')
      .eq('cliente_id', clienteId)
      .eq('marketplace', marketplace),
    resolveEmpresaId(clienteId),
  ]);

  if (!empresaId) {
    throw new Error('Empresa não configurada para este tenant. Cadastre uma empresa no Azoup.');
  }

  const existingMaps = new Map(
    (existingMapsList.data || []).map((row) => [String(row.external_order_id), row]),
  );

  return {
    integration,
    mapCatalog,
    existingMaps,
    empresaId,
    usuarioId: options.usuarioId || null,
  };
}

function rememberSkuFallback(mapCatalog, taken, variation, produto) {
  if (!variation || taken.has(variation.id)) return;
  const sku = String(variation.sku_variacao || produto?.sku || '').trim().toLowerCase();
  if (!sku || mapCatalog.bySku.has(sku)) return;
  mapCatalog.bySku.set(sku, [{
    produto_id: produto.id,
    produto_cor_tamanho_id: variation.id,
    external_variant_id: null,
    external_product_id: null,
    produto_cor_tamanho: variation,
    produtos: produto,
  }]);
}

async function attachUnmappedSkuFallbacks(clienteId, mapCatalog, orders) {
  const needed = [];
  const seen = new Set();
  for (const order of orders || []) {
    for (const item of order.products || []) {
      const sku = String(item.sku || '').trim();
      const key = sku.toLowerCase();
      if (!sku || seen.has(key) || mapCatalog.bySku.has(key)) continue;
      seen.add(key);
      needed.push(sku);
    }
  }
  if (!needed.length) return;

  const supabase = requireSupabaseAdmin();
  const taken = new Set((mapCatalog.rows || []).map((row) => row.produto_cor_tamanho_id).filter(Boolean));
  for (let index = 0; index < needed.length; index += 40) {
    const chunk = needed.slice(index, index + 40);
    const { data: produtos, error } = await supabase
      .from('produtos')
      .select('id, nome, sku, produto_cor_tamanho (id, sku_variacao, cor, tamanho)')
      .eq('cliente_id', clienteId)
      .in('sku', chunk);
    if (error) throw error;

    const { data: byVariation, error: variationError } = await supabase
      .from('produtos')
      .select('id, nome, sku, produto_cor_tamanho!inner (id, sku_variacao, cor, tamanho)')
      .eq('cliente_id', clienteId)
      .in('produto_cor_tamanho.sku_variacao', chunk);
    if (variationError) throw variationError;

    for (const produto of produtos || []) {
      for (const variation of produto.produto_cor_tamanho || []) {
        if (String(variation.sku_variacao || '').trim()) continue;
        rememberSkuFallback(mapCatalog, taken, variation, produto);
      }
    }
    for (const produto of byVariation || []) {
      for (const variation of produto.produto_cor_tamanho || []) {
        rememberSkuFallback(mapCatalog, taken, variation, produto);
      }
    }
  }
}

async function processOrderForImport(clienteId, order, ctx) {
  const externalOrderId = String(order.id);
  const existing = ctx.existingMaps.get(externalOrderId);
  const buyer = extractOrderBuyer(order);
  const { customerName, customerEmail } = getOrderCustomerFields(order);

  if (!shouldImportOrder(order, ctx.integration)) {
    if (!existing) {
      const map = await upsertOrderMap(clienteId, {
        marketplace: ctx.integration?.marketplace || DEFAULT_MARKETPLACE,
        integracao_id: ctx.integration?.id || null,
        external_order_id: externalOrderId,
        external_order_number: String(order.number ?? ''),
        venda_id: null,
        payment_status: order.payment_status || null,
        order_status: order.status || null,
        sync_status: 'pending',
        error_message: null,
        order_total: parseMoney(order.total),
        customer_name: customerName,
        customer_email: customerEmail,
        customer_document: buyer.document || null,
        order_created_at: parseOrderDate(order),
      });
      ctx.existingMaps.set(externalOrderId, map);
    }
    return { action: 'waiting' };
  }

  if (existing?.venda_id) {
    if ((ctx.integration?.marketplace || DEFAULT_MARKETPLACE) === 'ploomes') {
      await applyPloomesSaleFields(clienteId, existing.venda_id, order, ctx);
    }
    return { action: 'skipped', map: existing };
  }

  if (existing?.sync_status === 'error') {
    await upsertOrderMap(clienteId, {
      marketplace: ctx.integration?.marketplace || existing.marketplace || DEFAULT_MARKETPLACE,
      integracao_id: ctx.integration?.id || existing.integracao_id || null,
      external_order_id: externalOrderId,
      external_order_number: String(order.number ?? existing.external_order_number ?? ''),
      venda_id: null,
      payment_status: order.payment_status || existing.payment_status || null,
      order_status: order.status || existing.order_status || null,
      sync_status: 'pending',
      error_message: null,
      order_total: parseMoney(order.total) || existing.order_total || 0,
      customer_name: customerName || existing.customer_name || null,
      customer_email: customerEmail || existing.customer_email || null,
      customer_document: buyer.document || existing.customer_document || null,
      order_created_at: parseOrderDate(order) || existing.order_created_at || null,
    });
  }

  try {
    const result = await importOrderToVenda(clienteId, order, ctx);
    if (result.skipped) {
      if (result.map) ctx.existingMaps.set(externalOrderId, result.map);
      return { action: 'skipped', map: result.map };
    }
    ctx.existingMaps.set(externalOrderId, result.map);
    return { action: 'imported', map: result.map, venda: result.venda };
  } catch (err) {
    if ((ctx.integration?.marketplace || DEFAULT_MARKETPLACE) === 'ploomes' && isPloomesPedidoDuplicado(err)) {
      const codigoPedido = `PL-${String(order.number ?? '')}`;
      const existingVenda = await findVendaByCodigo(requireSupabaseAdmin(), clienteId, codigoPedido);
      if (existingVenda) {
        await applyPloomesSaleFields(clienteId, existingVenda.id, order, ctx);
        const map = await upsertOrderMap(clienteId, {
          marketplace: 'ploomes',
          integracao_id: ctx.integration?.id || null,
          external_order_id: externalOrderId,
          external_order_number: String(order.number ?? ''),
          venda_id: existingVenda.id,
          payment_status: order.payment_status || null,
          order_status: order.status || null,
          sync_status: 'imported',
          error_message: null,
          order_total: parseMoney(order.total),
          customer_name: customerName,
          customer_email: customerEmail,
          customer_document: buyer.document || null,
          order_created_at: parseOrderDate(order),
          imported_at: new Date().toISOString(),
        });
        ctx.existingMaps.set(externalOrderId, map);
        return { action: 'skipped', map };
      }
    }
    const map = await upsertOrderMap(clienteId, {
      marketplace: ctx.integration?.marketplace || DEFAULT_MARKETPLACE,
      integracao_id: ctx.integration?.id || null,
      external_order_id: externalOrderId,
      external_order_number: String(order.number ?? ''),
      venda_id: null,
      payment_status: order.payment_status || null,
      order_status: order.status || null,
      sync_status: 'error',
      error_message: err.message,
      order_total: parseMoney(order.total),
      customer_name: customerName,
      customer_email: customerEmail,
      customer_document: buyer.document || null,
      order_created_at: parseOrderDate(order),
    });
    ctx.existingMaps.set(externalOrderId, map);

    await logOrderSync(clienteId, 'import_order', 'error', {
      integracao_id: ctx.integration?.id || null,
      loja_nome: ctx.integration?.nome || ctx.integration?.store_name || null,
      error_message: err.message,
      payload: { external_order_id: externalOrderId, integracao_id: ctx.integration?.id || null },
    });

    return { action: 'error', error: err.message, map };
  }
}

async function syncOrdersForIntegration(clienteId, integrationRow, options = {}) {
  const integration = await getIntegrationById(clienteId, integrationRow.id);
  if (!integration) {
    throw new Error(`Loja ${integrationRow.nome || integrationRow.id} não encontrada ou desconectada.`);
  }

  const ctx = await buildOrderSyncContext(clienteId, integration, options);
  const externalOrders = await listExternalOrders(integration);
  if ((integration.marketplace || DEFAULT_MARKETPLACE) === 'ploomes') {
    await attachUnmappedSkuFallbacks(clienteId, ctx.mapCatalog, externalOrders);
    try {
      const { linkPloomesSalePieces } = await import('./ploomesSync.js');
      await linkPloomesSalePieces(clienteId, integration, externalOrders, ctx.mapCatalog);
    } catch (err) {
      console.warn('[ploomes] vínculo de peças:', err.message);
    }
    try {
      const { syncPloomesFornecedores } = await import('./ploomesFornecedor.js');
      await syncPloomesFornecedores(clienteId, integration.access_token);
    } catch (err) {
      console.warn('[ploomes] fornecedores:', err.message);
    }
  }

  const summary = { imported: 0, skipped: 0, errors: 0, waiting: 0 };
  const orders = [];

  for (const order of externalOrders) {
    const result = await processOrderForImport(clienteId, order, ctx);
    if (result.action === 'imported') summary.imported += 1;
    else if (result.action === 'skipped') summary.skipped += 1;
    else if (result.action === 'error') summary.errors += 1;
    else if (result.action === 'waiting') summary.waiting += 1;

    orders.push(formatOrderRow(
      order,
      ctx.existingMaps.get(String(order.id)),
      integration,
    ));
  }

  await logIntegracaoEvent(clienteId, {
    categoria: 'pedido',
    nivel: summary.errors > 0 ? 'warning' : 'success',
    acao: 'order_sync_batch',
    titulo: `Sincronização de pedidos — ${integration.nome || integration.store_name}`,
    integracaoId: integration.id,
    lojaNome: integration.nome || integration.store_name,
    mensagem: `${summary.imported} importado(s), ${summary.skipped} já existente(s), ${summary.waiting} aguardando regra, ${summary.errors} erro(s).`,
    payload: summary,
    usuarioId: options.usuarioId || null,
  });

  return { orders, summary };
}

export async function importMarketplaceOrderFromWebhook(clienteId, externalOrderId, { integration }) {
  const order = await fetchExternalOrder(integration, externalOrderId);

  const ctx = await buildOrderSyncContext(clienteId, integration, {});
  if ((integration?.marketplace || DEFAULT_MARKETPLACE) === 'ploomes') {
    const { linkPloomesSalePieces } = await import('./ploomesSync.js');
    await linkPloomesSalePieces(clienteId, integration, [order], ctx.mapCatalog);
  }
  const result = await processOrderForImport(clienteId, order, ctx);

  return {
    ...result,
    externalOrderId: String(order.id),
    vendaId: result.map?.venda_id || null,
  };
}

function formatVendaCliente(cliente) {
  if (!cliente) return null;

  const contacts = Array.isArray(cliente.cliente_contato) ? cliente.cliente_contato : [];
  const primary = contacts.find((contact) => contact.principal) || contacts[0];

  return {
    id: cliente.id,
    nome: cliente.nome,
    cpf: cliente.cpf,
    cnpj: cliente.cnpj,
    email: primary?.email || null,
    telefone: primary?.numero || null,
  };
}

export async function getMarketplaceOrderDetail(clienteId, externalOrderId, options = {}) {
  const supabase = requireSupabaseAdmin();
  let mapQuery = supabase
    .from('marketplace_pedido_map')
    .select(`
      *,
      venda:venda_id (
        id, codigo_pedido, valor_total, frete, observacao, tipo, etapa, created_at,
        cliente:cliente_id (
          id, nome, cpf, cnpj,
          cliente_contato ( email, numero, principal )
        )
      ),
      integracao:integracao_id ( id, nome, store_name, marketplace )
    `)
    .eq('cliente_id', clienteId)
    .eq('external_order_id', String(externalOrderId));

  if (options.marketplace) {
    mapQuery = mapQuery.eq('marketplace', options.marketplace);
  }

  const { data: mapRow, error } = await mapQuery.maybeSingle();

  if (error) throw error;

  let liveOrder = null;
  let integration = null;
  const integrationId = mapRow?.integracao_id || options.integracaoId;

  if (integrationId) {
    integration = await getIntegrationById(clienteId, integrationId);
  } else {
    const lojas = await listIntegrations(clienteId);
    if (lojas.length === 1) {
      integration = await getIntegrationById(clienteId, lojas[0].id);
    }
  }

  if (integration) {
    try {
      liveOrder = await fetchExternalOrder(integration, externalOrderId);
    } catch {
      liveOrder = null;
    }
  }

  if (!mapRow && !liveOrder) {
    throw new Error('Pedido não encontrado.');
  }

  let vendaItems = [];
  if (mapRow?.venda_id) {
    const { data: items } = await supabase
      .from('venda_itens')
      .select(`
        id, produto_id, produto_cor_tamanho_id, cor, tamanho,
        quantidade, valor_unitario, valor_total,
        produtos ( nome, sku )
      `)
      .eq('venda_id', mapRow.venda_id);
    vendaItems = items || [];
  }

  const buyer = liveOrder ? extractOrderBuyer(liveOrder) : null;
  const marketplaceItems = (liveOrder?.products || []).map((line) => ({
    name: line.name || line.name_without_variants || '—',
    sku: line.sku || '',
    quantity: parseMoney(line.quantity) || 1,
    unitPrice: parseMoney(line.price),
    total: (parseMoney(line.quantity) || 1) * parseMoney(line.price),
    variantId: line.variant_id != null ? String(line.variant_id) : null,
  }));

  return {
    externalOrderId: String(externalOrderId),
    externalOrderNumber: mapRow?.external_order_number
      || (liveOrder?.number != null ? String(liveOrder.number) : ''),
    storeName: mapRow?.integracao?.nome
      || mapRow?.integracao?.store_name
      || integration?.nome
      || integration?.store_name
      || null,
    marketplace: mapRow?.integracao?.marketplace || integration?.marketplace || DEFAULT_MARKETPLACE,
    createdAt: mapRow?.order_created_at || parseOrderDate(liveOrder),
    paymentStatus: liveOrder?.payment_status || mapRow?.payment_status || '',
    orderStatus: liveOrder?.status || mapRow?.order_status || '',
    total: parseMoney(liveOrder?.total) || parseMoney(mapRow?.order_total),
    shipping: parseMoney(
      liveOrder?.shipping_cost_customer ?? liveOrder?.shipping_cost ?? liveOrder?.shipping,
    ),
    syncStatus: mapRow?.venda_id
      ? (mapRow.sync_status === 'partial' ? 'partial' : 'imported')
      : (mapRow?.sync_status || 'pending'),
    errorMessage: mapRow?.error_message || null,
    customer: {
      name: mapRow?.customer_name || buyer?.name || liveOrder?.contact_name || '—',
      email: mapRow?.customer_email || buyer?.email || '',
      document: mapRow?.customer_document || buyer?.document || '',
      phone: buyer?.phone || liveOrder?.contact_phone || '',
      city: buyer?.billingCity || liveOrder?.billing_city || '',
      state: buyer?.billingState || liveOrder?.billing_province || '',
    },
    venda: mapRow?.venda ? {
      id: mapRow.venda.id,
      codigoPedido: mapRow.venda.codigo_pedido,
      valorTotal: parseMoney(mapRow.venda.valor_total),
      frete: parseMoney(mapRow.venda.frete),
      observacao: mapRow.venda.observacao,
      tipo: mapRow.venda.tipo,
      etapa: mapRow.venda.etapa,
      createdAt: mapRow.venda.created_at,
      cliente: formatVendaCliente(mapRow.venda.cliente),
      items: vendaItems.map((item) => ({
        id: item.id,
        nome: item.produtos?.nome || '—',
        sku: item.produtos?.sku || '',
        cor: item.cor,
        tamanho: item.tamanho,
        quantidade: item.quantidade,
        valorUnitario: parseMoney(item.valor_unitario),
        valorTotal: parseMoney(item.valor_total),
      })),
    } : null,
    marketplaceItems,
  };
}

export async function syncAndListOrders(clienteId, options = {}) {
  const integrations = await listIntegrations(clienteId);
  if (!integrations.length) throw new Error('Nenhuma loja de e-commerce conectada.');

  const targetIntegrations = options.integracaoId
    ? integrations.filter((row) => String(row.id) === String(options.integracaoId))
    : integrations;

  if (!targetIntegrations.length) {
    throw new Error('Loja selecionada não encontrada ou desconectada.');
  }

  const summary = { imported: 0, skipped: 0, errors: 0, waiting: 0 };
  const allOrders = [];

  for (const integrationRow of targetIntegrations) {
    const { orders, summary: partial } = await syncOrdersForIntegration(
      clienteId,
      integrationRow,
      options,
    );
    allOrders.push(...orders);
    summary.imported += partial.imported;
    summary.skipped += partial.skipped;
    summary.errors += partial.errors;
    summary.waiting += partial.waiting;
  }

  allOrders.sort((a, b) => {
    const da = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const db = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return db - da;
  });

  return { orders: allOrders, summary };
}

export async function listStoredOrders(clienteId) {
  const supabase = requireSupabaseAdmin();
  const { data, error } = await supabase
    .from('marketplace_pedido_map')
    .select(`
      *,
      venda:venda_id ( id, codigo_pedido, valor_total, tipo, etapa, created_at ),
      integracao:integracao_id ( id, nome, store_name, marketplace )
    `)
    .eq('cliente_id', clienteId)
    .order('order_created_at', { ascending: false, nullsFirst: false })
    .limit(100);

  if (error) throw error;

  return (data || []).map((row) => formatStoredOrderRow(row));
}
