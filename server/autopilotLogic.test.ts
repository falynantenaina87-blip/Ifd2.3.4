import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FOUR_HOURS_SECONDS,
  getAutoUpdate4hPatch,
  isDirectSitemapXmlUrl,
  parseSitemapSourceList,
  shouldRefreshSitemapsOnCycle,
  shouldSkipHydrationByCounts,
} from './autopilotLogic.ts';
import { db, getUrlsForExtraction, initSchema, insertSitemapEntriesBatchDetailed, queryCatalogue } from './db.ts';

test('parseSitemapSourceList parses multiple sites and direct XML sitemaps and deduplicates', () => {
  const parsed = parseSitemapSourceList([
    'https://site-a.example/\nhttps://site-b.example/sitemap_index.xml, https://site-a.example',
    'https://site-c.example/anime-sitemap.xml.gz',
  ]);

  assert.deepEqual(parsed, [
    'https://site-a.example',
    'https://site-b.example/sitemap_index.xml',
    'https://site-c.example/anime-sitemap.xml.gz',
  ]);
});

test('parseSitemapSourceList filters or rejects invalid and SSRF URLs', () => {
  const nonStrict = parseSitemapSourceList([
    'http://127.0.0.1:3000/sitemap.xml https://valid.example/anime/',
    'not-a-url',
  ]);
  assert.deepEqual(nonStrict, ['https://valid.example/anime']);

  assert.throws(() => {
    parseSitemapSourceList(['http://localhost:8080/sitemap.xml'], { strict: true });
  });
});

test('isDirectSitemapXmlUrl recognizes XML and XML.GZ sitemap endpoints', () => {
  assert.equal(isDirectSitemapXmlUrl('https://site.example/sitemap_index.xml'), true);
  assert.equal(isDirectSitemapXmlUrl('https://site.example/post-sitemap.xml.gz'), true);
  assert.equal(isDirectSitemapXmlUrl('https://site.example'), false);
  assert.equal(isDirectSitemapXmlUrl('https://site.example/animes'), false);
});

test('shouldRefreshSitemapsOnCycle always visits sitemaps on 4h cycles even when queue has pending items', () => {
  const now = Date.parse('2026-12-12T12:00:00.000Z');
  const fourHoursAgo = new Date(now - FOUR_HOURS_SECONDS * 1000).toISOString();
  const almostFourHoursAgo = new Date(now - (FOUR_HOURS_SECONDS - 30) * 1000).toISOString();
  const tenMinutesAgo = new Date(now - 10 * 60_000).toISOString();

  // Exact 4h elapsed -> must refresh even if pendingCount > 0
  assert.equal(
    shouldRefreshSitemapsOnCycle({
      hasSources: true,
      sitemapEntriesCount: 50_000,
      incompleteSitemap: false,
      pendingCount: 273,
      lastDiscoveryAtIso: fourHoursAgo,
      nowMs: now,
      intervalSeconds: FOUR_HOURS_SECONDS,
      sitemapRefreshEnabled: true,
    }),
    true
  );

  // Timer fired 30s early before 4h -> still refreshes due to 60s drift tolerance
  assert.equal(
    shouldRefreshSitemapsOnCycle({
      hasSources: true,
      sitemapEntriesCount: 50_000,
      incompleteSitemap: false,
      pendingCount: 10,
      lastDiscoveryAtIso: almostFourHoursAgo,
      nowMs: now,
      intervalSeconds: FOUR_HOURS_SECONDS,
      sitemapRefreshEnabled: true,
    }),
    true
  );

  // Only 10 minutes elapsed on a 4h schedule -> skip re-crawling sitemaps
  assert.equal(
    shouldRefreshSitemapsOnCycle({
      hasSources: true,
      sitemapEntriesCount: 50_000,
      incompleteSitemap: false,
      pendingCount: 10,
      lastDiscoveryAtIso: tenMinutesAgo,
      nowMs: now,
      intervalSeconds: FOUR_HOURS_SECONDS,
      sitemapRefreshEnabled: true,
    }),
    false
  );

  // Explicit forceSitemapRefresh -> always true when sources exist
  assert.equal(
    shouldRefreshSitemapsOnCycle({
      hasSources: true,
      sitemapEntriesCount: 50_000,
      incompleteSitemap: false,
      pendingCount: 10,
      lastDiscoveryAtIso: tenMinutesAgo,
      nowMs: now,
      intervalSeconds: FOUR_HOURS_SECONDS,
      sitemapRefreshEnabled: true,
      forceSitemapRefresh: true,
    }),
    true
  );

  // Legacy mode (sitemapRefreshEnabled: false) waits 24h & empty queue
  assert.equal(
    shouldRefreshSitemapsOnCycle({
      hasSources: true,
      sitemapEntriesCount: 50_000,
      incompleteSitemap: false,
      pendingCount: 0,
      lastDiscoveryAtIso: fourHoursAgo,
      nowMs: now,
      intervalSeconds: FOUR_HOURS_SECONDS,
      sitemapRefreshEnabled: false,
    }),
    false
  );
});

