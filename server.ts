import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import {
  clearNotifications,
  getAutopilotConfig,
  getNotifications,
  getSitemapMetaAll,
  getStatsSummary,
  getZeroLecteursSummary,
  initSchema,
  insertSitemapEntriesBatch,
  isUrlAlreadyInFilmsWithLecteurs,
  iterateFlatLinksForExport,
  iterateGroupedFilmsForExport,
  iterateSitemapForExport,
  markAllNotificationsRead,
  queryCatalogue,
  saveAutopilotConfig,
  seedDemoCatalogueIfEmpty,
} from './server/db.ts';
import { robotManager } from './server/robots.ts';
import {
  fetchRemoteZeroLecteurFilms,
  getSupabaseConfig,
  getSupabaseSchemaSql,
  testSupabaseConnection,
} from './server/supabase.ts';
import { isDemoUrl, validateExternalUrl } from './server/normalizer.ts';
import { DEMO_FIXTURES } from './server/demoFixtures.ts';
import { normalizePlanTier, resolvePowerProfile } from './server/power.ts';
import { parseSitemapSourceList } from './server/autopilotLogic.ts';

// Initialize SQLite schema and pragmas immediately
initSchema();
seedDemoCatalogueIfEmpty();

const app = express();
app.use(express.json({ limit: '10mb' }));

// Mandatory Render Health Check: always responds 200 OK immediately, even during hydration
app.get('/api/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    status: 'healthy',
    hydrating: robotManager.isHydrating(),
    uptimeSec: Math.round(process.uptime()),
  });
});

// Status & Live Telemetry (only endpoint polled during initial hydration)
app.get('/api/robots/status', (_req, res) => {
  res.json({
    runtime: robotManager.getStatus(),
    autopilot: getAutopilotConfig(),
    notifications: getNotifications(),
    sitemapMeta: getSitemapMetaAll(),
    supabaseConfigured: getSupabaseConfig().configured,
    demoFixtures: DEMO_FIXTURES.map((f) => ({ url: f.url, label: f.label })),
  });
});

// Cached Statistics (8-15s TTL; pending URLs 60s TTL)
app.get('/api/stats', (req, res) => {
  const force = req.query.refresh === '1';
  res.json(getStatsSummary(force));
});

// Supabase Status & Manual Sync
app.get('/api/supabase/status', async (_req, res) => {
  const summary = await testSupabaseConnection(
    robotManager.isHydrating(),
    robotManager.getHydrationMessage()
  );
  res.json(summary);
});

app.post('/api/supabase/sync', (_req, res) => {
  if (robotManager.isHydrating()) {
    res.status(409).json({ error: 'Restauration initiale Supabase en cours, veuillez patienter.' });
    return;
  }
  if (robotManager.getStatus().running) {
    res.status(409).json({ error: 'Un robot est déjà actif.' });
    return;
  }
  void robotManager.runFullSync().catch((err) => {
    robotManager.log('error', 'sync', err instanceof Error ? err.message : 'Erreur sync');
  });
  res.json({ started: true });
});

// Unit test extraction on 1 URL
app.post('/api/robots/test-url', async (req, res) => {
  try {
    const rawUrl = String(req.body?.url || '').trim();
    if (!rawUrl) {
      res.status(400).json({ error: 'URL requise.' });
      return;
    }
    if (!isDemoUrl(rawUrl)) {
      validateExternalUrl(rawUrl);
    }
    const outcome = await robotManager.extractSingleUrlPreview(rawUrl);
    res.json(outcome);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Erreur lors du test unitaire.',
    });
  }
});

// Robot 1: Sitemap Discovery, Streaming Export & JSON Import
app.post('/api/robots/sitemap/discover', (req, res) => {
  if (robotManager.getStatus().running) {
    res.status(409).json({ error: 'Un robot est déjà en cours d’exécution.' });
    return;
  }
  const baseUrl = typeof req.body?.baseUrl === 'string' ? req.body.baseUrl.trim() : undefined;
  const apCfg = getAutopilotConfig();
  const meta = getSitemapMetaAll();
  if (baseUrl) {
    try {
      const parsed = parseSitemapSourceList([baseUrl], { strict: true });
      if (parsed.length === 0) {
        res.status(400).json({ error: 'Renseignez au moins une URL valide (ex: https://exemple.com).' });
        return;
      }
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'URL invalide.' });
      return;
    }
  } else if (
    parseSitemapSourceList([apCfg.sitemap_urls, process.env.SOURCE_BASE_URL, meta.last_discovery_url]).length === 0
  ) {
    res.status(400).json({ error: 'Renseignez une URL source (ex: https://exemple.com).' });
    return;
  }

  void robotManager.runSitemapDiscovery(baseUrl).catch((err) => {
    robotManager.log('error', 'sitemap', err instanceof Error ? err.message : 'Erreur sitemap');
  });
  res.json({ started: true });
});

