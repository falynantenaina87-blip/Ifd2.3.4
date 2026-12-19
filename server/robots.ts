import zlib from 'node:zlib';
import type {
  ActiveRobotName,
  ExtractedMediaResult,
  LecteurRecord,
  LogEntry,
  MediaFilterMode,
  QualiteType,
  RobotRuntimeStatus,
} from './types.ts';
import {
  addNotification,
  db,
  findAnimeUrlsInLocalDb,
  getAutopilotConfig,
  getLocalCounts,
  getPendingUrlsCount,
  getPreflightCandidateUrls,
  getSitemapMetaAll,
  getUrlsForExtraction,
  getZeroLecteursSummary,
  getZeroLecteursTargetUrls,
  getZeroLecteursWaveBatch,
  insertNewDiscoveredSitemapUrls,
  insertSitemapEntriesBatch,
  insertSitemapEntriesBatchDetailed,
  invalidateStatsCache,
  isUrlAlreadyInFilmsWithLecteurs,
  markExistingFilmsAsScanned,
  markSitemapEntriesBatchExtracted,
  markSitemapEntryScanned,
  saveAutopilotConfig,
  setSitemapMeta,
  touchLecteurVerification,
  updateLecteurQuality,
  upsertFilmAndLecteurs,
  walCheckpointTruncate,
} from './db.ts';
import {
  isDirectSitemapXmlUrl,
  parseSitemapSourceList,
  shouldRefreshSitemapsOnCycle,
} from './autopilotLogic.ts';
import {
  detectQualityFromHtml,
  discoverDirectoryLinksFromHtml,
  discoverEpisodeUrlsFromHtml,
  extractPlayersFromHtml,
  extractSeriesRootPath,
  filterSameSeriesUrls,
  filterSitemapEntries,
  isDleFilmApiUrl,
  isLikelyNonFilmUrl,
  parseDleFilmApiJson,
  parseHlsResolution,
  parseSitemapXml,
  prioritizeAndFilterSubSitemaps,
  probeEmbedAvailability,
} from './extractor.ts';
import {
  deduplicatePlayers,
  getQualityRank,
  isDemoUrl,
  normalizeLanguage,
  normalizeProvider,
  normalizeQuality,
  normalizeServerName,
  validateExternalUrl,
} from './normalizer.ts';
import {
  fetchExistingFilmUrlsWithLecteursInSupabase,
  fetchRemoteZeroLecteurFilms,
  fullSyncLocalToSupabase,
  getRssMb,
  getSupabaseConfig,
  hydrateFromSupabase,
  pushFilmsAndLecteursToSupabase,
  pushSitemapBatchToSupabase,
} from './supabase.ts';
import { getDemoHtmlByUrl } from './demoFixtures.ts';
import { resolvePowerProfile } from './power.ts';
import { DEFAULT_MAX_SITEMAP_BYTES, sourceFetch } from './httpClient.ts';

const MAX_LOG_LINES = 200;

class RobotManager {
  private running = false;
  private paused = false;
  private stopRequested = false;
  private cycleStopRequested = false;
  private activeRobot: ActiveRobotName = 'idle';

  private hydrating = false;
  private hydrationMessage: string | null = null;
  private hydrationProgress = {
    films: 0,
    lecteurs: 0,
    sitemap: 0,
    abortedByMemoryLimit: false,
  };

  private progress = {
    processed: 0,
    total: 0,
    speedPerMin: 0,
    etaSeconds: null as number | null,
    activeWorkers: 0,
    currentItem: null as string | null,
  };
  private startedAtMs = 0;

  private logs: LogEntry[] = [];
  private logSeq = 1;
  private autopilotTimer: NodeJS.Timeout | null = null;

  public isHydrating(): boolean {
    return this.hydrating;
  }

  public getHydrationMessage(): string | null {
    return this.hydrationMessage;
  }

  public log(level: LogEntry['level'], robot: string, message: string): void {
    const entry: LogEntry = {
      id: this.logSeq++,
      ts: new Date().toISOString(),
      level,
      robot,
      message,
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOG_LINES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    }
  }

  public clearLogs(): void {
    this.logs = [];
  }

  public getStatus(): RobotRuntimeStatus {
    const isRenderEnv = Boolean(process.env.RENDER);
    const cfg = getAutopilotConfig();
    const powerProfile = resolvePowerProfile(cfg.power_plan);
    return {
      running: this.running,
      paused: this.paused,
      activeRobot: this.activeRobot,
      hydrating: this.hydrating,
      hydrationMessage: this.hydrationMessage,
      hydrationProgress: { ...this.hydrationProgress },
      progress: { ...this.progress },
      memoryRssMb: getRssMb(),
      isRenderEnv,
      maxConcurrency: powerProfile.maxConcurrency,
      configuredConcurrency: cfg.concurrency,
      powerProfile,
      logs: [...this.logs],
    };
  }

  public pause(): void {
    if (this.running && !this.paused) {
      this.paused = true;
      this.log('warn', this.activeRobot, 'Traitement mis en pause par l’opérateur.');
    }
  }

  public resume(): void {
    if (this.running && this.paused) {
      this.paused = false;
      this.log('info', this.activeRobot, 'Reprise du traitement.');
    }
  }

  public stop(): void {
    this.cycleStopRequested = true;
    if (this.running) {
      this.stopRequested = true;
      this.paused = false;
      this.log('warn', this.activeRobot, 'Arrêt demandé… attente de la fin des requêtes en cours.');
    }
  }

  private async waitIfPaused(): Promise<boolean> {
    while (this.paused && !this.stopRequested) {
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.stopRequested;
  }

  private updateProgress(processed: number, total: number, activeWorkers: number, currentItem: string | null): void {
    const elapsedMin = Math.max(0.01, (Date.now() - this.startedAtMs) / 60_000);
    const speedPerMin = Math.round(processed / elapsedMin);
    const remaining = Math.max(0, total - processed);
    const etaSeconds = speedPerMin > 0 ? Math.round((remaining / speedPerMin) * 60) : null;
    this.progress = {
      processed,
      total,
      speedPerMin,
      etaSeconds,
      activeWorkers,
      currentItem,
    };
  }

  private beginTask(robot: ActiveRobotName, total: number): void {
    this.running = true;
    this.paused = false;
    this.stopRequested = false;
    this.activeRobot = robot;
    this.startedAtMs = Date.now();
    this.updateProgress(0, total, 0, null);
  }

  private endTask(): void {
    this.running = false;
    this.paused = false;
    this.stopRequested = false;
    this.activeRobot = 'idle';
    this.progress.activeWorkers = 0;
    this.progress.currentItem = null;
    walCheckpointTruncate();
    invalidateStatsCache();
  }

  private async sleepInterruptible(ms: number): Promise<void> {
    if (ms <= 0 || this.stopRequested) return;
    const stepMs = 250;
    for (let waited = 0; waited < ms && !this.stopRequested; waited += stepMs) {
      await new Promise((r) => setTimeout(r, Math.min(stepMs, ms - waited)));
    }
  }

  private isTransientNetworkError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const name = 'name' in err ? String((err as { name?: unknown }).name || '') : '';
    const msg = 'message' in err ? String((err as { message?: unknown }).message || '') : '';
    return (
      name === 'TimeoutError' ||
      name === 'AbortError' ||
      /timeout|aborted|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|fetch failed/i.test(
        msg
      )
    );
  }

  private async fetchTextWithTimeout(
    rawUrl: string,
    timeoutMs = 15000,
    retries = 1,
    opts: {
      referer?: string;
      headers?: Record<string, string>;
      useSourceCookie?: boolean;
      maxBytes?: number;
    } = {}
  ): Promise<{
    status: number;
    text: string;
    finalUrl: string;
  }> {
    validateExternalUrl(rawUrl);
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await sourceFetch(rawUrl, {
          headers: opts.headers,
          referer: opts.referer,
          timeoutMs,
          maxBytes: opts.maxBytes,
          useSourceCookie: opts.useSourceCookie ?? true,
        });
        const text = res.text();
        if (
          (res.status === 502 || res.status === 503 || res.status === 504) &&
          attempt < retries &&
          !this.stopRequested
        ) {
          await this.sleepInterruptible(1200 + Math.round(Math.random() * 600));
          continue;
        }
        return { status: res.status, text, finalUrl: res.url || rawUrl };
      } catch (err) {
        lastError = err;
        if (attempt < retries && !this.stopRequested && this.isTransientNetworkError(err)) {
          await this.sleepInterruptible(1200 + Math.round(Math.random() * 800));
          continue;
        }
        throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Erreur réseau');
  }

  private async fetchBufferWithTimeout(
    rawUrl: string,
    timeoutMs = 15000,
    retries = 2,
    opts: {
      maxBytes?: number;
      referer?: string;
      useSourceCookie?: boolean;
    } = {}
  ): Promise<{
    status: number;
    buffer: Buffer;
    contentType: string;
  }> {
    validateExternalUrl(rawUrl);
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await sourceFetch(rawUrl, {
          referer: opts.referer,
          timeoutMs,
          maxBytes: opts.maxBytes ?? DEFAULT_MAX_SITEMAP_BYTES,
          useSourceCookie: opts.useSourceCookie ?? true,
        });
        if (
          (res.status === 502 || res.status === 503 || res.status === 504) &&
          attempt < retries &&
          !this.stopRequested
        ) {
          await this.sleepInterruptible(1200 + Math.round(Math.random() * 600));
          continue;
        }
        return {
          status: res.status,
          buffer: res.buffer,
          contentType: res.contentType,
        };
      } catch (err) {
        lastError = err;
        if (attempt < retries && !this.stopRequested && this.isTransientNetworkError(err)) {
          await this.sleepInterruptible(1200 + Math.round(Math.random() * 800));
          continue;
        }
        throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Erreur réseau');
  }

  private async sendWebhookAlert(title: string, message: string, hint: string | null): Promise<void> {
    const webhookUrl = (process.env.ALERT_WEBHOOK_URL || '').trim();
    if (!webhookUrl) return;
    try {
      validateExternalUrl(webhookUrl);
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          app: 'MediaIndex (I-fram-detec)',
          title,
          message,
          action_hint: hint,
          timestamp: new Date().toISOString(),
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      // Ignore webhook errors silently
    }
  }

  private async notify(
    level: 'info' | 'warn' | 'error',
    title: string,
    message: string,
    hint: string | null = null
  ): Promise<void> {
    addNotification(level, title, message, hint);
    if (level !== 'info') {
      await this.sendWebhookAlert(title, message, hint);
    }
  }

  // --- Startup Hydration (non-blocking background task) ---
  public startInitialHydrationIfConfigured(): void {
    const cfg = getSupabaseConfig();
    if (!cfg.configured) {
      this.log('info', 'system', 'Supabase non configuré : démarrage sur base locale SQLite.');
      return;
    }
    if (process.env.SKIP_INITIAL_HYDRATION === 'true') {
      this.log('info', 'system', 'SKIP_INITIAL_HYDRATION=true : démarrage instantané sans restauration Supabase.');
      return;
    }

    this.hydrating = true;
    this.hydrationMessage = 'Restauration initiale depuis Supabase en cours…';
    this.log('info', 'sync', 'Restauration initiale Supabase démarrée en arrière-plan (pages de 500 lignes).');

    const apCfg = getAutopilotConfig();
    const profile = resolvePowerProfile(apCfg.power_plan);

    hydrateFromSupabase({
      gcThresholdMb: profile.memoryGcThresholdMb,
      circuitBreakerMb: profile.memoryCircuitBreakerMb,
      onProgress: (p) => {
        this.hydrationProgress = {
          films: p.films,
          lecteurs: p.lecteurs,
          sitemap: p.sitemap,
          abortedByMemoryLimit: false,
        };
        this.hydrationMessage = p.message;
      },
      onLog: (lvl, msg) => this.log(lvl, 'sync', msg),
    })
      .then((res) => {
        this.hydrationProgress = res;
        this.hydrating = false;
        this.hydrationMessage = null;
        if (res.abortedByMemoryLimit) {
          this.log('warn', 'sync', `Hydratation interrompue par sécurité mémoire (${res.films} fiches, ${res.lecteurs} lecteurs).`);
          void this.notify(
            'warn',
            'Hydratation partielle (mémoire)',
            `Restauration arrêtée avant la limite de ${profile.memoryCircuitBreakerMb} Mo (${res.films} fiches chargées).`,
            'Passez à un plan Render supérieur ou activez SKIP_INITIAL_HYDRATION=true.'
          );
        } else {
          this.log(
            'success',
            'sync',
            `Restauration Supabase terminée : ${res.films} fiches, ${res.lecteurs} lecteurs, ${res.sitemap} URLs.`
          );
        }
      })
      .catch((err) => {
        markExistingFilmsAsScanned();
        this.hydrating = false;
        this.hydrationMessage = null;
        const msg = err instanceof Error ? err.message : 'Erreur hydratation';
        this.log('error', 'sync', `Échec restauration Supabase : ${msg}`);
      });
  }

