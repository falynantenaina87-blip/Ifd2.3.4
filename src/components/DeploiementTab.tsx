import { useEffect, useState } from 'react';
import { Check, Copy, Database, RefreshCw } from 'lucide-react';
import type { DeployInfoResponse, SupabaseStatusSummary } from '../types';

interface DeploiementTabProps {
  onTriggerSync: () => Promise<void>;
}

export function DeploiementTab({ onTriggerSync }: DeploiementTabProps) {
  const [info, setInfo] = useState<DeployInfoResponse | null>(null);
  const [supaStatus, setSupaStatus] = useState<SupabaseStatusSummary | null>(null);
  const [copied, setCopied] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);

  useEffect(() => {
    void fetch('/api/deploy/info')
      .then((r) => r.json())
      .then((d: DeployInfoResponse) => setInfo(d))
      .catch(() => {});
  }, []);

  const handleTestSupabase = async () => {
    setTesting(true);
    setSyncMsg(null);
    try {
      const res = await fetch('/api/supabase/status');
      const data = (await res.json()) as SupabaseStatusSummary;
      setSupaStatus(data);
    } finally {
      setTesting(false);
    }
  };

  const handleManualSync = async () => {
    setSyncMsg(null);
    try {
      await onTriggerSync();
      setSyncMsg('Synchronisation complète vers Supabase lancée.');
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : 'Erreur lors de la synchronisation.');
    }
  };

  const handleCopySql = async () => {
    if (!info?.sqlSchema) return;
    await navigator.clipboard.writeText(info.sqlSchema);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="space-y-6">
      {/* Render 512MB Runtime Summary + Supabase Test/Sync */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <section className="rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-7">
          <h2 className="font-display text-base font-semibold text-slate-100">
            Variables d’environnement (Render / Serveur)
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Les valeurs secrètes restent exclusivement sur le serveur et ne sont jamais exposées dans le navigateur.
          </p>

          <div className="mt-4 overflow-hidden rounded-lg border border-slate-800">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#0B0F17] text-slate-400">
                <tr>
                  <th className="px-3.5 py-2.5 font-medium">Variable</th>
                  <th className="px-3.5 py-2.5 font-medium">Rôle</th>
                  <th className="px-3.5 py-2.5 text-right font-medium">État</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80 text-slate-200">
                {(info?.envChecklist || []).map((item) => (
                  <tr key={item.key}>
                    <td className="px-3.5 py-2.5 font-mono text-slate-100 whitespace-nowrap">
                      {item.key}
                    </td>
                    <td className="px-3.5 py-2.5 text-slate-400">{item.description}</td>
                    <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                      <span className={item.configured ? 'text-emerald-400' : 'text-amber-400'}>
                        {item.configured ? 'Configuré' : 'Non défini'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="flex flex-col justify-between rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-5">
          <div>
            <div className="flex items-center gap-2">
              <Database className="h-4 w-4 text-blue-400" aria-hidden="true" />
              <h2 className="font-display text-base font-semibold text-slate-100">
                Test & Synchro Supabase
              </h2>
            </div>
            <p className="mt-1.5 text-xs text-slate-400">
              Vérifiez l’accès PostgreSQL REST et poussez la base SQLite locale par lots de 500 lignes vers Supabase.
            </p>

            <div className="mt-4 rounded-lg border border-slate-800 bg-[#0B0F17] p-3.5 text-xs space-y-1.5 font-mono text-slate-300">
              <div>Profil actif : {info?.powerProfile ? info.powerProfile.label : '—'}</div>
              <div>
                Capacité :{' '}
                {info?.powerProfile
                  ? `jusqu’à ${info.powerProfile.maxConcurrency} robots · coupe-circuit ${info.powerProfile.memoryCircuitBreakerMb} Mo · cache ${Math.round(info.powerProfile.sqliteCacheKb / 1000)} Mo`
                  : '—'}
              </div>
              <div>NODE_OPTIONS : {info?.nodeOptions || '—'}</div>
              <div>Environnement : {info?.renderEnv ? 'Render Cloud' : 'Standard / Local'}</div>
              <div>SKIP_INITIAL_HYDRATION : {info?.skipInitialHydration ? 'true' : 'false'}</div>
              <div>Health Check : GET /api/health (200 OK immédiat)</div>
            </div>

            {supaStatus && (
              <div className="mt-4 rounded-lg border border-slate-800 bg-[#0B0F17] p-3.5 text-xs">
                <div className="flex items-center justify-between font-medium">
                  <span className="text-slate-200">
                    {supaStatus.connected
                      ? `Connecté (${supaStatus.urlHost})`
                      : 'Non connecté'}
                  </span>
                  <span className={supaStatus.connected ? 'text-emerald-400' : 'text-amber-400'}>
                    {supaStatus.connected ? 'OK' : 'Attention'}
                  </span>
                </div>
                {supaStatus.error && (
                  <p className="mt-1 text-red-400">{supaStatus.error}</p>
                )}
                {supaStatus.connected && (
                  <p className="mt-1 text-slate-400 tabular-nums">
                    Distant : {supaStatus.remoteCounts.films ?? 0} fiches ·{' '}
                    {supaStatus.remoteCounts.lecteurs ?? 0} lecteurs ·{' '}
                    {supaStatus.remoteCounts.sitemap_entries ?? 0} URLs
                  </p>
                )}
              </div>
            )}

            {syncMsg && <p className="mt-3 text-xs text-blue-400">{syncMsg}</p>}
          </div>

          <div className="mt-5 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handleTestSupabase}
              disabled={testing}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${testing ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>Tester la connexion</span>
            </button>

            <button
              type="button"
              onClick={handleManualSync}
              className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500"
            >
              Synchroniser vers Supabase
            </button>
          </div>
        </section>
      </div>

      {/* Copyable Supabase SQL Schema */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-100">
              Script SQL Supabase (PostgreSQL)
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              À exécuter une fois dans l’éditeur SQL de votre projet Supabase (tables + index identiques à SQLite).
            </p>
          </div>

          <button
            type="button"
            onClick={handleCopySql}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                <span>Copié</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Copier le SQL</span>
              </>
            )}
          </button>
        </div>

        <pre className="mt-4 max-h-96 overflow-auto rounded-lg border border-slate-800 bg-[#0B0F17] p-4 font-mono text-xs leading-relaxed text-slate-300 console-scroll">
          {info?.sqlSchema || 'Chargement du script SQL…'}
        </pre>
      </section>
    </div>
  );
}