app.get('/api/robots/sitemap/export', (_req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="mediaindex-sitemap.json"');
  res.write('[\n');
  let first = true;
  for (const row of iterateSitemapForExport()) {
    if (!first) res.write(',\n');
    first = false;
    res.write(JSON.stringify(row));
  }
  res.write('\n]\n');
  res.end();
});

app.post('/api/robots/sitemap/import', (req, res) => {
  try {
    const raw = req.body?.entries ?? req.body;
    if (!Array.isArray(raw)) {
      res.status(400).json({ error: 'Format attendu : tableau JSON d’objets { url, lastmod }.' });
      return;
    }
    const valid: Array<{ url: string; lastmod: string | null }> = [];
    for (const item of raw) {
      if (typeof item === 'string') {
        try {
          validateExternalUrl(item);
          valid.push({ url: item.trim(), lastmod: null });
        } catch {
          // skip invalid
        }
      } else if (item && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string') {
        const u = String((item as { url: string }).url).trim();
        try {
          validateExternalUrl(u);
          const lm = (item as { lastmod?: unknown }).lastmod;
          valid.push({ url: u, lastmod: typeof lm === 'string' ? lm : null });
        } catch {
          // skip invalid
        }
      }
    }
    const imported = insertSitemapEntriesBatch(valid);
    robotManager.log('success', 'sitemap', `Import JSON sitemap : ${imported} URL(s) importée(s).`);
    res.json({ imported });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur import JSON.' });
  }
});

// Robot 2: Multi-Player Extractor
app.post('/api/robots/extractor/start', (req, res) => {
  if (robotManager.isHydrating()) {
    res.status(409).json({ error: 'Restauration initiale Supabase en cours, veuillez patienter.' });
    return;
  }
  if (robotManager.getStatus().running) {
    res.status(409).json({ error: 'Un robot est déjà actif.' });
    return;
  }
  const forceRescan = Boolean(req.body?.forceRescan);
  const retryErrors = req.body?.retryErrors !== undefined ? Boolean(req.body.retryErrors) : true;
  const concurrency = req.body?.concurrency !== undefined ? Number(req.body.concurrency) : undefined;
  const delayMs = req.body?.delayMs !== undefined ? Number(req.body.delayMs) : undefined;

  void robotManager.runExtractorAndResumeIfNeeded({ forceRescan, retryErrors, concurrency, delayMs }).catch((err) => {
    robotManager.log('error', 'extractor', err instanceof Error ? err.message : 'Erreur extraction');
  });
  res.json({ started: true });
});

// Targeted Single-Anime Extraction (URL or local title/slug)
app.post('/api/robots/extract-anime', (req, res) => {
  if (robotManager.isHydrating()) {
    res.status(409).json({ error: 'Restauration initiale Supabase en cours, veuillez patienter.' });
    return;
  }
  if (robotManager.getStatus().running) {
    res.status(409).json({ error: 'Un robot est déjà actif.' });
    return;
  }

  const query = String(req.body?.query ?? req.body?.url ?? '').trim();
  if (!query) {
    res.status(400).json({ error: 'Veuillez saisir l’URL ou le nom de l’animé.' });
    return;
  }

  if (/^https?:\/\//i.test(query) && !isDemoUrl(query)) {
    try {
      validateExternalUrl(query);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'URL invalide.' });
      return;
    }
  }

  const forceRescan = Boolean(req.body?.forceRescan);
  void robotManager.runSingleAnimeExtraction(query, { forceRescan }).catch((err) => {
    robotManager.log('error', 'extractor', err instanceof Error ? err.message : 'Erreur scan animé');
  });
  res.json({ started: true });
});