  // --- Unit Test on 1 URL (supports demo:// or external HTTP/HTTPS) ---
  public async extractSingleUrlPreview(
    rawUrl: string,
    opts: { persist?: boolean; lastmod?: string | null; mediaFilter?: MediaFilterMode } = {}
  ): Promise<{
    result: ExtractedMediaResult;
    httpStatus: number;
    blockedReason: string | null;
    saved: boolean;
    skippedNonFilm?: boolean;
    isAntiBotChallenge?: boolean;
  }> {
    const shouldPersist = opts.persist !== false;
    const effectiveMediaFilter: MediaFilterMode = opts.mediaFilter ?? getAutopilotConfig().media_filter;
    let html = '';
    let httpStatus = 200;
    let finalUrl = rawUrl.trim();

    if (isDemoUrl(finalUrl)) {
      const demo = getDemoHtmlByUrl(finalUrl);
      if (!demo) {
        throw new Error('URL de démonstration inconnue. Utilisez demo://film-sample, demo://serie-sample ou demo://anime-sample.');
      }
      html = demo;
    } else {
      const fetched = await this.fetchTextWithTimeout(finalUrl, 15000, 1);
      httpStatus = fetched.status;
      html = fetched.text;
      finalUrl = fetched.finalUrl;
    }

    const isChallenge =
      httpStatus === 403 ||
      httpStatus === 429 ||
      /cf-browser-verification|just a moment|attention required/i.test(html);
    if (isChallenge) {
      return {
        result: extractPlayersFromHtml(html, finalUrl),
        httpStatus,
        blockedReason: `Accès bloqué (HTTP ${httpStatus} / protection anti-bot détectée).`,
        saved: false,
        isAntiBotChallenge: true,
      };
    }

    const result = extractPlayersFromHtml(html, finalUrl);

    // If this is an anime/series overview page with no chapters in static HTML, try Madara AJAX chapter endpoints
    if (
      !isDemoUrl(finalUrl) &&
      (result.discoveredEpisodeUrls?.length ?? 0) === 0 &&
      result.madaraMangaId
    ) {
      try {
        const parsedFinal = new URL(finalUrl);
        if (/\/(?:animes?|series?|mangas?)\/[^/]+\/?$/i.test(parsedFinal.pathname)) {
          const ajaxEndpoints = [
            {
              url: `${parsedFinal.origin}/wp-admin/admin-ajax.php`,
              body: `action=manga_get_chapters&manga=${encodeURIComponent(result.madaraMangaId)}`,
            },
            {
              url: `${parsedFinal.href.replace(/\/?$/, '/')}ajax/chapters/`,
              body: '',
            },
          ];
          for (const ep of ajaxEndpoints) {
            if (this.stopRequested) break;
            try {
              validateExternalUrl(ep.url);
              const ajaxRes = await sourceFetch(ep.url, {
                method: 'POST',
                referer: finalUrl,
                headers: {
                  'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                  'X-Requested-With': 'XMLHttpRequest',
                },
                body: ep.body || undefined,
                timeoutMs: 10000,
                useSourceCookie: true,
              });
              if (ajaxRes.ok) {
                const ajaxHtml = ajaxRes.text();
                const ajaxEps = discoverEpisodeUrlsFromHtml(ajaxHtml, finalUrl);
                if (ajaxEps.length > 0) {
                  result.discoveredEpisodeUrls = Array.from(
                    new Set([...(result.discoveredEpisodeUrls || []), ...ajaxEps])
                  );
                  break;
                }
              }
            } catch {
              // Try next AJAX endpoint
            }
          }
        }
      } catch {
        // Ignore AJAX discovery error
      }
    }

    // Resolve DooPlay wp-admin/admin-ajax.php player endpoints when static HTML has 0 players
    if (
      !isDemoUrl(finalUrl) &&
      result.lecteurs.length === 0 &&
      result.dooPlayTargets &&
      result.dooPlayTargets.length > 0
    ) {
      try {
        const ajaxUrl = `${new URL(finalUrl).origin}/wp-admin/admin-ajax.php`;
        validateExternalUrl(ajaxUrl);
        for (const dp of result.dooPlayTargets.slice(0, 10)) {
          if (this.stopRequested) break;
          try {
            const dpRes = await sourceFetch(ajaxUrl, {
              method: 'POST',
              referer: finalUrl,
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'X-Requested-With': 'XMLHttpRequest',
              },
              body: `action=doo_player_ajax&post=${encodeURIComponent(dp.post)}&nume=${encodeURIComponent(dp.nume)}&type=${encodeURIComponent(dp.type)}`,
              timeoutMs: 8000,
              useSourceCookie: true,
            });
            if (!dpRes.ok) continue;
            const rawText = dpRes.text();
            let candidateHtml = rawText;
            try {
              const json = JSON.parse(rawText) as { embed_url?: string; url?: string };
              const directUrl = (json.embed_url || json.url || '').trim();
              if (directUrl && /^https?:\/\//i.test(directUrl)) {
                const provider = normalizeProvider(directUrl, dp.label);
                result.lecteurs = deduplicatePlayers([
                  ...result.lecteurs,
                  {
                    nom_serveur: normalizeServerName(dp.label, provider, result.lecteurs.length),
                    fournisseur: provider,
                    langue: normalizeLanguage(`${dp.label} ${result.titre}`),
                    qualite: normalizeQuality(`${dp.label} ${directUrl}`),
                    url_iframe: directUrl,
                  },
                ]);
                continue;
              }
              if (directUrl && directUrl.includes('<iframe')) {
                candidateHtml = directUrl;
              }
            } catch {
              // Not JSON, inspect as HTML fragment
            }
            if (candidateHtml.includes('<iframe') || candidateHtml.includes('http')) {
              const subExtracted = extractPlayersFromHtml(candidateHtml, finalUrl);
              if (subExtracted.lecteurs.length > 0) {
                result.lecteurs = deduplicatePlayers([...result.lecteurs, ...subExtracted.lecteurs]);
              }
            }
          } catch {
            // Try next DooPlay option
          }
        }
      } catch {
        // Ignore DooPlay AJAX failure
      }
    }

    // Resolve any JSON endpoints discovered in page scripts (including french-stream DLE film_api.php)
    for (const ep of result.resolveEndpoints.slice(0, 10)) {
      if (this.stopRequested) break;
      try {
        if (isDleFilmApiUrl(ep)) {
          const dleRes = await sourceFetch(ep, {
            referer: finalUrl,
            headers: {
              'X-Requested-With': 'XMLHttpRequest',
              Accept: 'application/json, text/javascript, */*; q=0.01',
            },
            timeoutMs: 12000,
            useSourceCookie: true,
          });
          if (dleRes.status === 200) {
            const json = JSON.parse(dleRes.text()) as unknown;
            const dleParsed = parseDleFilmApiJson(json, {
              globalLang: result.dleGlobalLang,
              globalQuality: result.dleGlobalQuality,
              currentAnnee: result.annee,
              currentTmdbId: result.tmdb_id,
            });
            if (dleParsed.metaType !== null) result.dleMetaType = dleParsed.metaType;
            if (dleParsed.metaTagz !== null) result.dleMetaTagz = dleParsed.metaTagz;
            if (dleParsed.tmdbId) result.tmdb_id = dleParsed.tmdbId;
            if (dleParsed.annee) result.annee = dleParsed.annee;
            if (dleParsed.isNonFilm && result.media_type === 'film') {
              result.media_type = 'serie';
            }
            if (dleParsed.lecteurs.length > 0) {
              // Replace any stray HTML candidates when the authoritative film_api.php JSON yields players
              result.lecteurs = dleParsed.lecteurs;
            }
          }
          continue;
        }

        const res = await this.fetchTextWithTimeout(ep, 8000, 0, {
          referer: finalUrl,
          useSourceCookie: true,
        });
        if (res.status === 200) {
          const json = JSON.parse(res.text) as Record<string, unknown>;
          const candidateUrl =
            (json.url as string) || (json.embed as string) || (json.iframe as string) || (json.src as string);
          if (candidateUrl && /^https?:\/\//i.test(candidateUrl)) {
            const provider = normalizeProvider(candidateUrl);
            result.lecteurs = deduplicatePlayers([
              ...result.lecteurs,
              {
                nom_serveur: normalizeServerName((json.server as string) || undefined, provider, result.lecteurs.length),
                fournisseur: provider,
                langue: normalizeLanguage(String(json.lang || json.langue || '')),
                qualite: normalizeQuality(String(json.quality || json.qualite || '')),
                url_iframe: candidateUrl,
              },
            ]);
          }
        }
      } catch {
        // Ignore single endpoint resolve error
      }
    }

    // Probe ?host=<option> (or direct same-host switch URLs) when <select class="host-select"> has hosts not already extracted
    const hostOptions = result.hostOptions || [];
    const expectedHostCount = Math.max(2, result.totalHostOptionsCount || hostOptions.length);
    if (!isDemoUrl(finalUrl) && hostOptions.length > 0 && result.lecteurs.length < expectedHostCount) {
      const knownUrls = new Set(result.lecteurs.map((l) => l.url_iframe));
      const knownServerLabels = new Set(result.lecteurs.map((l) => l.nom_serveur.trim().toLowerCase()));
      const baseParsed = new URL(finalUrl);
      let probesWithoutNew = 0;
      let consecutiveNetworkErrors = 0;
      let anyNewFound = false;

      const tryProbeUrl = async (
        targetHref: string,
        label: string
      ): Promise<{ foundNew: boolean; networkError: boolean }> => {
        try {
          const altRes = await this.fetchTextWithTimeout(targetHref, 12000, 0);
          if (altRes.status !== 200) return { foundNew: false, networkError: false };
          const altExtracted = extractPlayersFromHtml(altRes.text, altRes.finalUrl);
          let foundNew = false;
          for (const cand of altExtracted.lecteurs) {
            if (!knownUrls.has(cand.url_iframe)) {
              knownUrls.add(cand.url_iframe);
              const srvName = normalizeServerName(label || cand.nom_serveur, cand.fournisseur, result.lecteurs.length);
              knownServerLabels.add(srvName.toLowerCase());
              result.lecteurs.push({
                ...cand,
                nom_serveur: srvName,
              });
              foundNew = true;
              anyNewFound = true;
            }
          }
          return { foundNew, networkError: false };
        } catch {
          return { foundNew: false, networkError: true };
        }
      };

      for (const opt of hostOptions.slice(0, 25)) {
        if (this.stopRequested) break;
        if (opt.label && knownServerLabels.has(opt.label.trim().toLowerCase())) {
          continue;
        }

        let targetHref: string;
        if (opt.paramName === '__url__') {
          targetHref = opt.value;
        } else {
          const altUrl = new URL(baseParsed.href);
          altUrl.searchParams.set(opt.paramName || 'host', opt.value);
          targetHref = altUrl.href;
        }
        if (targetHref === finalUrl) continue;

        let probeRes = await tryProbeUrl(targetHref, opt.label);
        if (!probeRes.foundNew && !probeRes.networkError && !anyNewFound && opt.paramName === 'host') {
          const serverAlt = new URL(baseParsed.href);
          serverAlt.searchParams.set('server', opt.value);
          probeRes = await tryProbeUrl(serverAlt.href, opt.label);
        }

        if (probeRes.networkError) {
          consecutiveNetworkErrors++;
          if (consecutiveNetworkErrors >= 2) break;
        } else {
          consecutiveNetworkErrors = 0;
        }

        if (!probeRes.foundNew) {
          probesWithoutNew++;
          if (!anyNewFound && probesWithoutNew >= 3) break;
        } else {
          probesWithoutNew = 0;
        }
      }

      result.lecteurs = deduplicatePlayers(result.lecteurs);
    }

    // Enforce films_only filter before persisting to SQLite or Supabase
    if (
      effectiveMediaFilter === 'films_only' &&
      (result.media_type !== 'film' ||
        result.dleIsSeriesMarker ||
        (result.dleMetaType && result.dleMetaType !== 'movie') ||
        (result.dleMetaTagz && /^s-/i.test(result.dleMetaTagz)))
    ) {
      return {
        result,
        httpStatus,
        blockedReason: 'Ignoré (mode Films uniquement : série/animé détecté).',
        saved: false,
        skippedNonFilm: true,
      };
    }

    if (result.lecteurs.length > 0) {
      if (shouldPersist) {
        const upserted = upsertFilmAndLecteurs({
          ...result,
          lastmod: opts.lastmod ?? new Date().toISOString(),
        });
        if (getSupabaseConfig().configured) {
          try {
            await pushFilmsAndLecteursToSupabase([upserted.film], upserted.lecteurs);
          } catch (err) {
            this.log(
              'warn',
              'test',
              `Synchro Supabase différée (${result.titre}) : ${err instanceof Error ? err.message : 'erreur'}`
            );
          }
        }
        this.log(
          'success',
          'test',
          `Test unitaire ${result.titre} : ${result.lecteurs.length} lecteur(s) extrait(s).`
        );
      }
      return { result, httpStatus, blockedReason: null, saved: true };
    }

