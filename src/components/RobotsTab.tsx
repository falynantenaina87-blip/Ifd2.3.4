import { useRef, useState } from 'react';
import {
  Activity,
  Bell,
  CheckCircle2,
  Download,
  FlaskConical,
  Globe,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  Upload,
} from 'lucide-react';
import type {
  AutopilotConfig,
  MediaFilterMode,
  RenderPlanTier,
  RobotsStatusResponse,
  StatsSummary,
  UnitTestResponse,
  ZeroLecteursSummary,
} from '../types';

const PLAN_PRESETS: Record<
  RenderPlanTier,
  { label: string; maxConcurrency: number; recommendedConcurrency: number; recommendedDelayMs: number }
> = {
  auto: {
    label: 'Auto-détecté (selon RAM / Render)',
    maxConcurrency: 20,
    recommendedConcurrency: 3,
    recommendedDelayMs: 350,
  },
  free: {
    label: 'Render Gratuit (512 Mo · 1–4 robots)',
    maxConcurrency: 4,
    recommendedConcurrency: 3,
    recommendedDelayMs: 350,
  },
  starter: {
    label: 'Render Starter (512 Mo–1 Go · 1–8 robots)',
    maxConcurrency: 8,
    recommendedConcurrency: 5,
    recommendedDelayMs: 200,
  },
  standard: {
    label: 'Render Standard (2 Go · 1–20 robots)',
    maxConcurrency: 20,
    recommendedConcurrency: 10,
    recommendedDelayMs: 100,
  },
  pro: {
    label: 'Render Pro / Puissance max (4 Go+ · 1–50 robots)',
    maxConcurrency: 50,
    recommendedConcurrency: 24,
    recommendedDelayMs: 0,
  },
};

function formatIntervalHint(sec: number): string {
  if (!Number.isFinite(sec) || sec < 60) {
    const clamped = Math.max(0.1, Math.round((sec || 0) * 10) / 10);
    return `${String(clamped).replace('.', ',')} s`;
  }
  if (sec % 3600 === 0) return `${sec / 3600} h`;
  const m = Math.floor(sec / 60);
  const s = Math.round((sec % 60) * 10) / 10;
  return s === 0 ? `${m} min` : `${m}m ${String(s).replace('.', ',')}s`;
}

interface RobotsTabProps {
  statusData: RobotsStatusResponse;
  stats: StatsSummary | null;
  onRefresh: () => void;
  onOpenSupabaseModal: () => void;
}

