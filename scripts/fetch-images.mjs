#!/usr/bin/env -S npx tsx
// Run via tsx (not `node --experimental-strip-types`): bdus.ts now imports
// @lad-sapienza/scms-core/integrations/bdusQuery, and Node's native type
// stripping refuses .ts files under node_modules — tsx doesn't have that
// restriction. See package.json's "fetch-images" script.
/**
 * Pre-build step: downloads every BraDypUS-hosted image the site actually
 * references (taxonomy category pages + inline [[browseData]] embeds in
 * articles) into public/images/bdus/, ONCE. Astro components then just
 * resolve a local path (src/utils/localImages.ts) — the deployed site never
 * hot-links bdus.lad-sapienza.it at runtime.
 *
 * Already-downloaded files are skipped on subsequent runs, so a routine
 * rebuild only fetches what's new since the last one.
 */
import { readFileSync, readdirSync, mkdirSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Local dev: read .env. CI (GitHub Actions): the secret is already in
// process.env, no .env file present — loadEnvFile would throw on that.
try {
  process.loadEnvFile?.(join(dirname(fileURLToPath(import.meta.url)), '../.env'));
} catch {
  /* no .env file — fine, rely on process.env */
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

// This script and the `astro build` that follows it are separate Node
// processes, so bdus.ts's in-memory cache alone doesn't stop `astro build`
// from re-fetching everything this script already fetched — hence its
// on-disk .bdus-cache/. That cache is only meant to bridge THESE two
// processes for THIS build, not survive to the next one, so wipe it before
// anything else runs (this script always runs first, see package.json).
rmSync(join(root, '.bdus-cache'), { recursive: true, force: true });

const { flattenDomain } = await import('../src/utils/taxonomy.ts');
const { throttle } = await import('../src/utils/throttle.ts');
const { bdusListAll, bdusRecord } = await import('../src/utils/bdus.ts');

const baseUrl = (process.env.BDUS_BASE_URL || 'https://bdus.lad-sapienza.it/ghazni').replace(/\/$/, '');
const outDir = join(root, 'public/images/bdus');
mkdirSync(outDir, { recursive: true });
const already = new Set(readdirSync(outDir));

const recordIds = new Set(); // "tb:id"

async function collectFromQueries(queries) {
  for (const query of queries) {
    if (!query) continue;
    const rows = await bdusListAll(query.tb, {
      filter: query.filter,
      sortField: query.sortField,
      sortDir: query.sortDir,
      limit: query.limit,
    });
    for (const row of rows) recordIds.add(`${query.tb}:${row.id}`);
  }
}

// 1. Every taxonomy leaf, both domains.
const taxonomyQueries = [
  ...flattenDomain('islamic').map((n) => n.node.query),
  ...flattenDomain('buddhist').map((n) => n.node.query),
].filter(Boolean);
await collectFromQueries(taxonomyQueries);

// 1b. Every published blog post (src/utils/blog.ts fetches the same table
// the same way — its cover + gallery images need to already be here).
await collectFromQueries([{ tb: 'blog', filter: { status: { _eq: 'published' } } }]);

// 2. Every inline data embed, `<FindsQuery query={...} />` in the migrated MDX
// (was [[browseData]]...[[/browseData]] in the original site). The query
// object can nest (filter._and/._or), so a non-greedy regex would truncate
// at the first inner `}` — find the JSX attribute's `{`, then scan for its
// matching `}` by brace depth instead.
function extractJsxObjectAttrs(text, attrName) {
  const results = [];
  const marker = `${attrName}={`;
  let from = 0;
  while (true) {
    const start = text.indexOf(marker, from);
    if (start === -1) break;
    // `marker` already ends at the JSX-expression-container '{'; the value
    // itself is an object literal, so its own '{' is the next char —
    // that's the one to depth-count from (else the slice below would keep
    // the wrapper brace too and produce invalid, unparseable JSON).
    const objStart = start + marker.length;
    let depth = 0;
    let i = objStart;
    for (; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    results.push(text.slice(objStart, i + 1));
    from = i + 1;
  }
  return results;
}

const articlesDir = join(root, 'src/content/articles');
const inlineQueries = [];
for (const file of readdirSync(articlesDir)) {
  const text = readFileSync(join(articlesDir, file), 'utf8');
  for (const json of extractJsxObjectAttrs(text, 'query')) {
    inlineQueries.push(JSON.parse(json));
  }
}
await collectFromQueries(inlineQueries);

console.log(`Records to check for images: ${recordIds.size}`);

// 3. Fetch full detail for every unique record (reuses bdus.ts's in-process
// cache) and download each attached file. Concurrency-limited: this is
// thousands of records/files, sequential would take far too long.
async function pool(items, concurrency, fn) {
  let next = 0;
  let done = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]);
      done++;
      if (done % 200 === 0) console.log(`  ...${done}/${items.length}, ${downloaded} images downloaded so far`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

let downloaded = 0;
const failed = new Set();

// The API limits key traffic (by default 120 requests per minute from one
// address) and answers 429 with Retry-After. Without retrying, an image
// refused this way was skipped and the page got the placeholder instead.
const MAX_ATTEMPTS = 10;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The file's bytes, or null if it could not be downloaded. Retries 429, 5xx and network errors. */
async function downloadFile(url) {
  for (let attempt = 1; ; attempt++) {
    let problem;
    let retryAfter = 0;
    try {
      await throttle();
      const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.BDUS_API_KEY}` } });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      problem = `HTTP ${res.status}`;
      retryAfter = Number(res.headers.get('retry-after'));
      if (res.status !== 429 && res.status < 500) attempt = MAX_ATTEMPTS;
    } catch (err) {
      problem = err.message;
    }
    if (attempt >= MAX_ATTEMPTS) {
      console.warn(`  ! ${url} -> ${problem}, skipped`);
      return null;
    }
    await sleep(retryAfter > 0 ? retryAfter * 1000 : Math.min(1000 * 2 ** (attempt - 1), 60_000));
  }
}

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);

await pool([...recordIds], 15, async (key) => {
  const [tb, id] = key.split(':');
  const record = await bdusRecord(tb, id);
  for (const file of record.files ?? []) {
    // Usually `is_image` alone is enough to skip the PDFs/scans records
    // sometimes carry alongside photos — but it's come back `false` for
    // legitimate webp uploads (a BraDypUS-side classification gap, not
    // this site's bug), so also accept a recognized image extension.
    if (!file.is_image && !IMAGE_EXTS.has(String(file.ext).toLowerCase())) continue;
    if (!file.uuid) {
      console.warn(`  ! file ${file.id} has no uuid (old API?) — skipped`);
      continue;
    }
    const filename = `${file.uuid}.${file.ext.toLowerCase()}`;
    if (already.has(filename)) continue;
    already.add(filename); // reserve before await, so concurrent workers don't double-fetch
    // Files are addressed by uuid and projects/{app}/files/ is no longer served:
    // the original is read through the API, authenticated with the build key.
    const url = `${baseUrl}/api/file/${file.uuid}`;
    const data = await downloadFile(url);
    if (!data) {
      failed.add(filename);
      continue;
    }
    writeFileSync(join(outDir, filename), data);
    downloaded++;
  }
});

console.log(`Done. ${downloaded} new images downloaded (${already.size - failed.size} total in public/images/bdus/).`);
// Shown as an annotation on the GitHub Actions run: the build stays green.
if (failed.size) console.log(`::warning::${failed.size} images could not be downloaded; their pages show the placeholder.`);
