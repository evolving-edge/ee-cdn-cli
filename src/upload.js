/**
 * Control-plane client.
 *
 * Targets the same endpoint the portal's own documentation gives customers:
 *   PUT /api/workloads/store-raw?hash=…  with the .ee bytes as the body.
 *
 * The previous integration hand-rolled a multipart POST to
 * /api/workloads/upload and then PUT /api/domains/{domain} — a route the
 * control plane registers behind a *read* permission. Both have been replaced
 * with the single documented call, which also creates the deploy alias and the
 * mutable "latest" alias server-side.
 */
import { createDecipheriv, hkdfSync } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { Readable } from 'node:stream';

/** Query params handleWorkloadStoreRaw understands. */
const PASSTHROUGH = [
  'domain',
  'orgId',
  'projectId',
  'projectName',
  'projectSlug',
  'buildName',
  'buildId',
  'name',
  'encryptionLevel',
  'fileCount',
  // What the control plane's deploy events report (#1216): this CLI's
  // version, the OS, whether it runs in CI, and the detected generator.
  // A preview deploy's branch or pull request (#754), and the commit and
  // branch the deploy record keeps (#751).
  'previewBranch',
  'previewPr',
  'commit',
  'branch',
  'cliVersion',
  'os',
  'ci',
  'generator',
];

/**
 * The largest package the control plane accepts, when it does not say: 1 GiB,
 * its default since #823 (100 MiB before). A control plane that predates
 * GET /api/limits answers it 404, and this is used.
 */
export const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

/**
 * The package limit the control plane reports (GET /api/limits,
 * `packageMaxBytes`, #820), or DEFAULT_MAX_BYTES when it does not say: an
 * older control plane (404), an error, or an answer that is not a size. The
 * control plane enforces its own limit either way (413 from Content-Length,
 * before it reads the body, #819); this is so an oversized package fails
 * locally, before any byte is sent, with a clear message.
 */
export async function packageMaxBytes({ controlPlane }) {
  try {
    const res = await fetch(`${controlPlane.replace(/\/$/, '')}/api/limits`);
    if (!res.ok) return DEFAULT_MAX_BYTES;
    const body = JSON.parse(await res.text());
    const n = body?.packageMaxBytes;
    return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_MAX_BYTES;
  } catch {
    return DEFAULT_MAX_BYTES;
  }
}

function formatLimit(bytes) {
  return bytes % (1024 * MIB) === 0 ? `${bytes / (1024 * MIB)} GiB` : `${(bytes / MIB).toFixed(bytes % MIB ? 1 : 0)} MiB`;
}

