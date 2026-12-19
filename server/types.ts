export type MediaType = 'film' | 'serie' | 'anime';
export type LangueType = 'VF' | 'VOSTFR' | 'VO' | 'MULTI' | 'Inconnue';
export type QualiteType = '4K' | '1080p' | '720p' | '480p' | '360p' | 'HD' | 'SD' | 'Inconnue';
export type StatutType = 'actif';

export interface FilmRecord {
  id: number;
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
  date_ajout: string;
}

export interface LecteurRecord {
  id: number;
  film_id: number;
  nom_serveur: string;
  fournisseur: string;
  langue: LangueType;
  qualite: QualiteType;
  url_iframe: string;
  statut: StatutType;
  date_verification: string;
}

export interface FilmWithLecteurs extends FilmRecord {
  lecteurs: LecteurRecord[];
}

export interface FlatLecteurRow extends LecteurRecord {
  film_titre: string;
  film_titre_serie: string;
  media_type: MediaType;
  code_episode: string;
  url_source: string;
  annee: number | null;
}

export interface SitemapEntry {
  url: string;
  lastmod: string | null;
  discovered_at: string;
}

export type RenderPlanTier = 'auto' | 'free' | 'starter' | 'standard' | 'pro';
export type MediaFilterMode = 'all' | 'films_only';

export interface PowerProfileInfo {
  plan: RenderPlanTier;
  effectivePlan: Exclude<RenderPlanTier, 'auto'>;
  label: string;
  systemRamMb: number;
  ramLimitMb: number;
  maxConcurrency: number;
  recommendedConcurrency: number;
  recommendedDelayMs: number;
  memoryGcThresholdMb: number;
  memoryCircuitBreakerMb: number;
  supabaseBatchSize: number;
  sqliteCacheKb: number;
}

export interface AutopilotConfig {
  id: number;
  enabled: boolean;
  interval_seconds: number;
  concurrency: number;
  delay_ms: number;
  power_plan: RenderPlanTier;
  sitemap_refresh_enabled: boolean;
  sitemap_urls: string;
  media_filter: MediaFilterMode;
  last_run_at: string | null;
  next_run_at: string | null;
  last_status: string | null;
}

export interface RobotNotification {
  id: number;
  level: 'info' | 'warn' | 'error';
  title: string;
  message: string;
  action_hint: string | null;
  created_at: string;
  read: boolean;
}

export interface LogEntry {
  id: number;
  ts: string;
  level: 'info' | 'warn' | 'error' | 'success';
  robot: string;
  message: string;
}

export type ActiveRobotName = 'idle' | 'sitemap' | 'extractor' | 'zero_lecteurs' | 'health' | 'quality' | 'autopilot' | 'sync';

export interface RobotRuntimeStatus {
  running: boolean;
  paused: boolean;
  activeRobot: ActiveRobotName;
  hydrating: boolean;
  hydrationMessage: string | null;
  hydrationProgress: {
    films: number;
    lecteurs: number;
    sitemap: number;
    abortedByMemoryLimit: boolean;
  };
  progress: {
    processed: number;
    total: number;
    speedPerMin: number;
    etaSeconds: number | null;
    activeWorkers: number;
    currentItem: string | null;
  };
  memoryRssMb: number;
  isRenderEnv: boolean;
  maxConcurrency: number;
  configuredConcurrency: number;
  powerProfile: PowerProfileInfo;
  logs: LogEntry[];
}

export interface StatsSummary {
  totalFilms: number;
  filmsCount: number;
  seriesCount: number;
  animesCount: number;
  zeroLecteursCount: number;
  animesZeroLecteursCount: number;
  emptySitemapAnimesCount: number;
  totalLecteurs: number;
  hdCount: number;
  providersCount: number;
  sitemapCount: number;
  pendingUrlsCount: number;
  cachedAt: string;
}

export interface ZeroLecteursSampleItem {
  id: number | null;
  media_type: MediaType;
  titre: string;
  titre_serie: string;
  code_episode: string;
  url_source: string;
  source: 'films' | 'sitemap' | 'supabase';
}

export interface ZeroLecteursSummary {
  mediaType: 'anime' | 'all';
  zeroLecteursFilmsCount: number;
  zeroLecteursSeriesCount: number;
  emptySitemapCount: number;
  withLecteursIgnoredCount: number;
  remoteZeroLecteursCount: number | null;
  totalCandidates: number;
  samples: ZeroLecteursSampleItem[];
  checkedAt: string;
}

export interface SupabaseStatusSummary {
  configured: boolean;
  urlHost: string | null;
  connected: boolean;
  lastCheckedAt: string | null;
  error: string | null;
  remoteCounts: {
    films: number | null;
    lecteurs: number | null;
    sitemap_entries: number | null;
  };
  localCounts: {
    films: number;
    lecteurs: number;
    sitemap_entries: number;
  };
  hydrating: boolean;
  hydrationMessage: string | null;
}

export interface ExtractedPlayerCandidate {
  nom_serveur: string;
  fournisseur: string;
  langue: LangueType;
  qualite: QualiteType;
  url_iframe: string;
}

export interface HostSelectOption {
  paramName: string;
  value: string;
  label: string;
}

export interface ExtractedMediaResult {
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
  lecteurs: ExtractedPlayerCandidate[];
  resolveEndpoints: string[];
  hostOptions?: HostSelectOption[];
  totalHostOptionsCount?: number;
  discoveredEpisodeUrls?: string[];
  madaraMangaId?: string | null;
  dooPlayTargets?: Array<{ post: string; nume: string; type: string; label: string }>;
  dleNewsId?: string | null;
  dleGlobalLang?: LangueType;
  dleGlobalQuality?: QualiteType;
  dleIsMovieMarker?: boolean;
  dleIsSeriesMarker?: boolean;
  dleMetaType?: string | null;
  dleMetaTagz?: string | null;
}
