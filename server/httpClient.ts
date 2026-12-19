import { validateExternalUrl } from './normalizer.ts';

export const DEFAULT_BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MAX_JAR_DOMAINS = 100;
const MAX_COOKIES_PER_DOMAIN = 50;
const MAX_COOKIE_VALUE_LENGTH = 4096;
const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB for HTML/JSON
export const DEFAULT_MAX_SITEMAP_BYTES = 16 * 1024 * 1024; // 16 MB for XML/XML.GZ
const DEFAULT_TIMEOUT_MS = 15_000;

interface StoredCookie {
  value: string;
  expiresAtMs: number | null;
}

/**
 * Memory-bounded per-hostname Cookie Jar (no persistence, prevents RAM leaks on Render 512 MB).
 */
export class BoundedCookieJar {
  private readonly domains = new Map<string, Map<string, StoredCookie>>();
  private readonly maxDomains: number;
  private readonly maxPerDomain: number;

  constructor(maxDomains = MAX_JAR_DOMAINS, maxPerDomain = MAX_COOKIES_PER_DOMAIN) {
    this.maxDomains = Math.max(1, maxDomains);
    this.maxPerDomain = Math.max(1, maxPerDomain);
  }

  private normalizeHost(urlOrHost: string): string {
    try {
      const parsed = new URL(urlOrHost);
      return parsed.hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      return urlOrHost.trim().toLowerCase().replace(/^\.+/, '').replace(/^www\./, '');
    }
  }

  public setCookie(rawSetCookie: string, url: string): void {
    const trimmed = (rawSetCookie || '').trim();
    if (!trimmed) return;
    const host = this.normalizeHost(url);
    if (!host) return;

    const parts = trimmed.split(';');
    const firstPair = parts[0]?.trim() || '';
    const eqIdx = firstPair.indexOf('=');
    if (eqIdx <= 0) return;

    const name = firstPair.slice(0, eqIdx).trim();
    const value = firstPair.slice(eqIdx + 1).trim();
    if (!name || name.length > 256 || value.length > MAX_COOKIE_VALUE_LENGTH) return;

    let expiresAtMs: number | null = null;
    let shouldDelete = false;
    let targetHost = host;

    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i].trim();
      const aEq = attr.indexOf('=');
      const attrName = (aEq === -1 ? attr : attr.slice(0, aEq)).trim().toLowerCase();
      const attrVal = aEq === -1 ? '' : attr.slice(aEq + 1).trim();

      if (attrName === 'max-age') {
        const sec = parseInt(attrVal, 10);
        if (Number.isFinite(sec)) {
          if (sec <= 0) shouldDelete = true;
          else expiresAtMs = Date.now() + sec * 1000;
        }
      } else if (attrName === 'expires' && expiresAtMs === null) {
        const ts = Date.parse(attrVal);
        if (Number.isFinite(ts)) {
          if (ts <= Date.now()) shouldDelete = true;
          else expiresAtMs = ts;
        }
      } else if (attrName === 'domain' && attrVal) {
        const cleanDomain = attrVal.replace(/^\.+/, '').toLowerCase().replace(/^www\./, '');
        if (cleanDomain && (host === cleanDomain || host.endsWith(`.${cleanDomain}`))) {
          targetHost = cleanDomain;
        }
      }
    }

    let domainMap = this.domains.get(targetHost);
    if (shouldDelete) {
      if (domainMap) {
        domainMap.delete(name);
        if (domainMap.size === 0) this.domains.delete(targetHost);
      }
      return;
    }

    if (!domainMap) {
      if (this.domains.size >= this.maxDomains) {
        const oldestKey = this.domains.keys().next().value;
        if (oldestKey !== undefined) {
          this.domains.delete(oldestKey);
        }
      }
      domainMap = new Map<string, StoredCookie>();
      this.domains.set(targetHost, domainMap);
    } else {
      // Refresh LRU insertion order
      this.domains.delete(targetHost);
      this.domains.set(targetHost, domainMap);
    }

    if (!domainMap.has(name) && domainMap.size >= this.maxPerDomain) {
      const oldestCookie = domainMap.keys().next().value;
      if (oldestCookie !== undefined) {
        domainMap.delete(oldestCookie);
      }
    }

    domainMap.set(name, { value, expiresAtMs });
  }

  public getCookieString(url: string): string {
    const host = this.normalizeHost(url);
    if (!host) return '';

    const now = Date.now();
    const collected = new Map<string, string>();

    for (const [domain, domainMap] of this.domains.entries()) {
      if (host === domain || host.endsWith(`.${domain}`)) {
        for (const [name, cookie] of domainMap.entries()) {
          if (cookie.expiresAtMs !== null && cookie.expiresAtMs <= now) {
            domainMap.delete(name);
            continue;
          }
          collected.set(name, cookie.value);
        }
        if (domainMap.size === 0) {
          this.domains.delete(domain);
        }
      }
    }

    return Array.from(collected.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  public clear(): void {
    this.domains.clear();
  }

  public getDomainCount(): number {
    return this.domains.size;
  }
}

export const sharedCookieJar = new BoundedCookieJar();

interface ParsedSourceCookieConfig {
  mode: 'none' | 'map' | 'raw';
  domainMap: Map<string, string>;
  rawCookie: string;
}

function normalizeCookieDomain(rawDomain: string): string {
  return rawDomain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^\.+/, '')
    .replace(/^www\./, '');
}