test('getAutoUpdate4hPatch returns enabled 4-hour sitemap refresh preset', () => {
  const patch = getAutoUpdate4hPatch('https://site-a.example');
  assert.equal(patch.enabled, true);
  assert.equal(patch.interval_seconds, 14400);
  assert.equal(patch.sitemap_refresh_enabled, true);
  assert.equal(patch.sitemap_urls, 'https://site-a.example');
});

test('shouldSkipHydrationByCounts skips redundant Supabase download when local DB matches', () => {
  assert.equal(
    shouldSkipHydrationByCounts(
      { films: 106288, lecteurs: 376306, sitemap_entries: 106548 },
      { films: 106288, lecteurs: 376306, sitemap_entries: 106548 }
    ),
    true
  );

  assert.equal(
    shouldSkipHydrationByCounts(
      { films: 0, lecteurs: 0, sitemap_entries: 0 },
      { films: 106288, lecteurs: 376306, sitemap_entries: 106548 }
    ),
    false
  );

  assert.equal(
    shouldSkipHydrationByCounts(
      { films: 106288, lecteurs: 0, sitemap_entries: 106548 },
      { films: 106288, lecteurs: 376306, sitemap_entries: 106548 }
    ),
    false
  );
});

test('insertSitemapEntriesBatchDetailed returns only brand-new URLs in newEntries', () => {
  initSchema();
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const uniqueA = `https://delta-test-${stamp}.example/anime/ep-1`;
  const uniqueB = `https://delta-test-${stamp}.example/anime/ep-2`;
  const uniqueC = `https://delta-test-${stamp}.example/anime/ep-3`;

  try {
    const first = insertSitemapEntriesBatchDetailed([
      { url: uniqueA, lastmod: null },
      { url: uniqueB, lastmod: null },
    ]);
    assert.equal(first.processed, 2);
    assert.equal(first.newlyInserted, 2);
    assert.deepEqual(first.newEntries.map((e) => e.url), [uniqueA, uniqueB]);

    const second = insertSitemapEntriesBatchDetailed([
      { url: uniqueA, lastmod: '2026-12-12' },
      { url: uniqueB, lastmod: null },
      { url: uniqueC, lastmod: null },
    ]);
    assert.equal(second.processed, 3);
    assert.equal(second.newlyInserted, 1);
    assert.deepEqual(second.newEntries.map((e) => e.url), [uniqueC]);
  } finally {
    db.prepare('DELETE FROM sitemap_entries WHERE url IN (?, ?, ?)').run(uniqueA, uniqueB, uniqueC);
  }
});

