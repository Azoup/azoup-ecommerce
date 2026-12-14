import { requireSupabaseAdmin } from './supabaseAdmin.js';
import { listPloomesSafe } from './ploomesClient.js';

const CONTACT_SELECT = [
  'Id',
  'Name',
  'LegalName',
  'Email',
  'CNPJ',
  'CPF',
  'Register',
  'Phone',
  'ZipCode',
  'StreetAddress',
  'StreetAddressNumber',
  'Neighborhood',
  'City',
  'State',
].join(',');

function onlyDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function clean(value) {
  const text = String(value || '').trim();
  return text || null;
}

function blank(value) {
  return value == null || String(value).trim() === '';
}

function sameName(left, right) {
  return String(left || '').trim().toLowerCase() === String(right || '').trim().toLowerCase();
}

function parseSupplierContact(contact) {
  const nome = clean(contact?.LegalName) || clean(contact?.Name);
  const fantasia = clean(contact?.Name);
  const nomeFantasia = nome && fantasia && !sameName(nome, fantasia) ? fantasia : null;
  const cnpjRaw = onlyDigits(contact?.CNPJ);
  const cpfRaw = onlyDigits(contact?.CPF);
  const register = onlyDigits(contact?.Register);
  const cnpj = cnpjRaw.length === 14 ? cnpjRaw : (register.length === 14 ? register : null);
  const cpf = cpfRaw.length === 11 ? cpfRaw : (!cnpj && register.length === 11 ? register : null);
  const cep = onlyDigits(contact?.ZipCode);
  const rua = clean(contact?.StreetAddress);
  const estado = clean(contact?.State);
  return {
    externalId: contact?.Id != null ? String(contact.Id) : null,
    nome,
    nomeFantasia,
    cnpj,
    cpf,
    tipoPessoa: cpf && !cnpj ? 'Fisica' : 'Juridica',
    email: clean(contact?.Email),
    phone: clean(contact?.Phone),
    address: cep && rua ? {
      cep,
      rua,
      numero: clean(contact?.StreetAddressNumber),
      bairro: clean(contact?.Neighborhood),
      estado: estado && estado.length === 2 ? estado.toUpperCase() : null,
    } : null,
  };
}

function matchesDocument(row, parsed) {
  const cnpj = onlyDigits(row?.cnpj);
  const cpf = onlyDigits(row?.cpf);
  if (parsed.cnpj && cnpj === parsed.cnpj) return true;
  if (parsed.cpf && cpf === parsed.cpf) return true;
  return false;
}

function findExistingSupplier(rows, parsed) {
  if (parsed.cnpj || parsed.cpf) {
    return rows.find((row) => matchesDocument(row, parsed)) || null;
  }
  if (!parsed.nome) return null;
  return rows.find((row) => sameName(row.nome, parsed.nome)) || null;
}

async function ensurePrincipalAddress(supabase, cadastroId, address) {
  if (!address) return;
  const { data, error } = await supabase
    .from('fornecedor_endereco')
    .select('id')
    .eq('cadastro_id', cadastroId)
    .eq('principal', true)
    .limit(1);
  if (error) {
    console.warn('[ploomes] endereço do fornecedor:', error.message);
    return;
  }
  if (data?.length) return;
  const { error: insertError } = await supabase.from('fornecedor_endereco').insert({
    cadastro_id: cadastroId,
    cep: address.cep,
    rua: address.rua,
    numero: address.numero,
    bairro: address.bairro,
    estado: address.estado,
    principal: true,
  });
  if (insertError) console.warn('[ploomes] endereço do fornecedor:', insertError.message);
}

async function ensurePrincipalContact(supabase, cadastroId, parsed) {
  if (!parsed.email && !parsed.phone) return;
  if (!parsed.nome) return;
  const { data, error } = await supabase
    .from('fornecedor_contato')
    .select('id')
    .eq('cadastro_id', cadastroId)
    .eq('principal', true)
    .limit(1);
  if (error) {
    console.warn('[ploomes] contato do fornecedor:', error.message);
    return;
  }
  if (data?.length) return;
  const { error: insertError } = await supabase.from('fornecedor_contato').insert({
    cadastro_id: cadastroId,
    contato: parsed.nome,
    numero: parsed.phone,
    email: parsed.email,
    principal: true,
  });
  if (insertError) console.warn('[ploomes] contato do fornecedor:', insertError.message);
}