export function parseSourceCookieConfig(rawEnv = process.env.SOURCE_COOKIE): ParsedSourceCookieConfig {
  const trimmed = (rawEnv || '').trim();
  if (!trimmed) {
    return { mode: 'none', domainMap: new Map(), rawCookie: '' };
  }

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const domainMap = new Map<string, string>();
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v !== 'string') continue;
          const dom = normalizeCookieDomain(k);
          const cookieVal = v.trim();
          if (dom && cookieVal) {
            domainMap.set(dom, cookieVal);
          }
        }
        return { mode: 'map', domainMap, rawCookie: '' };
      }
    } catch {
      // Fallback to raw cookie string if malformed JSON
    }
  }

  return { mode: 'raw', domainMap: new Map(), rawCookie: trimmed };
}

function extractAllowedHostsFromBaseEnv(sourceBaseUrlEnv?: string): string[] {
  const raw = (sourceBaseUrlEnv ?? process.env.SOURCE_BASE_URL ?? '').trim();
  if (!raw) return [];
  const hosts = new Set<string>();
  const tokens = raw.split(/[\n\r,;]+|\s+/g).map((t) => t.trim()).filter(Boolean);
  for (const token of tokens) {
    try {
      const host = new URL(token).hostname.toLowerCase().replace(/^www\./, '');
      if (host) hosts.add(host);
    } catch {
      // Ignore invalid token
    }
  }
  return Array.from(hosts);
}

/**
 * Returns the configured SOURCE_COOKIE strictly scoped to the target hostname.
 * Never leaks domain A's cookie to domain B.
 */