test('getUrlsForExtraction prioritizes newest lastmod episodes ahead of older pending and error URLs', () => {
  initSchema();
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const oldPending = `https://prio-${stamp}.example/anime/old-show/episode-01/`;
  const oldError = `https://prio-${stamp}.example/anime/err-show/episode-02/`;
  const brandNewEp = `https://prio-${stamp}.example/anime/chitose-is-in-the-ramune-bottle/chitose-is-in-the-ramune-bottle-23-vostfr/`;

  try {
    db.prepare(
      `INSERT INTO sitemap_entries (url, lastmod, discovered_at, last_scanned_at, scan_status)
       VALUES (?, ?, ?, NULL, 'pending')`
    ).run(oldPending, '2026-11-01T10:00:00Z', '2026-11-01T10:00:00Z');

    db.prepare(
      `INSERT INTO sitemap_entries (url, lastmod, discovered_at, last_scanned_at, scan_status)
       VALUES (?, ?, ?, ?, 'error')`
    ).run(oldError, '2026-12-10T10:00:00Z', '2026-12-10T10:00:00Z', '2026-12-11T10:00:00Z');

    db.prepare(
      `INSERT INTO sitemap_entries (url, lastmod, discovered_at, last_scanned_at, scan_status)
       VALUES (?, ?, ?, NULL, 'pending')`
    ).run(brandNewEp, '2026-12-15T17:05:13+00:00', '2026-12-15T17:10:00Z');

    const queue = getUrlsForExtraction(false, 50, {
      retryErrorsBeforeIso: '2026-12-15T18:00:00Z',
    }).map((r) => r.url);

    const idxNew = queue.indexOf(brandNewEp);
    const idxOldPending = queue.indexOf(oldPending);
    const idxOldError = queue.indexOf(oldError);

    assert.notEqual(idxNew, -1);
    assert.notEqual(idxOldPending, -1);
    assert.notEqual(idxOldError, -1);
    assert.ok(idxNew < idxOldPending, 'Brand-new episode must come before older pending URLs');
    assert.ok(idxOldPending < idxOldError, 'Unscanned URLs must come before old errors');
  } finally {
    db.prepare('DELETE FROM sitemap_entries WHERE url IN (?, ?, ?)').run(oldPending, oldError, brandNewEp);
  }
});

test('insertSitemapEntriesBatchDetailed requeues empty/error entry when sitemap lastmod increases', () => {
  initSchema();
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const epUrl = `https://lastmod-${stamp}.example/anime/chitose/chitose-23-vostfr/`;

  try {
    db.prepare(
      `INSERT INTO sitemap_entries (url, lastmod, discovered_at, last_scanned_at, scan_status)
       VALUES (?, ?, ?, ?, 'empty')`
    ).run(epUrl, '2026-12-15T16:00:00Z', '2026-12-15T16:00:00Z', '2026-12-15T16:05:00Z');

    insertSitemapEntriesBatchDetailed([{ url: epUrl, lastmod: '2026-12-15T17:05:13Z' }]);

    const row = db
      .prepare('SELECT lastmod, last_scanned_at, scan_status FROM sitemap_entries WHERE url = ?')
      .get(epUrl) as { lastmod: string; last_scanned_at: string | null; scan_status: string };

    assert.equal(row.lastmod, '2026-12-15T17:05:13Z');
    assert.equal(row.last_scanned_at, null);
    assert.equal(row.scan_status, 'pending');
  } finally {
    db.prepare('DELETE FROM sitemap_entries WHERE url = ?').run(epUrl);
  }
});

test('queryCatalogue matches both straight and curly apostrophes consistently', () => {
  initSchema();
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const url = `https://apostrophe-${stamp}.example/anime/returner-2/ep-11/`;
  let insertedId: number | null = null;

  try {
    const info = db
      .prepare(
        `INSERT INTO films (media_type, titre, titre_serie, saison, episode, code_episode, slug, cle_tri, url_source)
         VALUES ('anime', ?, ?, 1, 11, 'S01E11', ?, ?, ?)`
      )
      .run(
        'A Returner’s Magic Test - 11 VOSTFR',
        'A Returner’s Magic Test',
        `a-returners-magic-test-${stamp}`,
        `a-returners-magic-test-${stamp}#S01E11`,
        url
      );
    insertedId = Number(info.lastInsertRowid);

    const byStraight = queryCatalogue({ mode: 'fiches', search: "Returner's Magic Test" });
    assert.equal(byStraight.total >= 1, true);
    assert.equal((byStraight.items as Array<{ url_source: string }>).some((f) => f.url_source === url), true);

    const byCurly = queryCatalogue({ mode: 'fiches', search: 'Returner’s Magic Test' });
    assert.equal((byCurly.items as Array<{ url_source: string }>).some((f) => f.url_source === url), true);
  } finally {
    if (insertedId !== null) {
      db.prepare('DELETE FROM films WHERE id = ?').run(insertedId);
    }
  }
});