// Zero-Lecteur Detection & Targeted Re-analysis (strictly ignores entries with players)
app.get('/api/robots/zero-lecteurs', async (req, res) => {
  try {
    const mediaType = req.query.mediaType === 'all' ? 'all' : 'anime';
    const includeEmptySitemap = req.query.includeEmptySitemap !== '0' && req.query.includeEmptySitemap !== 'false';
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const checkSupabase = req.query.checkSupabase === '1' || req.query.checkSupabase === 'true';

    const summary = getZeroLecteursSummary({ mediaType, includeEmptySitemap, limit });

    if (checkSupabase && getSupabaseConfig().configured) {
      try {
        const remote = await fetchRemoteZeroLecteurFilms({ mediaType, limit: 1500 });
        const existingSampleKeys = new Set(summary.samples.map((s) => s.url_source.replace(/\/+$/, '')));
        let remoteOnlyZeroCount = 0;
        for (const rf of remote.zeroFilms) {
          const key = rf.url_source.replace(/\/+$/, '');
          if (isUrlAlreadyInFilmsWithLecteurs(rf.url_source)) continue;
          if (!existingSampleKeys.has(key)) {
            remoteOnlyZeroCount++;
            if (summary.samples.length < limit) {
              existingSampleKeys.add(key);
              summary.samples.push(rf);
            }
          }
        }
        summary.remoteZeroLecteursCount = remote.zeroFilms.length;
        summary.totalCandidates += remoteOnlyZeroCount;
        if (remote.withLecteursCount > summary.withLecteursIgnoredCount) {
          summary.withLecteursIgnoredCount = remote.withLecteursCount;
        }
      } catch {
        // Non-fatal: return local detection summary
      }
    }

    res.json(summary);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Erreur lors de la détection des animés à 0 lecteur.',
    });
  }
});

app.post('/api/robots/zero-lecteurs/start', (req, res) => {
  if (robotManager.isHydrating()) {
    res.status(409).json({ error: 'Restauration initiale Supabase en cours, veuillez patienter.' });
    return;
  }
  if (robotManager.getStatus().running) {
    res.status(409).json({ error: 'Un robot est déjà actif.' });
    return;
  }

  const mediaType = req.body?.mediaType === 'all' ? 'all' : 'anime';
  const includeEmptySitemap = req.body?.includeEmptySitemap !== undefined ? Boolean(req.body.includeEmptySitemap) : true;
  const checkSupabase = req.body?.checkSupabase !== undefined ? Boolean(req.body.checkSupabase) : true;
  const autoContinue = req.body?.autoContinue !== undefined ? Boolean(req.body.autoContinue) : true;
  const concurrency = req.body?.concurrency !== undefined ? Number(req.body.concurrency) : undefined;
  const delayMs = req.body?.delayMs !== undefined ? Number(req.body.delayMs) : undefined;

  void robotManager
    .runZeroLecteursScan({ mediaType, includeEmptySitemap, checkSupabase, autoContinue, concurrency, delayMs })
    .catch((err) => {
      robotManager.log('error', 'zero_lecteurs', err instanceof Error ? err.message : 'Erreur réanalyse 0 lecteur');
    });
  res.json({ started: true });
});

// Robot 3: Non-destructive Link Availability Check
app.post('/api/robots/health/start', (req, res) => {
  if (robotManager.getStatus().running) {
    res.status(409).json({ error: 'Un robot est déjà actif.' });
    return;
  }
  const limit = Math.min(2000, Math.max(10, Number(req.body?.limit) || 300));
  const concurrency = req.body?.concurrency !== undefined ? Number(req.body.concurrency) : undefined;
  const delayMs = req.body?.delayMs !== undefined ? Number(req.body.delayMs) : undefined;
  void robotManager.runHealthCheck(limit, { concurrency, delayMs }).catch((err) => {
    robotManager.log('error', 'health', err instanceof Error ? err.message : 'Erreur disponibilité');
  });
  res.json({ started: true });
});

// Robot 4: Quality Detector
app.post('/api/robots/quality/start', (req, res) => {
  if (robotManager.getStatus().running) {
    res.status(409).json({ error: 'Un robot est déjà actif.' });
    return;
  }
  const limit = Math.min(1000, Math.max(10, Number(req.body?.limit) || 200));
  const concurrency = req.body?.concurrency !== undefined ? Number(req.body.concurrency) : undefined;
  const delayMs = req.body?.delayMs !== undefined ? Number(req.body.delayMs) : undefined;
  void robotManager.runQualityCheck(limit, { concurrency, delayMs }).catch((err) => {
    robotManager.log('error', 'quality', err instanceof Error ? err.message : 'Erreur qualité');
  });
  res.json({ started: true });
});

// Autopilot & Lifecycle Controls
app.post('/api/robots/autopilot/run', (req, res) => {
  if (robotManager.isHydrating()) {
    res.status(409).json({ error: 'Restauration initiale Supabase en cours, veuillez patienter.' });
    return;
  }
  if (robotManager.getStatus().running) {
    res.status(409).json({ error: 'Un robot est déjà actif.' });
    return;
  }
  const forceSitemapRefresh = Boolean(req.body?.forceSitemapRefresh);
  void robotManager.runAutopilotCycle({ manual: true, forceSitemapRefresh });
  res.json({ started: true });
});