function formatEta(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '—';
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

export function RobotsTab({
  statusData,
  stats,
  onRefresh,
  onOpenSupabaseModal,
}: RobotsTabProps) {
  const { runtime, autopilot, notifications, sitemapMeta, supabaseConfigured, demoFixtures } =
    statusData;

  // Autopilot & power form state synced on explicit save
  const [apEnabled, setApEnabled] = useState(autopilot.enabled);
  const [apPlan, setApPlan] = useState<RenderPlanTier>(autopilot.power_plan || 'auto');
  const [apIntervalInput, setApIntervalInput] = useState(String(autopilot.interval_seconds));
  const [apConcurrency, setApConcurrency] = useState(autopilot.concurrency);
  const [apDelay, setApDelay] = useState(autopilot.delay_ms);
  const [apSitemapRefresh, setApSitemapRefresh] = useState(autopilot.sitemap_refresh_enabled ?? true);
  const [apSitemapUrls, setApSitemapUrls] = useState(autopilot.sitemap_urls || '');
  const [apMediaFilter, setApMediaFilter] = useState<MediaFilterMode>(autopilot.media_filter || 'all');
  const [apSaving, setApSaving] = useState(false);
  const [apSavedMsg, setApSavedMsg] = useState(false);

  const parsedIntervalSec = Number(apIntervalInput.replace(',', '.'));
  const isAutoUpdate4hActive =
    autopilot.enabled && autopilot.interval_seconds === 14400 && autopilot.sitemap_refresh_enabled;

  // Sitemap state
  const [sitemapBaseUrl, setSitemapBaseUrl] = useState('');
  const [importFeedback, setImportFeedback] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Unit test & targeted single-anime scan state
  const [testUrl, setTestUrl] = useState(demoFixtures[0]?.url || 'demo://film-sample');
  const [testingUrl, setTestingUrl] = useState(false);
  const [animeForceRescan, setAnimeForceRescan] = useState(false);
  const [testResult, setTestResult] = useState<UnitTestResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  // Extractor options
  const [forceRescan, setForceRescan] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Zero-lecteur detector & re-analyzer state
  const [zeroMediaType, setZeroMediaType] = useState<'anime' | 'all'>('anime');
  const [zeroIncludeSitemap, setZeroIncludeSitemap] = useState(true);
  const [zeroCheckSupabase, setZeroCheckSupabase] = useState(false);
  const [zeroAutoContinue, setZeroAutoContinue] = useState(true);
  const [zeroDetecting, setZeroDetecting] = useState(false);
  const [zeroSummary, setZeroSummary] = useState<ZeroLecteursSummary | null>(null);
  const [zeroError, setZeroError] = useState<string | null>(null);

  // Console filter
  const [logFilter, setLogFilter] = useState<'all' | 'warn' | 'error'>('all');

  const postAction = async (url: string, body?: unknown) => {
    setActionError(null);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(json.error || `Erreur HTTP ${res.status}`);
    }
    onRefresh();
    return json;
  };

  const activeMaxConcurrency =
    apPlan === 'auto'
      ? runtime.powerProfile.plan === 'auto'
        ? runtime.maxConcurrency
        : Math.max(runtime.maxConcurrency, PLAN_PRESETS.auto.maxConcurrency)
      : PLAN_PRESETS[apPlan].maxConcurrency;

  const handlePlanChange = (nextPlan: RenderPlanTier) => {
    setApPlan(nextPlan);
    const preset = PLAN_PRESETS[nextPlan];
    if (nextPlan === 'auto') {
      setApConcurrency((prev) => Math.max(1, Math.min(runtime.maxConcurrency, prev)));
      return;
    }
    setApConcurrency(preset.recommendedConcurrency);
    setApDelay(preset.recommendedDelayMs);
  };

  const saveAutopilotPayload = async (payload: {
    enabled: boolean;
    power_plan: RenderPlanTier;
    interval_seconds: number;
    concurrency: number;
    delay_ms: number;
    sitemap_refresh_enabled: boolean;
    sitemap_urls: string;
    media_filter: MediaFilterMode;
  }) => {
    setApSaving(true);
    setApSavedMsg(false);
    setActionError(null);
    try {
      const res = await fetch('/api/autopilot/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Sauvegarde impossible');
      const updated = json as AutopilotConfig;
      setApEnabled(updated.enabled);
      setApPlan(updated.power_plan);
      setApIntervalInput(String(updated.interval_seconds));
      setApConcurrency(updated.concurrency);
      setApDelay(updated.delay_ms);
      setApSitemapRefresh(updated.sitemap_refresh_enabled);
      setApSitemapUrls(updated.sitemap_urls);
      setApMediaFilter(updated.media_filter || 'all');
      setApSavedMsg(true);
      setTimeout(() => setApSavedMsg(false), 2500);
      onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Erreur configuration Autopilote');
    } finally {
      setApSaving(false);
    }
  };

  const handleSaveAutopilot = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveAutopilotPayload({
      enabled: apEnabled,
      power_plan: apPlan,
      interval_seconds: parsedIntervalSec,
      concurrency: apConcurrency,
      delay_ms: apDelay,
      sitemap_refresh_enabled: apSitemapRefresh,
      sitemap_urls: apSitemapUrls,
      media_filter: apMediaFilter,
    });
  };

  const handleActivateAutoUpdate4h = async () => {
    await saveAutopilotPayload({
      enabled: true,
      power_plan: apPlan,
      interval_seconds: 14400,
      concurrency: apConcurrency,
      delay_ms: apDelay,
      sitemap_refresh_enabled: true,
      sitemap_urls: apSitemapUrls,
      media_filter: apMediaFilter,
    });
  };

  const handleRunTestUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = testUrl.trim();
    if (!/^(https?:\/\/|demo:\/\/)/i.test(trimmed)) {
      setTestError('Pour tester 1 URL, saisissez une URL complète (https://...). Pour un animé par nom, cliquez sur « Scanner tout l’animé ».');
      return;
    }
    setTestingUrl(true);
    setTestError(null);
    setTestResult(null);
    try {
      const data = (await postAction('/api/robots/test-url', { url: trimmed })) as UnitTestResponse;
      setTestResult(data);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Échec du test unitaire.');
    } finally {
      setTestingUrl(false);
    }
  };

  const handleScanSingleAnime = async () => {
    setTestError(null);
    setTestResult(null);
    try {
      await postAction('/api/robots/extract-anime', {
        query: testUrl.trim(),
        forceRescan: animeForceRescan,
      });
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Échec du scan de l’animé.');
    }
  };

  const handleDetectZeroLecteurs = async () => {
    setZeroDetecting(true);
    setZeroError(null);
    try {
      const params = new URLSearchParams({
        mediaType: zeroMediaType,
        includeEmptySitemap: zeroIncludeSitemap ? '1' : '0',
        checkSupabase: supabaseConfigured && zeroCheckSupabase ? '1' : '0',
        limit: '50',
      });
      const res = await fetch(`/api/robots/zero-lecteurs?${params.toString()}`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json.error || `Erreur HTTP ${res.status}`);
      }
      setZeroSummary(json as ZeroLecteursSummary);
    } catch (err) {
      setZeroError(err instanceof Error ? err.message : 'Erreur détection 0 lecteur.');
    } finally {
      setZeroDetecting(false);
    }
  };

  const handleStartZeroLecteursScan = async () => {
    setZeroError(null);
    try {
      await postAction('/api/robots/zero-lecteurs/start', {
        mediaType: zeroMediaType,
        includeEmptySitemap: zeroIncludeSitemap,
        checkSupabase: supabaseConfigured && zeroCheckSupabase,
        autoContinue: zeroAutoContinue,
      });
    } catch (err) {
      setZeroError(err instanceof Error ? err.message : 'Impossible de lancer la réanalyse.');
    }
  };

  const handleImportSitemapFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportFeedback(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const data = await postAction('/api/robots/sitemap/import', { entries: parsed });
      setImportFeedback(`${data.imported} URL(s) importée(s).`);
    } catch (err) {
      setImportFeedback(err instanceof Error ? err.message : 'Fichier JSON invalide.');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const progressPct =
    runtime.progress.total > 0
      ? Math.min(100, Math.round((runtime.progress.processed / runtime.progress.total) * 100))
      : 0;

  const filteredLogs = runtime.logs.filter((l) => {
    if (logFilter === 'warn') return l.level === 'warn' || l.level === 'error';
    if (logFilter === 'error') return l.level === 'error';
    return true;
  });

  const unreadCount = notifications.filter((n) => !n.read).length;

  return (
    <div className="space-y-6">
      {/* Initial Hydration Banner */}
      {runtime.hydrating && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-blue-900/70 bg-blue-950/30 px-5 py-4"
        >
          <div>
            <div className="text-sm font-semibold text-blue-200">
              Restauration initiale Supabase en cours
            </div>
            <p className="mt-0.5 text-xs text-blue-300/80">
              {runtime.hydrationMessage || 'Synchronisation par lots de 500 lignes…'} — Les statistiques globales seront rafraîchies à la fin.
            </p>
          </div>
          <div className="flex items-center gap-4 text-xs font-mono text-blue-200 tabular-nums">
            <span>Films : {runtime.hydrationProgress.films}</span>
            <span>Lecteurs : {runtime.hydrationProgress.lecteurs}</span>
            <span>Sitemap : {runtime.hydrationProgress.sitemap}</span>
          </div>
        </div>
      )}

      {/* Supabase & Power Profile Status Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800 bg-[#111827] px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-300">
          <span className="font-medium text-slate-100">{runtime.powerProfile.label}</span>
          <span aria-hidden="true" className="text-slate-600">·</span>
          <span className="font-mono tabular-nums text-blue-300">
            {autopilot.concurrency} / {runtime.maxConcurrency} robot{runtime.maxConcurrency > 1 ? 's' : ''}
          </span>
          <span aria-hidden="true" className="text-slate-600">·</span>
          <span className={supabaseConfigured ? 'text-emerald-400' : 'text-amber-400'}>
            {supabaseConfigured ? 'Synchro Supabase active' : 'Supabase non configuré (mode local)'}
          </span>
          <span aria-hidden="true" className="text-slate-600">·</span>
          <span className="font-mono tabular-nums text-slate-400">
            RAM RSS : {runtime.memoryRssMb} / {runtime.powerProfile.ramLimitMb} Mo
          </span>
        </div>
        <button
          type="button"
          onClick={onOpenSupabaseModal}
          className="text-xs font-medium text-blue-400 hover:text-blue-300 hover:underline whitespace-nowrap shrink-0"
        >
          Détails Supabase
        </button>
      </div>

      {/* 4 KPI Strip */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800 bg-[#111827] p-4">
          <div className="text-xs text-slate-400">Fiches indexées</div>
          <div className="mt-1 font-display text-2xl font-bold text-slate-50 tabular-nums">
            {stats ? stats.totalFilms : '—'}
          </div>
          <div className="mt-1 text-xs text-slate-400 tabular-nums">
            {stats
              ? `${stats.filmsCount} film${stats.filmsCount > 1 ? 's' : ''} · ${stats.seriesCount} série${stats.seriesCount > 1 ? 's' : ''} · ${stats.animesCount} animé${stats.animesCount > 1 ? 's' : ''}`
              : 'En attente…'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#111827] p-4">
          <div className="text-xs text-slate-400">Lecteurs sauvegardés</div>
          <div className="mt-1 font-display text-2xl font-bold text-emerald-400 tabular-nums">
            {stats ? stats.totalLecteurs : '—'}
          </div>
          <div className="mt-1 text-xs tabular-nums">
            {stats && (stats.animesZeroLecteursCount > 0 || stats.zeroLecteursCount > 0) ? (
              <span className="text-amber-400">
                {stats.animesZeroLecteursCount} animé{stats.animesZeroLecteursCount > 1 ? 's' : ''} à 0 lecteur
              </span>
            ) : (
              <span className="text-slate-400">Tous conservés en base</span>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#111827] p-4">
          <div className="text-xs text-slate-400">Flux HD & 4K</div>
          <div className="mt-1 font-display text-2xl font-bold text-blue-400 tabular-nums">
            {stats ? stats.hdCount : '—'}
          </div>
          <div className="mt-1 text-xs text-slate-400 tabular-nums">
            {stats
              ? `sur ${stats.providersCount} fournisseur${stats.providersCount > 1 ? 's' : ''}`
              : 'En attente…'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#111827] p-4">
          <div className="text-xs text-slate-400">URLs Sitemap en attente</div>
          <div className="mt-1 font-display text-2xl font-bold text-slate-50 tabular-nums">
            {stats ? stats.pendingUrlsCount : '—'}
          </div>
          <div className="mt-1 text-xs text-slate-400 tabular-nums">
            {stats ? `${stats.sitemapCount} URLs découvertes` : 'En attente…'}
          </div>
        </div>
      </div>

      {actionError && (
        <div
          role="alert"
          className="rounded-xl border border-red-900/60 bg-red-950/30 px-4 py-3 text-xs text-red-200"
        >
          {actionError}
        </div>
      )}

      {/* Active Robot Progress Panel */}
      {runtime.running && (
        <section
          aria-label="Progression du robot actif"
          className="rounded-xl border border-blue-900/60 bg-[#111827] p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                <Activity className="h-4 w-4 text-blue-400" aria-hidden="true" />
                <span>
                  Robot actif :{' '}
                  {runtime.activeRobot === 'zero_lecteurs' ? 'Réanalyse 0 lecteur (vagues auto)' : runtime.activeRobot}
                </span>
                {runtime.paused && <span className="text-xs text-amber-400">· En pause</span>}
              </div>
              {runtime.progress.currentItem && (
                <p className="mt-1 truncate max-w-2xl font-mono text-xs text-slate-400">
                  {runtime.progress.currentItem}
                </p>
              )}
            </div>

            <div className="flex items-center gap-2">
              {runtime.paused ? (
                <button
                  type="button"
                  onClick={() => void postAction('/api/robots/resume')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Reprendre</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void postAction('/api/robots/pause')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
                >
                  <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Pause</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void postAction('/api/robots/stop')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500"
              >
                <Square className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Arrêter</span>
              </button>
            </div>
          </div>

          <div className="mt-4">
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full bg-blue-500 transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs font-mono text-slate-400 tabular-nums">
              <span>
                {runtime.progress.processed} / {runtime.progress.total} ({progressPct}%)
              </span>
              <span>
                {runtime.progress.speedPerMin} URL/min · ETA {formatEta(runtime.progress.etaSeconds)} ·{' '}
                {runtime.progress.activeWorkers} worker(s)
              </span>
            </div>
          </div>
        </section>
      )}

      {/* Row 1: Autopilot 24/7 + Notifications */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <section className="rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-100">
                Autopilote 24/7, Puissance & Ordonnancement
              </h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Visite les sitemaps, détecte les nouveaux animés absents de la base et les enregistre
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={apSaving}
                onClick={() => void handleActivateAutoUpdate4h()}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                  isAutoUpdate4hActive
                    ? 'border border-emerald-700/70 bg-emerald-950/50 text-emerald-300 hover:bg-emerald-900/50'
                    : 'border border-blue-700/70 bg-blue-950/50 text-blue-300 hover:bg-blue-900/50'
                } disabled:opacity-50`}
              >
                {isAutoUpdate4hActive ? 'Auto-MÀJ 4h active' : 'Activer Auto-MÀJ 4h'}
              </button>
              <button
                type="button"
                disabled={runtime.running || runtime.hydrating}
                onClick={() =>
                  void postAction('/api/robots/autopilot/run', { forceSitemapRefresh: true }).catch((err) =>
                    setActionError(err instanceof Error ? err.message : 'Erreur cycle Autopilote')
                  )
                }
                className="rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50 whitespace-nowrap"
              >
                Lancer un cycle
              </button>
            </div>
          </div>

          <form onSubmit={handleSaveAutopilot} className="mt-4 space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="ap-power-plan" className="block text-xs font-medium text-slate-300">
                  Profil / Plan Render
                </label>
                <select
                  id="ap-power-plan"
                  value={apPlan}
                  onChange={(e) => handlePlanChange(e.target.value as RenderPlanTier)}
                  className="mt-1.5 w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                >
                  {(Object.keys(PLAN_PRESETS) as RenderPlanTier[]).map((tier) => (
                    <option key={tier} value={tier}>
                      {PLAN_PRESETS[tier].label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="ap-interval-sec" className="block text-xs font-medium text-slate-300">
                  Intervalle (secondes · min 0,1) · {formatIntervalHint(parsedIntervalSec)}
                </label>
                <input
                  id="ap-interval-sec"
                  type="number"
                  min={0.1}
                  max={86400}
                  step={0.1}
                  value={apIntervalInput}
                  onChange={(e) => setApIntervalInput(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 font-mono tabular-nums focus:border-blue-500 focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor="ap-concurrency" className="block text-xs font-medium text-slate-300">
                  Robots actifs (1 à {activeMaxConcurrency})
                </label>
                <input
                  id="ap-concurrency"
                  type="number"
                  min={1}
                  max={activeMaxConcurrency}
                  value={apConcurrency}
                  onChange={(e) => setApConcurrency(Number(e.target.value))}
                  className="mt-1.5 w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 font-mono tabular-nums focus:border-blue-500 focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor="ap-delay" className="block text-xs font-medium text-slate-300">
                  Délai / rapidité (ms · 0 = vitesse max)
                </label>
                <input
                  id="ap-delay"
                  type="number"
                  min={0}
                  max={10000}
                  step={25}
                  value={apDelay}
                  onChange={(e) => setApDelay(Number(e.target.value))}
                  className="mt-1.5 w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 font-mono tabular-nums focus:border-blue-500 focus:outline-none"
                />
              </div>

              <div className="sm:col-span-2">
                <label htmlFor="ap-media-filter" className="block text-xs font-medium text-slate-300">
                  Mode de filtrage média
                </label>
                <select
                  id="ap-media-filter"
                  value={apMediaFilter}
                  onChange={(e) =>
                    setApMediaFilter(e.target.value === 'films_only' ? 'films_only' : 'all')
                  }
                  className="mt-1.5 w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                >
                  <option value="all">Tous les médias (Films, Séries, Animés)</option>
                  <option value="films_only">Films de long métrage uniquement</option>
                </select>
              </div>
            </div>

            <div>
              <label htmlFor="ap-sitemap-urls" className="block text-xs font-medium text-slate-300">
                Sites / Sitemaps surveillés (1 URL par ligne · optionnel si SOURCE_BASE_URL défini)
              </label>
              <textarea
                id="ap-sitemap-urls"
                rows={2}
                value={apSitemapUrls}
                onChange={(e) => setApSitemapUrls(e.target.value)}
                placeholder={
                  sitemapMeta.last_discovery_url ||
                  'https://site-anime-1.org\nhttps://site-anime-2.org/sitemap_index.xml'
                }
                className="mt-1.5 w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs font-mono text-slate-100 placeholder:text-slate-600 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div className="flex flex-col gap-2.5 pt-1">
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
                <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-slate-200">
                  <input
                    type="checkbox"
                    checked={apEnabled}
                    onChange={(e) => setApEnabled(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-600 bg-[#0B0F17] text-blue-600 focus:ring-blue-500"
                  />
                  <span>Activer l’autopilote planifié</span>
                </label>

                <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-slate-200">
                  <input
                    type="checkbox"
                    checked={apSitemapRefresh}
                    onChange={(e) => setApSitemapRefresh(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-600 bg-[#0B0F17] text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>Visiter les sitemaps à chaque cycle (nouveaux animés)</span>
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
                <span className="text-xs text-slate-400">
                  {apSavedMsg ? (
                    <span className="text-emerald-400">Paramètres enregistrés</span>
                  ) : (
                    <>
                      {autopilot.last_status ? `Dernier état : ${autopilot.last_status}` : 'Aucun cycle exécuté'}
                      {autopilot.enabled && autopilot.next_run_at
                        ? ` · Prochain : ${new Date(autopilot.next_run_at).toLocaleTimeString('fr-FR')}`
                        : ''}
                    </>
                  )}
                </span>
                <button
                  type="submit"
                  disabled={apSaving}
                  className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                >
                  {apSaving ? 'Enregistrement…' : 'Enregistrer'}
                </button>
              </div>
            </div>
          </form>
        </section>

        {/* Notifications Panel */}
        <section className="flex flex-col rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-5">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-slate-400" aria-hidden="true" />
              <h2 className="font-display text-base font-semibold text-slate-100">
                Alertes & Diagnostic
              </h2>
              {unreadCount > 0 && (
                <span className="font-mono text-xs text-amber-400 tabular-nums">
                  ({unreadCount})
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void postAction('/api/notifications/read-all')}
                className="text-xs text-slate-400 hover:text-slate-200"
              >
                Tout lire
              </button>
              <span aria-hidden="true" className="text-slate-700">/</span>
              <button
                type="button"
                onClick={async () => {
                  await fetch('/api/notifications', { method: 'DELETE' });
                  onRefresh();
                }}
                className="text-xs text-slate-400 hover:text-red-300"
              >
                Effacer
              </button>
            </div>
          </div>

          <div className="mt-3 flex-1 space-y-2.5 max-h-48 overflow-y-auto console-scroll">
            {notifications.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500">
                Aucune alerte. Le pré-vol surveillera les erreurs 403, Cloudflare et cookies expirés.
              </p>
            ) : (
              notifications.map((n) => (
                <div
                  key={n.id}
                  className={`rounded-lg border px-3 py-2.5 text-xs ${
                    n.level === 'error'
                      ? 'border-red-900/50 bg-red-950/20 text-red-200'
                      : n.level === 'warn'
                        ? 'border-amber-900/50 bg-amber-950/20 text-amber-200'
                        : 'border-slate-800 bg-[#0B0F17] text-slate-300'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 font-semibold">
                    <span>{n.title}</span>
                    <span className="font-mono text-[11px] opacity-70 tabular-nums">
                      {new Date(n.created_at).toLocaleTimeString('fr-FR')}
                    </span>
                  </div>
                  <p className="mt-1 opacity-90">{n.message}</p>
                  {n.action_hint && (
                    <p className="mt-1 text-[11px] text-blue-300">Conseil : {n.action_hint}</p>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Row 2: Sitemap Discovery + Unit Test 1 URL */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Robot 1: Sitemap */}
        <section className="rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-5">
          <div className="flex items-center gap-2 border-b border-slate-800 pb-3">
            <Globe className="h-4 w-4 text-blue-400" aria-hidden="true" />
            <h2 className="font-display text-base font-semibold text-slate-100">
              Robot 1 · Découverte Sitemap XML
            </h2>
          </div>

          <p className="mt-3 text-xs text-slate-400">
            Explore <span className="font-mono text-slate-300">/sitemap_index.xml</span>,{' '}
            <span className="font-mono text-slate-300">/sitemap.xml</span> et{' '}
            <span className="font-mono text-slate-300">/wp-sitemap.xml</span> (.xml et .xml.gz) en excluant les pages éditoriales.
          </p>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void postAction('/api/robots/sitemap/discover', {
                baseUrl: sitemapBaseUrl.trim() || undefined,
              }).catch((err) =>
                setActionError(err instanceof Error ? err.message : 'Erreur Sitemap')
              );
            }}
            className="mt-4 space-y-3"
          >
            <div>
              <label htmlFor="sitemap-base-url" className="block text-xs font-medium text-slate-300">
                URL(s) racine ou sitemap XML (optionnel si configuré ci-dessus)
              </label>
              <input
                id="sitemap-base-url"
                type="text"
                placeholder="https://exemple-catalogue.org"
                value={sitemapBaseUrl}
                onChange={(e) => setSitemapBaseUrl(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="submit"
                disabled={runtime.running || runtime.hydrating}
                className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              >
                Découvrir Sitemap
              </button>

              <a
                href="/api/robots/sitemap/export"
                download="mediaindex-sitemap.json"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Export JSON</span>
              </a>

              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800">
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Import JSON</span>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/json,.json"
                  onChange={handleImportSitemapFile}
                  className="sr-only"
                />
              </label>
            </div>
          </form>

          {importFeedback && (
            <p className="mt-2.5 text-xs text-emerald-400">{importFeedback}</p>
          )}
          {sitemapMeta.last_discovery_url && (
            <p className="mt-3 text-xs text-slate-400 font-mono truncate">
              Dernier scan : {sitemapMeta.last_discovery_url}
            </p>
          )}
        </section>

        {/* Unit Test on 1 URL & Targeted Single-Anime Scan */}
        <section className="rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <FlaskConical className="h-4 w-4 text-blue-400" aria-hidden="true" />
              <h2 className="font-display text-base font-semibold text-slate-100">
                Test unitaire &amp; Scan d’un animé précis
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {demoFixtures.map((fix) => (
                <button
                  key={fix.url}
                  type="button"
                  onClick={() => setTestUrl(fix.url)}
                  className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                    testUrl === fix.url
                      ? 'bg-slate-700 text-slate-100'
                      : 'bg-[#0B0F17] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {fix.label.split('·')[0].trim()}
                </button>
              ))}
            </div>
          </div>

          <p className="mt-3 text-xs text-slate-400">
            Collez l’URL de la fiche d’un animé, l’URL d’un épisode ou son nom exact (déjà présent dans le sitemap) pour extraire tous ses épisodes et synchroniser vers Supabase.
          </p>

          <form onSubmit={handleRunTestUrl} className="mt-3 space-y-2.5">
            <div className="flex flex-col gap-2.5 sm:flex-row">
              <div className="flex-1">
                <label htmlFor="unit-test-url" className="sr-only">
                  URL ou nom de l’animé
                </label>
                <input
                  id="unit-test-url"
                  type="text"
                  value={testUrl}
                  onChange={(e) => setTestUrl(e.target.value)}
                  placeholder="https://site.../anime/nom-anime/ ou nom (ex: Frieren)"
                  className="w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm font-mono text-slate-100 placeholder:text-slate-600 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={runtime.running || runtime.hydrating || !testUrl.trim()}
                  onClick={() => void handleScanSingleAnime()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 whitespace-nowrap"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Scanner tout l’animé</span>
                </button>
                <button
                  type="submit"
                  disabled={testingUrl}
                  className="rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap"
                >
                  {testingUrl ? 'Analyse…' : 'Tester 1 URL'}
                </button>
              </div>
            </div>

            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={animeForceRescan}
                onChange={(e) => setAnimeForceRescan(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-600 bg-[#0B0F17] text-emerald-600"
              />
              <span>Forcer le rescan des épisodes déjà extraits</span>
            </label>
          </form>

          {testError && (
            <p className="mt-3 text-xs text-red-400">{testError}</p>
          )}

          {testResult && (
            <div className="mt-4 space-y-3 rounded-lg border border-slate-800 bg-[#0B0F17] p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-medium text-slate-100">
                  {testResult.result.titre}
                  <span className="ml-2 font-normal text-slate-400">
                    {testResult.result.media_type}
                    {testResult.result.code_episode ? ` · ${testResult.result.code_episode}` : ''}
                    {testResult.result.annee ? ` · ${testResult.result.annee}` : ''}
                  </span>
                </div>
                <span
                  className={
                    testResult.saved
                      ? 'text-emerald-400'
                      : testResult.skippedNonFilm
                        ? 'text-sky-400'
                        : 'text-amber-400'
                  }
                >
                  {testResult.saved
                    ? `${testResult.result.lecteurs.length} lecteur(s) indexé(s)`
                    : testResult.skippedNonFilm
                      ? testResult.blockedReason || 'Ignoré (mode Films uniquement)'
                      : testResult.blockedReason || 'Non sauvegardé'}
                </span>
              </div>

              {testResult.result.lecteurs.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead className="border-b border-slate-800 text-slate-400">
                      <tr>
                        <th className="py-1.5 pr-3 font-medium">Serveur</th>
                        <th className="py-1.5 pr-3 font-medium">Fournisseur</th>
                        <th className="py-1.5 pr-3 font-medium">Langue</th>
                        <th className="py-1.5 pr-3 font-medium">Qualité</th>
                        <th className="py-1.5 font-medium">Iframe</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70 text-slate-200">
                      {testResult.result.lecteurs.map((l, idx) => (
                        <tr key={idx}>
                          <td className="py-1.5 pr-3">{l.nom_serveur}</td>
                          <td className="py-1.5 pr-3">{l.fournisseur}</td>
                          <td className="py-1.5 pr-3">{l.langue}</td>
                          <td className="py-1.5 pr-3 font-mono">{l.qualite}</td>
                          <td className="py-1.5 font-mono text-slate-400 truncate max-w-[220px]">
                            {l.url_iframe}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Row 3: Robots 2, 3, 4 */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {/* Robot 2 */}
        <section className="flex flex-col justify-between rounded-xl border border-slate-800 bg-[#111827] p-5">
          <div>
            <h3 className="font-display text-sm font-semibold text-slate-100">
              Robot 2 · Extracteur Multi-Lecteurs
            </h3>
            <p className="mt-1.5 text-xs text-slate-400">
              Parcourt les nouvelles URLs du sitemap ({autopilot.concurrency} robot{autopilot.concurrency > 1 ? 's' : ''} · {autopilot.delay_ms} ms) et synchronise vers Supabase.
            </p>
            <label className="mt-3 inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={forceRescan}
                onChange={(e) => setForceRescan(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-600 bg-[#0B0F17] text-blue-600"
              />
              <span>Forcer le rescan complet (forceRescan)</span>
            </label>
          </div>

          <button
            type="button"
            disabled={runtime.running || runtime.hydrating}
            onClick={() =>
              void postAction('/api/robots/extractor/start', { forceRescan }).catch((err) =>
                setActionError(err instanceof Error ? err.message : 'Erreur extracteur')
              )
            }
            className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Lancer l’Extracteur</span>
          </button>
        </section>

        {/* Robot 3 */}
        <section className="flex flex-col justify-between rounded-xl border border-slate-800 bg-[#111827] p-5">
          <div>
            <h3 className="font-display text-sm font-semibold text-slate-100">
              Robot 3 · Vérificateur de disponibilité
            </h3>
            <p className="mt-1.5 text-xs text-slate-400">
              Sonde les lecteurs ({autopilot.concurrency} robot{autopilot.concurrency > 1 ? 's' : ''} · {autopilot.delay_ms} ms) et met à jour la date de vérification. Tous les liens restent sauvegardés.
            </p>
          </div>

          <button
            type="button"
            disabled={runtime.running || runtime.hydrating}
            onClick={() =>
              void postAction('/api/robots/health/start').catch((err) =>
                setActionError(err instanceof Error ? err.message : 'Erreur contrôle')
              )
            }
            className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-700 disabled:opacity-50"
          >
            <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Contrôler la disponibilité</span>
          </button>
        </section>

        {/* Robot 4 */}
        <section className="flex flex-col justify-between rounded-xl border border-slate-800 bg-[#111827] p-5">
          <div>
            <h3 className="font-display text-sm font-semibold text-slate-100">
              Robot 4 · Détecteur de qualité vidéo
            </h3>
            <p className="mt-1.5 text-xs text-slate-400">
              Sonde embeds et manifestes HLS .m3u8 ({autopilot.concurrency} robot{autopilot.concurrency > 1 ? 's' : ''} · {autopilot.delay_ms} ms) pour identifier 4K, 1080p, 720p, 480p ou 360p.
            </p>
          </div>

          <button
            type="button"
            disabled={runtime.running || runtime.hydrating}
            onClick={() =>
              void postAction('/api/robots/quality/start').catch((err) =>
                setActionError(err instanceof Error ? err.message : 'Erreur qualité')
              )
            }
            className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-700 disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Analyser les qualités</span>
          </button>
        </section>
      </div>

      {/* Zero-Lecteur Detector & Targeted Re-analyzer */}
      <section className="rounded-xl border border-amber-900/40 bg-[#111827] p-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-3">
          <div>
            <div className="flex items-center gap-2">
              <Search className="h-4 w-4 text-amber-400" aria-hidden="true" />
              <h2 className="font-display text-base font-semibold text-slate-100">
                Détection &amp; Réanalyse des animés à 0 lecteur
              </h2>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Repère uniquement les fiches/URLs sans lecteur et les réanalyse. Les animés et épisodes qui possèdent déjà au moins 1 lecteur sont strictement ignorés pour économiser temps et bande passante.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={zeroDetecting || runtime.hydrating}
              onClick={() => void handleDetectZeroLecteurs()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-700 disabled:opacity-50 whitespace-nowrap"
            >
              <Search className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
              <span>{zeroDetecting ? 'Détection…' : 'Détecter les 0 lecteur'}</span>
            </button>

            <button
              type="button"
              disabled={runtime.running || runtime.hydrating}
              onClick={() => void handleStartZeroLecteursScan()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50 whitespace-nowrap"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Réanalyser les 0 lecteur</span>
            </button>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-4 text-xs text-slate-300">
          <div className="flex items-center gap-2">
            <label htmlFor="zero-scope" className="text-slate-400">
              Périmètre :
            </label>
            <select
              id="zero-scope"
              value={zeroMediaType}
              onChange={(e) => setZeroMediaType(e.target.value === 'all' ? 'all' : 'anime')}
              className="rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
            >
              <option value="anime">Animés uniquement</option>
              <option value="all">Tous les médias (Films, Séries, Animés)</option>
            </select>
          </div>

          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={zeroIncludeSitemap}
              onChange={(e) => setZeroIncludeSitemap(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-600 bg-[#0B0F17] text-amber-600"
            />
            <span>Inclure les URLs sitemap vides / en erreur</span>
          </label>

          {supabaseConfigured && (
            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={zeroCheckSupabase}
                onChange={(e) => setZeroCheckSupabase(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-600 bg-[#0B0F17] text-amber-600"
              />
              <span>Vérifier aussi Supabase (distant · consomme du quota)</span>
            </label>
          )}

          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={zeroAutoContinue}
              onChange={(e) => setZeroAutoContinue(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-600 bg-[#0B0F17] text-amber-600"
            />
            <span>Enchaînement auto toutes les 3 000 fiches (côté serveur, continue sans connexion)</span>
          </label>
        </div>

        {zeroError && (
          <p className="mt-3 text-xs text-red-400">{zeroError}</p>
        )}

        {/* Live counts or detailed detection summary */}
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2.5">
            <div className="text-[11px] text-slate-400">Fiches à 0 lecteur</div>
            <div className="mt-0.5 font-mono text-lg font-bold text-amber-400 tabular-nums">
              {zeroSummary
                ? zeroSummary.zeroLecteursFilmsCount
                : stats
                  ? zeroMediaType === 'anime'
                    ? stats.animesZeroLecteursCount
                    : stats.zeroLecteursCount
                  : '—'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2.5">
            <div className="text-[11px] text-slate-400">Séries / Animés sans aucun lecteur</div>
            <div className="mt-0.5 font-mono text-lg font-bold text-slate-100 tabular-nums">
              {zeroSummary ? zeroSummary.zeroLecteursSeriesCount : '—'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2.5">
            <div className="text-[11px] text-slate-400">URLs sitemap vides / erreur</div>
            <div className="mt-0.5 font-mono text-lg font-bold text-slate-100 tabular-nums">
              {zeroSummary
                ? zeroSummary.emptySitemapCount
                : stats
                  ? stats.emptySitemapAnimesCount
                  : '—'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2.5">
            <div className="text-[11px] text-slate-400">Déjà avec lecteurs (ignorées)</div>
            <div className="mt-0.5 font-mono text-lg font-bold text-emerald-400 tabular-nums">
              {zeroSummary
                ? zeroSummary.withLecteursIgnoredCount
                : stats
                  ? Math.max(
                      0,
                      (zeroMediaType === 'anime' ? stats.animesCount - stats.animesZeroLecteursCount : stats.totalFilms - stats.zeroLecteursCount)
                    )
                  : '—'}
            </div>
          </div>
        </div>

        {zeroSummary && (
          <div className="mt-4">
            {zeroSummary.samples.length === 0 ? (
              <div className="rounded-lg border border-slate-800 bg-[#0B0F17] px-4 py-3 text-xs text-emerald-400">
                Aucun animé ou fiche à 0 lecteur détecté ({zeroSummary.withLecteursIgnoredCount} fiche(s) avec lecteurs déjà à jour).
              </div>
            ) : (
              <div className="overflow-x-auto max-h-56 overflow-y-auto rounded-lg border border-slate-800 bg-[#0B0F17] console-scroll">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 border-b border-slate-800 bg-[#0B0F17] text-slate-400">
                    <tr>
                      <th className="px-3 py-2 font-medium">Titre</th>
                      <th className="px-3 py-2 font-medium">Type</th>
                      <th className="px-3 py-2 font-medium">Origine</th>
                      <th className="px-3 py-2 font-medium">URL source</th>
                      <th className="px-3 py-2 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 text-slate-200">
                    {zeroSummary.samples.map((item, idx) => (
                      <tr key={`${item.url_source}-${idx}`} className="hover:bg-slate-900/50">
                        <td className="px-3 py-2 font-medium max-w-[220px] truncate">
                          {item.titre || item.titre_serie || 'Sans titre'}
                          {item.code_episode ? ` · ${item.code_episode}` : ''}
                        </td>
                        <td className="px-3 py-2 capitalize text-slate-400 whitespace-nowrap">
                          {item.media_type}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span className="font-mono text-[11px] text-amber-300">
                            {item.source === 'films' ? 'Base (0 lecteur)' : item.source === 'supabase' ? 'Supabase (0)' : 'Sitemap vide'}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-mono text-slate-400 max-w-xs truncate">
                          {item.url_source}
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => setTestUrl(item.url_source)}
                            className="text-[11px] font-medium text-blue-400 hover:text-blue-300 hover:underline"
                          >
                            Charger test
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Console de logs temps réel (200 lignes max) */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-3">
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Console des robots
            </h2>
            <span className="font-mono text-xs text-slate-500 tabular-nums">
              {filteredLogs.length} / 200 lignes
            </span>
          </div>

          <div className="flex items-center gap-2">
            <div className="flex items-center rounded-lg bg-[#0B0F17] p-0.5 text-xs">
              {(['all', 'warn', 'error'] as const).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  onClick={() => setLogFilter(lvl)}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    logFilter === lvl
                      ? 'bg-slate-800 text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {lvl === 'all' ? 'Tous' : lvl === 'warn' ? 'Avertissements' : 'Erreurs'}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={onRefresh}
              aria-label="Rafraîchir la console"
              className="rounded-lg border border-slate-800 p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void postAction('/api/robots/logs/clear')}
              className="rounded-lg border border-slate-800 px-2.5 py-1 text-xs text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            >
              Vider
            </button>
          </div>
        </div>

        <div className="mt-3 h-64 overflow-y-auto rounded-lg border border-slate-800/80 bg-[#0B0F17] p-3 font-mono text-xs console-scroll">
          {filteredLogs.length === 0 ? (
            <div className="flex h-full items-center justify-center text-slate-500">
              <CheckCircle2 className="mr-2 h-4 w-4 text-slate-600" aria-hidden="true" />
              <span>En attente d’activité des robots…</span>
            </div>
          ) : (
            <div className="space-y-1">
              {filteredLogs.map((log) => (
                <div key={log.id} className="flex items-start gap-2.5 leading-relaxed">
                  <span className="shrink-0 text-slate-500 tabular-nums">
                    {new Date(log.ts).toLocaleTimeString('fr-FR')}
                  </span>
                  <span className="shrink-0 w-16 text-slate-400">[{log.robot}]</span>
                  <span
                    className={
                      log.level === 'error'
                        ? 'text-red-400'
                        : log.level === 'warn'
                          ? 'text-amber-300'
                          : log.level === 'success'
                            ? 'text-emerald-400'
                            : 'text-slate-300'
                    }
                  >
                    {log.message}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