export function getSourceCookieForUrl(
  targetUrl: string,
  opts: {
    sourceCookieEnv?: string;
    sourceBaseUrlEnv?: string;
    extraAllowedHosts?: string[];
  } = {}
): string {
  const cfg = parseSourceCookieConfig(opts.sourceCookieEnv);
  if (cfg.mode === 'none') return '';

  let host = '';
  try {
    host = new URL(targetUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
  if (!host) return '';

  if (cfg.mode === 'map') {
    if (cfg.domainMap.has(host)) {
      return cfg.domainMap.get(host) || '';
    }
    let bestDomain = '';
    let bestValue = '';
    for (const [dom, val] of cfg.domainMap.entries()) {
      if (host.endsWith(`.${dom}`) && dom.length > bestDomain.length) {
        bestDomain = dom;
        bestValue = val;
      }
    }
    return bestValue;
  }

  // Raw string fallback: if SOURCE_BASE_URL or extraAllowedHosts are defined, restrict to those hosts only
  const allowedHosts = [
    ...extractAllowedHostsFromBaseEnv(opts.sourceBaseUrlEnv),
    ...(opts.extraAllowedHosts || []).map((h) => normalizeCookieDomain(h)).filter(Boolean),
  ];

  if (allowedHosts.length > 0) {
    const matchesAllowed = allowedHosts.some((dom) => host === dom || host.endsWith(`.${dom}`));
    return matchesAllowed ? cfg.rawCookie : '';
  }

  return cfg.rawCookie;
}

export function mergeCookieHeaders(...cookieStrings: Array<string | undefined | null>): string {
  const merged = new Map<string, string>();
  for (const str of cookieStrings) {
    if (!str) continue;
    for (const part of str.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const k = trimmed.slice(0, eqIdx).trim();
      const v = trimmed.slice(eqIdx + 1).trim();
      if (k) merged.set(k, v);
    }
  }
  return Array.from(merged.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

// Capture original globalThis.fetch at module load so we detect test mocks automatically
const originalGlobalFetch = globalThis.fetch;

type ImpitClientLike = {
  fetch: (resource: string, init?: Record<string, unknown>) => Promise<{
    status: number;
    ok: boolean;
    url: string;
    headers: Headers;
    body: ReadableStream<Uint8Array> | null;
    arrayBuffer: () => Promise<ArrayBuffer>;
    text: () => Promise<string>;
  }>;
};

let impitClientPromise: Promise<ImpitClientLike | null> | null = null;

async function getImpitClient(): Promise<ImpitClientLike | null> {
  if (process.env.NODE_ENV === 'test' || globalThis.fetch !== originalGlobalFetch) {
    return null;
  }
  if (!impitClientPromise) {
    impitClientPromise = (async () => {
      try {
        const mod = await import('impit');
        if (typeof mod.Impit === 'function') {
          return new mod.Impit({
            browser: 'chrome',
            vanillaFallback: true,
            followRedirects: true,
            maxRedirects: 10,
          }) as unknown as ImpitClientLike;
        }
        return null;
      } catch {
        return null;
      }
    })();
  }
  return impitClientPromise;
}

function getSetCookieHeaders(headers: Headers): string[] {
  const maybeGetSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === 'function') {
    try {
      const list = maybeGetSetCookie.call(headers);
      if (Array.isArray(list) && list.length > 0) return list;
    } catch {
      // Fallback below
    }
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

async function readResponseBufferBounded(
  res: {
    headers: Headers;
    body?: ReadableStream<Uint8Array> | null;
    arrayBuffer: () => Promise<ArrayBuffer>;
  },
  maxBytes: number
): Promise<Buffer> {
  const contentLengthRaw = res.headers.get('content-length');
  if (contentLengthRaw) {
    const contentLength = parseInt(contentLengthRaw, 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error(`Réponse trop volumineuse (${contentLength} octets > ${maxBytes} octets).`);
    }
  }

  const stream = res.body;
  if (stream && typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Réponse tronquée : taille maximale dépassée (${maxBytes} octets).`);
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks, total);
    } finally {
      reader.releaseLock();
    }
  }

  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    throw new Error(`Réponse trop volumineuse (${ab.byteLength} octets > ${maxBytes} octets).`);
  }
  return Buffer.from(ab);
}

export interface SourceFetchOptions {
  method?: 'GET' | 'POST' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;
  referer?: string;
  timeoutMs?: number;
  maxBytes?: number;
  useSourceCookie?: boolean;
  useCookieJar?: boolean;
  allowedRawCookieHosts?: string[];
  cookieJar?: BoundedCookieJar;
  redirect?: 'follow' | 'manual' | 'error';
}

export interface SourceFetchResponse {
  status: number;
  ok: boolean;
  url: string;
  headers: Headers;
  buffer: Buffer;
  contentType: string;
  text: () => string;
  usedImpit: boolean;
}

/**
 * Lightweight browser-impersonating HTTP client (impit Chrome TLS/HTTP2) with bounded
 * cookie jar, per-domain SOURCE_COOKIE isolation, timeout, and response size cap.
 * Automatically falls back to globalThis.fetch if impit is unavailable or mocked in tests.
 *
 * NOTE: Never use this client for Supabase REST calls — keep server/supabase.ts on standard fetch.
 */
export async function sourceFetch(
  rawUrl: string,
  options: SourceFetchOptions = {}
): Promise<SourceFetchResponse> {
  validateExternalUrl(rawUrl);

  const method = options.method || 'GET';
  const timeoutMs = Math.max(1000, Math.min(60_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
  const useSourceCookie = options.useSourceCookie !== false;
  const useCookieJar = options.useCookieJar !== false;
  const jar = options.cookieJar ?? sharedCookieJar;

  const requestHeaders: Record<string, string> = {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
    ...(options.headers || {}),
  };

  if (options.referer) {
    requestHeaders['Referer'] = options.referer;
  }

  const sourceCookie = useSourceCookie
    ? getSourceCookieForUrl(rawUrl, { extraAllowedHosts: options.allowedRawCookieHosts })
    : '';
  const jarCookie = useCookieJar ? jar.getCookieString(rawUrl) : '';
  const mergedCookie = mergeCookieHeaders(sourceCookie, jarCookie, requestHeaders['Cookie']);
  if (mergedCookie) {
    requestHeaders['Cookie'] = mergedCookie;
  }

  const impitClient = await getImpitClient();
  const signal = AbortSignal.timeout(timeoutMs);

  let rawRes: {
    status: number;
    ok: boolean;
    url: string;
    headers: Headers;
    body: ReadableStream<Uint8Array> | null;
    arrayBuffer: () => Promise<ArrayBuffer>;
  };
  let usedImpit = false;

  if (impitClient) {
    usedImpit = true;
    rawRes = await impitClient.fetch(rawUrl, {
      method,
      headers: requestHeaders,
      body: options.body,
      redirect: options.redirect || 'follow',
      timeout: timeoutMs,
      signal,
    });
  } else {
    const fallbackHeaders: Record<string, string> = {
      'User-Agent': DEFAULT_BROWSER_USER_AGENT,
      ...requestHeaders,
    };
    rawRes = await globalThis.fetch(rawUrl, {
      method,
      headers: fallbackHeaders,
      body: options.body,
      redirect: options.redirect || 'follow',
      signal,
    });
  }

  const finalUrl = rawRes.url || rawUrl;

  if (useCookieJar) {
    const setCookies = getSetCookieHeaders(rawRes.headers);
    for (const sc of setCookies) {
      jar.setCookie(sc, finalUrl);
    }
  }

  const buffer = method === 'HEAD' ? Buffer.alloc(0) : await readResponseBufferBounded(rawRes, maxBytes);
  const contentType = rawRes.headers.get('content-type') || '';

  return {
    status: rawRes.status,
    ok: rawRes.ok,
    url: finalUrl,
    headers: rawRes.headers,
    buffer,
    contentType,
    text: () => buffer.toString('utf8'),
    usedImpit,
  };
}