app.post('/api/robots/pause', (_req, res) => {
  robotManager.pause();
  res.json({ ok: true });
});

app.post('/api/robots/resume', (_req, res) => {
  robotManager.resume();
  res.json({ ok: true });
});

app.post('/api/robots/stop', (_req, res) => {
  robotManager.stop();
  res.json({ ok: true });
});

app.post('/api/robots/logs/clear', (_req, res) => {
  robotManager.clearLogs();
  res.json({ ok: true });
});

app.put('/api/autopilot/config', (req, res) => {
  const body = req.body || {};
  const enabled = body.enabled !== undefined ? Boolean(body.enabled) : undefined;
  const interval_seconds =
    body.interval_seconds !== undefined
      ? Number(body.interval_seconds)
      : body.interval_minutes !== undefined
        ? Number(body.interval_minutes) * 60
        : undefined;
  const concurrency = body.concurrency !== undefined ? Number(body.concurrency) : undefined;
  const delay_ms = body.delay_ms !== undefined ? Number(body.delay_ms) : undefined;
  const power_plan = body.power_plan !== undefined ? normalizePlanTier(body.power_plan) : undefined;
  const sitemap_refresh_enabled =
    body.sitemap_refresh_enabled !== undefined ? Boolean(body.sitemap_refresh_enabled) : undefined;
  const media_filter =
    body.media_filter !== undefined
      ? body.media_filter === 'films_only'
        ? ('films_only' as const)
        : ('all' as const)
      : undefined;

  let sitemap_urls: string | undefined;
  if (body.sitemap_urls !== undefined) {
    const rawList = String(body.sitemap_urls || '').trim();
    if (!rawList) {
      sitemap_urls = '';
    } else {
      try {
        const parsedUrls = parseSitemapSourceList([rawList], { strict: true });
        sitemap_urls = parsedUrls.join('\n');
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'URL sitemap invalide.' });
        return;
      }
    }
  }

  const saved = saveAutopilotConfig({
    enabled,
    interval_seconds,
    concurrency,
    delay_ms,
    power_plan,
    sitemap_refresh_enabled,
    sitemap_urls,
    media_filter,
  });

  if (enabled) {
    const nextRun = new Date(Date.now() + Math.round(saved.interval_seconds * 1000)).toISOString();
    res.json(saveAutopilotConfig({ next_run_at: nextRun }));
    return;
  }
  res.json(saved);
});

app.post('/api/notifications/read-all', (_req, res) => {
  markAllNotificationsRead();
  res.json({ ok: true });
});

app.delete('/api/notifications', (_req, res) => {
  clearNotifications();
  res.json({ ok: true });
});

// Catalogue Paginated Query (100/page) & Streaming CSV/JSON Export
app.get('/api/catalog', (req, res) => {
  const mode = req.query.mode === 'liens' ? 'liens' : 'fiches';
  const search = typeof req.query.search === 'string' ? req.query.search : '';
  const mediaType = typeof req.query.mediaType === 'string' ? req.query.mediaType : 'all';
  const langue = typeof req.query.langue === 'string' ? req.query.langue : 'all';
  const lecteursFilter =
    req.query.lecteursFilter === 'zero' || req.query.lecteursFilter === 'with_lecteurs'
      ? req.query.lecteursFilter
      : 'all';
  const page = Number(req.query.page) || 1;
  const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 100));

  const result = queryCatalogue({ mode, search, mediaType, langue, lecteursFilter, page, pageSize });
  res.json(result);
});

