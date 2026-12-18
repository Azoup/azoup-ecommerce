import crypto from 'crypto';

const PLOOMES_API = 'https://api2.ploomes.com';
const PLOOMES_ORDER_ENTITY_ID = 4;
const PLOOMES_ORDER_ACTIONS = [
  { id: 1, name: 'Create' },
  { id: 2, name: 'Update' },
];

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export async function ploomesRequest(userKey, path, { method = 'GET', query, body } = {}) {
  const key = String(userKey || '').trim();
  if (!key) throw httpError(400, 'Informe a User-Key do Ploomes.');

  const url = new URL(`${PLOOMES_API}/${String(path).replace(/^\//, '')}`);
  if (query) {
    for (const [name, value] of Object.entries(query)) {
      if (value == null || value === '') continue;
      url.searchParams.set(name, String(value));
    }
  }

  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          'User-Key': key,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw httpError(502, `Falha de rede ao chamar o Ploomes: ${err.message}`);
    }

    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text };
    }

    if (response.ok) return data;

    const message = data?.error?.message || data?.message || data?.error || text || `Ploomes HTTP ${response.status}`;
    lastError = httpError(response.status === 401 ? 401 : 502, `Ploomes recusou a chamada: ${message}`);
    if (!/concurrent/i.test(String(message)) || attempt === 4) throw lastError;
    await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
  }

  throw lastError;
}

export async function listPloomes(userKey, entity, {
  filter,
  select,
  orderby,
  expand,
  top = 50,
  maxPages = 10,
} = {}) {
  const rows = [];
  for (let page = 0; page < maxPages; page += 1) {
    const data = await ploomesRequest(userKey, entity, {
      query: {
        $top: top,
        $skip: page * top,
        $filter: filter,
        $select: select,
        $orderby: orderby,
        $expand: expand,
      },
    });
    const value = Array.isArray(data?.value) ? data.value : [];
    rows.push(...value);
    if (value.length < top) break;
  }
  return rows;
}

export async function validatePloomesKey(userKey) {
  await ploomesRequest(userKey, 'Products', { query: { $top: 1, $select: 'Id' } });
  try {
    const data = await ploomesRequest(userKey, 'Account', { query: { $top: 1, $select: 'Id,Name' } });
    const account = data?.value?.[0];
    if (account?.Id) {
      return { storeId: String(account.Id), storeName: account.Name || 'Ploomes' };
    }
  } catch {
    // A chave já foi validada em Products. Sem Account, uma conexão por tenant.
  }
  return { storeId: 'ploomes', storeName: 'Ploomes' };
}

function digits(value) {
  const only = String(value || '').replace(/\D/g, '');
  return only.length === 11 || only.length === 14 ? only : null;
}

function cnpjDigits(value) {
  const only = String(value || '').replace(/\D/g, '');
  return only.length === 14 ? only : null;
}

function cleanLabel(value) {
  const text = String(value || '').trim();
  return text || null;
}

function contactDocument(contact) {
  return digits(contact?.CNPJ) || digits(contact?.CPF) || digits(contact?.Register);
}

function contactPhone(contact) {
  const raw = contact?.Phone || contact?.Phones?.[0]?.PhoneNumber || contact?.Phones?.[0]?.SearchPhoneNumber;
  return raw || null;
}

export function normalizePloomesContact(contact) {
  if (!contact?.Id) return null;
  return {
    id: String(contact.Id),
    name: contact.Name || contact.LegalName || `Contato ${contact.Id}`,
    email: contact.Email || null,
    phone: contactPhone(contact),
    document: contactDocument(contact),
    address: {
      cep: contact.ZipCode || null,
      rua: contact.StreetAddress || null,
      numero: contact.StreetAddressNumber || null,
      bairro: contact.Neighborhood || null,
      cidade: contact.City || null,
      estado: contact.State || null,
    },
  };
}

async function listByIdsSafe(userKey, entity, ids, select) {
  try {
    return await listByIds(userKey, entity, ids, select);
  } catch (err) {
    if (!select) throw err;
    return listByIds(userKey, entity, ids, null);
  }
}

async function mapPool(items, limit, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const current = cursor;
      cursor += 1;
      results[current] = await fn(items[current]);
    }
  });
  await Promise.all(workers);
  return results;
}

function chunkList(items, size) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

