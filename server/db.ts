import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AutopilotConfig,
  ExtractedPlayerCandidate,
  FilmRecord,
  FilmWithLecteurs,
  FlatLecteurRow,
  LangueType,
  LecteurRecord,
  MediaFilterMode,
  MediaType,
  QualiteType,
  RobotNotification,
  SitemapEntry,
  StatsSummary,
  StatutType,
  ZeroLecteursSampleItem,
  ZeroLecteursSummary,
} from './types.ts';
import { normalizeTypography, sortLecteursDeterministic } from './normalizer.ts';
import {
  clampAutopilotSettings,
  normalizePlanTier,
  resolvePowerProfile,
} from './power.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = process.env.SQLITE_DB_PATH
  ? path.resolve(process.env.SQLITE_DB_PATH)
  : path.join(DATA_DIR, 'mediaindex.db');

export const db = new DatabaseSync(DB_PATH);

export function configureSqlitePragmas(cacheKb = 2000): void {
  const safeCacheKb = Math.max(1000, Math.min(64000, Math.round(cacheKb)));
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(`PRAGMA cache_size = -${safeCacheKb};`);
  db.exec('PRAGMA temp_store = FILE;');
  db.exec('PRAGMA foreign_keys = ON;');
}

export function walCheckpointTruncate(): void {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // Ignore transient busy checkpoint
  }
}