    return {
      result,
      httpStatus,
      blockedReason:
        (result.discoveredEpisodeUrls?.length ?? 0) > 0
          ? `Page série/animé (${result.discoveredEpisodeUrls?.length} épisode(s) détecté(s), aucun lecteur direct).`
          : 'Aucun lecteur vidéo détecté (page vitrine / bande-annonce ignorée).',
      saved: false,
    };
  }

  private checkMemoryPressure(gcThresholdMb: number, circuitBreakerMb: number, context: string): boolean {
    const rssBefore = getRssMb();
    if (rssBefore > gcThresholdMb && typeof (globalThis as { gc?: () => void }).gc === 'function') {
      (globalThis as { gc: () => void }).gc();
    }
    const rssAfter = getRssMb();
    if (rssAfter > circuitBreakerMb) {
      this.log(
        'warn',
        context,
        `Coupe-circuit mémoire atteint (${rssAfter} Mo RSS > ${circuitBreakerMb} Mo) — pause/arrêt propre pour éviter un 502 OOM.`
      );
      return true;
    }
    return false;
  }

  private gunzipSafe(buffer: Buffer): Promise<string> {
    return new Promise((resolve, reject) => {
      zlib.gunzip(buffer, { maxOutputLength: 32 * 1024 * 1024 }, (err, out) => {
        if (err) reject(err);
        else resolve(out.toString('utf8'));
      });
    });
  }

  private resolveConfiguredSitemapSources(overrideInput?: string, strict = false): string[] {
    const explicit = parseSitemapSourceList([overrideInput], { strict });
    if (explicit.length > 0) return explicit;

    const cfg = getAutopilotConfig();
    const configured = parseSitemapSourceList([cfg.sitemap_urls, process.env.SOURCE_BASE_URL], { strict });
    if (configured.length > 0) return configured;

    const meta = getSitemapMetaAll();
    return parseSitemapSourceList([meta.last_discovery_url], { strict: false });
  }

  // --- Robot 1: Sitemap Discovery (Resumable & Streamed per sub-sitemap for 512 MB RAM safety) ---
  public async runSitemapDiscovery(baseUrlInput?: string): Promise<{ discovered: number; newlyAdded: number }> {
    if (this.running) throw new Error('Un robot est déjà en cours d’exécution.');

    const meta = getSitemapMetaAll();
    const sources = this.resolveConfiguredSitemapSources(baseUrlInput, Boolean(baseUrlInput && baseUrlInput.trim()));
    if (sources.length === 0) {
      throw new Error('Veuillez renseigner une URL de base ou de sitemap (ou SOURCE_BASE_URL).');
    }
    const storedDiscoveryLabel = sources.join('\n');

    const cfg = getAutopilotConfig();
    const profile = resolvePowerProfile(cfg.power_plan);
    const maxSitemapsByPlan: Record<typeof profile.effectivePlan, number> = {
      free: 500,
      starter: 1000,
      standard: 2500,
      pro: 5000,
    };
    const maxSitemaps = maxSitemapsByPlan[profile.effectivePlan];
    const supabaseConfigured = getSupabaseConfig().configured;

    // Check if we can resume an incomplete sitemap discovery for the same site configuration
    let resumedPending: string[] = [];
    let resumedVisited: string[] = [];
    const sameBase = (meta.last_discovery_url || '').trim() === storedDiscoveryLabel;
    if (sameBase && meta.sitemap_discovery_complete !== 'true' && meta.pending_sub_sitemaps) {
      try {
        const parsedPending = JSON.parse(meta.pending_sub_sitemaps);
        if (Array.isArray(parsedPending)) {
          resumedPending = parsedPending.filter((u): u is string => typeof u === 'string' && u.startsWith('http'));
        }
        const parsedVisited = meta.visited_sub_sitemaps ? JSON.parse(meta.visited_sub_sitemaps) : [];
        if (Array.isArray(parsedVisited)) {
          resumedVisited = parsedVisited.filter((u): u is string => typeof u === 'string' && u.startsWith('http'));
        }
      } catch {
        resumedPending = [];
        resumedVisited = [];
      }
    }

    this.beginTask('sitemap', Math.max(3, resumedPending.length || sources.length * 3));
    this.log(
      'info',
      'sitemap',
      resumedPending.length > 0
        ? `Reprise de la découverte Sitemap (${resumedPending.length} sous-sitemap(s) restant(s)) sur ${sources.length} source(s).`
        : `Découverte Sitemap en flux continu sur ${sources.length} source(s) (${sources.join(', ')}) · ${profile.label} · max ${maxSitemaps} sous-sitemaps`
    );

    const visitedSitemaps = new Set<string>(resumedPending.length > 0 ? resumedVisited : []);
    const queuedSitemaps = new Set<string>(resumedPending);
    const queue: string[] = [...resumedPending];
    const failedSubs: string[] = [];
    let totalInserted = 0;
    let totalNewlyAdded = 0;
    let totalRaw = 0;
    let stoppedByMemory = false;
    let consecutiveBlocked = 0;
    const mediaFilter = cfg.media_filter;

    try {
      const prependDirectRootSitemap = async (rootSitemapUrl: string): Promise<boolean> => {
        if (queuedSitemaps.has(rootSitemapUrl)) return false;
        try {
          validateExternalUrl(rootSitemapUrl);
          const { status, buffer } = await this.fetchBufferWithTimeout(rootSitemapUrl, 15000, 1);
          const isGz = rootSitemapUrl.endsWith('.gz') || (buffer[0] === 0x1f && buffer[1] === 0x8b);
          const headText = isGz ? '' : buffer.toString('utf8', 0, Math.min(buffer.length, 1024));
          const looksXml = isGz || /<(?:urlset|sitemapindex|\?xml)\b/i.test(headText);
          if (status === 200 && buffer.length > 30 && looksXml) {
            visitedSitemaps.delete(rootSitemapUrl);
            queue.unshift(rootSitemapUrl);
            queuedSitemaps.add(rootSitemapUrl);
            this.log('success', 'sitemap', `Flux nouveautés prioritaire détecté : ${rootSitemapUrl}`);
            return true;
          }
        } catch {
          // Optional direct /sitemap.xml fallback not available
        }
        return false;
      };

      if (queue.length === 0) {
        for (const srcUrl of sources) {
          if (await this.waitIfPaused()) break;
          if (isDirectSitemapXmlUrl(srcUrl)) {
            if (!queuedSitemaps.has(srcUrl)) {
              validateExternalUrl(srcUrl);
              queue.push(srcUrl);
              queuedSitemaps.add(srcUrl);
              this.log('success', 'sitemap', `Sitemap XML ciblé : ${srcUrl}`);
            }
            try {
              const originRootSitemap = `${new URL(srcUrl).origin}/sitemap.xml`;
              if (originRootSitemap.toLowerCase() !== srcUrl.toLowerCase()) {
                await prependDirectRootSitemap(originRootSitemap);
              }
            } catch {
              // Ignore malformed URL
            }
            continue;
          }

          const srcNoSlash = srcUrl.replace(/\/+$/, '');
          const directRootSitemap = `${srcNoSlash}/sitemap.xml`;
          const candidates = [
            directRootSitemap,
            `${srcNoSlash}/sitemap_index.xml`,
            `${srcNoSlash}/wp-sitemap.xml`,
            `${srcNoSlash}/sitemap_index.xml.gz`,
            `${srcNoSlash}/sitemap.xml.gz`,
          ];

          // 1. Check /sitemap.xml first for sites publishing latest episodes directly in root feed
          let foundForSource = 0;
          if (await prependDirectRootSitemap(directRootSitemap)) {
            foundForSource++;
          }

          // 2. Check robots.txt for explicit Sitemap: directives
          try {
            const origin = new URL(srcNoSlash).origin;
            const robotsTxt = await this.fetchTextWithTimeout(`${origin}/robots.txt`, 12000, 1);
            if (robotsTxt.status === 200) {
              const matches = robotsTxt.text.match(/^\s*Sitemap:\s*(https?:\/\/\S+)/gim) || [];
              for (const line of matches) {
                const smUrl = line.replace(/^\s*Sitemap:\s*/i, '').trim();
                if (smUrl && !queuedSitemaps.has(smUrl)) {
                  validateExternalUrl(smUrl);
                  queue.push(smUrl);
                  queuedSitemaps.add(smUrl);
                  foundForSource++;
                  this.log('success', 'sitemap', `Sitemap déclaré dans robots.txt : ${smUrl}`);
                }
              }
            }
          } catch {
            // Ignore robots.txt failure
          }

          // 3. Check remaining standard root sitemap URLs
          for (const c of candidates) {
            if (await this.waitIfPaused()) break;
            if (queuedSitemaps.has(c)) continue;
            try {
              const { status, buffer } = await this.fetchBufferWithTimeout(c, 20000, 1);
              if (status === 200 && buffer.length > 30) {
                queue.push(c);
                queuedSitemaps.add(c);
                foundForSource++;
                this.log('success', 'sitemap', `Sitemap racine trouvé : ${c}`);
                if (foundForSource >= 3) break;
              }
            } catch {
              // Try next candidate
            }
          }
        }
      } else {
        // When resuming an incomplete historical crawl, still prepend each source's /sitemap.xml
        // so today's newly published episodes are never blocked behind old sub-sitemaps.
        for (const srcUrl of sources) {
          if (await this.waitIfPaused()) break;
          try {
            const originRootSitemap = isDirectSitemapXmlUrl(srcUrl)
              ? `${new URL(srcUrl).origin}/sitemap.xml`
              : `${srcUrl.replace(/\/+$/, '')}/sitemap.xml`;
            await prependDirectRootSitemap(originRootSitemap);
          } catch {
            // Ignore invalid source URL
          }
        }
      }

      let processedSitemaps = 0;

      if (queue.length === 0 && visitedSitemaps.size === 0) {
        this.log('warn', 'sitemap', 'Aucun sitemap XML standard trouvé — bascule sur la découverte HTML du catalogue.');
      }

      while (queue.length > 0 && processedSitemaps < maxSitemaps) {
        if (await this.waitIfPaused()) break;

        // Run GC before evaluating memory ceiling so temporary XML allocations don't falsely abort discovery
        if (processedSitemaps > 0 && this.checkMemoryPressure(profile.memoryGcThresholdMb, profile.memoryCircuitBreakerMb, 'sitemap')) {
          stoppedByMemory = true;
          break;
        }

        const smUrl = queue.shift()!;
        if (visitedSitemaps.has(smUrl)) continue;
        visitedSitemaps.add(smUrl);

        this.updateProgress(processedSitemaps, Math.min(maxSitemaps, processedSitemaps + queue.length + 1), 1, smUrl);

        try {
          const { status, buffer } = await this.fetchBufferWithTimeout(smUrl, 25000, 2);
          if (status !== 200) {
            if (status === 403 || status === 429) {
              failedSubs.push(smUrl);
              consecutiveBlocked++;
              this.log('warn', 'sitemap', `Blocage anti-bot HTTP ${status} sur ${smUrl} (${consecutiveBlocked} consécutif(s)).`);
              if (consecutiveBlocked >= 3) {
                const backoffMs = Math.min(60_000, 10_000 * (consecutiveBlocked - 2));
                this.log('warn', 'sitemap', `Pause progressive anti-ban : ${Math.round(backoffMs / 1000)} s…`);
                await this.sleepInterruptible(backoffMs);
              }
            } else if (status >= 500) {
              failedSubs.push(smUrl);
            }
            processedSitemaps++;
            continue;
          }
          consecutiveBlocked = 0;
          const isGz = smUrl.endsWith('.gz') || (buffer[0] === 0x1f && buffer[1] === 0x8b);
          let xmlText = isGz ? await this.gunzipSafe(buffer) : buffer.toString('utf8');

          const parsed = parseSitemapXml(xmlText, smUrl);
          xmlText = ''; // Release raw XML string immediately

          const prioritizedSubs = prioritizeAndFilterSubSitemaps(parsed.subSitemaps, { mediaFilter });
          for (const sub of prioritizedSubs) {
            if (!visitedSitemaps.has(sub) && !queuedSitemaps.has(sub)) {
              queue.push(sub);
              queuedSitemaps.add(sub);
            }
          }

          const rawCount = parsed.entries.length;
          totalRaw += rawCount;

          if (rawCount > 0) {
            const filtered = filterSitemapEntries(parsed.entries, { mediaFilter });
            parsed.entries.length = 0;

            // Flush SQLite & Supabase (delta-only new URLs) in bounded 500-row chunks & yield event loop
            for (let i = 0; i < filtered.length; i += 500) {
              const chunk = filtered.slice(i, i + 500);
              const batchStats = insertSitemapEntriesBatchDetailed(chunk, { deferPendingCountInvalidation: true });
              totalInserted += batchStats.processed;
              totalNewlyAdded += batchStats.newlyInserted;
              if (supabaseConfigured && batchStats.newEntries.length > 0 && !this.stopRequested) {
                try {
                  await pushSitemapBatchToSupabase(batchStats.newEntries);
                } catch (sbErr) {
                  this.log(
                    'warn',
                    'sitemap',
                    `Synchro lot Supabase différée (${smUrl}) : ${sbErr instanceof Error ? sbErr.message : 'erreur'}`
                  );
                }
              }
              await new Promise((r) => setImmediate(r));
            }
            filtered.length = 0;
          }

          processedSitemaps++;
          this.updateProgress(processedSitemaps, Math.min(maxSitemaps, processedSitemaps + queue.length), 1, smUrl);
          this.log(
            'info',
            'sitemap',
            `${smUrl} → ${rawCount} URLs, ${parsed.subSitemaps.length} sous-sitemaps (${getRssMb()} Mo RSS).`
          );
        } catch (err) {
          failedSubs.push(smUrl);
          processedSitemaps++;
          this.log('warn', 'sitemap', `Erreur lecture ${smUrl} : ${err instanceof Error ? err.message : 'inconnue'}`);
        }

        if (typeof (globalThis as { gc?: () => void }).gc === 'function') {
          (globalThis as { gc: () => void }).gc();
        }
        // Yield between sub-sitemaps to keep event loop responsive
        await new Promise((r) => setImmediate(r));
      }

      // 3. Inspect homepage & paginated directory pages (/liste-danimes/, /nouveaux-ajouts/) for each unique origin
      if (!this.stopRequested && !stoppedByMemory) {
        const scannedHomeRoots = new Set<string>();
        for (const srcUrl of sources) {
          if (this.stopRequested) break;
          let homeUrl: string;
          try {
            homeUrl = isDirectSitemapXmlUrl(srcUrl) ? new URL(srcUrl).origin : srcUrl.replace(/\/+$/, '');
          } catch {
            continue;
          }
          if (scannedHomeRoots.has(homeUrl)) continue;
          scannedHomeRoots.add(homeUrl);

          try {
            const home = await this.fetchTextWithTimeout(homeUrl, 20000, 1);
            if (home.status === 200) {
              const { directoryPages, mediaPages } = discoverDirectoryLinksFromHtml(home.text, home.finalUrl);
              const scopedMediaPages =
                mediaFilter === 'films_only'
                  ? mediaPages.filter((u) => !isLikelyNonFilmUrl(u))
                  : mediaPages;
              const newlyAddedMedia = insertNewDiscoveredSitemapUrls(scopedMediaPages);
              totalInserted += newlyAddedMedia.length;
              totalNewlyAdded += newlyAddedMedia.length;
              if (supabaseConfigured && newlyAddedMedia.length > 0 && !this.stopRequested) {
                try {
                  await pushSitemapBatchToSupabase(newlyAddedMedia.map((url) => ({ url, lastmod: null })));
                } catch {
                  // Ignore deferred homepage push error
                }
              }

              const dirVisited = new Set<string>();
              const dirQueue = [...directoryPages];
              while (dirQueue.length > 0 && dirVisited.size < 25) {
                if (this.stopRequested) break;
                const dirUrl = dirQueue.shift()!;
                if (dirVisited.has(dirUrl)) continue;
                dirVisited.add(dirUrl);
                try {
                  const dirRes = await this.fetchTextWithTimeout(dirUrl, 15000, 1);
                  if (dirRes.status === 200) {
                    const subLinks = discoverDirectoryLinksFromHtml(dirRes.text, dirRes.finalUrl);
                    const scopedSubMedia =
                      mediaFilter === 'films_only'
                        ? subLinks.mediaPages.filter((u) => !isLikelyNonFilmUrl(u))
                        : subLinks.mediaPages;
                    const added = insertNewDiscoveredSitemapUrls(scopedSubMedia);
                    if (added.length > 0) {
                      totalInserted += added.length;
                      totalNewlyAdded += added.length;
                      if (supabaseConfigured && !this.stopRequested) {
                        try {
                          await pushSitemapBatchToSupabase(added.map((url) => ({ url, lastmod: null })));
                        } catch {
                          // Ignore deferred dir push error
                        }
                      }
                      this.log('info', 'sitemap', `Annuaire ${dirUrl} → ${added.length} nouvelle(s) fiche(s) découverte(s).`);
                    }
                    for (const nextDir of subLinks.directoryPages) {
                      if (!dirVisited.has(nextDir) && !dirQueue.includes(nextDir)) {
                        dirQueue.push(nextDir);
                      }
                    }
                  }
                } catch {
                  // Ignore directory fetch error
                }
              }
            }
          } catch {
            // Ignore homepage HTML discovery error
          }
        }
      }

      const suffix = stoppedByMemory
        ? ' (reprise automatique prévue au prochain lot)'
        : queue.length > 0
          ? ` (plafond ${maxSitemaps} sous-sitemaps atteint)`
          : failedSubs.length > 0
            ? ` (${failedSubs.length} sous-sitemap(s) en attente de reprise)`
            : '';
      this.log(
        'success',
        'sitemap',
        `Découverte terminée : ${totalNewlyAdded} nouvelle(s) URL(s) détectée(s) (${totalInserted} indexables, ${totalRaw} brutes)${suffix}.`
      );
      return { discovered: totalInserted, newlyAdded: totalNewlyAdded };
    } finally {
      // Allow failed sub-sitemaps to be retried on resume
      for (const fUrl of failedSubs) {
        visitedSitemaps.delete(fUrl);
      }
      const remainingQueue = Array.from(new Set([...queue, ...failedSubs]));
      const isComplete = remainingQueue.length === 0 && !stoppedByMemory && !this.stopRequested;

      setSitemapMeta('last_discovery_url', storedDiscoveryLabel);
      setSitemapMeta('last_discovery_at', new Date().toISOString());
      setSitemapMeta('last_discovery_count', String(totalNewlyAdded));
      setSitemapMeta('pending_sub_sitemaps', JSON.stringify(remainingQueue));
      setSitemapMeta('visited_sub_sitemaps', JSON.stringify(Array.from(visitedSitemaps)));
      setSitemapMeta('sitemap_discovery_complete', isComplete ? 'true' : 'false');
      this.endTask();
    }
  }

  // --- Robot 2: Multi-Player Extractor ---
  private async filterOutRemoteExistingUrls(
    candidates: Array<{ url: string; lastmod: string | null }>
  ): Promise<{ remaining: Array<{ url: string; lastmod: string | null }>; skippedCount: number }> {
    if (candidates.length === 0 || !getSupabaseConfig().configured) {
      return { remaining: candidates, skippedCount: 0 };
    }
    const existingSet = await fetchExistingFilmUrlsWithLecteursInSupabase(candidates.map((c) => c.url));
    if (existingSet.size === 0) {
      return { remaining: candidates, skippedCount: 0 };
    }
    const alreadyUrls = Array.from(existingSet);
    markSitemapEntriesBatchExtracted(alreadyUrls);
    const remaining = candidates.filter((c) => !existingSet.has(c.url));
    return { remaining, skippedCount: alreadyUrls.length };
  }

  public async runExtractor(options: {
    forceRescan?: boolean;
    retryErrors?: boolean;
    concurrency?: number;
    delayMs?: number;
  } = {}): Promise<{
    processed: number;
    saved: number;
  }> {
    if (this.running) throw new Error('Un robot est déjà en cours d’exécution.');
    if (this.hydrating) {
      throw new Error('Restauration initiale depuis Supabase en cours — veuillez patienter avant de lancer l’extraction.');
    }

    const cfg = getAutopilotConfig();
    const profile = resolvePowerProfile(cfg.power_plan);
    const concurrency = Math.max(1, Math.min(profile.maxConcurrency, options.concurrency ?? cfg.concurrency));
    const delayMs = Math.max(0, options.delayMs ?? cfg.delay_ms);
    const forceRescan = Boolean(options.forceRescan);
    const retryErrors = Boolean(options.retryErrors);
    const mediaFilter = cfg.media_filter;
    const batchSize = Math.min(profile.supabaseBatchSize, 15);

    const estimatedPending = Math.max(1, getPendingUrlsCount());
    const runStartedAt = new Date().toISOString();
    this.beginTask('extractor', estimatedPending);

    let index = 0;
    let processed = 0;
    let saved = 0;
    let skippedExisting = 0;
    let skippedNonFilm = 0;
    let discoveredExtra = 0;
    let activeWorkers = 0;
    let memoryAborted = false;
    let consecutiveTimeouts = 0;
    let consecutiveBlocked = 0;
    let blockedBurstAlerted = false;
    let throttleHintShown = false;
    const targets: Array<{ url: string; lastmod: string | null }> = [];
    const seenTargetUrls = new Set<string>();
    const syncFilmsBuffer: ReturnType<typeof upsertFilmAndLecteurs>['film'][] = [];
    const syncLecteursBuffer: LecteurRecord[] = [];

    const filterBatch = async (): Promise<Array<{ url: string; lastmod: string | null }>> => {
      while (!this.stopRequested) {
        if (await this.waitIfPaused()) return [];
        const raw = getUrlsForExtraction(forceRescan, 500, {
          retryErrorsBeforeIso: retryErrors ? runStartedAt : undefined,
        }).filter((t) => !seenTargetUrls.has(t.url));
        if (raw.length === 0 || forceRescan) return raw;
        const { remaining, skippedCount } = await this.filterOutRemoteExistingUrls(raw);
        if (skippedCount > 0) {
          skippedExisting += skippedCount;
          this.log(
            'info',
            'extractor',
            `${skippedCount} animé(s)/épisode(s) déjà présent(s) en base ignoré(s).`
          );
        }
        if (remaining.length > 0) return remaining;
        // Mark seen if somehow unskipped duplicates appeared, and yield
        await new Promise((r) => setImmediate(r));
      }
      return [];
    };

    let lastFlushAtMs = Date.now();
    let flushPromise: Promise<void> = Promise.resolve();
    const flushSupabaseBatch = async () => {
      if (!getSupabaseConfig().configured) {
        syncFilmsBuffer.length = 0;
        syncLecteursBuffer.length = 0;
        return;
      }
      if (syncFilmsBuffer.length === 0 && syncLecteursBuffer.length === 0) return;

      lastFlushAtMs = Date.now();
      const filmsToPush = syncFilmsBuffer.splice(0);
      const lecteursToPush = syncLecteursBuffer.splice(0);

      flushPromise = flushPromise.then(async () => {
        try {
          await pushFilmsAndLecteursToSupabase(filmsToPush, lecteursToPush);
          lastFlushAtMs = Date.now();
        } catch (err) {
          this.log('warn', 'extractor', `Synchro lot Supabase différée : ${err instanceof Error ? err.message : 'erreur'}`);
          // Re-queue bounded batch so transient failures are retried on next flush instead of dropped
          if (syncFilmsBuffer.length + filmsToPush.length <= 400) {
            syncFilmsBuffer.unshift(...filmsToPush);
          }
          if (syncLecteursBuffer.length + lecteursToPush.length <= 4000) {
            syncLecteursBuffer.unshift(...lecteursToPush);
          }
        }
      });
      await flushPromise;
    };

    const worker = async () => {
      while (true) {
        if (await this.waitIfPaused()) break;
        const myIdx = index++;
        if (myIdx >= targets.length) break;
        if (myIdx % 25 === 0 && this.checkMemoryPressure(profile.memoryGcThresholdMb, profile.memoryCircuitBreakerMb, 'extractor')) {
          memoryAborted = true;
          this.stopRequested = true;
          break;
        }

        const target = targets[myIdx];
        if (!forceRescan && isUrlAlreadyInFilmsWithLecteurs(target.url)) {
          markSitemapEntryScanned(target.url, 'extracted');
          skippedExisting++;
          processed++;
          continue;
        }
        if (mediaFilter === 'films_only' && isLikelyNonFilmUrl(target.url)) {
          markSitemapEntryScanned(target.url, 'skipped_non_film');
          skippedNonFilm++;
          processed++;
          continue;
        }

        activeWorkers++;
        const currentTotal = Math.max(this.progress.total, targets.length);
        this.updateProgress(processed, currentTotal, activeWorkers, target.url);

        try {
          const preview = await this.extractSingleUrlPreview(target.url, { persist: false, mediaFilter });
          consecutiveTimeouts = 0;

          if (preview.httpStatus === 200 && !preview.isAntiBotChallenge) {
            consecutiveBlocked = 0;
            blockedBurstAlerted = false;
          }

          // Queue any new episode/season URLs discovered on this anime or episode page
          const rawExtraEps = preview.result.discoveredEpisodeUrls || [];
          const extraEps =
            mediaFilter === 'films_only'
              ? rawExtraEps.filter((u) => !isLikelyNonFilmUrl(u))
              : rawExtraEps;
          if (extraEps.length > 0) {
            const newlyInserted = insertNewDiscoveredSitemapUrls(extraEps);
            if (newlyInserted.length > 0) {
              const { remaining } = forceRescan
                ? { remaining: newlyInserted.map((u) => ({ url: u, lastmod: null })) }
                : await this.filterOutRemoteExistingUrls(newlyInserted.map((u) => ({ url: u, lastmod: null })));
              for (const item of remaining) {
                if (!forceRescan && isUrlAlreadyInFilmsWithLecteurs(item.url)) {
                  skippedExisting++;
                  continue;
                }
                if (!seenTargetUrls.has(item.url)) {
                  seenTargetUrls.add(item.url);
                  targets.push(item);
                  discoveredExtra++;
                }
              }
            }
          }

          if (preview.skippedNonFilm) {
            markSitemapEntryScanned(target.url, 'skipped_non_film');
            skippedNonFilm++;
            this.log('info', 'extractor', `${target.url} → ${preview.blockedReason || 'Ignoré (mode Films uniquement).'}`);
          } else if (preview.saved) {
            const upserted = upsertFilmAndLecteurs({
              ...preview.result,
              lastmod: target.lastmod ?? new Date().toISOString(),
            });
            markSitemapEntryScanned(target.url, 'extracted');
            saved++;
            syncFilmsBuffer.push(upserted.film);
            syncLecteursBuffer.push(...upserted.lecteurs);
            if (
              syncFilmsBuffer.length >= batchSize ||
              syncLecteursBuffer.length >= 100 ||
              (syncFilmsBuffer.length > 0 && Date.now() - lastFlushAtMs >= 5000)
            ) {
              await flushSupabaseBatch();
            }
          } else {
            const isAntiBot =
              preview.httpStatus === 403 || preview.httpStatus === 429 || Boolean(preview.isAntiBotChallenge);
            const isServerError = preview.httpStatus >= 500;
            if (isAntiBot) {
              markSitemapEntryScanned(target.url, 'blocked');
              consecutiveBlocked++;
              if (consecutiveBlocked >= 3) {
                const backoffMs = Math.min(60_000, 10_000 * (consecutiveBlocked - 2));
                this.log(
                  'warn',
                  'extractor',
                  `Blocage anti-bot répété (${consecutiveBlocked} consécutifs) — pause progressive de ${Math.round(backoffMs / 1000)} s.`
                );
                if (!blockedBurstAlerted) {
                  blockedBurstAlerted = true;
                  void this.notify(
                    'warn',
                    'Blocage anti-bot / 403–429',
                    `${consecutiveBlocked} réponses bloquées consécutives lors de l’extraction (${target.url}).`,
                    'Pause progressive activée ; vérifiez SOURCE_COOKIE ou réduisez la concurrence.'
                  );
                }
                await this.sleepInterruptible(backoffMs);
              }
            } else {
              markSitemapEntryScanned(target.url, isServerError ? 'error' : 'empty');
            }
            if (preview.blockedReason && (isAntiBot || isServerError || (preview.result.discoveredEpisodeUrls?.length ?? 0) === 0)) {
              this.log('warn', 'extractor', `${target.url} → ${preview.blockedReason}`);
            }
          }
        } catch (err) {
          markSitemapEntryScanned(target.url, 'error');
          if (this.isTransientNetworkError(err)) {
            consecutiveTimeouts++;
            if (consecutiveTimeouts >= 3 && !throttleHintShown && concurrency > 6) {
              throttleHintShown = true;
              this.log(
                'warn',
                'extractor',
                `Timeouts répétés avec ${concurrency} robots (${delayMs}ms) : le site source ralentit ou limite les requêtes simultanées. Réduisez à 4–6 robots et 300–500ms si cela persiste.`
              );
            }
          }
          this.log('error', 'extractor', `Erreur sur ${target.url} : ${err instanceof Error ? err.message : 'inconnue'}`);
        } finally {
          activeWorkers--;
          processed++;
          const latestTotal = Math.max(this.progress.total, targets.length);
          this.updateProgress(processed, latestTotal, activeWorkers, target.url);
          if (!this.stopRequested) {
            const adaptivePause = consecutiveTimeouts >= 3 ? Math.max(delayMs, 1500) : delayMs;
            if (adaptivePause > 0) {
              await new Promise((r) => setTimeout(r, adaptivePause));
            }
          }
        }
      }
    };

    try {
      const initialTargets = await filterBatch();
      if (initialTargets.length === 0) {
        this.log('info', 'extractor', 'Aucune nouvelle URL à extraire : tous les éléments connus sont déjà à jour.');
        return { processed: 0, saved: 0 };
      }

      for (const t of initialTargets) {
        seenTargetUrls.add(t.url);
        targets.push(t);
      }

      const totalPendingAtStart = forceRescan ? targets.length : Math.max(targets.length, getPendingUrlsCount());
      this.updateProgress(0, totalPendingAtStart, 0, targets[0]?.url ?? null);
      this.log(
        'info',
        'extractor',
        `Extracteur lancé (${totalPendingAtStart} URL(s) en file) · ${concurrency} robot(s) · délai ${delayMs}ms (${profile.label})${forceRescan ? ' · forceRescan' : ''}.`
      );

      while (!this.stopRequested && !memoryAborted) {
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
        if (this.stopRequested || memoryAborted || forceRescan) break;

        // Fetch next pending chunk from SQLite if more URLs remain
        const nextBatch = await filterBatch();
        if (nextBatch.length === 0) break;
        const resumeIdx = targets.length;
        for (const t of nextBatch) {
          seenTargetUrls.add(t.url);
          targets.push(t);
        }
        index = resumeIdx;
      }
      await flushSupabaseBatch();
      const extraMsg = discoveredExtra > 0 ? `, ${discoveredExtra} épisode(s) supplémentaire(s) découvert(s)` : '';
      const skipMsg = skippedExisting > 0 ? `, ${skippedExisting} déjà en base ignoré(s)` : '';
      const nonFilmMsg = skippedNonFilm > 0 ? `, ${skippedNonFilm} non-film ignoré(s)` : '';
      this.log(
        'success',
        'extractor',
        `Extraction terminée : ${processed} analysée(s), ${saved} fiche(s) sauvegardée(s)${skipMsg}${nonFilmMsg}${extraMsg}.`
      );
      return { processed, saved };
    } finally {
      this.endTask();
    }
  }

  public async runExtractorAndResumeIfNeeded(options: {
    forceRescan?: boolean;
    retryErrors?: boolean;
    concurrency?: number;
    delayMs?: number;
  } = {}): Promise<{ processed: number; saved: number }> {
    const meta = getSitemapMetaAll();
    const hasSources = this.resolveConfiguredSitemapSources().length > 0;
    const hasPendingSubSitemaps = (() => {
      try {
        const arr = meta.pending_sub_sitemaps ? JSON.parse(meta.pending_sub_sitemaps) : [];
        return Array.isArray(arr) && arr.length > 0;
      } catch {
        return false;
      }
    })();

    const counts = getLocalCounts();
    const incomplete = counts.sitemap_entries === 0 || meta.sitemap_discovery_complete !== 'true' || hasPendingSubSitemaps;

    if (
      !options.forceRescan &&
      hasSources &&
      incomplete &&
      (counts.sitemap_entries === 0 || getPendingUrlsCount() < 500 || hasPendingSubSitemaps)
    ) {
      await this.runSitemapDiscovery();
    }
    return this.runExtractor(options);
  }

  // --- Targeted Single-Anime Extraction (by anime/episode URL or local title/slug) ---
  public async runSingleAnimeExtraction(
    queryOrUrl: string,
    options: { forceRescan?: boolean } = {}
  ): Promise<{ processed: number; saved: number; discoveredEpisodes: number }> {
    if (this.running) throw new Error('Un robot est déjà en cours d’exécution.');
    if (this.hydrating) {
      throw new Error('Restauration initiale depuis Supabase en cours — veuillez patienter avant de lancer l’extraction.');
    }

    const trimmed = (queryOrUrl || '').trim();
    if (!trimmed) {
      throw new Error('Veuillez saisir l’URL ou le nom d’un animé.');
    }

    const isUrlInput = /^https?:\/\//i.test(trimmed) || isDemoUrl(trimmed);
    if (isUrlInput && !isDemoUrl(trimmed)) {
      validateExternalUrl(trimmed);
    }

    const forceRescan = Boolean(options.forceRescan);
    const cfg = getAutopilotConfig();
    const profile = resolvePowerProfile(cfg.power_plan);
    const concurrency = Math.max(1, Math.min(profile.maxConcurrency, cfg.concurrency));
    const delayMs = Math.max(0, cfg.delay_ms);
    const batchSize = Math.min(profile.supabaseBatchSize, 15);
    const MAX_TARGETS = 2000;

    this.beginTask('extractor', 1);

    let processed = 0;
    let saved = 0;
    let skippedExisting = 0;
    let discoveredEpisodes = 0;
    let activeWorkers = 0;
    let index = 0;
    let memoryAborted = false;

    const targets: string[] = [];
    const seenTargetKeys = new Set<string>();
    const syncFilmsBuffer: ReturnType<typeof upsertFilmAndLecteurs>['film'][] = [];
    const syncLecteursBuffer: LecteurRecord[] = [];
    let lastFlushAtMs = Date.now();
    let flushPromise: Promise<void> = Promise.resolve();

    const enqueueTarget = (url: string): boolean => {
      if (targets.length >= MAX_TARGETS) return false;
      const key = url.trim().replace(/\/+$/, '');
      if (!key || seenTargetKeys.has(key)) return false;
      seenTargetKeys.add(key);
      targets.push(url.trim());
      return true;
    };

    const flushSupabaseBatch = async () => {
      if (!getSupabaseConfig().configured) {
        syncFilmsBuffer.length = 0;
        syncLecteursBuffer.length = 0;
        return;
      }
      if (syncFilmsBuffer.length === 0 && syncLecteursBuffer.length === 0) return;

      lastFlushAtMs = Date.now();
      const filmsToPush = syncFilmsBuffer.splice(0);
      const lecteursToPush = syncLecteursBuffer.splice(0);

      flushPromise = flushPromise.then(async () => {
        try {
          await pushFilmsAndLecteursToSupabase(filmsToPush, lecteursToPush);
          lastFlushAtMs = Date.now();
        } catch (err) {
          this.log('warn', 'extractor', `Synchro lot Supabase différée : ${err instanceof Error ? err.message : 'erreur'}`);
          if (syncFilmsBuffer.length + filmsToPush.length <= 400) {
            syncFilmsBuffer.unshift(...filmsToPush);
          }
          if (syncLecteursBuffer.length + lecteursToPush.length <= 4000) {
            syncLecteursBuffer.unshift(...lecteursToPush);
          }
        }
      });
      await flushPromise;
    };

    try {
      if (isUrlInput) {
        this.updateProgress(0, 1, 1, trimmed);
        this.log('info', 'extractor', `Scan ciblé démarré sur : ${trimmed}`);

        const seedPreview = await this.extractSingleUrlPreview(trimmed, { persist: false });
        const finalSeedUrl = seedPreview.result.url_source || trimmed;
        const seriesRootPath = extractSeriesRootPath(finalSeedUrl);

        // Save direct players immediately if this URL itself is an episode/film
        if (seedPreview.saved) {
          insertSitemapEntriesBatch([{ url: finalSeedUrl, lastmod: null }]);
          if (forceRescan || !isUrlAlreadyInFilmsWithLecteurs(finalSeedUrl)) {
            const upserted = upsertFilmAndLecteurs({
              ...seedPreview.result,
              lastmod: new Date().toISOString(),
            });
            markSitemapEntryScanned(finalSeedUrl, 'extracted');
            saved++;
            syncFilmsBuffer.push(upserted.film);
            syncLecteursBuffer.push(...upserted.lecteurs);
          } else {
            skippedExisting++;
            markSitemapEntryScanned(finalSeedUrl, 'extracted');
          }
          processed++;
          seenTargetKeys.add(finalSeedUrl.replace(/\/+$/, ''));
        } else {
          if (seedPreview.blockedReason && (seedPreview.httpStatus === 403 || seedPreview.httpStatus === 429 || seedPreview.httpStatus >= 500)) {
            this.log('warn', 'extractor', `${finalSeedUrl} → ${seedPreview.blockedReason}`);
          }
          // Don't re-fetch the overview page as a target
          seenTargetKeys.add(finalSeedUrl.replace(/\/+$/, ''));
        }

        const sameSeriesEps = filterSameSeriesUrls(finalSeedUrl, seedPreview.result.discoveredEpisodeUrls || []);
        if (sameSeriesEps.length > 0) {
          insertNewDiscoveredSitemapUrls(sameSeriesEps);
          for (const epUrl of sameSeriesEps) {
            if (!forceRescan && isUrlAlreadyInFilmsWithLecteurs(epUrl)) {
              skippedExisting++;
              continue;
            }
            if (enqueueTarget(epUrl)) discoveredEpisodes++;
          }
        }

        // Also pull any matching episode URLs already known in local SQLite for the same series path
        if (seriesRootPath) {
          try {
            const parsedSeed = new URL(finalSeedUrl);
            const localPrefix = `${parsedSeed.origin}${seriesRootPath}`;
            const localMatches = findAnimeUrlsInLocalDb(localPrefix, MAX_TARGETS);
            const filteredLocal = filterSameSeriesUrls(finalSeedUrl, localMatches);
            for (const u of filteredLocal) {
              if (!forceRescan && isUrlAlreadyInFilmsWithLecteurs(u)) {
                skippedExisting++;
                continue;
              }
              if (enqueueTarget(u)) discoveredEpisodes++;
            }
          } catch {
            // Ignore URL parse error
          }
        }
      } else {
        this.log('info', 'extractor', `Recherche locale pour l’animé : "${trimmed}"…`);
        const matchedUrls = findAnimeUrlsInLocalDb(trimmed, MAX_TARGETS);
        if (matchedUrls.length === 0) {
          throw new Error(
            'Aucun animé trouvé dans le catalogue ou le sitemap pour ce nom. Collez directement l’URL de la page de l’animé.'
          );
        }
        for (const u of matchedUrls) {
          if (!forceRescan && isUrlAlreadyInFilmsWithLecteurs(u)) {
            skippedExisting++;
            continue;
          }
          if (enqueueTarget(u)) discoveredEpisodes++;
        }
      }

      if (targets.length === 0) {
        await flushSupabaseBatch();
        const msg =
          saved > 0
            ? `Scan ciblé terminé : ${saved} fiche(s) sauvegardée(s).`
            : skippedExisting > 0
              ? 'Cet animé/épisode a déjà des lecteurs en base. Cochez "Forcer le rescan" pour le ré-extraire.'
              : 'Aucun épisode supplémentaire détecté sur cette URL.';
        this.log(saved > 0 ? 'success' : 'info', 'extractor', msg);
        return { processed, saved, discoveredEpisodes };
      }

      const initialSeedCount = processed;
      const totalAtStart = initialSeedCount + targets.length;
      this.updateProgress(processed, totalAtStart, 0, targets[0] ?? null);
      this.log(
        'info',
        'extractor',
        `Scan animé ciblé : ${targets.length} épisode(s)/page(s) à traiter · ${concurrency} robot(s) · délai ${delayMs}ms${forceRescan ? ' · forceRescan' : ''}.`
      );

      const worker = async () => {
        while (true) {
          if (await this.waitIfPaused()) break;
          const myIdx = index++;
          if (myIdx >= targets.length) break;
          if (myIdx % 25 === 0 && this.checkMemoryPressure(profile.memoryGcThresholdMb, profile.memoryCircuitBreakerMb, 'extractor')) {
            memoryAborted = true;
            this.stopRequested = true;
            break;
          }

          const targetUrl = targets[myIdx];
          if (!forceRescan && isUrlAlreadyInFilmsWithLecteurs(targetUrl)) {
            markSitemapEntryScanned(targetUrl, 'extracted');
            skippedExisting++;
            processed++;
            this.updateProgress(processed, Math.max(this.progress.total, initialSeedCount + targets.length), activeWorkers, targetUrl);
            continue;
          }

          activeWorkers++;
          this.updateProgress(processed, Math.max(this.progress.total, initialSeedCount + targets.length), activeWorkers, targetUrl);

          try {
            const preview = await this.extractSingleUrlPreview(targetUrl, { persist: false });

            // Support 1 extra hop (e.g. overview -> season page -> episodes) within the same series
            const extraEps = filterSameSeriesUrls(
              preview.result.url_source || targetUrl,
              preview.result.discoveredEpisodeUrls || []
            );
            if (extraEps.length > 0) {
              insertNewDiscoveredSitemapUrls(extraEps);
              for (const epUrl of extraEps) {
                if (enqueueTarget(epUrl)) discoveredEpisodes++;
              }
            }

            if (preview.skippedNonFilm) {
              markSitemapEntryScanned(targetUrl, 'skipped_non_film');
              this.log('info', 'extractor', `${targetUrl} → ${preview.blockedReason || 'Ignoré (mode Films uniquement).'}`);
            } else if (preview.saved) {
              insertSitemapEntriesBatch([{ url: targetUrl, lastmod: null }]);
              const upserted = upsertFilmAndLecteurs({
                ...preview.result,
                lastmod: new Date().toISOString(),
              });
              markSitemapEntryScanned(targetUrl, 'extracted');
              saved++;
              syncFilmsBuffer.push(upserted.film);
              syncLecteursBuffer.push(...upserted.lecteurs);
              if (
                syncFilmsBuffer.length >= batchSize ||
                syncLecteursBuffer.length >= 100 ||
                (syncFilmsBuffer.length > 0 && Date.now() - lastFlushAtMs >= 5000)
              ) {
                await flushSupabaseBatch();
              }
            } else {
              const isAntiBot =
                preview.httpStatus === 403 || preview.httpStatus === 429 || Boolean(preview.isAntiBotChallenge);
              markSitemapEntryScanned(
                targetUrl,
                isAntiBot ? 'blocked' : preview.httpStatus >= 500 ? 'error' : 'empty'
              );
            }
          } catch (err) {
            markSitemapEntryScanned(targetUrl, 'error');
            this.log('error', 'extractor', `Erreur sur ${targetUrl} : ${err instanceof Error ? err.message : 'inconnue'}`);
          } finally {
            activeWorkers--;
            processed++;
            this.updateProgress(processed, Math.max(this.progress.total, initialSeedCount + targets.length), activeWorkers, targetUrl);
            if (!this.stopRequested && delayMs > 0) {
              await new Promise((r) => setTimeout(r, delayMs));
            }
          }
        }
      };

      while (!this.stopRequested && !memoryAborted && index < targets.length) {
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
      }

      await flushSupabaseBatch();
      const skipMsg = skippedExisting > 0 ? `, ${skippedExisting} déjà extrait(s) ignoré(s)` : '';
      this.log(
        'success',
        'extractor',
        `Scan animé terminé : ${processed} page(s) analysée(s), ${saved} fiche(s) sauvegardée(s)${skipMsg}.`
      );
      return { processed, saved, discoveredEpisodes };
    } finally {
      this.endTask();
    }
  }

  // --- Targeted Zero-Lecteur Re-analyzer (strictly ignores entries that already have lecteurs) ---
  public async runZeroLecteursScan(options: {
    mediaType?: 'anime' | 'all';
    includeEmptySitemap?: boolean;
    checkSupabase?: boolean;
    autoContinue?: boolean;
    waveSize?: number;
    waveCooldownMs?: number;
    concurrency?: number;
    delayMs?: number;
  } = {}): Promise<{
    detected: number;
    skippedWithLecteurs: number;
    processed: number;
    repaired: number;
    stillEmpty: number;
    discoveredEpisodes: number;
    wavesCompleted: number;
  }> {
    if (this.running) throw new Error('Un robot est déjà en cours d’exécution.');
    if (this.hydrating) {
      throw new Error('Restauration initiale Supabase en cours — veuillez patienter.');
    }

    const mediaType = options.mediaType === 'all' ? 'all' : 'anime';
    const includeEmptySitemap = options.includeEmptySitemap !== false;
    const supabaseConfigured = getSupabaseConfig().configured;
    const checkSupabase = options.checkSupabase !== false && supabaseConfigured;
    const autoContinue = options.autoContinue !== false;
    const waveSize = Math.max(1, Math.min(5000, Math.round(options.waveSize ?? 3000)));
    const waveCooldownMs = Math.max(0, Math.min(15000, Math.round(options.waveCooldownMs ?? 2500)));

    const cfg = getAutopilotConfig();
    const profile = resolvePowerProfile(cfg.power_plan);
    const concurrency = Math.max(1, Math.min(profile.maxConcurrency, options.concurrency ?? cfg.concurrency));
    const delayMs = Math.max(0, options.delayMs ?? cfg.delay_ms);
    const batchSize = Math.min(profile.supabaseBatchSize, 15);

    const localSummary = getZeroLecteursSummary({ mediaType, includeEmptySitemap, limit: 1 });
    let overallTargetTotal = Math.max(1, localSummary.totalCandidates);

    this.beginTask('zero_lecteurs', overallTargetTotal);

    let totalDetected = 0;
    let totalProcessed = 0;
    let totalRepaired = 0;
    let totalStillEmpty = 0;
    let totalDiscoveredEpisodes = 0;
    let totalSkippedWithLecteurs = localSummary.withLecteursIgnoredCount;
    let wavesCompleted = 0;

    let afterFilmId = 0;
    let afterSitemapUrl = '';
    let localExhausted = false;
    let remoteAfterId = 0;
    let remoteHasMore = checkSupabase;
    let remoteWithLecteursScanned = 0;

    const syncFilmsBuffer: ReturnType<typeof upsertFilmAndLecteurs>['film'][] = [];
    const syncLecteursBuffer: LecteurRecord[] = [];
    let lastFlushAtMs = Date.now();
    let flushPromise: Promise<void> = Promise.resolve();

    const flushSupabaseBatch = async () => {
      if (!supabaseConfigured) {
        syncFilmsBuffer.length = 0;
        syncLecteursBuffer.length = 0;
        return;
      }
      if (syncFilmsBuffer.length === 0 && syncLecteursBuffer.length === 0) return;

      lastFlushAtMs = Date.now();
      const filmsToPush = syncFilmsBuffer.splice(0);
      const lecteursToPush = syncLecteursBuffer.splice(0);

      flushPromise = flushPromise.then(async () => {
        try {
          await pushFilmsAndLecteursToSupabase(filmsToPush, lecteursToPush);
          lastFlushAtMs = Date.now();
        } catch (err) {
          this.log('warn', 'zero_lecteurs', `Synchro lot Supabase différée : ${err instanceof Error ? err.message : 'erreur'}`);
          if (syncFilmsBuffer.length + filmsToPush.length <= 400) {
            syncFilmsBuffer.unshift(...filmsToPush);
          }
          if (syncLecteursBuffer.length + lecteursToPush.length <= 4000) {
            syncLecteursBuffer.unshift(...lecteursToPush);
          }
        }
      });
      await flushPromise;
    };

    try {
      while (!this.stopRequested) {
        if (await this.waitIfPaused()) break;

        const targets: Array<{ url: string; lastmod: string | null }> = [];
        const seenKeys = new Set<string>();

        const enqueueTarget = (url: string, lastmod: string | null = null, maxCap = waveSize): boolean => {
          if (targets.length >= maxCap) return false;
          const clean = (url || '').trim();
          if (!clean) return false;
          const key = clean.replace(/\/+$/, '');
          if (seenKeys.has(key)) return false;
          if (isUrlAlreadyInFilmsWithLecteurs(clean)) {
            totalSkippedWithLecteurs++;
            return false;
          }
          seenKeys.add(key);
          targets.push({ url: clean, lastmod });
          return true;
        };

        if (!localExhausted) {
          const waveBatch = getZeroLecteursWaveBatch({
            mediaType,
            includeEmptySitemap,
            limit: waveSize,
            afterFilmId,
            afterSitemapUrl,
          });
          afterFilmId = waveBatch.nextAfterFilmId;
          afterSitemapUrl = waveBatch.nextAfterSitemapUrl;
          if (waveBatch.filmsPhaseDone && waveBatch.sitemapPhaseDone) {
            localExhausted = true;
          }
          for (const item of waveBatch.items) {
            enqueueTarget(item.url, item.lastmod, waveSize);
          }
        }

        // Optional remote scan when Supabase is configured (catches 0-lecteur rows if hydration was skipped/partial)
        if (checkSupabase && remoteHasMore && targets.length < waveSize && !this.stopRequested) {
          if (wavesCompleted === 0) {
            this.log('info', 'zero_lecteurs', 'Vérification Supabase des fiches à 0 lecteur et filtrage de celles déjà équipées…');
          }
          try {
            const remoteLimit = Math.min(2000, waveSize - targets.length);
            const remoteScan = await fetchRemoteZeroLecteurFilms({
              mediaType,
              limit: remoteLimit,
              startAfterId: remoteAfterId,
            });
            remoteAfterId = remoteScan.nextAfterId;
            remoteHasMore = remoteScan.hasMore;
            remoteWithLecteursScanned += remoteScan.withLecteursCount;
            if (remoteWithLecteursScanned > totalSkippedWithLecteurs) {
              totalSkippedWithLecteurs = remoteWithLecteursScanned;
            }
            let addedFromRemote = 0;
            for (const rf of remoteScan.zeroFilms) {
              if (enqueueTarget(rf.url_source, null, waveSize)) {
                addedFromRemote++;
              }
            }
            if (addedFromRemote > 0) {
              this.log('info', 'zero_lecteurs', `${addedFromRemote} fiche(s) à 0 lecteur supplémentaire(s) détectée(s) depuis Supabase.`);
            }
          } catch (sbErr) {
            remoteHasMore = false;
            this.log('warn', 'zero_lecteurs', `Contrôle Supabase partiel : ${sbErr instanceof Error ? sbErr.message : 'erreur'}`);
          }
        }

        // Strictly verify against Supabase that none of the queued targets already have lecteurs remotely
        if (supabaseConfigured && targets.length > 0 && !this.stopRequested) {
          try {
            const remoteWithLecteurs = await fetchExistingFilmUrlsWithLecteursInSupabase(
              targets.map((t) => t.url)
            );
            if (remoteWithLecteurs.size > 0) {
              const filtered = targets.filter((t) => !remoteWithLecteurs.has(t.url));
              const remoteSkipCount = targets.length - filtered.length;
              targets.length = 0;
              targets.push(...filtered);
              totalSkippedWithLecteurs += remoteSkipCount;
              markSitemapEntriesBatchExtracted(Array.from(remoteWithLecteurs));
            }
          } catch {
            // Non-fatal: continue with local filter
          }
        }

        if (targets.length === 0) {
          if ((localExhausted && (!checkSupabase || !remoteHasMore)) || !autoContinue) {
            break;
          }
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }

        wavesCompleted++;
        totalDetected += targets.length;
        overallTargetTotal = Math.max(overallTargetTotal, totalProcessed + targets.length);

        const waveLabel = autoContinue ? `Vague #${wavesCompleted} · ` : '';
        this.log(
          'info',
          'zero_lecteurs',
          `${waveLabel}Détection (${mediaType === 'anime' ? 'Animés' : 'Tous médias'}) : ${targets.length} cible(s) à 0 lecteur · ${totalSkippedWithLecteurs} fiche(s) ayant déjà ≥1 lecteur ignorée(s).`
        );
        this.updateProgress(totalProcessed, overallTargetTotal, 0, targets[0]?.url ?? null);

        let waveProcessed = 0;
        let waveRepaired = 0;
        let waveStillEmpty = 0;
        let activeWorkers = 0;
        let index = 0;
        let memoryAborted = false;

        const worker = async () => {
          while (true) {
            if (await this.waitIfPaused()) break;
            const myIdx = index++;
            if (myIdx >= targets.length) break;
            if (myIdx % 25 === 0 && this.checkMemoryPressure(profile.memoryGcThresholdMb, profile.memoryCircuitBreakerMb, 'zero_lecteurs')) {
              memoryAborted = true;
              break;
            }

            const target = targets[myIdx];
            if (isUrlAlreadyInFilmsWithLecteurs(target.url)) {
              markSitemapEntryScanned(target.url, 'extracted');
              totalSkippedWithLecteurs++;
              waveProcessed++;
              this.updateProgress(
                totalProcessed + waveProcessed,
                Math.max(overallTargetTotal, totalProcessed + targets.length),
                activeWorkers,
                target.url
              );
              continue;
            }

            activeWorkers++;
            this.updateProgress(
              totalProcessed + waveProcessed,
              Math.max(overallTargetTotal, totalProcessed + targets.length),
              activeWorkers,
              target.url
            );

            try {
              const preview = await this.extractSingleUrlPreview(target.url, {
                persist: false,
                mediaFilter: mediaType === 'anime' ? 'all' : cfg.media_filter,
              });

              // Discover episode links if this was an overview page or linked to missing episodes
              const rawEps = preview.result.discoveredEpisodeUrls || [];
              const extraEps = rawEps.length > 0 ? filterSameSeriesUrls(preview.result.url_source || target.url, rawEps) : [];
              if (extraEps.length > 0) {
                insertNewDiscoveredSitemapUrls(extraEps);
                let overflowed = false;
                for (const epUrl of extraEps) {
                  if (enqueueTarget(epUrl, null, waveSize + 500)) {
                    totalDiscoveredEpisodes++;
                    overallTargetTotal = Math.max(overallTargetTotal, totalProcessed + targets.length);
                  } else if (!isUrlAlreadyInFilmsWithLecteurs(epUrl)) {
                    overflowed = true;
                  }
                }
                if (overflowed && includeEmptySitemap) {
                  localExhausted = false;
                }
              }

              if (preview.skippedNonFilm) {
                markSitemapEntryScanned(target.url, 'skipped_non_film');
                this.log('info', 'zero_lecteurs', `${target.url} → ${preview.blockedReason || 'Ignoré (mode Films uniquement).'}`);
              } else if (preview.saved) {
                insertSitemapEntriesBatch([{ url: target.url, lastmod: target.lastmod }]);
                const upserted = upsertFilmAndLecteurs({
                  ...preview.result,
                  lastmod: target.lastmod ?? new Date().toISOString(),
                });
                markSitemapEntryScanned(target.url, 'extracted');
                waveRepaired++;
                syncFilmsBuffer.push(upserted.film);
                syncLecteursBuffer.push(...upserted.lecteurs);
                this.log(
                  'success',
                  'zero_lecteurs',
                  `Réparé : ${upserted.film.titre} → ${upserted.lecteurs.length} lecteur(s) trouvé(s).`
                );
                if (
                  syncFilmsBuffer.length >= batchSize ||
                  syncLecteursBuffer.length >= 100 ||
                  (syncFilmsBuffer.length > 0 && Date.now() - lastFlushAtMs >= 5000)
                ) {
                  await flushSupabaseBatch();
                }
              } else {
                waveStillEmpty++;
                const isAntiBot =
                  preview.httpStatus === 403 || preview.httpStatus === 429 || Boolean(preview.isAntiBotChallenge);
                const isServerError = preview.httpStatus >= 500;
                markSitemapEntryScanned(
                  target.url,
                  isAntiBot ? 'blocked' : isServerError ? 'error' : 'empty'
                );
                if (isAntiBot || isServerError) {
                  this.log('warn', 'zero_lecteurs', `${target.url} → HTTP ${preview.httpStatus} (bloqué/erreur source)`);
                }
              }
            } catch (err) {
              waveStillEmpty++;
              markSitemapEntryScanned(target.url, 'error');
              this.log(
                'error',
                'zero_lecteurs',
                `Erreur sur ${target.url} : ${err instanceof Error ? err.message : 'inconnue'}`
              );
            } finally {
              activeWorkers--;
              waveProcessed++;
              this.updateProgress(
                totalProcessed + waveProcessed,
                Math.max(overallTargetTotal, totalProcessed + targets.length),
                activeWorkers,
                target.url
              );
              if (!this.stopRequested && delayMs > 0) {
                await new Promise((r) => setTimeout(r, delayMs));
              }
            }
          }
        };

        while (!this.stopRequested && !memoryAborted && index < targets.length) {
          await Promise.all(Array.from({ length: concurrency }, () => worker()));
        }

        await flushSupabaseBatch();
        totalProcessed += waveProcessed;
        totalRepaired += waveRepaired;
        totalStillEmpty += waveStillEmpty;

        // Release wave arrays & flush SQLite WAL between waves to keep 512 MB RAM flat
        targets.length = 0;
        seenKeys.clear();
        walCheckpointTruncate();
        if (typeof (globalThis as { gc?: () => void }).gc === 'function') {
          (globalThis as { gc: () => void }).gc();
        }

        const hasNextWave = !localExhausted || (checkSupabase && remoteHasMore);
        if (autoContinue && hasNextWave && !this.stopRequested) {
          const pauseMs = memoryAborted ? Math.max(waveCooldownMs, 6000) : waveCooldownMs;
          this.log(
            'info',
            'zero_lecteurs',
            `Vague #${wavesCompleted} terminée (${waveProcessed} traitée(s), ${waveRepaired} réparée(s), cumul : ${totalProcessed}). Relance automatique de la vague suivante…`
          );
          if (pauseMs > 0) {
            const stepMs = 250;
            for (let waited = 0; waited < pauseMs && !this.stopRequested; waited += stepMs) {
              await new Promise((r) => setTimeout(r, Math.min(stepMs, pauseMs - waited)));
            }
          }
          if (memoryAborted && this.checkMemoryPressure(profile.memoryGcThresholdMb, profile.memoryCircuitBreakerMb, 'zero_lecteurs')) {
            this.log('warn', 'zero_lecteurs', 'Arrêt de sécurité mémoire avant la vague suivante.');
            break;
          }
          continue;
        }

        break;
      }

      const epMsg = totalDiscoveredEpisodes > 0 ? `, ${totalDiscoveredEpisodes} épisode(s) découvert(s)` : '';
      const wavesMsg = wavesCompleted > 1 ? ` (${wavesCompleted} vagues)` : '';
      if (totalDetected === 0 && !this.stopRequested) {
        this.log(
          'success',
          'zero_lecteurs',
          `Aucun élément à 0 lecteur à réanalyser (${totalSkippedWithLecteurs} fiche(s) déjà équipées de lecteurs ignorée(s)).`
        );
      } else {
        this.log(
          'success',
          'zero_lecteurs',
          `Réanalyse 0-lecteur terminée${wavesMsg} : ${totalProcessed} analysée(s), ${totalRepaired} réparée(s), ${totalStillEmpty} toujours à 0 lecteur, ${totalSkippedWithLecteurs} déjà équipée(s) ignorée(s)${epMsg}.`
        );
        if (!this.stopRequested && totalProcessed > 0) {
          addNotification(
            'info',
            'Réanalyse 0-lecteur terminée',
            `${totalProcessed} fiche(s) analysée(s) sur ${Math.max(1, wavesCompleted)} vague(s) : ${totalRepaired} réparée(s), ${totalStillEmpty} toujours à 0 lecteur.`
          );
        }
      }

      return {
        detected: totalDetected,
        skippedWithLecteurs: totalSkippedWithLecteurs,
        processed: totalProcessed,
        repaired: totalRepaired,
        stillEmpty: totalStillEmpty,
        discoveredEpisodes: totalDiscoveredEpisodes,
        wavesCompleted,
      };
    } finally {
      this.endTask();
    }
  }

  // --- Robot 3: Non-destructive Link Availability Check (keeps ALL links saved) ---
  public async runHealthCheck(
    limit = 300,
    options: { concurrency?: number; delayMs?: number } = {}
  ): Promise<{
    checked: number;
    warnings: number;
    deferred: number;
  }> {
    if (this.running) throw new Error('Un robot est déjà en cours d’exécution.');

    const rows = db
      .prepare('SELECT * FROM lecteurs ORDER BY date_verification ASC LIMIT ?')
      .all(limit) as unknown as LecteurRecord[];

    if (rows.length === 0) {
      this.log('info', 'health', 'Aucun lecteur à contrôler.');
      return { checked: 0, warnings: 0, deferred: 0 };
    }

    const cfg = getAutopilotConfig();
    const profile = resolvePowerProfile(cfg.power_plan);
    const concurrency = Math.max(1, Math.min(profile.maxConcurrency, options.concurrency ?? cfg.concurrency));
    const delayMs = Math.max(0, options.delayMs ?? cfg.delay_ms);
    this.beginTask('health', rows.length);
    this.log(
      'info',
      'health',
      `Contrôle de disponibilité démarré sur ${rows.length} lecteur(s) · ${concurrency} robot(s) · délai ${delayMs}ms (aucune suppression).`
    );

    let index = 0;
    let checked = 0;
    let warnings = 0;
    let deferred = 0;
    let activeWorkers = 0;

    const worker = async () => {
      while (true) {
        if (await this.waitIfPaused()) break;
        const myIdx = index++;
        if (myIdx >= rows.length) break;

        const lecteur = rows[myIdx];
        activeWorkers++;
        this.updateProgress(checked, rows.length, activeWorkers, lecteur.url_iframe);

        try {
          validateExternalUrl(lecteur.url_iframe);
          const res = await sourceFetch(lecteur.url_iframe, {
            method: 'GET',
            timeoutMs: 8000,
            maxBytes: 256 * 1024,
            useSourceCookie: false,
            useCookieJar: false,
          });
          const bodySnippet = res.text().slice(0, 12000);
          const verdict = probeEmbedAvailability(res.status, bodySnippet);
          touchLecteurVerification(lecteur.id);

          if (verdict === 'warning') {
            warnings++;
            this.log('warn', 'health', `Réponse HTTP ${res.status} (lien conservé) : ${lecteur.url_iframe}`);
          } else if (verdict === 'deferred') {
            deferred++;
            this.log('info', 'health', `Vérif différée (HTTP ${res.status}, lien conservé) : ${lecteur.fournisseur}`);
          }
        } catch {
          touchLecteurVerification(lecteur.id);
          deferred++;
        } finally {
          activeWorkers--;
          checked++;
          this.updateProgress(checked, rows.length, activeWorkers, lecteur.url_iframe);
          if (delayMs > 0 && !this.stopRequested) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      this.log('success', 'health', `Contrôle terminé : ${checked} vérifié(s), ${warnings} alerte(s), ${deferred} différé(s) — tous les liens sont conservés.`);
      return { checked, warnings, deferred };
    } finally {
      this.endTask();
    }
  }

  // --- Robot 4: Video Quality Detector ---
  public async runQualityCheck(
    limit = 200,
    options: { concurrency?: number; delayMs?: number } = {}
  ): Promise<{ checked: number; updated: number }> {
    if (this.running) throw new Error('Un robot est déjà en cours d’exécution.');

    const rows = db
      .prepare(
        `SELECT * FROM lecteurs
         ORDER BY CASE WHEN qualite = 'Inconnue' THEN 0 ELSE 1 END, date_verification ASC
         LIMIT ?`
      )
      .all(limit) as unknown as LecteurRecord[];

    if (rows.length === 0) {
      this.log('info', 'quality', 'Aucun lecteur actif à analyser.');
      return { checked: 0, updated: 0 };
    }

    const cfg = getAutopilotConfig();
    const profile = resolvePowerProfile(cfg.power_plan);
    const concurrency = Math.max(1, Math.min(profile.maxConcurrency, options.concurrency ?? cfg.concurrency));
    const delayMs = Math.max(0, options.delayMs ?? cfg.delay_ms);
    this.beginTask('quality', rows.length);
    this.log(
      'info',
      'quality',
      `Analyse qualité (embed + HLS .m3u8) sur ${rows.length} lecteur(s) · ${concurrency} robot(s) · délai ${delayMs}ms.`
    );

    let index = 0;
    let checked = 0;
    let updated = 0;
    let activeWorkers = 0;
    const updatedQualityLecteurs: LecteurRecord[] = [];
    const flushQualityBatch = async () => {
      if (!getSupabaseConfig().configured || updatedQualityLecteurs.length === 0) {
        updatedQualityLecteurs.length = 0;
        return;
      }
      const batch = updatedQualityLecteurs.splice(0);
      try {
        await pushFilmsAndLecteursToSupabase([], batch);
      } catch (err) {
        this.log('warn', 'quality', `Synchro qualité Supabase différée : ${err instanceof Error ? err.message : 'erreur'}`);
      }
    };

    const worker = async () => {
      while (true) {
        if (await this.waitIfPaused()) break;
        const myIdx = index++;
        if (myIdx >= rows.length) break;

        const lecteur = rows[myIdx];
        activeWorkers++;
        this.updateProgress(checked, rows.length, activeWorkers, lecteur.url_iframe);

        try {
          validateExternalUrl(lecteur.url_iframe);
          const res = await sourceFetch(lecteur.url_iframe, {
            timeoutMs: 9000,
            maxBytes: 512 * 1024,
            useSourceCookie: false,
            useCookieJar: false,
          });
          if (res.ok) {
            const html = res.text().slice(0, 40000);
            const { quality: htmlQuality, m3u8Urls } = detectQualityFromHtml(html);
            let bestQuality: QualiteType = htmlQuality;

            for (const m3u8Url of m3u8Urls.slice(0, 2)) {
              try {
                validateExternalUrl(m3u8Url);
                const mRes = await sourceFetch(m3u8Url, {
                  timeoutMs: 6000,
                  maxBytes: 512 * 1024,
                  useSourceCookie: false,
                  useCookieJar: false,
                });
                if (mRes.ok) {
                  const m3u8Text = mRes.text();
                  const hlsQ = parseHlsResolution(m3u8Text);
                  if (getQualityRank(hlsQ) > getQualityRank(bestQuality)) {
                    bestQuality = hlsQ;
                  }
                }
              } catch {
                // Ignore m3u8 fetch error
              }
            }

            if (bestQuality !== 'Inconnue' && getQualityRank(bestQuality) > getQualityRank(lecteur.qualite)) {
              updateLecteurQuality(lecteur.id, bestQuality);
              updated++;
              updatedQualityLecteurs.push({
                ...lecteur,
                qualite: bestQuality,
                date_verification: new Date().toISOString(),
              });
              if (updatedQualityLecteurs.length >= 25) {
                await flushQualityBatch();
              }
              this.log('success', 'quality', `${lecteur.fournisseur} → ${bestQuality}`);
            }
          }
        } catch {
          // Skip unreachable embed silently
        } finally {
          activeWorkers--;
          checked++;
          this.updateProgress(checked, rows.length, activeWorkers, lecteur.url_iframe);
          if (delayMs > 0 && !this.stopRequested) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      await flushQualityBatch();
      this.log('success', 'quality', `Analyse qualité terminée : ${checked} sondé(s), ${updated} mis à jour.`);
      return { checked, updated };
    } finally {
      this.endTask();
    }
  }

  // --- Pre-flight Diagnostic + Autopilot 24/7 Cycle ---
  public async runPreflightDiagnostic(): Promise<{ ok: boolean; issue: string | null }> {
    const sampleUrls = getPreflightCandidateUrls(3);

    if (sampleUrls.length === 0) {
      return { ok: true, issue: null };
    }

    let zeroPlayersCount = 0;
    for (const s of sampleUrls) {
      if (this.cycleStopRequested) return { ok: false, issue: 'Arrêté par l’opérateur' };
      try {
        const preview = await this.extractSingleUrlPreview(s.url, {
          persist: !isUrlAlreadyInFilmsWithLecteurs(s.url),
        });
        if (preview.httpStatus === 403 || preview.httpStatus === 429 || preview.blockedReason?.includes('anti-bot')) {
          const msg = `Pré-vol bloqué (HTTP ${preview.httpStatus}) sur ${s.url}`;
          await this.notify(
            'error',
            'Blocage Cloudflare / 403 détecté',
            msg,
            'Renouvelez SOURCE_COOKIE dans les variables d’environnement Render.'
          );
          return { ok: false, issue: msg };
        }
        if (preview.result.lecteurs.length === 0) {
          zeroPlayersCount++;
        }
      } catch (err) {
        this.log('warn', 'autopilot', `Pré-vol échoué sur ${s.url} : ${err instanceof Error ? err.message : 'erreur'}`);
      }
    }

    if (zeroPlayersCount === sampleUrls.length) {
      const msg = `0 lecteur détecté sur ${sampleUrls.length} fiche(s) témoin(s) — poursuite vers l’extracteur.`;
      this.log('warn', 'autopilot', msg);
    }

    return { ok: true, issue: null };
  }

  public async runAutopilotCycle(options: { manual?: boolean; forceSitemapRefresh?: boolean } = {}): Promise<void> {
    if (this.running) {
      this.log('warn', 'autopilot', 'Cycle ignoré : un autre robot est déjà actif.');
      return;
    }
    if (this.hydrating) {
      this.log('info', 'autopilot', 'Cycle différé : restauration initiale Supabase en cours.');
      return;
    }

    this.cycleStopRequested = false;
    this.log('info', 'autopilot', 'Démarrage du cycle Autopilote (Sitemap → Pré-vol → Extracteur → Santé → Qualité).');
    const cfgStart = getAutopilotConfig();
    const nowIso = new Date().toISOString();
    saveAutopilotConfig({
      last_run_at: nowIso,
      last_status: 'En cours',
      next_run_at: new Date(Date.now() + Math.max(1000, Math.round(cfgStart.interval_seconds * 1000))).toISOString(),
    });

    let hadErrorOrInterrupt = false;
    let newlyDiscoveredInSitemaps = 0;
    try {
      const meta = getSitemapMetaAll();
      const sources = this.resolveConfiguredSitemapSources();
      if (sources.length > 0) {
        const counts = getLocalCounts();
        const pendingCount = getPendingUrlsCount();
        const incompleteSitemap = meta.sitemap_discovery_complete !== 'true';

        const shouldRefresh = shouldRefreshSitemapsOnCycle({
          hasSources: sources.length > 0,
          sitemapEntriesCount: counts.sitemap_entries,
          incompleteSitemap,
          pendingCount,
          lastDiscoveryAtIso: meta.last_discovery_at || null,
          intervalSeconds: cfgStart.interval_seconds,
          sitemapRefreshEnabled: cfgStart.sitemap_refresh_enabled,
          forceSitemapRefresh: Boolean(options.forceSitemapRefresh || options.manual),
        });

        if (shouldRefresh) {
          const discRes = await this.runSitemapDiscovery();
          newlyDiscoveredInSitemaps = discRes.newlyAdded;
        } else {
          const lastDiscMs = meta.last_discovery_at ? Date.parse(meta.last_discovery_at) : 0;
          const minsAgo = lastDiscMs ? Math.max(0, Math.round((Date.now() - lastDiscMs) / 60_000)) : 0;
          this.log(
            'info',
            'autopilot',
            `Sitemap conservé (${counts.sitemap_entries} URLs · ${pendingCount} en attente · scan il y a ${minsAgo} min) — passage direct à l’extraction.`
          );
        }
      } else {
        this.log(
          'warn',
          'autopilot',
          'Aucune URL de site/sitemap configurée — renseignez "Sites / Sitemaps surveillés" ou SOURCE_BASE_URL pour détecter les nouveaux animés.'
        );
      }

      if (this.cycleStopRequested) {
        hadErrorOrInterrupt = true;
        saveAutopilotConfig({ last_status: 'Arrêté par l’opérateur' });
        return;
      }

      const preflight = await this.runPreflightDiagnostic();
      if (!preflight.ok) {
        hadErrorOrInterrupt = true;
        const cfg = getAutopilotConfig();
        const cooldownMs = Math.max(60_000, Math.round(cfg.interval_seconds * 1000));
        saveAutopilotConfig({
          last_status: `Interrompu : ${preflight.issue}`,
          next_run_at: new Date(Date.now() + cooldownMs).toISOString(),
        });
        return;
      }

      if (this.cycleStopRequested) {
        hadErrorOrInterrupt = true;
        saveAutopilotConfig({ last_status: 'Arrêté par l’opérateur' });
        return;
      }

      const extractRes = await this.runExtractor({ forceRescan: false, retryErrors: Boolean(options.manual) });
      if (this.cycleStopRequested) {
        hadErrorOrInterrupt = true;
        saveAutopilotConfig({ last_status: 'Arrêté par l’opérateur' });
        return;
      }

      await this.runHealthCheck(150);
      if (this.cycleStopRequested) {
        hadErrorOrInterrupt = true;
        saveAutopilotConfig({ last_status: 'Arrêté par l’opérateur' });
        return;
      }

      await this.runQualityCheck(100);

      const cfg = getAutopilotConfig();
      const nextRun = new Date(Date.now() + Math.max(100, Math.round(cfg.interval_seconds * 1000))).toISOString();
      const statusSummary =
        newlyDiscoveredInSitemaps > 0 || extractRes.saved > 0
          ? `Cycle réussi (+${newlyDiscoveredInSitemaps} URLs · ${extractRes.saved} fiche(s))`
          : 'Cycle réussi (à jour)';
      saveAutopilotConfig({ last_status: statusSummary, next_run_at: nextRun });

      if (newlyDiscoveredInSitemaps > 0 || extractRes.saved > 0) {
        addNotification(
          'info',
          'Auto-MÀJ Sitemaps terminée',
          `${newlyDiscoveredInSitemaps} nouvelle(s) URL(s) détectée(s), ${extractRes.saved} fiche(s) animé/média enregistrée(s).`
        );
      }
      this.log(
        'success',
        'autopilot',
        `Cycle Autopilote terminé : +${newlyDiscoveredInSitemaps} nouvelle(s) URL(s), ${extractRes.saved} fiche(s) sauvegardée(s) (prochain dans ${cfg.interval_seconds}s).`
      );
    } catch (err) {
      hadErrorOrInterrupt = true;
      const msg = err instanceof Error ? err.message : 'Erreur inconnue';
      const cfg = getAutopilotConfig();
      const cooldownMs = Math.max(60_000, Math.round(cfg.interval_seconds * 1000));
      saveAutopilotConfig({
        last_status: `Erreur : ${msg}`,
        next_run_at: new Date(Date.now() + cooldownMs).toISOString(),
      });
      this.log('error', 'autopilot', `Échec cycle Autopilote : ${msg}`);
    } finally {
      const cfg = getAutopilotConfig();
      if (this.cycleStopRequested) {
        const pauseMs = Math.max(60_000, Math.round(cfg.interval_seconds * 1000));
        saveAutopilotConfig({
          next_run_at: new Date(Date.now() + pauseMs).toISOString(),
        });
      } else if (!hadErrorOrInterrupt && (!cfg.next_run_at || Date.parse(cfg.next_run_at) <= Date.now())) {
        saveAutopilotConfig({
          next_run_at: new Date(Date.now() + Math.max(100, Math.round(cfg.interval_seconds * 1000))).toISOString(),
        });
      }
      this.cycleStopRequested = false;
    }
  }

  public async runFullSync(): Promise<{ filmsSynced: number; lecteursSynced: number; sitemapSynced: number }> {
    if (this.running) throw new Error('Un robot est déjà en cours d’exécution.');
    const counts = getLocalCounts();
    const grandTotal = Math.max(1, counts.films + counts.lecteurs + counts.sitemap_entries);
    this.beginTask('sync', grandTotal);
    try {
      const res = await fullSyncLocalToSupabase(
        (lvl, msg) => this.log(lvl, 'sync', msg),
        {
          onProgress: (processed, total, currentItem) => {
            this.updateProgress(processed, total, 1, currentItem);
          },
          waitIfPausedOrStopped: () => this.waitIfPaused(),
        }
      );
      this.updateProgress(grandTotal, grandTotal, 0, null);
      return res;
    } finally {
      this.endTask();
    }
  }

  public startAutopilotScheduler(): void {
    if (this.autopilotTimer) clearInterval(this.autopilotTimer);
    this.autopilotTimer = setInterval(() => {
      const cfg = getAutopilotConfig();
      if (!cfg.enabled || this.running || this.hydrating) return;
      const now = Date.now();
      const nextDue = cfg.next_run_at ? Date.parse(cfg.next_run_at) : 0;
      if (!cfg.next_run_at || now >= nextDue) {
        void this.runAutopilotCycle();
      }
    }, 100);
  }
}

export const robotManager = new RobotManager();
