import { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import type { SupabaseStatusSummary } from '../types';

interface SupabaseModalProps {
  open: boolean;
  onClose: () => void;
  onTriggerSync: () => Promise<void>;
}

export function SupabaseModal({ open, onClose, onTriggerSync }: SupabaseModalProps) {
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [summary, setSummary] = useState<SupabaseStatusSummary | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  const loadStatus = async () => {
    setLoading(true);
    setActionMsg(null);
    try {
      const res = await fetch('/api/supabase/status');
      const data = (await res.json()) as SupabaseStatusSummary;
      setSummary(data);
    } catch {
      setActionMsg('Impossible de joindre le serveur.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      void loadStatus();
    }
  }, [open]);

  if (!open) return null;

  const handleSync = async () => {
    setSyncing(true);
    setActionMsg(null);
    try {
      await onTriggerSync();
      setActionMsg('Synchronisation lancée en arrière-plan.');
    } catch (err) {
      setActionMsg(err instanceof Error ? err.message : 'Échec de lancement.');
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="supabase-modal-title"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-800 bg-[#111827] p-6 shadow-2xl">
        <div className="flex items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <h2 id="supabase-modal-title" className="font-display text-base font-semibold text-slate-100">
            État de synchronisation Supabase
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fermer la fenêtre Supabase"
            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 space-y-4 text-sm">
          {loading && !summary ? (
            <div className="py-8 text-center text-slate-400">Vérification de la connexion…</div>
          ) : summary ? (
            <>
              <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-[#0B0F17] px-4 py-3">
                <div>
                  <div className="text-xs text-slate-400">Statut distant</div>
                  <div className="mt-0.5 font-medium text-slate-100">
                    {!summary.configured
                      ? 'Non configuré (mode SQLite local)'
                      : summary.connected
                        ? `Connecté · ${summary.urlHost}`
                        : 'Connexion échouée'}
                  </div>
                </div>
                <span
                  className={`text-xs font-semibold ${
                    !summary.configured
                      ? 'text-amber-400'
                      : summary.connected
                        ? 'text-emerald-400'
                        : 'text-red-400'
                  }`}
                >
                  {!summary.configured ? 'Local' : summary.connected ? 'Actif' : 'Erreur'}
                </span>
              </div>

              {summary.error && (
                <div className="rounded-lg border border-red-900/50 bg-red-950/30 px-3 py-2 text-xs text-red-300">
                  {summary.error}
                </div>
              )}

              <div className="overflow-hidden rounded-lg border border-slate-800">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#0B0F17] text-slate-400">
                    <tr>
                      <th className="px-3 py-2 font-medium">Table</th>
                      <th className="px-3 py-2 text-right font-medium">SQLite local</th>
                      <th className="px-3 py-2 text-right font-medium">Supabase distant</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80 text-slate-200 tabular-nums">
                    <tr>
                      <td className="px-3 py-2.5 font-mono">films</td>
                      <td className="px-3 py-2.5 text-right font-mono">{summary.localCounts.films}</td>
                      <td className="px-3 py-2.5 text-right font-mono">
                        {summary.remoteCounts.films ?? '—'}
                      </td>
                    </tr>
                    <tr>
                      <td className="px-3 py-2.5 font-mono">lecteurs</td>
                      <td className="px-3 py-2.5 text-right font-mono">{summary.localCounts.lecteurs}</td>
                      <td className="px-3 py-2.5 text-right font-mono">
                        {summary.remoteCounts.lecteurs ?? '—'}
                      </td>
                    </tr>
                    <tr>
                      <td className="px-3 py-2.5 font-mono">sitemap_entries</td>
                      <td className="px-3 py-2.5 text-right font-mono">
                        {summary.localCounts.sitemap_entries}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono">
                        {summary.remoteCounts.sitemap_entries ?? '—'}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {actionMsg && (
                <p className="text-xs text-blue-400">{actionMsg}</p>
              )}
            </>
          ) : null}
        </div>

        <div className="mt-6 flex items-center justify-end gap-3 border-t border-slate-800 pt-4">
          <button
            type="button"
            onClick={loadStatus}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Actualiser</span>
          </button>

          {summary?.configured && (
            <button
              type="button"
              onClick={handleSync}
              disabled={syncing}
              className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {syncing ? 'Envoi…' : 'Synchroniser vers Supabase'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