async function listByIds(userKey, entity, ids, select) {
  const unique = [...new Set(ids.map((id) => String(id)).filter(Boolean))];
  const pages = await mapPool(chunkList(unique, 15), 4, (chunk) => {
    const filter = chunk.map((id) => `Id eq ${id}`).join(' or ');
    return listPloomes(userKey, entity, { filter, select, top: 50, maxPages: 1 });
  });
  return pages.flat();
}

export async function listPloomesSafe(userKey, entity, options) {
  try {
    return await listPloomes(userKey, entity, options);
  } catch (err) {
    if (!options?.select) throw err;
    const { select, ...rest } = options;
    return listPloomes(userKey, entity, rest);
  }
}

export async function listPloomesProducts(userKey) {
  return listPloomesSafe(userKey, 'Products', {
    select: 'Id,Name,Code,UnitPrice',
    orderby: 'Name',
    top: 100,
    maxPages: 10,
  });
}

const ORDER_SELECT = [
  'Id',
  'OrderNumber',
  'Date',
  'CreateDate',
  'ContactId',
  'ContactName',
  'Amount',
  'Discount',
  'Description',
  'InternalComments',
  'BodySourceCode',
  'HeaderSourceCode',
  'FooterSourceCode',
  'CoverSourceCode',
  'OwnerId',
].join(',');

const ORDER_EXPANDS = [
  'Owner($select=Id,Name,Email),OtherProperties($expand=Field($select=Name,Key,TypeId))',
  'OtherProperties($expand=Field($select=Name,Key,TypeId))',
  'OtherProperties',
];