export async function storeWorkload({
  filePath,
  hash,
  controlPlane,
  token,
  params = {},
  secret = null,
  maxBytes,
  logger,
}) {
  const { size } = statSync(filePath);
  const limit = maxBytes ?? (await packageMaxBytes({ controlPlane }));
  if (size > limit) {
    throw new Error(
      `Workload is ${(size / MIB).toFixed(1)} MiB; the control plane rejects ` +
        `packages over ${formatLimit(limit)}.`,
    );
  }

  const query = new URLSearchParams({ hash });
  for (const key of PASSTHROUGH) {
    const value = params[key];
    if (value !== undefined && value !== null && value !== '') {
      query.set(key, String(value));
    }
  }

  // A Level 0 redeploy sends only the blocks the domain's current package
  // lacks, when the control plane says it holds some (#920). If that is not
  // on offer or not accepted, the whole package is uploaded, as before.
  const reused = await storeReusingBlocks({
    filePath, hash, size, controlPlane, token, params, query, logger,
  });
  if (reused) return reused;

  const url = `${controlPlane.replace(/\/$/, '')}/api/workloads/store-raw?${query}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(size),
      ...secretHeader(secret),
    },
    // Streamed from disk, never read whole (#819), with its exact length so
    // the control plane can refuse an oversized package before reading it.
    // Node's fetch needs duplex: 'half' for a streamed body.
    body: uploadBody(filePath, size),
    duplex: 'half',
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `Upload failed: ${res.status} ${res.statusText}\n${text}\n` +
        explain(res.status),
    );
  }

  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    // The endpoint has returned bare text in the past; the upload still stood.
  }
  logger.info(
    `Uploaded ${(size / 1e6).toFixed(2)} MB — ${hash.slice(0, 16)}…` +
      (body.alias ? ` (alias ${body.alias})` : ''),
  );
  return body;
}

/**
 * Block-aware upload (#920). ee-builder gives every file of 64 KiB or more
 * blocks of its own, so a Level 0 redeploy shares most of its blocks with the
 * package the domain serves now. The control plane's side and the protocol are
 * in control-plane/workload_reuse.go:
 *
 *   1. POST /api/workloads/reuse-plan?hash=&domain= with the package's digest
 *      record (ee-builder writes it beside the package, `<file>.digest.json`).
 *      The answer names a base and the blocks of this package it holds.
 *   2. PUT store-raw with reuseFrom and packageSize, and a body of a 4-byte
 *      big-endian length, a JSON manifest ({digest, have}), the header and
 *      index, then the blocks not in `have`.
 *
 * Returns the control plane's answer, or null when the whole package should
 * be uploaded instead: no domain, not Level 0, no record on disk, a control
 * plane without the route, nothing to reuse, or a block-aware upload that was
 * not accepted. It never throws: it can only fail into what happened before.
 */
async function storeReusingBlocks({ filePath, hash, size, controlPlane, token, params, query, logger }) {
  if (params.encryptionLevel !== 'level0' || !params.domain) return null;
  let digest;
  try {
    digest = JSON.parse(readFileSync(`${filePath}.digest.json`, 'utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(digest?.blocks) || digest.blocks.length === 0 || digest.containerSize !== size) {
    return null;
  }
  const base = controlPlane.replace(/\/$/, '');
  try {
    const planQuery = new URLSearchParams({ hash, domain: String(params.domain) });
    if (params.projectId) planQuery.set('projectId', String(params.projectId));
    const planRes = await fetch(`${base}/api/workloads/reuse-plan?${planQuery}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(digest),
    });
    if (!planRes.ok) return null;
    const plan = JSON.parse(await planRes.text());
    if (!/^[0-9a-f]{64}$/.test(plan?.base ?? '') || !validHave(plan.have, digest.blocks.length)) {
      return null;
    }
    const parts = reuseUploadParts(digest, plan.have);
    if (parts.size >= size) return null;

    const reuseQuery = new URLSearchParams(query);
    reuseQuery.set('reuseFrom', plan.base);
    reuseQuery.set('packageSize', String(size));
    const res = await fetch(`${base}/api/workloads/store-raw?${reuseQuery}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(parts.size),
      },
      body: reuseBody(filePath, parts),
      duplex: 'half',
    });
    const text = await res.text();
    if (!res.ok) {
      logger.info(
        `Block-aware upload not accepted (${res.status}); uploading the whole package.`,
      );
      return null;
    }
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {
      // As for a whole upload: bare text has been returned before.
    }
    logger.info(
      `Uploaded ${(parts.size / 1e6).toFixed(2)} MB of ${(size / 1e6).toFixed(2)} MB ` +
        `(the rest is already in the domain's current package) — ${hash.slice(0, 16)}…` +
        (body.alias ? ` (alias ${body.alias})` : ''),
    );
    return body;
  } catch (err) {
    logger.info(`Block-aware upload failed (${err?.message ?? err}); uploading the whole package.`);
    return null;
  }
}

/** Block numbers in rising order, each one of the package's, at least one. */
function validHave(have, blocks) {
  if (!Array.isArray(have) || have.length === 0) return false;
  let prev = -1;
  for (const i of have) {
    if (!Number.isInteger(i) || i <= prev || i >= blocks) return false;
    prev = i;
  }
  return true;
}

/**
 * What a block-aware upload sends: the manifest, and the byte ranges of the
 * package that go with it (the header and index, then each block not in
 * `have`, joined where they are next to each other). Ranges are [start, end).
 */
export function reuseUploadParts(digest, have) {
  const manifest = Buffer.from(JSON.stringify({ digest, have }));
  const prefix = Buffer.alloc(4 + manifest.length);
  prefix.writeUInt32BE(manifest.length, 0);
  manifest.copy(prefix, 4);
  const skip = new Set(have);
  const ranges = [];
  let start = 0;
  let end = digest.blocks[0].offset;
  digest.blocks.forEach((b, i) => {
    if (skip.has(i)) {
      if (end > start) ranges.push([start, end]);
      start = end = b.offset + b.size;
    } else {
      end = b.offset + b.size;
    }
  });
  if (end > start) ranges.push([start, end]);
  const size = prefix.length + ranges.reduce((n, [a, z]) => n + (z - a), 0);
  return { prefix, ranges, size };
}

function reuseBody(filePath, { prefix, ranges }) {
  async function* chunks() {
    yield prefix;
    for (const [start, end] of ranges) {
      yield* createReadStream(filePath, { start, end: end - 1 });
    }
  }
  return Readable.toWeb(Readable.from(chunks()));
}

/**
 * The package as a stream of exactly `size` bytes, the size the request's
 * Content-Length announced (a file that grew since would otherwise send more).
 */
export function uploadBody(filePath, size) {
  if (size === 0) return new Uint8Array(0);
  return Readable.toWeb(createReadStream(filePath, { start: 0, end: size - 1 }));
}

