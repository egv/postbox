import { createHash, timingSafeEqual } from 'node:crypto';
import {
  constants as fsConstants,
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

export type P1FixtureName = 'fitting' | 'wrapping';

export interface P1ViewportSpec {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly category: 'narrow' | 'desktop';
}

export const P1_REQUIRED_VIEWPORTS: readonly P1ViewportSpec[] = Object.freeze([
  Object.freeze({ id: 'mobile-360', width: 360, height: 800, category: 'narrow' as const }),
  Object.freeze({ id: 'mobile-390', width: 390, height: 800, category: 'narrow' as const }),
  Object.freeze({ id: 'compact-554', width: 554, height: 800, category: 'narrow' as const }),
  Object.freeze({ id: 'desktop-1280', width: 1280, height: 800, category: 'desktop' as const }),
]);

export interface PinnedSyntheticFixture {
  readonly name: P1FixtureName;
  readonly fileName: string;
  readonly html: string;
  readonly contentDigest: string;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const FITTING_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Synthetic Layout Probe - Fitting</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; font-family: system-ui, sans-serif; color: #111827; background: #f8fafc; }
      .shell { width: 100%; max-width: 1200px; margin: 0 auto; padding: 12px; }
      .toolbar { display: flex; flex-wrap: nowrap; align-items: center; gap: 8px; width: 100%; padding: 8px 0; }
      .chip { flex: 0 0 auto; white-space: nowrap; font-size: 13px; line-height: 20px; padding: 6px 10px; border: 1px solid #cbd5e1; border-radius: 6px; background: #ffffff; }
      .stack { display: flex; flex-direction: column; gap: 16px; margin-top: 12px; }
      .card { width: 100%; min-height: 280px; padding: 16px; border: 1px solid #cbd5e1; border-radius: 8px; background: #ffffff; }
    </style>
  </head>
  <body>
    <main class="shell">
      <header class="toolbar" aria-label="Synthetic filter toolbar">
        <span class="chip" data-no-wrap="true">All</span>
        <span class="chip" data-no-wrap="true">Open</span>
        <span class="chip" data-no-wrap="true">Done</span>
      </header>
      <section class="stack">
        <article class="card">Synthetic panel 1 for responsive layout verification.</article>
        <article class="card">Synthetic panel 2 for vertical scroll verification.</article>
        <article class="card">Synthetic panel 3 for viewport fitting verification.</article>
        <article class="card">Synthetic panel 4 for bottom reachability verification.</article>
      </section>
    </main>
  </body>
</html>
`;

const WRAPPING_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Synthetic Layout Probe - Wrapping</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; font-family: system-ui, sans-serif; color: #111827; background: #f8fafc; }
      .shell { width: 100%; max-width: 1200px; margin: 0 auto; padding: 12px; }
      .toolbar { display: flex; flex-wrap: nowrap; align-items: center; gap: 16px; width: 760px; padding: 8px 0; }
      .chip { flex: 0 0 178px; white-space: nowrap; font-size: 13px; line-height: 20px; padding: 6px 10px; border: 1px solid #cbd5e1; border-radius: 6px; background: #ffffff; }
      .probe-badge { display: inline-block; white-space: nowrap; font-size: 13px; line-height: 20px; padding: 6px 10px; border: 1px solid #cbd5e1; border-radius: 6px; background: #ffffff; }
      @media (max-width: 640px) {
        .probe-badge { width: 96px; white-space: normal; }
      }
      .stack { display: flex; flex-direction: column; gap: 16px; margin-top: 12px; }
      .card { width: 100%; min-height: 280px; padding: 16px; border: 1px solid #cbd5e1; border-radius: 8px; background: #ffffff; }
    </style>
  </head>
  <body>
    <main class="shell">
      <header class="toolbar" aria-label="Synthetic rigid toolbar">
        <span class="chip" data-no-wrap="true">Control Alpha</span>
        <span class="chip" data-no-wrap="true">Control Beta</span>
        <span class="chip" data-no-wrap="true">Control Gamma</span>
        <span class="chip" data-no-wrap="true">Control Delta</span>
      </header>
      <div class="probe-badge" data-no-wrap="true">Synthetic Wrapping Label</div>
      <section class="stack">
        <article class="card">Synthetic panel 1 for overflow detection verification.</article>
        <article class="card">Synthetic panel 2 for vertical scroll verification.</article>
        <article class="card">Synthetic panel 3 for narrow wrapping verification.</article>
        <article class="card">Synthetic panel 4 for desktop fitting verification.</article>
      </section>
    </main>
  </body>
</html>
`;

function sha256Utf8Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

const FIXTURES: Readonly<Record<P1FixtureName, PinnedSyntheticFixture>> = Object.freeze({
  fitting: Object.freeze({
    name: 'fitting',
    fileName: 'p1-fitting.html',
    html: FITTING_HTML,
    contentDigest: sha256Utf8Hex(FITTING_HTML),
  }),
  wrapping: Object.freeze({
    name: 'wrapping',
    fileName: 'p1-wrapping.html',
    html: WRAPPING_HTML,
    contentDigest: sha256Utf8Hex(WRAPPING_HTML),
  }),
});

export function getP1SyntheticFixture(name: P1FixtureName): PinnedSyntheticFixture {
  if (name === 'fitting' || name === 'wrapping') {
    return FIXTURES[name];
  }
  throw new Error(`Unknown P1 synthetic fixture: ${String(name)}`);
}

export function verifyPinnedFixtureContent(
  fixture: PinnedSyntheticFixture,
  rawHtml: string,
): boolean {
  if (
    typeof rawHtml !== 'string' ||
    typeof fixture?.contentDigest !== 'string' ||
    !SHA256_HEX_PATTERN.test(fixture.contentDigest)
  ) {
    return false;
  }
  const actualDigest = sha256Utf8Hex(rawHtml);
  return timingSafeEqual(
    Buffer.from(actualDigest, 'utf8'),
    Buffer.from(fixture.contentDigest, 'utf8'),
  );
}

export function materializeReadOnlyFixture(
  dir: string,
  name: P1FixtureName,
): { readonly filePath: string; readonly fixture: PinnedSyntheticFixture } {
  if (typeof dir !== 'string' || !isAbsolute(dir) || CONTROL_CHARS.test(dir)) {
    throw new Error('Fixture directory must be a valid absolute path');
  }
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('Fixture directory must be a real directory, not a symlink');
  }
  const canonicalDir = realpathSync(dir);
  const fixture = getP1SyntheticFixture(name);
  const targetPath = join(canonicalDir, fixture.fileName);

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
    const contentBytes = Buffer.from(fixture.html, 'utf8');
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
  return { filePath: canonicalFilePath, fixture };
}
