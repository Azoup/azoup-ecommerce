import { useEffect, useState } from 'react';
import {
  fetchPloomesCustomers,
  linkPloomesCustomer,
  unlinkPloomesCustomer,
} from '../../services/marketplaceService';
import { toFriendlyErrorMessage } from '../../utils/helpers';

export function PloomesCustomersPanel({ integracaoId, enabled }) {
  const [search, setSearch] = useState('');
  const [confec, setConfec] = useState([]);
  const [ploomes, setPloomes] = useState([]);
  const [links, setLinks] = useState([]);
  const [confecId, setConfecId] = useState('');
  const [ploomesId, setPloomesId] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = async (query = search) => {
    if (!integracaoId || !enabled) return;
    setLoading(true);
    setError('');
    try {
      const data = await fetchPloomesCustomers(integracaoId, query);
      setConfec(data.confec || []);
      setPloomes(data.ploomes || []);
      setLinks(data.links || []);
    } catch (err) {
      setError(toFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load('');
  }, [integracaoId, enabled]);

  const toggle = (side, id) => {
    if (side === 'confec') {
      setConfecId((current) => (current === id ? '' : current ? current : id));
      if (confecId && confecId !== id) return;
      return;
    }
    setPloomesId((current) => (current === id ? '' : current ? current : id));
  };

  const save = async () => {
    if (!confecId || !ploomesId) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      await linkPloomesCustomer({
        integracaoId,
        cadastroId: confecId,
        externalContactId: ploomesId,
      });
      setConfecId('');
      setPloomesId('');
      setMessage('Clientes vinculados. Nome e documento não foram alterados.');
      await load();
    } catch (err) {
      setError(toFriendlyErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const unlink = async (mapId) => {
    if (!window.confirm('Desvincular estes clientes? O cadastro não será alterado.')) return;
    setSaving(true);
    setError('');
    try {
      await unlinkPloomesCustomer({ integracaoId, mapId });
      setMessage('Vínculo removido.');
      await load();
    } catch (err) {
      setError(toFriendlyErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  if (!enabled) {
    return <div className="empty-state">Selecione uma conta Ploomes para vincular clientes.</div>;
  }

  return (
    <div>
      {error && <div className="alert alert-error">{error}</div>}
      {message && <div className="alert alert-success">{message}</div>}
      <p className="integration-meta">
        Marque um cliente do Confec e um contato do Ploomes. Com um lado marcado, os outros desse lado ficam bloqueados.
        Na venda, o vínculo gravado vale antes do CNPJ, CPF, e-mail ou telefone.
      </p>
      <div className="consulta-search integration-search">
        <input
          type="search"
          className="form-input consulta-search-input"
          placeholder="Pesquisar cliente por nome, documento ou e-mail..."
          value={search}
          onChange={(event) => {
            const value = event.target.value;
            setSearch(value);
            load(value);
          }}
        />
      </div>
      {loading && <div className="empty-state">Carregando clientes...</div>}
      <div className="compare-link-columns">
        <div>
          <strong>Confec</strong>
          {confec.map((row) => (
            <label key={row.id} className="compare-link-option">
              <input
                type="checkbox"
                checked={confecId === row.id}
                disabled={Boolean(confecId) && confecId !== row.id}
                onChange={() => toggle('confec', row.id)}
              />
              <span>{row.nome} · {row.documento || row.email || 'sem documento'}</span>
            </label>
          ))}
        </div>
        <div>
          <strong>Ploomes</strong>
          {ploomes.map((row) => (
            <label key={row.id} className="compare-link-option">
              <input
                type="checkbox"
                checked={ploomesId === row.id}
                disabled={Boolean(ploomesId) && ploomesId !== row.id}
                onChange={() => toggle('ploomes', row.id)}
              />
              <span>{row.nome} · {row.documento || row.email || 'sem documento'}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="settings-form-actions">
        <button type="button" className="btn btn-primary" disabled={!confecId || !ploomesId || saving} onClick={save}>
          {saving ? 'Salvando...' : 'Vincular clientes'}
        </button>
      </div>
      {links.length > 0 && (
        <div className="compare-link-pairs">
          {links.map((link) => (
            <div key={link.id} className="compare-link-pair">
              <span>{link.confecNome} = {link.ploomesNome}</span>
              <button type="button" className="btn btn-sm btn-outline" disabled={saving} onClick={() => unlink(link.id)}>
                Desvincular
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