async function upsertFornecedor(supabase, clienteId, rows, contact) {
  const parsed = parseSupplierContact(contact);
  if (!parsed.nome || !parsed.externalId) return null;
  const note = `Importado do Ploomes — contato ${parsed.externalId}`;
  const existing = findExistingSupplier(rows, parsed);

  if (existing) {
    const patch = {};
    if (blank(existing.nome_fantasia) && parsed.nomeFantasia) patch.nome_fantasia = parsed.nomeFantasia;
    if (blank(existing.observacoes)) patch.observacoes = note;
    if (Object.keys(patch).length) {
      const { error } = await supabase.from('fornecedores_cadastros').update(patch).eq('id', existing.id);
      if (error) throw error;
      Object.assign(existing, patch);
    }
    await ensurePrincipalAddress(supabase, existing.id, parsed.address);
    await ensurePrincipalContact(supabase, existing.id, parsed);
    return existing.id;
  }

  const { data, error } = await supabase
    .from('fornecedores_cadastros')
    .insert({
      cliente_id: clienteId,
      nome: parsed.nome,
      tipo_pessoa: parsed.tipoPessoa,
      cpf: parsed.cpf,
      cnpj: parsed.cnpj,
      nome_fantasia: parsed.nomeFantasia,
      observacoes: note,
      ativo: true,
      contribuinte: false,
      consumidor_final: false,
      simples_nacional: false,
      is_faccionista: false,
    })
    .select('id, nome, cpf, cnpj, nome_fantasia, inscricao_estadual, observacoes')
    .single();
  if (error) throw error;
  rows.push(data);
  await ensurePrincipalAddress(supabase, data.id, parsed.address);
  await ensurePrincipalContact(supabase, data.id, parsed);
  return data.id;
}

function affirmativeOption(option) {
  const name = String(option?.Name || '').trim();
  return /fornecedor/i.test(name) || /^(sim|yes|true)$/i.test(name);
}

async function supplierFilters(userKey) {
  const filters = [];
  try {
    const fields = await listPloomesSafe(userKey, 'Fields', {
      filter: 'EntityId eq 1',
      select: 'Id,Key,Name,TypeId,OptionsTableId',
      top: 100,
      maxPages: 5,
    });
    const matches = (fields || []).filter((field) => /fornecedor/i.test(String(field?.Name || '')));
    const field = matches.find((item) => Number(item.TypeId) === 10)
      || matches.find((item) => Number(item.TypeId) === 7)
      || null;
    if (field?.Key && Number(field.TypeId) === 10) {
      filters.push(`OtherProperties/any(o: o/FieldKey eq '${field.Key}' and o/BoolValue eq true)`);
    } else if (field?.Key && Number(field.TypeId) === 7 && field.OptionsTableId) {
      const options = await listPloomesSafe(userKey, 'Fields@OptionsTables@Options', {
        filter: `TableId eq ${field.OptionsTableId}`,
        select: 'Id,Name,TableId',
        top: 100,
        maxPages: 2,
      });
      for (const option of options.filter(affirmativeOption)) {
        filters.push(`OtherProperties/any(o: o/FieldKey eq '${field.Key}' and o/IntegerValue eq ${option.Id})`);
      }
    }
  } catch (err) {
    console.warn('[ploomes] campo de fornecedor:', err.message);
  }

  try {
    const tags = await listPloomesSafe(userKey, 'Tags', {
      select: 'Id,Name',
      top: 100,
      maxPages: 2,
    });
    for (const tag of tags || []) {
      if (!/fornecedor/i.test(String(tag?.Name || ''))) continue;
      filters.push(`Tags/any(t: t/TagId eq ${tag.Id})`);
    }
  } catch (err) {
    console.warn('[ploomes] etiqueta de fornecedor:', err.message);
  }

  return filters;
}

async function listContactsByFilter(userKey, filter) {
  return listPloomesSafe(userKey, 'Contacts', {
    filter,
    select: CONTACT_SELECT,
    orderby: 'Name',
    top: 100,
    maxPages: 5,
  });
}

async function listSupplierContacts(userKey) {
  const filters = await supplierFilters(userKey);
  const byId = new Map();
  for (const filter of filters) {
    try {
      const page = await listContactsByFilter(userKey, filter);
      for (const contact of page) {
        if (contact?.Id != null) byId.set(String(contact.Id), contact);
      }
    } catch (err) {
      console.warn('[ploomes] lista de fornecedores:', err.message);
    }
  }
  return [...byId.values()];
}

export async function syncPloomesFornecedores(clienteId, userKey) {
  const contacts = await listSupplierContacts(userKey);
  if (!contacts.length) return { saved: 0, failed: 0 };

  const supabase = requireSupabaseAdmin();
  const { data, error } = await supabase
    .from('fornecedores_cadastros')
    .select('id, nome, cpf, cnpj, nome_fantasia, inscricao_estadual, observacoes')
    .eq('cliente_id', clienteId);
  if (error) {
    if (/fornecedores_cadastros|does not exist|relation|schema cache/i.test(String(error.message || ''))) {
      console.warn('[ploomes] tabela de fornecedores indisponível:', error.message);
      return { saved: 0, failed: contacts.length };
    }
    throw error;
  }

  const rows = data || [];
  let saved = 0;
  let failed = 0;
  for (const contact of contacts) {
    try {
      const id = await upsertFornecedor(supabase, clienteId, rows, contact);
      if (id) saved += 1;
    } catch (err) {
      failed += 1;
      console.warn('[ploomes] fornecedor não gravado:', err.message);
    }
  }
  return { saved, failed };
}