/**
 * The Level 2 workload secret, as a header.
 *
 * Without it the control plane stores the ciphertext and nothing else: it
 * registers a gateway secret only when this header (or the legacy `secret`
 * query parameter) is present, so `/api/access-token` has nothing to hand out
 * and every edge request for the workload fails with "decryption key
 * unavailable". The upload reports success either way, which is what made this
 * hard to see -- the deploy is green and the site is broken.
 *
 * A header rather than the query parameter, deliberately. A query string is the
 * part of a request that proxies, access logs and traces record by default, so
 * the URL form can publish a long-lived key before the control plane has even
 * stored it. The query form still works server-side for older CLI builds; new
 * callers do not use it.
 *
 * Only the secret travels. The control plane takes the matching salt from the
 * .ee header's own kdfSalt, so sending the derived key would be both wrong and
 * more material than it needs.
 *
 * Callers must pass this for Level 2 *only*. A Level 1 key must never reach a
 * server -- that is the entire distinction between the two levels, and sending
 * it here would be the same defect as #208.
 */
function secretHeader(secret) {
  return secret ? { 'X-EE-Workload-Secret': secret } : {};
}

/**
 * Deploying content the control plane already holds (#560).
 *
 * A Level 1 or Level 2 package gets a fresh random secret and salt on every
 * build, so packaging unchanged content again gives the same content hash and
 * different bytes, and the control plane refuses that upload with 409: a hash
 * keeps its first bytes. A rollback re-uploads an earlier hash and meets the
 * same check. So before uploading, ask whether the hash is stored, and when it
 * is stored at the level asked for and this project owns it, deploy the stored
 * workload instead (POST /api/workloads/<hash>/deploy, no body). The new
 * package, and the key it was built with, are thrown away.
 */

/**
 * GET /api/workloads/<hash>/status. Null when the control plane will not say,
 * so the caller uploads as it always has: one that predates the route answers
 * 404, or 403 to a deploy token, since the request falls through to a
 * metadata read that needs read:workloads, which a deploy token lacks. The
 * upload is authorised on its own.
 */
export async function workloadStatus({ hash, controlPlane, token, projectId }) {
  const query = new URLSearchParams();
  if (projectId) query.set('projectId', projectId);
  const qs = query.toString();
  const url =
    `${controlPlane.replace(/\/$/, '')}/api/workloads/${hash}/status` + (qs ? `?${qs}` : '');
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const text = await res.text();
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) {
    throw new Error(
      `Could not ask the control plane whether ${hash.slice(0, 16)}… is stored: ` +
        `${res.status} ${res.statusText}\n${text}\n` + explain(res.status),
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Whether a Level 1 key (base64url of the 32-byte secret and the 32-byte salt,
 * the value after #key=) opens the stored workload: it decrypts the stored
 * index, which is the first thing a browser holding it does. Same derivation
 * as the builder and the browser: HKDF-SHA256 over secret || contentHash.
 */
export function level1KeyOpens(key, status) {
  let raw;
  try {
    // Padding stripped with a loop, not /=+$/: that pattern backtracks
    // quadratically on a long run of '=' that isn't at the end (CodeQL).
    let k = String(key);
    let end = k.length;
    while (end > 0 && k[end - 1] === '=') end--;
    raw = Buffer.from(k.slice(0, end), 'base64url');
  } catch {
    return false;
  }
  if (raw.length !== 64 || !status?.index || !/^[0-9a-f]{64}$/.test(status.kdfContentHash ?? '')) {
    return false;
  }
  try {
    const ikm = Buffer.concat([raw.subarray(0, 32), Buffer.from(status.kdfContentHash, 'hex')]);
    const master = Buffer.from(hkdfSync('sha256', ikm, raw.subarray(32), 'ee-master-key', 32));
    const indexKey = Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), 'ee-index-key', 32));
    const decipher = createDecipheriv('aes-256-gcm', indexKey, Buffer.from(status.indexNonce, 'hex'));
    decipher.setAuthTag(Buffer.from(status.indexAuthTag, 'hex'));
    decipher.update(Buffer.from(status.index, 'base64'));
    decipher.final();
    return true;
  } catch {
    return false;
  }
}

/**
 * Decide between uploading and deploying what is stored.
 *
 * Returns { useStored: false } to upload, or { useStored: true, key } to deploy
 * the stored workload, where key is the Level 1 key that opens it. Throws when
 * neither can succeed. keys are the Level 1 keys the caller holds for this
 * content (its cache, or one given by hand), tried in order.
 */