export function initSchema(): void {
  configureSqlitePragmas();

  db.exec(`
    CREATE TABLE IF NOT EXISTS films (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      media_type TEXT NOT NULL CHECK (media_type IN ('film', 'serie', 'anime')),
      titre TEXT NOT NULL,
      titre_serie TEXT NOT NULL DEFAULT '',
      saison INTEGER NOT NULL DEFAULT 0,
      episode INTEGER NOT NULL DEFAULT 0,
      code_episode TEXT NOT NULL DEFAULT '',
      annee INTEGER,
      slug TEXT NOT NULL DEFAULT '',
      cle_tri TEXT NOT NULL DEFAULT '',
      tmdb_id TEXT,
      url_source TEXT NOT NULL UNIQUE,
      lastmod TEXT,
      date_ajout TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS lecteurs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      film_id INTEGER NOT NULL,
      nom_serveur TEXT NOT NULL,
      fournisseur TEXT NOT NULL,
      langue TEXT NOT NULL DEFAULT 'Inconnue',
      qualite TEXT NOT NULL DEFAULT 'Inconnue',
      url_iframe TEXT NOT NULL,
      statut TEXT NOT NULL DEFAULT 'actif' CHECK (statut IN ('actif', 'mort')),
      date_verification TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (film_id) REFERENCES films(id) ON DELETE CASCADE,
      UNIQUE(film_id, url_iframe)
    );

    CREATE TABLE IF NOT EXISTS sitemap_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sitemap_entries (
      url TEXT PRIMARY KEY,
      lastmod TEXT,
      discovered_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_scanned_at TEXT,
      scan_status TEXT NOT NULL DEFAULT 'pending'
    );

    CREATE TABLE IF NOT EXISTS autopilot_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      interval_minutes INTEGER NOT NULL DEFAULT 60,
      interval_seconds REAL NOT NULL DEFAULT 3600,
      concurrency INTEGER NOT NULL DEFAULT 3,
      delay_ms INTEGER NOT NULL DEFAULT 350,
      power_plan TEXT NOT NULL DEFAULT 'auto',
      sitemap_refresh_enabled INTEGER NOT NULL DEFAULT 1,
      sitemap_urls TEXT NOT NULL DEFAULT '',
      media_filter TEXT NOT NULL DEFAULT 'all',
      last_run_at TEXT,
      next_run_at TEXT,
      last_status TEXT
    );

    CREATE TABLE IF NOT EXISTS robot_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      action_hint TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      read INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_films_url_source ON films(url_source);
    CREATE INDEX IF NOT EXISTS idx_films_media_type_id ON films(media_type, id);
    CREATE INDEX IF NOT EXISTS idx_films_cle_tri ON films(cle_tri);
    CREATE INDEX IF NOT EXISTS idx_films_serie_saison_ep ON films(titre_serie, saison, episode);
    CREATE INDEX IF NOT EXISTS idx_lecteurs_film_statut ON lecteurs(film_id, statut);
    CREATE INDEX IF NOT EXISTS idx_lecteurs_film_date ON lecteurs(film_id, date_verification);
    CREATE INDEX IF NOT EXISTS idx_lecteurs_qualite ON lecteurs(qualite);
    CREATE VIEW IF NOT EXISTS v_catalogue_complet AS
      SELECT
        f.id AS film_id,
        f.media_type,
        f.titre,
        f.titre_serie,
        f.saison,
        f.episode,
        f.code_episode,
        f.annee,
        f.slug,
        f.tmdb_id,
        f.url_source,
        l.id AS lecteur_id,
        l.nom_serveur,
        l.fournisseur,
        l.langue,
        l.qualite,
        l.url_iframe,
        l.statut,
        l.date_verification
      FROM films f
      JOIN lecteurs l ON l.film_id = f.id
      ORDER BY f.media_type ASC, f.titre_serie COLLATE NOCASE ASC, f.saison ASC, f.episode ASC, l.id ASC;
  `);

  // Safe migration for existing SQLite databases created before seconds, power_plan, and sitemap scan queue
  const apCols = db.prepare(`PRAGMA table_info(autopilot_config)`).all() as Array<{ name: string }>;
  const colNames = new Set(apCols.map((c) => c.name));
  if (!colNames.has('interval_seconds')) {
    db.exec(`ALTER TABLE autopilot_config ADD COLUMN interval_seconds REAL NOT NULL DEFAULT 3600;`);
    db.exec(`UPDATE autopilot_config SET interval_seconds = MAX(0.1, COALESCE(interval_minutes, 60) * 60);`);
  }
  if (!colNames.has('power_plan')) {
    db.exec(`ALTER TABLE autopilot_config ADD COLUMN power_plan TEXT NOT NULL DEFAULT 'auto';`);
  }
  if (!colNames.has('sitemap_refresh_enabled')) {
    db.exec(`ALTER TABLE autopilot_config ADD COLUMN sitemap_refresh_enabled INTEGER NOT NULL DEFAULT 1;`);
  }
  if (!colNames.has('sitemap_urls')) {
    db.exec(`ALTER TABLE autopilot_config ADD COLUMN sitemap_urls TEXT NOT NULL DEFAULT '';`);
  }
  if (!colNames.has('media_filter')) {
    db.exec(`ALTER TABLE autopilot_config ADD COLUMN media_filter TEXT NOT NULL DEFAULT 'all';`);
  }

  const smCols = db.prepare(`PRAGMA table_info(sitemap_entries)`).all() as Array<{ name: string }>;
  const smColNames = new Set(smCols.map((c) => c.name));
  if (!smColNames.has('last_scanned_at')) {
    db.exec(`ALTER TABLE sitemap_entries ADD COLUMN last_scanned_at TEXT;`);
  }
  if (!smColNames.has('scan_status')) {
    db.exec(`ALTER TABLE sitemap_entries ADD COLUMN scan_status TEXT NOT NULL DEFAULT 'pending';`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sitemap_scan_queue ON sitemap_entries(last_scanned_at, discovered_at);`);

  // Normalize typographic apostrophes (’ / ‘) in already-stored local titles so episodes never split
  db.exec(`
    UPDATE films
    SET
      titre = replace(replace(titre, '’', ''''), '‘', ''''),
      titre_serie = replace(replace(titre_serie, '’', ''''), '‘', '''')
    WHERE titre LIKE '%’%' OR titre LIKE '%‘%'
       OR titre_serie LIKE '%’%' OR titre_serie LIKE '%‘%';
  `);

  const defaultPlan = normalizePlanTier(process.env.RENDER_PLAN || 'auto');
  const defaultProfile = resolvePowerProfile(defaultPlan);
  const defaultEnabled = process.env.AUTO_PILOT_ENABLED === 'true' ? 1 : 0;
  const envSec = parseFloat((process.env.AUTO_PILOT_INTERVAL_SECONDS || '').replace(',', '.'));
  const envMin = parseFloat((process.env.AUTO_PILOT_INTERVAL_MINUTES || '').replace(',', '.'));
  const defaultIntervalSec = Number.isFinite(envSec) && envSec > 0
    ? Math.max(0.1, Math.min(86_400, Math.round(envSec * 10) / 10))
    : Number.isFinite(envMin) && envMin > 0
      ? Math.max(0.1, Math.min(86_400, Math.round(envMin * 60 * 10) / 10))
      : 3600;

  db.prepare(`
    INSERT OR IGNORE INTO autopilot_config (
      id, enabled, interval_minutes, interval_seconds, concurrency, delay_ms, power_plan
    )
    VALUES (1, ?, ?, ?, ?, ?, ?)
  `).run(
    defaultEnabled,
    Math.max(1, Math.round(defaultIntervalSec / 60)),
    defaultIntervalSec,
    defaultProfile.recommendedConcurrency,
    defaultProfile.recommendedDelayMs,
    defaultPlan
  );

  // Apply SQLite cache size matching active power profile
  const activeCfg = getAutopilotConfig();
  const activeProfile = resolvePowerProfile(activeCfg.power_plan);
  configureSqlitePragmas(activeProfile.sqliteCacheKb);

  // Ensure all existing links are saved as active (no dead status)
  db.exec(`UPDATE lecteurs SET statut = 'actif' WHERE statut != 'actif';`);
}

// --- Cached Stats & Pending Count (prevents blocking COUNT(*) / JOINs on Render) ---
let statsCache: { data: StatsSummary; expiresAt: number } | null = null;
let pendingCountCache: { count: number; expiresAt: number } | null = null;

export function invalidateStatsCache(invalidatePending = true): void {
  statsCache = null;
  if (invalidatePending) {
    pendingCountCache = null;
  }
}

export function getPendingUrlsCount(): number {
  const now = Date.now();
  if (pendingCountCache && now < pendingCountCache.expiresAt) {
    return pendingCountCache.count;
  }
  const row = db
    .prepare(
      `
      SELECT COUNT(*) AS cnt
      FROM sitemap_entries s
      LEFT JOIN films f ON f.url_source = s.url
      WHERE f.id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM films f2
          WHERE f2.url_source IN (rtrim(s.url, '/'), rtrim(s.url, '/') || '/')
        )
        AND (
          s.last_scanned_at IS NULL
          OR s.scan_status IN ('error', 'blocked')
        )
    `
    )
    .get() as { cnt: number };
  const count = Number(row?.cnt || 0);
  pendingCountCache = { count, expiresAt: now + 60_000 };
  return count;
}

export function getStatsSummary(forceRefresh = false): StatsSummary {
  const now = Date.now();
  if (!forceRefresh && statsCache && now < statsCache.expiresAt) {
    return statsCache.data;
  }

  const filmRow = db
    .prepare(
      `
      SELECT
        COUNT(*) AS totalFilms,
        SUM(CASE WHEN media_type = 'film' THEN 1 ELSE 0 END) AS filmsCount,
        SUM(CASE WHEN media_type = 'serie' THEN 1 ELSE 0 END) AS seriesCount,
        SUM(CASE WHEN media_type = 'anime' THEN 1 ELSE 0 END) AS animesCount,
        SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM lecteurs l WHERE l.film_id = films.id) THEN 1 ELSE 0 END) AS zeroLecteursCount,
        SUM(CASE WHEN media_type = 'anime' AND NOT EXISTS (SELECT 1 FROM lecteurs l WHERE l.film_id = films.id) THEN 1 ELSE 0 END) AS animesZeroLecteursCount
      FROM films
    `
    )
    .get() as Record<string, number>;

  const emptySitemapRow = db
    .prepare(
      `
      SELECT COUNT(*) AS cnt
      FROM sitemap_entries s
      WHERE s.scan_status IN ('empty', 'error')
        AND NOT EXISTS (
          SELECT 1 FROM films f
          JOIN lecteurs l ON l.film_id = f.id
          WHERE f.url_source IN (s.url, rtrim(s.url, '/'), rtrim(s.url, '/') || '/')
        )
    `
    )
    .get() as { cnt: number };

  const lecteurRow = db
    .prepare(
      `
      SELECT
        COUNT(*) AS totalLecteurs,
        SUM(CASE WHEN qualite IN ('4K', '1080p', '720p', 'HD') THEN 1 ELSE 0 END) AS hdCount,
        COUNT(DISTINCT fournisseur) AS providersCount
      FROM lecteurs
    `
    )
    .get() as Record<string, number>;

  const sitemapRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM sitemap_entries`)
    .get() as { cnt: number };

  const pendingUrlsCount = getPendingUrlsCount();

  const data: StatsSummary = {
    totalFilms: Number(filmRow?.totalFilms || 0),
    filmsCount: Number(filmRow?.filmsCount || 0),
    seriesCount: Number(filmRow?.seriesCount || 0),
    animesCount: Number(filmRow?.animesCount || 0),
    zeroLecteursCount: Number(filmRow?.zeroLecteursCount || 0),
    animesZeroLecteursCount: Number(filmRow?.animesZeroLecteursCount || 0),
    emptySitemapAnimesCount: Number(emptySitemapRow?.cnt || 0),
    totalLecteurs: Number(lecteurRow?.totalLecteurs || 0),
    hdCount: Number(lecteurRow?.hdCount || 0),
    providersCount: Number(lecteurRow?.providersCount || 0),
    sitemapCount: Number(sitemapRow?.cnt || 0),
    pendingUrlsCount,
    cachedAt: new Date().toISOString(),
  };

  statsCache = { data, expiresAt: now + 10_000 };
  return data;
}

export function getLocalCounts(): { films: number; lecteurs: number; sitemap_entries: number } {
  const f = (db.prepare('SELECT COUNT(*) AS c FROM films').get() as { c: number }).c;
  const l = (db.prepare('SELECT COUNT(*) AS c FROM lecteurs').get() as { c: number }).c;
  const s = (db.prepare('SELECT COUNT(*) AS c FROM sitemap_entries').get() as { c: number }).c;
  return { films: Number(f), lecteurs: Number(l), sitemap_entries: Number(s) };
}

// --- Upsert Film & Lecteurs ---
export function upsertFilmAndLecteurs(input: {
  media_type: MediaType;
  titre: string;
  titre_serie: string;
  saison: number;
  episode: number;
  code_episode: string;
  annee: number | null;
  slug: string;
  cle_tri: string;
  tmdb_id: string | null;
  url_source: string;
  lastmod: string | null;
  lecteurs: ExtractedPlayerCandidate[];
}): { film: FilmRecord; lecteurs: LecteurRecord[] } {
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `
      INSERT INTO films (
        media_type, titre, titre_serie, saison, episode, code_episode,
        annee, slug, cle_tri, tmdb_id, url_source, lastmod, date_ajout
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url_source) DO UPDATE SET
        media_type = excluded.media_type,
        titre = excluded.titre,
        titre_serie = excluded.titre_serie,
        saison = excluded.saison,
        episode = excluded.episode,
        code_episode = excluded.code_episode,
        annee = COALESCE(excluded.annee, films.annee),
        slug = excluded.slug,
        cle_tri = excluded.cle_tri,
        tmdb_id = COALESCE(excluded.tmdb_id, films.tmdb_id),
        lastmod = COALESCE(excluded.lastmod, films.lastmod)
    `
    ).run(
      input.media_type,
      input.titre,
      input.titre_serie,
      input.saison,
      input.episode,
      input.code_episode,
      input.annee,
      input.slug,
      input.cle_tri,
      input.tmdb_id,
      input.url_source,
      input.lastmod,
      now
    );

    const film = db
      .prepare('SELECT * FROM films WHERE url_source = ?')
      .get(input.url_source) as unknown as FilmRecord;

    const sortedPlayers = sortLecteursDeterministic(
      input.lecteurs.map((p) => ({ ...p, statut: 'actif' as const }))
    );

    const upsertLecteur = db.prepare(
      `
      INSERT INTO lecteurs (
        film_id, nom_serveur, fournisseur, langue, qualite, url_iframe, statut, date_verification
      ) VALUES (?, ?, ?, ?, ?, ?, 'actif', ?)
      ON CONFLICT(film_id, url_iframe) DO UPDATE SET
        nom_serveur = excluded.nom_serveur,
        fournisseur = excluded.fournisseur,
        langue = CASE WHEN excluded.langue != 'Inconnue' THEN excluded.langue ELSE lecteurs.langue END,
        qualite = CASE WHEN excluded.qualite != 'Inconnue' THEN excluded.qualite ELSE lecteurs.qualite END,
        date_verification = excluded.date_verification
    `
    );

    for (const p of sortedPlayers) {
      upsertLecteur.run(
        film.id,
        p.nom_serveur,
        p.fournisseur,
        p.langue,
        p.qualite,
        p.url_iframe,
        now
      );
    }

    db.exec('COMMIT');
    invalidateStatsCache();

    const lecteurs = db
      .prepare('SELECT * FROM lecteurs WHERE film_id = ?')
      .all(film.id) as unknown as LecteurRecord[];

    return { film, lecteurs: sortLecteursDeterministic(lecteurs) };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// --- Batch Hydration Inserts (for Supabase -> SQLite) ---
export function insertHydratedFilmsBatch(rows: FilmRecord[]): void {
  if (rows.length === 0) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const stmt = db.prepare(`
      INSERT INTO films (
        id, media_type, titre, titre_serie, saison, episode, code_episode,
        annee, slug, cle_tri, tmdb_id, url_source, lastmod, date_ajout
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url_source) DO UPDATE SET
        media_type = excluded.media_type,
        titre = excluded.titre,
        titre_serie = excluded.titre_serie,
        saison = excluded.saison,
        episode = excluded.episode,
        code_episode = excluded.code_episode,
        annee = excluded.annee,
        slug = excluded.slug,
        cle_tri = excluded.cle_tri,
        tmdb_id = excluded.tmdb_id,
        lastmod = excluded.lastmod
    `);
    for (const r of rows) {
      stmt.run(
        r.id,
        r.media_type,
        r.titre,
        r.titre_serie || '',
        Number(r.saison || 0),
        Number(r.episode || 0),
        r.code_episode || '',
        r.annee ?? null,
        r.slug || '',
        r.cle_tri || '',
        r.tmdb_id ?? null,
        r.url_source,
        r.lastmod ?? null,
        r.date_ajout || new Date().toISOString()
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function insertHydratedLecteursBatch(rows: LecteurRecord[]): void {
  if (rows.length === 0) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO lecteurs (
        id, film_id, nom_serveur, fournisseur, langue, qualite, url_iframe, statut, date_verification
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      stmt.run(
        r.id,
        r.film_id,
        r.nom_serveur,
        r.fournisseur,
        r.langue || 'Inconnue',
        r.qualite || 'Inconnue',
        r.url_iframe,
        'actif',
        r.date_verification || new Date().toISOString()
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function insertSitemapEntriesBatchDetailed(
  entries: Array<{ url: string; lastmod: string | null }>,
  opts: { deferPendingCountInvalidation?: boolean } = {}
): { processed: number; newlyInserted: number; newEntries: Array<{ url: string; lastmod: string | null }> } {
  if (entries.length === 0) return { processed: 0, newlyInserted: 0, newEntries: [] };
  const now = new Date().toISOString();
  let newlyInserted = 0;
  const newEntries: Array<{ url: string; lastmod: string | null }> = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    const insertIgnoreStmt = db.prepare(`
      INSERT OR IGNORE INTO sitemap_entries (url, lastmod, discovered_at)
      VALUES (?, ?, ?)
    `);
    const updateLastmodStmt = db.prepare(`
      UPDATE sitemap_entries
      SET lastmod = COALESCE(?, lastmod),
          last_scanned_at = CASE
            WHEN ? IS NOT NULL AND (lastmod IS NULL OR ? > lastmod) AND scan_status IN ('empty', 'error', 'blocked')
            THEN NULL
            ELSE last_scanned_at
          END,
          scan_status = CASE
            WHEN ? IS NOT NULL AND (lastmod IS NULL OR ? > lastmod) AND scan_status IN ('empty', 'error', 'blocked')
            THEN 'pending'
            ELSE scan_status
          END
      WHERE url = ?
    `);
    for (const e of entries) {
      const info = insertIgnoreStmt.run(e.url, e.lastmod ?? null, now);
      if (Number(info.changes) > 0) {
        newlyInserted++;
        newEntries.push({ url: e.url, lastmod: e.lastmod ?? null });
      } else if (e.lastmod) {
        updateLastmodStmt.run(e.lastmod, e.lastmod, e.lastmod, e.lastmod, e.lastmod, e.url);
      }
    }
    db.exec('COMMIT');
    invalidateStatsCache(!opts.deferPendingCountInvalidation);
    return { processed: entries.length, newlyInserted, newEntries };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function insertSitemapEntriesBatch(
  entries: Array<{ url: string; lastmod: string | null }>,
  opts: { deferPendingCountInvalidation?: boolean } = {}
): number {
  return insertSitemapEntriesBatchDetailed(entries, opts).processed;
}

export function setSitemapMeta(key: string, value: string): void {
  db.prepare(
    `INSERT INTO sitemap_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value, new Date().toISOString());
}

export function getSitemapMetaAll(): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM sitemap_meta').all() as Array<{
    key: string;
    value: string;
  }>;
  const out: Record<string, string> = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

export function isUrlAlreadyInFilms(rawUrl: string): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  const noSlash = trimmed.replace(/\/+$/, '');
  const withSlash = `${noSlash}/`;
  const row = db
    .prepare(`SELECT 1 AS found FROM films WHERE url_source IN (?, ?, ?) LIMIT 1`)
    .get(trimmed, noSlash, withSlash) as { found?: number } | undefined;
  return Boolean(row?.found);
}

export function isUrlAlreadyInFilmsWithLecteurs(rawUrl: string): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  const noSlash = trimmed.replace(/\/+$/, '');
  const withSlash = `${noSlash}/`;
  const row = db
    .prepare(
      `SELECT 1 AS found
       FROM films f
       WHERE f.url_source IN (?, ?, ?)
         AND EXISTS (SELECT 1 FROM lecteurs l WHERE l.film_id = f.id)
       LIMIT 1`
    )
    .get(trimmed, noSlash, withSlash) as { found?: number } | undefined;
  return Boolean(row?.found);
}

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

export function findAnimeUrlsInLocalDb(query: string, limit = 2000): string[] {
  const trimmed = normalizeTypography(query).toLowerCase();
  if (!trimmed) return [];

  const titlePattern = `%${escapeSqlLike(trimmed)}%`;
  const slugNormalized = trimmed
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '%')
    .replace(/^%+|%+$/g, '');
  const slugPattern = slugNormalized ? `%${slugNormalized}%` : titlePattern;

  const urlByKey = new Map<string, string>();

  const addUrl = (u: string | null | undefined) => {
    const clean = (u || '').trim();
    if (!clean) return;
    const key = clean.replace(/\/+$/, '');
    const existing = urlByKey.get(key);
    if (!existing) {
      urlByKey.set(key, clean);
    } else if (!existing.endsWith('/') && clean.endsWith('/')) {
      urlByKey.set(key, clean);
    }
  };

  // Prefer URLs from sitemap_entries matching the slug first (includes unextracted episodes)
  const smRows = db
    .prepare(
      `SELECT url FROM sitemap_entries
       WHERE lower(url) LIKE ? ESCAPE '\\'
       ORDER BY (length(rtrim(url, '/')) - length(replace(rtrim(url, '/'), '/', ''))) DESC, url ASC
       LIMIT ?`
    )
    .all(slugPattern, limit) as Array<{ url: string }>;

  for (const r of smRows) addUrl(r.url);

  if (urlByKey.size < limit) {
    const remaining = limit - urlByKey.size;
    const filmRows = db
      .prepare(
        `SELECT url_source FROM films
         WHERE lower(replace(replace(titre_serie, '’', ''''), '‘', '''')) LIKE ? ESCAPE '\\'
            OR lower(replace(replace(titre, '’', ''''), '‘', '''')) LIKE ? ESCAPE '\\'
            OR lower(slug) LIKE ? ESCAPE '\\'
            OR lower(url_source) LIKE ? ESCAPE '\\'
         ORDER BY saison ASC, episode ASC, id ASC
         LIMIT ?`
      )
      .all(titlePattern, titlePattern, slugPattern, slugPattern, remaining) as Array<{ url_source: string }>;

    for (const r of filmRows) addUrl(r.url_source);
  }

  return Array.from(urlByKey.values()).slice(0, limit);
}

export function markExistingFilmsAsScanned(): number {
  const info = db
    .prepare(
      `
      UPDATE sitemap_entries
      SET last_scanned_at = COALESCE(last_scanned_at, ?),
          scan_status = 'extracted'
      WHERE scan_status != 'extracted'
        AND EXISTS (
          SELECT 1 FROM films f
          WHERE f.url_source IN (
            sitemap_entries.url,
            rtrim(sitemap_entries.url, '/'),
            rtrim(sitemap_entries.url, '/') || '/'
          )
        )
    `
    )
    .run(new Date().toISOString());
  const updated = Number(info.changes || 0);
  if (updated > 0) {
    invalidateStatsCache();
  }
  return updated;
}

export function markSitemapEntriesBatchExtracted(urls: string[]): void {
  if (urls.length === 0) return;
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const stmt = db.prepare(
      `UPDATE sitemap_entries SET last_scanned_at = COALESCE(last_scanned_at, ?), scan_status = 'extracted' WHERE url = ?`
    );
    for (const u of urls) {
      stmt.run(now, u);
    }
    db.exec('COMMIT');
    invalidateStatsCache();
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function insertNewDiscoveredSitemapUrls(urls: string[]): string[] {
  if (urls.length === 0) return [];
  const now = new Date().toISOString();
  const inserted: string[] = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    const insertStmt = db.prepare(
      `INSERT OR IGNORE INTO sitemap_entries (url, lastmod, discovered_at) VALUES (?, NULL, ?)`
    );
    const checkFilmStmt = db.prepare(
      `SELECT 1 AS found FROM films WHERE url_source IN (?, ?, ?) LIMIT 1`
    );
    const markExtractedStmt = db.prepare(
      `UPDATE sitemap_entries SET last_scanned_at = ?, scan_status = 'extracted' WHERE url = ?`
    );
    for (const u of urls) {
      const info = insertStmt.run(u, now);
      if (Number(info.changes) > 0) {
        const noSlash = u.replace(/\/+$/, '');
        const existing = checkFilmStmt.get(u, noSlash, `${noSlash}/`) as { found?: number } | undefined;
        if (existing?.found) {
          markExtractedStmt.run(now, u);
        } else {
          inserted.push(u);
        }
      }
    }
    db.exec('COMMIT');
    if (inserted.length > 0) {
      invalidateStatsCache();
    }
    return inserted;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getPreflightCandidateUrls(limit = 3): Array<{ url: string }> {
  return db
    .prepare(
      `
      SELECT s.url
      FROM sitemap_entries s
      LEFT JOIN films f ON f.url_source = s.url
      ORDER BY
        CASE WHEN f.id IS NULL AND s.last_scanned_at IS NULL THEN 0 ELSE 1 END ASC,
        CASE
          WHEN s.url GLOB '*://*/*/*/*' THEN 0
          WHEN lower(s.url) LIKE '%episode%' OR lower(s.url) LIKE '%vostfr%' OR lower(s.url) LIKE '%-vf%' OR lower(s.url) LIKE '%/film%' THEN 1
          ELSE 2
        END ASC,
        s.discovered_at DESC
      LIMIT ?
    `
    )
    .all(limit) as Array<{ url: string }>;
}

export function markSitemapEntryScanned(
  url: string,
  scanStatus: 'extracted' | 'empty' | 'error' | 'blocked' | 'skipped_non_film'
): void {
  db.prepare(
    `UPDATE sitemap_entries SET last_scanned_at = ?, scan_status = ? WHERE url = ?`
  ).run(new Date().toISOString(), scanStatus, url);
}

export function getUrlsForExtraction(
  forceRescan: boolean,
  limit = 500,
  opts: { retryErrorsBeforeIso?: string } = {}
): Array<{ url: string; lastmod: string | null }> {
  const priorityExpr = `
    CASE
      WHEN length(rtrim(s.url, '/')) - length(replace(rtrim(s.url, '/'), '/', '')) >= 5 THEN 0
      WHEN lower(s.url) LIKE '%episode%'
        OR lower(s.url) LIKE '%chapitre%'
        OR lower(s.url) LIKE '%vostfr%'
        OR lower(s.url) LIKE '%-vf%'
        OR lower(s.url) LIKE '%/film%'
      THEN 1
      ELSE 2
    END ASC
  `;
  if (forceRescan) {
    return db
      .prepare(
        `SELECT url, lastmod FROM sitemap_entries s ORDER BY ${priorityExpr}, s.discovered_at ASC LIMIT ?`
      )
      .all(limit) as Array<{ url: string; lastmod: string | null }>;
  }
  const hasRetryTs = Boolean(opts.retryErrorsBeforeIso);
  const errorCondition = hasRetryTs
    ? `(s.scan_status = 'error' AND (s.last_scanned_at IS NULL OR s.last_scanned_at < ?))`
    : `(s.scan_status = 'error' AND s.last_scanned_at < datetime('now', '-5 minutes'))`;
  const blockedCondition = hasRetryTs
    ? `(s.scan_status = 'blocked' AND (s.last_scanned_at IS NULL OR s.last_scanned_at < ?))`
    : `(s.scan_status = 'blocked' AND s.last_scanned_at < datetime('now', '-30 minutes'))`;
  const emptyEpisodeCondition = hasRetryTs
    ? `(s.scan_status = 'empty' AND (s.last_scanned_at IS NULL OR s.last_scanned_at < ?) AND (
         length(rtrim(s.url, '/')) - length(replace(rtrim(s.url, '/'), '/', '')) >= 5
         OR lower(s.url) LIKE '%episode%'
         OR lower(s.url) LIKE '%vostfr%'
         OR lower(s.url) LIKE '%-vf%'
         OR lower(s.url) LIKE '%/film%'
       ))`
    : '0';

  const stmt = db.prepare(
    `
    SELECT s.url, s.lastmod
    FROM sitemap_entries s
    LEFT JOIN films f ON f.url_source = s.url
    WHERE f.id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM films f2
        WHERE f2.url_source IN (rtrim(s.url, '/'), rtrim(s.url, '/') || '/')
      )
      AND (
        s.last_scanned_at IS NULL
        OR ${errorCondition}
        OR ${blockedCondition}
        OR ${emptyEpisodeCondition}
      )
    ORDER BY
      CASE
        WHEN s.last_scanned_at IS NULL THEN 0
        WHEN s.scan_status = 'error' THEN 1
        WHEN s.scan_status = 'blocked' THEN 2
        ELSE 3
      END ASC,
      ${priorityExpr},
      COALESCE(s.lastmod, s.discovered_at) DESC,
      s.discovered_at DESC
    LIMIT ?
  `
  );

  return (
    hasRetryTs
      ? stmt.all(opts.retryErrorsBeforeIso!, opts.retryErrorsBeforeIso!, opts.retryErrorsBeforeIso!, limit)
      : stmt.all(limit)
  ) as Array<{ url: string; lastmod: string | null }>;
}

// --- Zero-Lecteur Detection & Re-analysis Queries ---
function buildEmptySitemapCondition(mediaType: 'anime' | 'all'): string {
  const scopeFilter =
    mediaType === 'anime'
      ? `AND (
           lower(s.url) LIKE '%/anime%'
           OR lower(s.url) LIKE '%vostfr%'
           OR lower(s.url) LIKE '%-vf%'
           OR (
             lower(s.url) NOT LIKE '%/film%'
             AND lower(s.url) NOT LIKE '%/movie%'
             AND lower(s.url) NOT LIKE '%/serie%'
           )
         )`
      : '';
  return `
    s.scan_status IN ('empty', 'error')
    ${scopeFilter}
    AND NOT EXISTS (
      SELECT 1 FROM films f
      WHERE f.url_source IN (s.url, rtrim(s.url, '/'), rtrim(s.url, '/') || '/')
    )
  `;
}

export function getZeroLecteursSummary(options: {
  mediaType?: 'anime' | 'all';
  includeEmptySitemap?: boolean;
  limit?: number;
} = {}): ZeroLecteursSummary {
  const mediaType = options.mediaType === 'all' ? 'all' : 'anime';
  const includeEmptySitemap = options.includeEmptySitemap !== false;
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const filmScopeWhere = mediaType === 'anime' ? `f.media_type = 'anime'` : '1 = 1';

  const countsRow = db
    .prepare(
      `
      SELECT
        SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM lecteurs l WHERE l.film_id = f.id) THEN 1 ELSE 0 END) AS zeroCount,
        SUM(CASE WHEN EXISTS (SELECT 1 FROM lecteurs l WHERE l.film_id = f.id) THEN 1 ELSE 0 END) AS withLecteursCount
      FROM films f
      WHERE ${filmScopeWhere}
    `
    )
    .get() as { zeroCount?: number; withLecteursCount?: number };

  const seriesRow = db
    .prepare(
      `
      SELECT COUNT(*) AS cnt FROM (
        SELECT COALESCE(NULLIF(trim(f.titre_serie), ''), f.titre) AS grp
        FROM films f
        WHERE ${filmScopeWhere}
        GROUP BY grp
        HAVING MAX(CASE WHEN EXISTS (SELECT 1 FROM lecteurs l WHERE l.film_id = f.id) THEN 1 ELSE 0 END) = 0
      )
    `
    )
    .get() as { cnt?: number };

  const emptySitemapWhere = buildEmptySitemapCondition(mediaType);
  const emptySitemapCount = includeEmptySitemap
    ? Number(
        (
          db
            .prepare(`SELECT COUNT(*) AS cnt FROM sitemap_entries s WHERE ${emptySitemapWhere}`)
            .get() as { cnt?: number }
        )?.cnt || 0
      )
    : 0;

  const filmSamples = db
    .prepare(
      `
      SELECT f.id, f.media_type, f.titre, f.titre_serie, f.code_episode, f.url_source
      FROM films f
      WHERE ${filmScopeWhere}
        AND NOT EXISTS (SELECT 1 FROM lecteurs l WHERE l.film_id = f.id)
      ORDER BY f.titre_serie COLLATE NOCASE ASC, f.saison ASC, f.episode ASC, f.id DESC
      LIMIT ?
    `
    )
    .all(limit) as Array<{
      id: number;
      media_type: MediaType;
      titre: string;
      titre_serie: string;
      code_episode: string;
      url_source: string;
    }>;

  const samples: ZeroLecteursSampleItem[] = filmSamples.map((r) => ({
    id: r.id,
    media_type: r.media_type,
    titre: r.titre,
    titre_serie: r.titre_serie,
    code_episode: r.code_episode,
    url_source: r.url_source,
    source: 'films',
  }));

  if (includeEmptySitemap && samples.length < limit) {
    const remaining = limit - samples.length;
    const smSamples = db
      .prepare(
        `
        SELECT s.url
        FROM sitemap_entries s
        WHERE ${emptySitemapWhere}
        ORDER BY
          CASE WHEN length(rtrim(s.url, '/')) - length(replace(rtrim(s.url, '/'), '/', '')) >= 5 THEN 0 ELSE 1 END ASC,
          s.discovered_at DESC
        LIMIT ?
      `
      )
      .all(remaining) as Array<{ url: string }>;

    for (const row of smSamples) {
      const cleanSeg = row.url.replace(/\/+$/, '').split('/').pop() || row.url;
      samples.push({
        id: null,
        media_type: mediaType === 'anime' ? 'anime' : 'film',
        titre: cleanSeg.replace(/[-_]+/g, ' '),
        titre_serie: cleanSeg.replace(/[-_]+/g, ' '),
        code_episode: '',
        url_source: row.url,
        source: 'sitemap',
      });
    }
  }

  const zeroLecteursFilmsCount = Number(countsRow?.zeroCount || 0);

  return {
    mediaType,
    zeroLecteursFilmsCount,
    zeroLecteursSeriesCount: Number(seriesRow?.cnt || 0),
    emptySitemapCount,
    withLecteursIgnoredCount: Number(countsRow?.withLecteursCount || 0),
    remoteZeroLecteursCount: null,
    totalCandidates: zeroLecteursFilmsCount + emptySitemapCount,
    samples,
    checkedAt: new Date().toISOString(),
  };
}

export function getZeroLecteursWaveBatch(options: {
  mediaType?: 'anime' | 'all';
  includeEmptySitemap?: boolean;
  limit?: number;
  afterFilmId?: number;
  afterSitemapUrl?: string;
} = {}): {
  items: Array<{ id?: number; url: string; lastmod: string | null; source: 'films' | 'sitemap'; titre?: string }>;
  nextAfterFilmId: number;
  nextAfterSitemapUrl: string;
  filmsPhaseDone: boolean;
  sitemapPhaseDone: boolean;
} {
  const mediaType = options.mediaType === 'all' ? 'all' : 'anime';
  const includeEmptySitemap = options.includeEmptySitemap !== false;
  const limit = Math.min(5000, Math.max(1, options.limit ?? 3000));
  const afterFilmId = Math.max(0, options.afterFilmId ?? 0);
  let nextAfterFilmId = afterFilmId;
  let nextAfterSitemapUrl = options.afterSitemapUrl ?? '';
  let filmsPhaseDone = false;
  let sitemapPhaseDone = !includeEmptySitemap;
  const filmScopeWhere = mediaType === 'anime' ? `f.media_type = 'anime'` : '1 = 1';

  const items: Array<{ id?: number; url: string; lastmod: string | null; source: 'films' | 'sitemap'; titre?: string }> = [];
  const seenKeys = new Set<string>();

  const filmRows = db
    .prepare(
      `
      SELECT f.id, f.url_source, f.lastmod, f.titre
      FROM films f
      WHERE ${filmScopeWhere}
        AND f.id > ?
        AND NOT EXISTS (SELECT 1 FROM lecteurs l WHERE l.film_id = f.id)
      ORDER BY f.id ASC
      LIMIT ?
    `
    )
    .all(afterFilmId, limit) as Array<{ id: number; url_source: string; lastmod: string | null; titre: string }>;

  if (filmRows.length < limit) {
    filmsPhaseDone = true;
  }

  for (const r of filmRows) {
    if (Number(r.id) > nextAfterFilmId) {
      nextAfterFilmId = Number(r.id);
    }
    const clean = (r.url_source || '').trim();
    if (!clean) continue;
    const key = clean.replace(/\/+$/, '');
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    items.push({ id: Number(r.id), url: clean, lastmod: r.lastmod, source: 'films', titre: r.titre });
  }

  if (includeEmptySitemap && items.length < limit) {
    const remaining = limit - items.length;
    const emptySitemapWhere = buildEmptySitemapCondition(mediaType);
    const smRows = db
      .prepare(
        `
        SELECT s.url, s.lastmod
        FROM sitemap_entries s
        WHERE ${emptySitemapWhere}
          AND s.url > ?
          AND NOT EXISTS (
            SELECT 1 FROM films f2
            JOIN lecteurs l2 ON l2.film_id = f2.id
            WHERE f2.url_source IN (s.url, rtrim(s.url, '/'), rtrim(s.url, '/') || '/')
          )
        ORDER BY s.url ASC
        LIMIT ?
      `
      )
      .all(nextAfterSitemapUrl, remaining) as Array<{ url: string; lastmod: string | null }>;

    if (smRows.length < remaining) {
      sitemapPhaseDone = true;
    }

    for (const r of smRows) {
      if (r.url > nextAfterSitemapUrl) {
        nextAfterSitemapUrl = r.url;
      }
      const clean = (r.url || '').trim();
      if (!clean) continue;
      const key = clean.replace(/\/+$/, '');
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      items.push({ url: clean, lastmod: r.lastmod, source: 'sitemap' });
    }
  }

  return {
    items,
    nextAfterFilmId,
    nextAfterSitemapUrl,
    filmsPhaseDone,
    sitemapPhaseDone,
  };
}

export function getZeroLecteursTargetUrls(options: {
  mediaType?: 'anime' | 'all';
  includeEmptySitemap?: boolean;
  limit?: number;
  afterFilmId?: number;
  afterSitemapUrl?: string;
} = {}): Array<{ url: string; lastmod: string | null; source: 'films' | 'sitemap'; titre?: string }> {
  return getZeroLecteursWaveBatch(options).items.map(({ url, lastmod, source, titre }) => ({
    url,
    lastmod,
    source,
    ...(titre !== undefined ? { titre } : {}),
  }));
}

// --- Catalogue Queries (100 / page server-side) ---
export interface CatalogQueryParams {
  mode: 'fiches' | 'liens';
  search?: string;
  mediaType?: string;
  langue?: string;
  lecteursFilter?: 'all' | 'zero' | 'with_lecteurs';
  page?: number;
  pageSize?: number;
}

export function queryCatalogue(params: CatalogQueryParams): {
  items: FilmWithLecteurs[] | FlatLecteurRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
} {
  const pageSize = Math.min(100, Math.max(1, params.pageSize || 100));
  const page = Math.max(1, params.page || 1);
  const offset = (page - 1) * pageSize;

  const searchTerm = normalizeTypography(params.search || '');
  const mediaType = params.mediaType && params.mediaType !== 'all' ? params.mediaType : null;
  const langue = params.langue && params.langue !== 'all' ? params.langue : null;

  if (params.mode === 'liens') {
    const where: string[] = [];
    const args: Array<string | number> = [];

    if (searchTerm) {
      where.push(
        `(replace(replace(f.titre, '’', ''''), '‘', '''') LIKE ? OR replace(replace(f.titre_serie, '’', ''''), '‘', '''') LIKE ? OR l.fournisseur LIKE ? OR l.url_iframe LIKE ? OR f.code_episode LIKE ?)`
      );
      const like = `%${searchTerm}%`;
      args.push(like, like, like, like, like);
    }
    if (mediaType) {
      where.push('f.media_type = ?');
      args.push(mediaType);
    }
    if (langue) {
      where.push('l.langue = ?');
      args.push(langue);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const countRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM lecteurs l
         JOIN films f ON f.id = l.film_id
         ${whereSql}`
      )
      .get(...args) as { cnt: number };

    const total = Number(countRow?.cnt || 0);
    const rows = db
      .prepare(
        `SELECT l.*, f.titre AS film_titre, f.titre_serie AS film_titre_serie,
                f.media_type, f.code_episode, f.url_source, f.annee
         FROM lecteurs l
         JOIN films f ON f.id = l.film_id
         ${whereSql}
         ORDER BY f.titre_serie COLLATE NOCASE ASC, f.saison ASC, f.episode ASC, f.cle_tri ASC, l.id ASC
         LIMIT ? OFFSET ?`
      )
      .all(...args, pageSize, offset) as unknown as FlatLecteurRow[];

    return {
      items: rows,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  // Grouped Fiches mode
  const where: string[] = [];
  const args: Array<string | number> = [];

  if (searchTerm) {
    where.push(
      `(replace(replace(f.titre, '’', ''''), '‘', '''') LIKE ? OR replace(replace(f.titre_serie, '’', ''''), '‘', '''') LIKE ? OR f.code_episode LIKE ? OR f.url_source LIKE ?)`
    );
    const like = `%${searchTerm}%`;
    args.push(like, like, like, like);
  }
  if (mediaType) {
    where.push('f.media_type = ?');
    args.push(mediaType);
  }
  if (langue) {
    where.push(`EXISTS (SELECT 1 FROM lecteurs l2 WHERE l2.film_id = f.id AND l2.langue = ?)`);
    args.push(langue);
  }
  if (params.lecteursFilter === 'zero') {
    where.push(`NOT EXISTS (SELECT 1 FROM lecteurs l3 WHERE l3.film_id = f.id)`);
  } else if (params.lecteursFilter === 'with_lecteurs') {
    where.push(`EXISTS (SELECT 1 FROM lecteurs l3 WHERE l3.film_id = f.id)`);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM films f ${whereSql}`)
    .get(...args) as { cnt: number };
  const total = Number(countRow?.cnt || 0);

  const films = db
    .prepare(
      `SELECT f.* FROM films f ${whereSql}
       ORDER BY f.titre_serie COLLATE NOCASE ASC, f.saison ASC, f.episode ASC, f.cle_tri ASC, f.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...args, pageSize, offset) as unknown as FilmRecord[];

  if (films.length === 0) {
    return {
      items: [],
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  const ids = films.map((f) => f.id);
  const placeholders = ids.map(() => '?').join(',');
  const lWhere: string[] = [`film_id IN (${placeholders})`];
  const lArgs: Array<string | number> = [...ids];
  if (langue) {
    lWhere.push('langue = ?');
    lArgs.push(langue);
  }

  const allLecteurs = db
    .prepare(`SELECT * FROM lecteurs WHERE ${lWhere.join(' AND ')}`)
    .all(...lArgs) as unknown as LecteurRecord[];

  const byFilm = new Map<number, LecteurRecord[]>();
  for (const l of allLecteurs) {
    const arr = byFilm.get(l.film_id) || [];
    arr.push(l);
    byFilm.set(l.film_id, arr);
  }

  const items: FilmWithLecteurs[] = films.map((f) => ({
    ...f,
    lecteurs: sortLecteursDeterministic(byFilm.get(f.id) || []),
  }));

  return {
    items,
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

// --- Streaming Export Iterator (Zero Full-DB RAM buffering) ---
export function iterateFlatLinksForExport(): IterableIterator<Record<string, unknown>> {
  return db
    .prepare(
      `SELECT f.id AS film_id, f.media_type, f.titre, f.titre_serie, f.saison, f.episode,
              f.code_episode, f.annee, f.slug, f.tmdb_id, f.url_source,
              l.id AS lecteur_id, l.nom_serveur, l.fournisseur, l.langue, l.qualite,
              l.url_iframe, l.date_verification
       FROM lecteurs l
       JOIN films f ON f.id = l.film_id
       ORDER BY f.media_type ASC, f.titre_serie COLLATE NOCASE ASC, f.saison ASC, f.episode ASC, f.cle_tri ASC, l.id ASC`
    )
    .iterate() as IterableIterator<Record<string, unknown>>;
}

export function* iterateGroupedFilmsForExport(): IterableIterator<FilmWithLecteurs> {
  const filmIter = db
    .prepare(
      `SELECT * FROM films
       ORDER BY media_type ASC, titre_serie COLLATE NOCASE ASC, saison ASC, episode ASC, id ASC`
    )
    .iterate() as IterableIterator<FilmRecord>;

  const lecteursStmt = db.prepare('SELECT * FROM lecteurs WHERE film_id = ?');
  for (const film of filmIter) {
    const lecteurs = lecteursStmt.all(film.id) as unknown as LecteurRecord[];
    yield {
      ...film,
      lecteurs: sortLecteursDeterministic(lecteurs),
    };
  }
}

export function iterateSitemapForExport(): IterableIterator<Record<string, unknown>> {
  return db
    .prepare('SELECT url, lastmod, discovered_at, last_scanned_at, scan_status FROM sitemap_entries ORDER BY url ASC')
    .iterate() as IterableIterator<Record<string, unknown>>;
}

// --- Verification & Quality Updates ---
export function touchLecteurVerification(id: number): void {
  db.prepare(`UPDATE lecteurs SET statut = 'actif', date_verification = ? WHERE id = ?`).run(
    new Date().toISOString(),
    id
  );
  invalidateStatsCache();
}

export function updateLecteurQuality(id: number, qualite: QualiteType): void {
  db.prepare('UPDATE lecteurs SET qualite = ?, date_verification = ? WHERE id = ?').run(
    qualite,
    new Date().toISOString(),
    id
  );
  invalidateStatsCache();
}

// --- Autopilot Config & Notifications ---
let autopilotConfigCache: AutopilotConfig | null = null;

export function invalidateAutopilotConfigCache(): void {
  autopilotConfigCache = null;
}

export function getAutopilotConfig(): AutopilotConfig {
  if (autopilotConfigCache) return autopilotConfigCache;
  const row = db.prepare('SELECT * FROM autopilot_config WHERE id = 1').get() as Record<
    string,
    unknown
  >;
  const plan = normalizePlanTier(row?.power_plan);
  const profile = resolvePowerProfile(plan);
  const rawSeconds = Number(row?.interval_seconds || Number(row?.interval_minutes || 60) * 60 || 3600);
  const clamped = clampAutopilotSettings({
    power_plan: plan,
    interval_seconds: rawSeconds,
    concurrency: Number(row?.concurrency ?? profile.recommendedConcurrency),
    delay_ms: Number(row?.delay_ms ?? profile.recommendedDelayMs),
  });
  const mediaFilter: MediaFilterMode = row?.media_filter === 'films_only' ? 'films_only' : 'all';

  autopilotConfigCache = {
    id: 1,
    enabled: Boolean(row?.enabled),
    interval_seconds: clamped.interval_seconds,
    concurrency: clamped.concurrency,
    delay_ms: clamped.delay_ms,
    power_plan: clamped.power_plan,
    sitemap_refresh_enabled: row?.sitemap_refresh_enabled === undefined ? true : Boolean(row.sitemap_refresh_enabled),
    sitemap_urls: typeof row?.sitemap_urls === 'string' ? row.sitemap_urls : '',
    media_filter: mediaFilter,
    last_run_at: (row?.last_run_at as string) || null,
    next_run_at: (row?.next_run_at as string) || null,
    last_status: (row?.last_status as string) || null,
  };
  return autopilotConfigCache;
}

export function saveAutopilotConfig(patch: Partial<AutopilotConfig>): AutopilotConfig {
  const current = getAutopilotConfig();
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : current.enabled ? 1 : 0;
  const nextSitemapRefresh =
    patch.sitemap_refresh_enabled !== undefined
      ? patch.sitemap_refresh_enabled
        ? 1
        : 0
      : current.sitemap_refresh_enabled
        ? 1
        : 0;
  const nextSitemapUrls =
    patch.sitemap_urls !== undefined ? String(patch.sitemap_urls).trim() : current.sitemap_urls;
  const nextMediaFilter: MediaFilterMode =
    patch.media_filter !== undefined
      ? patch.media_filter === 'films_only'
        ? 'films_only'
        : 'all'
      : current.media_filter;
  const clamped = clampAutopilotSettings({
    power_plan: patch.power_plan ?? current.power_plan,
    interval_seconds: patch.interval_seconds ?? current.interval_seconds,
    concurrency: patch.concurrency ?? current.concurrency,
    delay_ms: patch.delay_ms ?? current.delay_ms,
  });

  db.prepare(
    `UPDATE autopilot_config
     SET enabled = ?, interval_minutes = ?, interval_seconds = ?, concurrency = ?, delay_ms = ?, power_plan = ?,
         sitemap_refresh_enabled = ?, sitemap_urls = ?, media_filter = ?,
         last_run_at = COALESCE(?, last_run_at),
         next_run_at = COALESCE(?, next_run_at),
         last_status = COALESCE(?, last_status)
     WHERE id = 1`
  ).run(
    nextEnabled,
    Math.max(1, Math.round(clamped.interval_seconds / 60)),
    clamped.interval_seconds,
    clamped.concurrency,
    clamped.delay_ms,
    clamped.power_plan,
    nextSitemapRefresh,
    nextSitemapUrls,
    nextMediaFilter,
    patch.last_run_at ?? null,
    patch.next_run_at ?? null,
    patch.last_status ?? null
  );

  // Dynamically tune SQLite cache for the selected Render plan
  configureSqlitePragmas(clamped.profile.sqliteCacheKb);
  autopilotConfigCache = null;
  return getAutopilotConfig();
}

export function addNotification(
  level: 'info' | 'warn' | 'error',
  title: string,
  message: string,
  action_hint: string | null = null
): RobotNotification {
  const now = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO robot_notifications (level, title, message, action_hint, created_at, read)
       VALUES (?, ?, ?, ?, ?, 0)`
    )
    .run(level, title, message, action_hint, now);

  // Keep notification history capped at 50 entries
  db.prepare(
    `DELETE FROM robot_notifications WHERE id NOT IN (SELECT id FROM robot_notifications ORDER BY id DESC LIMIT 50)`
  ).run();

  return {
    id: Number(info.lastInsertRowid),
    level,
    title,
    message,
    action_hint,
    created_at: now,
    read: false,
  };
}

export function getNotifications(): RobotNotification[] {
  const rows = db
    .prepare('SELECT * FROM robot_notifications ORDER BY id DESC LIMIT 30')
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: Number(r.id),
    level: (r.level as 'info' | 'warn' | 'error') || 'info',
    title: String(r.title),
    message: String(r.message),
    action_hint: (r.action_hint as string) || null,
    created_at: String(r.created_at),
    read: Boolean(r.read),
  }));
}

export function markAllNotificationsRead(): void {
  db.prepare('UPDATE robot_notifications SET read = 1').run();
}

export function clearNotifications(): void {
  db.prepare('DELETE FROM robot_notifications').run();
}

// --- Deterministic Seed Data (only when DB is empty & Supabase is not configured) ---
export function seedDemoCatalogueIfEmpty(): boolean {
  const counts = getLocalCounts();
  if (counts.films > 0 || counts.sitemap_entries > 0) return false;
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return false;
  if (process.env.SKIP_DEMO_SEED === 'true') return false;

  const demoEntries: Array<{
    media_type: MediaType;
    titre: string;
    titre_serie: string;
    saison: number;
    episode: number;
    code_episode: string;
    annee: number;
    slug: string;
    cle_tri: string;
    tmdb_id: string;
    url_source: string;
    lecteurs: Array<{
      nom_serveur: string;
      fournisseur: string;
      langue: LangueType;
      qualite: QualiteType;
      url_iframe: string;
    }>;
  }> = [
    {
      media_type: 'film',
      titre: 'Inception',
      titre_serie: 'Inception',
      saison: 0,
      episode: 0,
      code_episode: '',
      annee: 2010,
      slug: 'inception',
      cle_tri: 'inception#0000',
      tmdb_id: '27205',
      url_source: 'https://catalogue.exemple.org/films/inception-2010',
      lecteurs: [
        { nom_serveur: 'Lecteur 1 · Vidmoly', fournisseur: 'Vidmoly', langue: 'VF', qualite: '1080p', url_iframe: 'https://vidmoly.example/embed-inception-vf.html' },
        { nom_serveur: 'Lecteur 2 · Filemoon', fournisseur: 'Filemoon', langue: 'VOSTFR', qualite: '1080p', url_iframe: 'https://filemoon.example/e/inception-vostfr' },
        { nom_serveur: 'Lecteur 3 · Uqload', fournisseur: 'Uqload', langue: 'VF', qualite: '720p', url_iframe: 'https://uqload.example/embed-inception.html' },
      ],
    },
    {
      media_type: 'film',
      titre: 'Interstellar',
      titre_serie: 'Interstellar',
      saison: 0,
      episode: 0,
      code_episode: '',
      annee: 2014,
      slug: 'interstellar',
      cle_tri: 'interstellar#0000',
      tmdb_id: '157336',
      url_source: 'https://catalogue.exemple.org/films/interstellar-2014',
      lecteurs: [
        { nom_serveur: 'Lecteur 1 · Voe', fournisseur: 'Voe', langue: 'MULTI', qualite: '4K', url_iframe: 'https://voe.example/e/interstellar-4k' },
        { nom_serveur: 'Lecteur 2 · Doodstream', fournisseur: 'Doodstream', langue: 'VF', qualite: '720p', url_iframe: 'https://dood.example/e/interstellar-720' },
      ],
    },
    {
      media_type: 'serie',
      titre: 'Severance - Saison 1 Episode 1',
      titre_serie: 'Severance',
      saison: 1,
      episode: 1,
      code_episode: 'S01E01',
      annee: 2022,
      slug: 'severance-s01e01',
      cle_tri: 'severance#S01E01',
      tmdb_id: '95396',
      url_source: 'https://catalogue.exemple.org/series/severance/saison-1-episode-1',
      lecteurs: [
        { nom_serveur: 'Lecteur 1 · Sibnet', fournisseur: 'Sibnet', langue: 'VF', qualite: '1080p', url_iframe: 'https://video.sibnet.example/shell.php?videoid=1001' },
        { nom_serveur: 'Lecteur 2 · Sendvid', fournisseur: 'Sendvid', langue: 'VOSTFR', qualite: '720p', url_iframe: 'https://sendvid.example/embed/sev0101' },
      ],
    },
    {
      media_type: 'serie',
      titre: 'Severance - Saison 1 Episode 2',
      titre_serie: 'Severance',
      saison: 1,
      episode: 2,
      code_episode: 'S01E02',
      annee: 2022,
      slug: 'severance-s01e02',
      cle_tri: 'severance#S01E02',
      tmdb_id: '95396',
      url_source: 'https://catalogue.exemple.org/series/severance/saison-1-episode-2',
      lecteurs: [
        { nom_serveur: 'Lecteur 1 · Sibnet', fournisseur: 'Sibnet', langue: 'VF', qualite: '1080p', url_iframe: 'https://video.sibnet.example/shell.php?videoid=1002' },
      ],
    },
    {
      media_type: 'anime',
      titre: 'Frieren - Saison 1 Episode 1',
      titre_serie: 'Frieren',
      saison: 1,
      episode: 1,
      code_episode: 'S01E01',
      annee: 2023,
      slug: 'frieren-s01e01',
      cle_tri: 'frieren#S01E01',
      tmdb_id: '209867',
      url_source: 'https://catalogue.exemple.org/animes/frieren/saison-1-episode-1',
      lecteurs: [
        { nom_serveur: 'Lecteur 1 · Vidmoly', fournisseur: 'Vidmoly', langue: 'VOSTFR', qualite: '1080p', url_iframe: 'https://vidmoly.example/embed-frieren-01.html' },
        { nom_serveur: 'Lecteur 2 · Luluvdo', fournisseur: 'Luluvdo', langue: 'VF', qualite: '1080p', url_iframe: 'https://luluvdo.example/e/frieren-01-vf' },
        { nom_serveur: 'Lecteur 3 · Mixdrop', fournisseur: 'Mixdrop', langue: 'VOSTFR', qualite: '480p', url_iframe: 'https://mixdrop.example/e/frieren-01' },
      ],
    },
  ];

  for (const item of demoEntries) {
    upsertFilmAndLecteurs({
      ...item,
      lastmod: '2026-12-01T12:00:00Z',
    });
  }

  insertSitemapEntriesBatch([
    ...demoEntries.map((d) => ({ url: d.url_source, lastmod: '2026-12-01T12:00:00Z' })),
    { url: 'https://catalogue.exemple.org/animes/frieren/saison-1-episode-2', lastmod: '2026-12-05T10:00:00Z' },
  ]);

  setSitemapMeta('last_discovery_url', 'https://catalogue.exemple.org/sitemap_index.xml');
  setSitemapMeta('last_discovery_at', new Date().toISOString());
  invalidateStatsCache();
  return true;
}