function escapeCsvCell(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  if (s.includes('"') || s.includes(',') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

app.get('/api/catalog/export', (req, res) => {
  const format = req.query.format === 'csv' ? 'csv' : req.query.format === 'grouped' ? 'grouped' : 'json';

  if (format === 'grouped') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="mediaindex-catalogue-groupe.json"');
    res.write('[\n');
    let first = true;
    for (const film of iterateGroupedFilmsForExport()) {
      if (!first) res.write(',\n');
      first = false;
      res.write(JSON.stringify(film));
    }
    res.write('\n]\n');
    res.end();
    return;
  }

  const iterator = iterateFlatLinksForExport();

  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="mediaindex-catalogue.csv"');
    const headers = [
      'film_id',
      'media_type',
      'titre',
      'titre_serie',
      'saison',
      'episode',
      'code_episode',
      'annee',
      'slug',
      'tmdb_id',
      'url_source',
      'lecteur_id',
      'nom_serveur',
      'fournisseur',
      'langue',
      'qualite',
      'url_iframe',
      'date_verification',
    ];
    res.write(headers.join(',') + '\n');
    for (const row of iterator) {
      const line = headers.map((h) => escapeCsvCell(row[h])).join(',');
      res.write(line + '\n');
    }
    res.end();
    return;
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="mediaindex-catalogue.json"');
  res.write('[\n');
  let first = true;
  for (const row of iterator) {
    if (!first) res.write(',\n');
    first = false;
    res.write(JSON.stringify(row));
  }
  res.write('\n]\n');
  res.end();
});

// Deployment Info (never leaks secret values!)
app.get('/api/deploy/info', (_req, res) => {
  const envChecklist = [
    {
      key: 'SOURCE_BASE_URL',
      configured: Boolean((process.env.SOURCE_BASE_URL || '').trim()),
      required: false,
      description: 'URL(s) racine ou sitemap(s) XML cibles (séparées par virgules ou retours à la ligne).',
    },
    {
      key: 'SOURCE_COOKIE',
      configured: Boolean((process.env.SOURCE_COOKIE || '').trim()),
      required: false,
      description: 'Cookie de session HTTP optionnel si le site source est protégé.',
    },
    {
      key: 'SUPABASE_URL',
      configured: Boolean((process.env.SUPABASE_URL || '').trim()),
      required: true,
      description: 'URL du projet Supabase (PostgreSQL REST) pour persistance cloud.',
    },
    {
      key: 'SUPABASE_SERVICE_ROLE_KEY',
      configured: Boolean((process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()),
      required: true,
      description: 'Clé service_role Supabase (côté serveur uniquement).',
    },
    {
      key: 'ALERT_WEBHOOK_URL',
      configured: Boolean((process.env.ALERT_WEBHOOK_URL || '').trim()),
      required: false,
      description: 'Webhook HTTP/Discord/Slack pour alertes Autopilote (403, 0 lecteur).',
    },
    {
      key: 'AUTO_PILOT_ENABLED',
      configured: process.env.AUTO_PILOT_ENABLED === 'true',
      required: false,
      description: 'Active le cycle automatique 24/7 dès le démarrage.',
    },
    {
      key: 'AUTO_PILOT_INTERVAL_SECONDS',
      configured: Boolean(
        (process.env.AUTO_PILOT_INTERVAL_SECONDS || process.env.AUTO_PILOT_INTERVAL_MINUTES || '').trim()
      ),
      required: false,
      description: 'Intervalle en secondes entre deux cycles Autopilote (min : 0,1 s · défaut : 3600 s).',
    },
    {
      key: 'RENDER_PLAN',
      configured: Boolean((process.env.RENDER_PLAN || '').trim()),
      required: false,
      description: 'Profil adaptatif (auto | free | starter | standard | pro) selon votre forfait.',
    },
    {
      key: 'RENDER_MAX_CONCURRENCY',
      configured: Boolean((process.env.RENDER_MAX_CONCURRENCY || '').trim()),
      required: false,
      description: 'Plafond optionnel du nombre de robots parallèles en mode auto.',
    },
    {
      key: 'SKIP_INITIAL_HYDRATION',
      configured: process.env.SKIP_INITIAL_HYDRATION === 'true',
      required: false,
      description: 'Mettre à true sur Supabase Gratuit (5 Go) pour éviter de re-télécharger toute la base à chaque redémarrage.',
    },
  ];

  const cfg = getAutopilotConfig();
  const powerProfile = resolvePowerProfile(cfg.power_plan);

  const rawNodeOpts = (process.env.NODE_OPTIONS || '').trim();
  const safeNodeOpts =
    rawNodeOpts
      .replace(/--require\s+\S+/g, '')
      .replace(/\s+/g, ' ')
      .trim() || 'Défaut (Render Gratuit : --max-old-space-size=240 --expose-gc)';

  res.json({
    envChecklist,
    sqlSchema: getSupabaseSchemaSql(),
    renderEnv: Boolean(process.env.RENDER),
    nodeOptions: safeNodeOpts,
    skipInitialHydration: process.env.SKIP_INITIAL_HYDRATION === 'true',
    powerProfile,
  });
});

// Mount Vite in dev or serve static dist/ in production
const PORT = Number(process.env.PORT) || 3000;

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api/')) return next();
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    robotManager.log('info', 'system', `Serveur MediaIndex démarré sur http://0.0.0.0:${PORT}`);
    robotManager.startInitialHydrationIfConfigured();
    robotManager.startAutopilotScheduler();
  });
}

void startServer();