export function decideStored(status, level, keys = []) {
  if (!status?.stored) return { useStored: false };
  // Not this project's to deploy without its bytes: the upload decides
  // (identical bytes of a workload nobody owns are accepted, another
  // project's workload is refused, other bytes are refused).
  if (!status.owned) return { useStored: false };
  if (status.level !== level) {
    throw new Error(
      `This content is already stored at Level ${status.level}, and this deploy is Level ${level}. ` +
        `Deploy it at Level ${status.level}, or change the content.`,
    );
  }
  if (level === 2) {
    // With no secret held the gateways cannot decrypt it. Uploading identical
    // bytes with their secret registers one; other bytes are refused.
    return { useStored: Boolean(status.secretHeld) };
  }
  if (level === 1) {
    const key = keys.filter(Boolean).find((k) => level1KeyOpens(k, status));
    if (!key) {
      throw new Error(
        'This content is already stored at Level 1, under the key from its first deploy. ' +
          'A new package cannot be uploaded over it, and its new key would open nothing. ' +
          'Pass that key with --key (the value after #key= in the site\'s links); ' +
          (keys.filter(Boolean).length ? 'the key given does not open the stored content.' : 'no key was given or cached.'),
      );
    }
    return { useStored: true, key };
  }
  return { useStored: true };
}

/** POST /api/workloads/<hash>/deploy: the same query as store-raw, no body. */
export async function deployStoredWorkload({ hash, controlPlane, token, params = {}, logger }) {
  const query = new URLSearchParams();
  for (const key of PASSTHROUGH) {
    const value = params[key];
    if (value !== undefined && value !== null && value !== '') {
      query.set(key, String(value));
    }
  }
  const url = `${controlPlane.replace(/\/$/, '')}/api/workloads/${hash}/deploy?${query}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `Deploy of the stored workload failed: ${res.status} ${res.statusText}\n${text}\n` +
        explain(res.status),
    );
  }
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    // Accepted; nothing more to report.
  }
  logger.info(
    `Already stored at Level ${String(params.encryptionLevel ?? '').replace('level', '')}: nothing uploaded — ` +
      `${hash.slice(0, 16)}…` + (body.alias ? ` (alias ${body.alias})` : ''),
  );
  return body;
}

/**
 * Publish a packaged workload: deploy the stored one when decideStored says
 * so, else upload the package. Returns { uploaded, key, deployId, previewUrl,
 * previewAliasUrl }, key being the stored workload's Level 1 key on a deploy
 * without upload, and the rest from deployAddresses.
 */
export async function publishWorkload({
  filePath,
  hash,
  level,
  controlPlane,
  token,
  params = {},
  secret = null,
  keys = [],
  beforeUpload = null,
  logger,
}) {
  const status = await workloadStatus({ hash, controlPlane, token, projectId: params.projectId });
  const decision = decideStored(status, level, keys);
  if (decision.useStored) {
    const body = await deployStoredWorkload({ hash, controlPlane, token, params, logger });
    return { uploaded: false, key: decision.key ?? null, ...deployAddresses(body) };
  }
  // Runs once the upload is chosen and before any bytes are sent, so a
  // caller can keep this package's key even if the upload's response is lost.
  if (beforeUpload) beforeUpload();
  const body = await storeWorkload({ filePath, hash, controlPlane, token, params, secret, logger });
  return { uploaded: true, key: null, ...deployAddresses(body) };
}

/**
 * The deploy's record and its preview addresses from a deploy response: the
 * deploy's own (#753) and its branch's or pull request's (#754). Each is null
 * from a control plane that has none.
 */
export function deployAddresses(body) {
  const url = (v) => (typeof v === 'string' && /^https:\/\/[^\s]+$/.test(v) ? v : null);
  return {
    deployId: body?.deployId || null,
    previewUrl: url(body?.previewUrl),
    previewAliasUrl: url(body?.previewAliasUrl),
  };
}

/** Turn the failure modes we know about into something actionable. */
function explain(status) {
  switch (status) {
    case 401:
      return (
        'The token was rejected. Check EE_CDN_TOKEN is a current deploy token ' +
        'from the portal (Workload → Deploy Tokens).'
      );
    // The control plane sends a different 403 body for each cause, and the
    // body is printed above this hint. "Insufficient permissions" comes from
    // the auth middleware, before the token's project is ever looked at.
    case 403:
      return (
        'If the error is "Insufficient permissions", the token is valid but ' +
        'lacks the workload:write role — check its roles in the portal ' +
        '(Workload → Deploy Tokens). Otherwise the token is revoked, unknown, ' +
        'or scoped to a different project; if it is project-scoped, ' +
        'deploy.projectId must match it exactly.'
      );
    case 500:
      return (
        'The control plane verifies deploy tokens through Redis. If its ' +
        '/health reports redis_connected:false, this is an outage on their ' +
        'side, not a problem with your build.'
      );
    default:
      return '';
  }
}
