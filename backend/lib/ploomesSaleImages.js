import { createRequire } from 'node:module';
import path from 'node:path';
import { requireSupabaseAdmin } from './supabaseAdmin.js';

const FOLDER = 'venda-imagens-externas';
const MAX_BYTES = 8 * 1024 * 1024;

function loadR2() {
  const require = createRequire(import.meta.url);
  const candidates = [
    path.resolve(process.cwd(), 'r2Storage.js'),
    path.resolve(process.cwd(), 'backend', 'r2Storage.js'),
  ];
  for (const file of candidates) {
    try {
      return require(file);
    } catch {
      // O armazenamento só existe no backend do Confec.
    }
  }
  return null;
}

function fileNameFromUrl(url, index) {
  try {
    const name = path.basename(new URL(url).pathname);
    if (name && name.includes('.')) return name.slice(0, 80);
  } catch {
    // URL inválida cai no nome padrão.
  }
  return `observacao-${index + 1}.jpg`;
}

async function storeImage(r2, { clienteId, vendaId, url, index }) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const contentType = response.headers.get('content-type') || 'image/jpeg';
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error('Arquivo vazio');
  if (bytes.length > MAX_BYTES) throw new Error('Imagem maior que 8 MB');

  if (!r2?.isConfigured?.()) return url;

  const relative = `${clienteId}/${vendaId}/${index + 1}-${fileNameFromUrl(url, index)}`;
  const uploaded = await r2.from(FOLDER).upload(relative, bytes, {
    contentType,
    upsert: true,
  });
  if (uploaded?.error) throw uploaded.error;
  return r2.publicUrl(FOLDER, relative);
}

export async function attachPloomesSaleImages({ clienteId, vendaId, urls = [] }) {
  const unique = [...new Set(urls.filter((url) => /^https?:\/\//i.test(String(url || ''))))];
  if (!unique.length) return { saved: 0, failed: 0 };

  const r2 = loadR2();
  const supabase = requireSupabaseAdmin();
  const stored = await Promise.all(unique.map(async (url, index) => {
    try {
      const urlImagem = await storeImage(r2, {
        clienteId,
        vendaId,
        url,
        index,
      });
      return {
        venda_id: vendaId,
        cliente_id_tenant: clienteId,
        url_imagem: urlImagem,
        ordem: index,
      };
    } catch (err) {
      console.warn('[ploomes] imagem da observação não anexada:', err.message);
      return null;
    }
  }));
  const rows = stored.filter(Boolean);
  const failed = unique.length - rows.length;

  if (rows.length) {
    const { error } = await supabase.from('venda_imagem_externa').insert(rows);
    if (error) {
      console.warn('[ploomes] venda_imagem_externa:', error.message);
      return { saved: 0, failed: unique.length };
    }
  }

  return { saved: rows.length, failed };
}
