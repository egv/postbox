import { createHash, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

export interface P3SurfaceFixture {
  readonly surfaceId: string;
  readonly routePath: string;
  readonly html: string;
  readonly contentDigest: string;
}

export interface P3SyntheticSiteFixture {
  readonly siteId: string;
  readonly surfaces: readonly P3SurfaceFixture[];
  readonly bundleDigest: string;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SITE_ID = 'p3-synthetic-local-site';
const BUNDLE_FILE_NAME = 'p3-synthetic-site.json';

const LANDING_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Synthetic Local Site - Landing</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; font-family: system-ui, sans-serif; color: #0f172a; background: #f8fafc; }
      .page { max-width: 960px; margin: 0 auto; padding: 24px 16px; }
      .nav { display: flex; gap: 16px; padding-bottom: 16px; border-bottom: 1px solid #cbd5e1; }
      .hero { margin-top: 24px; padding: 24px; border: 1px solid #cbd5e1; border-radius: 8px; background: #ffffff; }
      .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; margin-top: 20px; }
      .tile { padding: 16px; border: 1px solid #e2e8f0; border-radius: 6px; background: #ffffff; }
    </style>
  </head>
  <body>
    <main class="page">
      <nav class="nav" aria-label="Synthetic navigation">
        <a href="/">Landing</a>
        <a href="/list">List</a>
        <a href="/detail">Detail</a>
      </nav>
      <section class="hero">
        <h1>Synthetic Landing Surface</h1>
        <p>Self-contained local document for repeatable cold-load measurement.</p>
      </section>
      <section class="grid">
        <article class="tile">Summary card alpha</article>
        <article class="tile">Summary card beta</article>
        <article class="tile">Summary card gamma</article>
      </section>
    </main>
  </body>
</html>
`;

const LIST_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Synthetic Local Site - List</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; font-family: system-ui, sans-serif; color: #0f172a; background: #f8fafc; }
      .page { max-width: 960px; margin: 0 auto; padding: 24px 16px; }
      .nav { display: flex; gap: 16px; padding-bottom: 16px; border-bottom: 1px solid #cbd5e1; }
      .rows { list-style: none; margin: 24px 0 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
      .row { display: flex; justify-content: space-between; padding: 12px 16px; border: 1px solid #cbd5e1; border-radius: 6px; background: #ffffff; }
    </style>
  </head>
  <body>
    <main class="page">
      <nav class="nav" aria-label="Synthetic navigation">
        <a href="/">Landing</a>
        <a href="/list">List</a>
        <a href="/detail">Detail</a>
      </nav>
      <h1>Synthetic List Surface</h1>
      <ul class="rows">
        <li class="row"><span>Record 01</span><span>Ready</span></li>
        <li class="row"><span>Record 02</span><span>Ready</span></li>
        <li class="row"><span>Record 03</span><span>Pending</span></li>
        <li class="row"><span>Record 04</span><span>Ready</span></li>
        <li class="row"><span>Record 05</span><span>Archived</span></li>
        <li class="row"><span>Record 06</span><span>Ready</span></li>
      </ul>
    </main>
  </body>
</html>
`;

const DETAIL_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Synthetic Local Site - Detail</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; font-family: system-ui, sans-serif; color: #0f172a; background: #f8fafc; }
      .page { max-width: 960px; margin: 0 auto; padding: 24px 16px; }
      .nav { display: flex; gap: 16px; padding-bottom: 16px; border-bottom: 1px solid #cbd5e1; }
      .panel { margin-top: 24px; padding: 20px; border: 1px solid #cbd5e1; border-radius: 8px; background: #ffffff; }
      .meta { display: grid; grid-template-columns: 140px 1fr; gap: 8px 16px; margin-top: 12px; }
    </style>
  </head>
  <body>
    <main class="page">
      <nav class="nav" aria-label="Synthetic navigation">
        <a href="/">Landing</a>
        <a href="/list">List</a>
        <a href="/detail">Detail</a>
      </nav>
      <article class="panel">
        <h1>Synthetic Detail Surface</h1>
        <dl class="meta">
          <dt>Identifier</dt>
          <dd>SYN-001</dd>
          <dt>Category</dt>
          <dd>Local Verification Fixture</dd>
          <dt>Status</dt>
          <dd>Active</dd>
        </dl>
        <p>Deterministic body content served strictly over isolated loopback.</p>
      </article>
    </main>
  </body>
</html>
`;

function sha256Utf8Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHARS.test(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value);
}

function digestsEqual(a: string, b: string): boolean {
  if (!isSha256Hex(a) || !isSha256Hex(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (isPlainRecord(item)) {
      return Object.fromEntries(
        Object.entries(item)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, normalize(entry)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

function computeBundleDigest(siteId: string, surfaces: readonly P3SurfaceFixture[]): string {
  return sha256Utf8Hex(
    canonicalJson({
      siteId,
      surfaces: surfaces.map(({ surfaceId, routePath, contentDigest }) => ({
        surfaceId,
        routePath,
        contentDigest,
      })),
    }),
  );
}

function createSurface(surfaceId: string, routePath: string, html: string): P3SurfaceFixture {
  return Object.freeze({
    surfaceId,
    routePath,
    html,
    contentDigest: sha256Utf8Hex(html),
  });
}

const SYNTHETIC_SURFACES: readonly P3SurfaceFixture[] = Object.freeze([
  createSurface('surface-landing', '/', LANDING_HTML),
  createSurface('surface-list', '/list', LIST_HTML),
  createSurface('surface-detail', '/detail', DETAIL_HTML),
]);

const SYNTHETIC_SITE_FIXTURE: P3SyntheticSiteFixture = Object.freeze({
  siteId: SITE_ID,
  surfaces: SYNTHETIC_SURFACES,
  bundleDigest: computeBundleDigest(SITE_ID, SYNTHETIC_SURFACES),
});

export function getP3SyntheticSiteFixture(): P3SyntheticSiteFixture {
  return SYNTHETIC_SITE_FIXTURE;
}

export function verifyP3SiteFixtureDigests(site: P3SyntheticSiteFixture): boolean {
  if (
    !isPlainRecord(site) ||
    !isNonEmptySafeString(site.siteId) ||
    !Array.isArray(site.surfaces) ||
    site.surfaces.length === 0 ||
    !isSha256Hex(site.bundleDigest)
  ) {
    return false;
  }

  const seenIds = new Set<string>();
  const seenRoutes = new Set<string>();
  for (const surface of site.surfaces) {
    if (
      !isPlainRecord(surface) ||
      !isNonEmptySafeString(surface.surfaceId) ||
      !isNonEmptySafeString(surface.routePath) ||
      !surface.routePath.startsWith('/') ||
      typeof surface.html !== 'string' ||
      !isSha256Hex(surface.contentDigest)
    ) {
      return false;
    }
    if (seenIds.has(surface.surfaceId) || seenRoutes.has(surface.routePath)) {
      return false;
    }
    seenIds.add(surface.surfaceId);
    seenRoutes.add(surface.routePath);

    const actualSurfaceDigest = sha256Utf8Hex(surface.html);
    if (!digestsEqual(actualSurfaceDigest, surface.contentDigest)) {
      return false;
    }
  }

  const expectedBundleDigest = computeBundleDigest(site.siteId, site.surfaces);
  return digestsEqual(expectedBundleDigest, site.bundleDigest);
}

export function materializeReadOnlyP3SiteFixture(dir: string): {
  readonly filePath: string;
  readonly site: P3SyntheticSiteFixture;
} {
  if (typeof dir !== 'string' || !isAbsolute(dir) || CONTROL_CHARS.test(dir)) {
    throw new Error('Fixture directory must be a valid absolute path');
  }
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('Fixture directory must be a real directory, not a symlink');
  }
  const canonicalDir = realpathSync(dir);
  const site = getP3SyntheticSiteFixture();
  const targetPath = join(canonicalDir, BUNDLE_FILE_NAME);

  const openFlags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
  const fd = openSync(targetPath, openFlags, 0o444);
  let created = true;
  let primaryError: unknown;
  let hasPrimaryError = false;
  try {
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile()) {
      throw new Error('Materialized fixture target is not a regular file');
    }
    const contentBytes = Buffer.from(canonicalJson(site), 'utf8');
    let offset = 0;
    while (offset < contentBytes.length) {
      offset += writeSync(fd, contentBytes, offset, contentBytes.length - offset);
    }
    fchmodSync(fd, 0o444);
    created = false;
  } catch (err) {
    hasPrimaryError = true;
    primaryError = err;
    throw err;
  } finally {
    let closeError: unknown;
    let hasCloseError = false;
    try {
      closeSync(fd);
    } catch (err) {
      hasCloseError = true;
      closeError = err;
    }
    if (created) {
      try {
        unlinkSync(targetPath);
      } catch (cleanupErr) {
        const errors: unknown[] = [];
        if (hasPrimaryError) errors.push(primaryError);
        if (hasCloseError) errors.push(closeError);
        errors.push(cleanupErr);
        throw new AggregateError(errors, 'Failed to clean up partially materialized fixture file');
      }
    }
    if (hasCloseError) {
      if (hasPrimaryError) {
        throw new AggregateError(
          [primaryError, closeError],
          'Failed to materialize fixture and close file descriptor',
        );
      }
      throw closeError;
    }
  }

  const canonicalFilePath = realpathSync(targetPath);
  if (dirname(canonicalFilePath) !== canonicalDir) {
    throw new Error('Materialized fixture escaped target directory');
  }
  return { filePath: canonicalFilePath, site };
}