function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractHtmlImageUrls(html) {
  const urls = [];
  const re = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
  let match = re.exec(String(html || ''));
  while (match) {
    const src = String(match[1] || '').trim();
    if (/^https?:\/\//i.test(src)) urls.push(src);
    match = re.exec(String(html || ''));
  }
  return [...new Set(urls)];
}

function readMoneyField(order, keys) {
  for (const key of keys) {
    const value = Number(order?.[key]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

function readDeliveryDate(order) {
  const raw = order?.DeliveryDate || order?.ForecastDate || order?.Deadline || null;
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return String(raw);
  const day = String(date.getUTCDate()).padStart(2, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${day}/${month}/${date.getUTCFullYear()}`;
}

function collectOrderHtml(order, sections) {
  return [
    order?.BodySourceCode,
    order?.HeaderSourceCode,
    order?.FooterSourceCode,
    order?.CoverSourceCode,
    ...(sections || []).map((section) => section?.BodySourceCode || section?.Description),
  ].filter(Boolean).join('\n');
}

async function listOrderSections(userKey, orderIds) {
  try {
    const pages = await mapPool(chunkList(orderIds, 10), 4, (chunk) => {
      const filter = chunk.map((id) => `OrderId eq ${id}`).join(' or ');
      return listPloomesSafe(userKey, 'Orders@Sections', {
        filter,
        select: 'Id,OrderId,BodySourceCode',
        top: 50,
        maxPages: 3,
      });
    });
    return pages.flat();
  } catch {
    return [];
  }
}

async function listOrderLines(userKey, orderIds) {
  const pages = await mapPool(chunkList(orderIds, 15), 4, async (chunk) => {
    const filter = chunk.map((id) => `OrderId eq ${id}`).join(' or ');
    const base = {
      filter,
      select: 'Id,OrderId,ProductId,ProductName,ProductCode,Quantity,UnitPrice,Total,Discount',
      top: 100,
      maxPages: 5,
    };
    const expands = [
      'Product($select=Id,Name,Code),Parts($expand=Product($select=Id,Name,Code)),OtherProperties($expand=Field($select=Name,Key,TypeId))',
      'Product($select=Id,Name,Code),Parts($expand=Product($select=Id,Name,Code)),OtherProperties',
      'Product($select=Id,Name,Code),Parts($expand=Product($select=Id,Name,Code))',
    ];
    for (const expand of expands) {
      try {
        return await listPloomes(userKey, 'Orders@Products', { ...base, expand });
      } catch {
        // O próximo expand tenta de novo sem o campo que o Ploomes recusou.
      }
    }
    return listPloomesSafe(userKey, 'Orders@Products', base);
  });
  return pages.flat();
}

function propertyName(prop) {
  return String(prop?.Field?.Name || prop?.FieldName || '').trim();
}

function propertyLabel(prop) {
  if (!prop) return '';
  const named = String(prop.ObjectValueName || '').trim();
  if (named) return named;
  if (prop.BigStringValue) return htmlToText(prop.BigStringValue);
  if (prop.StringValue) return String(prop.StringValue).trim();
  if (prop.DecimalValue != null && prop.DecimalValue !== '') return String(prop.DecimalValue);
  if (prop.IntegerValue != null && Number(prop.Field?.TypeId) !== 7) return String(prop.IntegerValue);
  return '';
}

function findNamedProperty(props, pattern) {
  return (Array.isArray(props) ? props : []).find((prop) => pattern.test(propertyName(prop))) || null;
}

function lineDescription(line) {
  const prop = findNamedProperty(line?.OtherProperties, /^descri/i)
    || findNamedProperty(line?.OtherProperties, /observa/i);
  return propertyLabel(prop);
}

function ploomesSaleLines(line, product) {
  const parent = line?.Product || product || {};
  const productId = line?.ProductId != null
    ? String(line.ProductId)
    : (parent.Id != null ? String(parent.Id) : '');
  const sku = String(line?.ProductCode || parent.Code || product?.Code || '').trim();
  const parentName = line?.ProductName || parent.Name || product?.Name || 'Item';
  const itemNote = lineDescription(line);
  const parts = (Array.isArray(line?.Parts) ? line.Parts : []).filter((part) => part && (
    part.Product || part.ProductName || part.Name || part.Quantity != null
  ));

  if (!parts.length) {
    return [{
      product_id: productId,
      variant_id: productId,
      name: parentName,
      sku,
      quantity: line?.Quantity,
      price: line?.UnitPrice,
      item_note: itemNote,
    }];
  }

  const sizedParts = parts
    .map((part) => ({ part, sizeName: ploomesPartSize(part, parentName) }))
    .filter((entry) => entry.sizeName);
  if (!sizedParts.length) {
    return [{
      product_id: productId,
      variant_id: productId,
      name: parentName,
      sku,
      quantity: line?.Quantity,
      price: line?.UnitPrice,
      item_note: itemNote,
    }];
  }

  return sizedParts.map(({ part, sizeName }) => {
    const partId = part.ProductId != null
      ? String(part.ProductId)
      : (part.Id != null ? String(part.Id) : productId);
    return {
      product_id: productId,
      variant_id: partId,
      name: parentName,
      name_without_variants: parentName,
      sku,
      quantity: part.Quantity != null ? part.Quantity : line?.Quantity,
      price: part.UnitPrice != null ? part.UnitPrice : line?.UnitPrice,
      ploomes_part: true,
      tamanho: sizeName,
      variant_values: ['Único', sizeName],
      item_note: itemNote,
    };
  });
}

function ploomesPartSize(part, parentName) {
  const parent = String(parentName || '').trim().toLowerCase();
  const productName = String(part?.Product?.Name || '').trim();
  const partName = String(part?.Name || part?.ProductName || '').trim();
  const candidate = [productName, partName].find((value) => {
    const label = String(value || '').trim();
    if (!label || label.toLowerCase() === parent) return false;
    return label.length <= 12;
  });
  if (candidate) return candidate;
  const suffix = partName.split(' - ').pop()?.trim();
  if (suffix && suffix.toLowerCase() !== parent && suffix.length <= 12 && suffix !== partName) return suffix;
  return '';
}

function pickCarrierField(fields) {
  const matches = (fields || []).filter((field) => /transportadora/i.test(String(field?.Name || '')));
  return matches.find((field) => Number(field.TypeId) === 7)
    || matches.find((field) => Number(field.TypeId) === 12)
    || matches.find((field) => Number(field.TypeId) === 1)
    || matches[0]
    || null;
}

function carrierProperty(order, fieldKey) {
  const props = Array.isArray(order?.OtherProperties) ? order.OtherProperties : [];
  return props.find((prop) => prop?.FieldKey === fieldKey) || null;
}

async function listOrdersWithFields(userKey, options) {
  for (const expand of ORDER_EXPANDS) {
    try {
      return await listPloomes(userKey, 'Orders', { ...options, expand });
    } catch {
      // Sem o expand, o pedido ainda entra. Os campos personalizados ficam para a próxima tentativa.
    }
  }
  return listPloomesSafe(userKey, 'Orders', options);
}

async function listOrdersForImport(userKey) {
  return listOrdersWithFields(userKey, {
    select: ORDER_SELECT,
    orderby: 'Id desc',
    top: 50,
    maxPages: 5,
  });
}

function foldName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

async function attachOrderFieldNames(userKey, orders, lines) {
  const props = [
    ...orders.flatMap((order) => order.OtherProperties || []),
    ...lines.flatMap((line) => line.OtherProperties || []),
  ];
  const missingName = props.some((prop) => prop?.FieldKey && !propertyName(prop));
  if (missingName) {
    try {
      const fields = await listPloomesSafe(userKey, 'Fields', {
        select: 'Id,Key,Name,TypeId,EntityId',
        top: 100,
        maxPages: 8,
      });
      const byKey = new Map((fields || []).map((field) => [String(field.Key), field]));
      for (const prop of props) {
        if (propertyName(prop) || !prop?.FieldKey) continue;
        const field = byKey.get(String(prop.FieldKey));
        if (field) prop.Field = field;
      }
    } catch {
      // Sem o nome do campo, o valor personalizado não é usado.
    }
  }

  const optionIds = [];
  for (const prop of props) {
    if (Number(prop?.Field?.TypeId) !== 7) continue;
    if (String(prop.ObjectValueName || '').trim()) continue;
    const optionId = prop.IntegerValue ?? prop.ObjectValueId;
    if (optionId != null && optionId !== '') optionIds.push(optionId);
  }
  if (!optionIds.length) return;
  try {
    const options = await listByIdsSafe(
      userKey,
      'Fields@OptionsTables@Options',
      optionIds,
      'Id,Name',
    );
    const byId = new Map(options.map((option) => [String(option.Id), option.Name]));
    for (const prop of props) {
      if (String(prop.ObjectValueName || '').trim()) continue;
      const optionId = prop.IntegerValue ?? prop.ObjectValueId;
      const name = optionId != null ? byId.get(String(optionId)) : null;
      if (name) prop.ObjectValueName = name;
    }
  } catch {
    // A opção sem nome não vira texto.
  }
}

function prazoEntregaFromOrder(props, notesText) {
  const prazoText = propertyLabel(findNamedProperty(props, /prazo/i));
  const dateInField = prazoText.match(/(\d{2}\/\d{2}\/\d{4})/);
  if (dateInField) return dateInField[1];
  const dateInNotes = String(notesText || '').match(/prazo[^\d]{0,48}(\d{2}\/\d{2}\/\d{4})/i);
  if (dateInNotes) return dateInNotes[1];
  if (prazoText) return prazoText;
  return null;
}

function modalidadeFromFrete(label) {
  const text = foldName(label);
  if (!text) return null;
  if (/sem frete/.test(text)) return '9';
  if (/destinat/.test(text)) return '1';
  if (/terceir/.test(text)) return '2';
  if (/remetente|emitente|\bcif\b/.test(text)) return '0';
  return null;
}

const carrierFieldCache = new Map();
const CARRIER_FIELD_TTL_MS = 10 * 60 * 1000;

async function loadCarrierField(userKey) {
  const cached = carrierFieldCache.get(userKey);
  if (cached && Date.now() - cached.at < CARRIER_FIELD_TTL_MS) return cached.field;
  const fields = await listPloomesSafe(userKey, 'Fields', {
    filter: 'EntityId eq 4',
    select: 'Id,Key,Name,TypeId,OptionsTableId,Dynamic',
    top: 100,
    maxPages: 5,
  });
  const field = pickCarrierField(fields);
  carrierFieldCache.set(userKey, { at: Date.now(), field });
  return field;
}

async function resolveOrderCarriers(userKey, orders) {
  const empty = new Map();
  if (!orders.length) return empty;
  let field = null;
  try {
    field = await loadCarrierField(userKey);
  } catch {
    return empty;
  }
  if (!field?.Key) return empty;

  const typeId = Number(field.TypeId);
  const resolved = new Map();
  if (typeId === 7) {
    const optionIds = [];
    for (const order of orders) {
      const prop = carrierProperty(order, field.Key);
      const optionId = prop?.IntegerValue ?? prop?.ObjectValueId;
      if (optionId != null && optionId !== '') optionIds.push(optionId);
    }
    let options = [];
    try {
      options = await listByIdsSafe(
        userKey,
        'Fields@OptionsTables@Options',
        optionIds,
        'Id,Name,ExternalKey',
      );
    } catch {
      options = [];
    }
    const optionById = new Map(options.map((option) => [String(option.Id), option]));
    for (const order of orders) {
      const prop = carrierProperty(order, field.Key);
      const optionId = prop?.IntegerValue ?? prop?.ObjectValueId;
      const option = optionId != null ? optionById.get(String(optionId)) : null;
      const name = cleanLabel(option?.Name || prop?.ObjectValueName);
      const document = cnpjDigits(option?.ExternalKey)
        || cnpjDigits(prop?.StringValue)
        || cnpjDigits(name);
      resolved.set(String(order.Id), { carrier_document: document, carrier_name: name });
    }
    return resolved;
  }

  for (const order of orders) {
    const prop = carrierProperty(order, field.Key);
    const raw = prop?.StringValue || prop?.BigStringValue || prop?.ObjectValueName || null;
    const document = cnpjDigits(raw);
    resolved.set(String(order.Id), {
      carrier_document: document,
      carrier_name: document ? null : cleanLabel(raw),
    });
  }
  return resolved;
}

async function normalizeOrderBatch(userKey, orders) {
  if (!orders.length) return [];

  const orderIds = orders.map((order) => order.Id);
  const contactIds = orders.map((order) => order.ContactId).filter(Boolean);
  const [lines, contacts, sections, carriersByOrder] = await Promise.all([
    listOrderLines(userKey, orderIds),
    listByIdsSafe(
      userKey,
      'Contacts',
      contactIds,
      'Id,Name,LegalName,Email,CNPJ,CPF,Register,ZipCode,StreetAddress,StreetAddressNumber,Neighborhood,City,State',
    ),
    listOrderSections(userKey, orderIds),
    resolveOrderCarriers(userKey, orders),
  ]);

  await attachOrderFieldNames(userKey, orders, lines);

  const productIds = lines.map((line) => line.ProductId).filter(Boolean);
  const products = await listByIdsSafe(userKey, 'Products', productIds, 'Id,Name,Code,UnitPrice');
  const productById = new Map(products.map((product) => [String(product.Id), product]));
  const contactById = new Map(contacts.map((contact) => [String(contact.Id), normalizePloomesContact(contact)]));

  const linesByOrder = new Map();
  for (const line of lines) {
    const key = String(line.OrderId);
    if (!linesByOrder.has(key)) linesByOrder.set(key, []);
    linesByOrder.get(key).push(line);
  }

  const sectionsByOrder = new Map();
  for (const section of sections) {
    const key = String(section.OrderId);
    if (!sectionsByOrder.has(key)) sectionsByOrder.set(key, []);
    sectionsByOrder.get(key).push(section);
  }

  return orders.map((order) => {
    const contact = contactById.get(String(order.ContactId)) || null;
    const orderLines = linesByOrder.get(String(order.Id)) || [];
    const props = Array.isArray(order.OtherProperties) ? order.OtherProperties : [];
    const observacoes = findNamedProperty(props, /^observa/i);
    const observacoesHtml = observacoes?.BigStringValue || observacoes?.StringValue || '';
    const html = [collectOrderHtml(order, sectionsByOrder.get(String(order.Id))), observacoesHtml]
      .filter(Boolean)
      .join('\n');
    const notesText = htmlToText(html);
    const carrier = carriersByOrder.get(String(order.Id)) || {};
    const freightProp = findNamedProperty(props, /valor do frete/i);
    const freightCustom = Number(freightProp?.DecimalValue);
    const shipping = Number.isFinite(freightCustom) && freightCustom > 0
      ? freightCustom
      : readMoneyField(order, ['Freight', 'FreightValue', 'Shipping', 'ShippingCost']);
    const totalGeralProp = findNamedProperty(props, /^total geral$/i);
    const totalGeral = Number(totalGeralProp?.DecimalValue);
    return {
      id: order.Id,
      number: order.OrderNumber ?? order.Id,
      created_at: order.Date || order.CreateDate || null,
      status: 'open',
      payment_status: 'paid',
      total: order.Amount,
      total_geral: Number.isFinite(totalGeral) && totalGeral > 0 ? totalGeral : null,
      discount: Number(order.Discount) || 0,
      shipping,
      freight_mode: modalidadeFromFrete(propertyLabel(findNamedProperty(props, /^frete$/i))),
      delivery_date: prazoEntregaFromOrder(props, notesText) || readDeliveryDate(order),
      owner_name: order.Owner?.Name || null,
      owner_email: order.Owner?.Email || null,
      payment_type: propertyLabel(findNamedProperty(props, /forma de pagamento/i)) || null,
      payment_terms: propertyLabel(findNamedProperty(props, /condi[cç][aã]o de pagamento/i)) || null,
      description: htmlToText(order.Description),
      internal_comments: htmlToText(order.InternalComments),
      notes_text: notesText,
      image_urls: extractHtmlImageUrls(html),
      carrier_document: carrier.carrier_document || null,
      carrier_name: carrier.carrier_name || null,
      marketplace: 'ploomes',
      contact_name: contact?.name || order.ContactName || '',
      contact_email: contact?.email || null,
      contact_phone: contact?.phone || null,
      contact_identification: contact?.document || null,
      billing_name: contact?.name || order.ContactName || '',
      billing_address: contact?.address?.rua || null,
      billing_number: contact?.address?.numero || null,
      billing_zipcode: contact?.address?.cep || null,
      billing_locality: contact?.address?.bairro || null,
      billing_city: contact?.address?.cidade || null,
      billing_province: contact?.address?.estado || null,
      customer: {
        id: contact?.id || (order.ContactId != null ? String(order.ContactId) : null),
        name: contact?.name || order.ContactName || '',
        email: contact?.email || null,
        phone: contact?.phone || null,
        identification: contact?.document || null,
      },
      products: orderLines.flatMap((line) => {
        const product = productById.get(String(line.ProductId));
        return ploomesSaleLines(line, product);
      }),
    };
  });
}

async function listSinglePloomesOrder(userKey, orderId) {
  return listOrdersWithFields(userKey, {
    filter: `Id eq ${orderId}`,
    select: ORDER_SELECT,
    top: 1,
    maxPages: 1,
  });
}

export async function listNormalizedPloomesOrders(userKey) {
  const orders = await listOrdersForImport(userKey);
  return normalizeOrderBatch(userKey, orders);
}

export async function getNormalizedPloomesOrder(userKey, orderId) {
  const id = String(orderId || '').replace(/\D/g, '');
  if (!id) throw httpError(404, 'Pedido não encontrado no Ploomes.');
  const orders = await listSinglePloomesOrder(userKey, id);
  const [found] = await normalizeOrderBatch(userKey, orders);
  if (!found) throw httpError(404, 'Pedido não encontrado no Ploomes.');
  return found;
}

export function getPloomesWebhookPublicUrl() {
  const configured = process.env.BACKEND_URL
    || process.env.APICONFEC_URL
    || process.env.MARKETPLACE_WEBHOOK_PUBLIC_URL
    || '';
  const backendUrl = configured.startsWith('https://')
    ? configured
    : 'https://apiconfec.azoup.com.br';
  return `${backendUrl.replace(/\/$/, '')}/api/marketplace/webhooks/ploomes`;
}

export async function ensurePloomesOrderWebhooks(userKey) {
  const callbackUrl = getPloomesWebhookPublicUrl();
  const existing = await listPloomesSafe(userKey, 'Webhooks', {
    filter: `EntityId eq ${PLOOMES_ORDER_ENTITY_ID}`,
    select: 'Id,EntityId,ActionId,CallbackUrl',
    top: 50,
    maxPages: 2,
  });
  const validationKey = crypto.randomBytes(24).toString('hex');
  const registered = [];

  for (const action of PLOOMES_ORDER_ACTIONS) {
    const found = (existing || []).find((row) =>
      Number(row.ActionId) === action.id && String(row.CallbackUrl || '') === callbackUrl);
    if (found) {
      registered.push({ action: action.name, id: found.Id, reused: true });
      continue;
    }
    const data = await ploomesRequest(userKey, 'Webhooks', {
      method: 'POST',
      body: {
        EntityId: PLOOMES_ORDER_ENTITY_ID,
        ActionId: action.id,
        CallbackUrl: callbackUrl,
        ValidationKey: validationKey,
      },
    });
    const created = data?.value?.[0] || data;
    registered.push({ action: action.name, id: created?.Id || null, reused: false });
  }

  return { callbackUrl, registered };
}

export async function createPloomesProduct(userKey, { name, code, price }) {
  const data = await ploomesRequest(userKey, 'Products', {
    method: 'POST',
    body: {
      Name: name,
      Code: code || null,
      UnitPrice: Number(price) || 0,
    },
  });
  const created = data?.value?.[0] || data;
  if (!created?.Id) throw httpError(502, 'O Ploomes não devolveu o produto criado.');
  return created;
}
