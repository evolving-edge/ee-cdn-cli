/**
 * The deploy path, shared by the CLI and the Astro integration.
 *
 * Everything here is framework-agnostic: given a directory of built files it
 * packages them as a content-addressed .ee workload and PUTs them to the
 * control plane. The Astro integration is one caller; `ee-deploy` is another;
 * Hugo, Eleventy, Publii and anything else that emits a directory go through
 * the CLI.
 *
 * Keeping this in one place matters because the failure modes are subtle — the
 * unverifiable domain binding, the builder checksum, the package size limit — and we
 * would rather fix them once than twice.
 */
import { ensurePragmas } from './pragmas.js';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import {
  DEFAULT_CONTROL_PLANE,
  configImagesLine,
  ensureBuilder,
  imageOptions,
  MAX_WIDTH_FLAG,
  neededImageFlags,
  requireImageSupport,
  runBuilder,
  scratchFile,
} from './builder.js';
import { publishWorkload } from './upload.js';
import { detectGenerator } from './detect.js';

const { version: CLI_VERSION } = createRequire(import.meta.url)('../package.json');

/** Whether this runs in CI: the variable every common CI service sets. */
export function runningInCI(env = process.env) {
  const v = (env.CI ?? '').toLowerCase();
  return Boolean((v && v !== 'false' && v !== '0') || env.GITHUB_ACTIONS || env.GITLAB_CI || env.BUILDKITE || env.CIRCLECI || env.JENKINS_URL);
}

/**
 * What the deploy request tells the control plane about how it was made
 * (#1216), for its deploy events. Sent as query parameters on the requests a
 * deploy already makes: nothing extra is sent, and nothing else leaves.
 */
export function deployContext({ dir, generator = null, env = process.env, platform = process.platform } = {}) {
  return {
    cliVersion: CLI_VERSION,
    os: platform,
    ci: runningInCI(env) ? '1' : '',
    generator: generator || detectGenerator({ dir }),
  };
}

/**
 * Where a downloaded ee-builder is kept when the caller has nowhere better.
 *
 * The Astro integration passes the project's node_modules/.cache. The CLI runs
 * anywhere — inside a Hugo tree, a Publii output folder, someone's Downloads —
 * so it gets a user-level cache instead of writing into the site directory.
 */
export function defaultCacheDir() {
  const base =
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(base, 'evolving-edge');
}

/** Params handleWorkloadStoreRaw understands, beyond hash and encryptionLevel. */
const METADATA = [
  'projectId',
  'orgId',
  'projectName',
  'projectSlug',
  'buildName',
  'buildId',
];

/**
 * Package a directory and publish it.
 *
 * Returns { hash, fileCount, uploaded, workloadPath }. workloadPath is only
 * set on a dry run, where the .ee is deliberately left on disk to inspect.
 */
export async function deploySite({
  dir,
  domain,
  name,
  level = 0,
  controlPlane = DEFAULT_CONTROL_PLANE,
  token = process.env.EE_CDN_TOKEN,
  dryRun = false,
  builderPath = null,
  builderVersion = 'latest',
  builderChecksum = null,
  lockfilePath = null,
  cacheDir = defaultCacheDir(),
  metadata = {},
  trailingSlash = false,
  cleanUrls = false,
  images = null,
  imageHosts = [],
  imageReport = null,
  imageMaxWidth = null,
  key = null,
  generator = null,
  logger = console,
}) {
  const src = isAbsolute(dir) ? dir : resolve(process.cwd(), dir);
  if (!existsSync(src) || !statSync(src).isDirectory()) {
    throw new Error(`Not a directory: ${src}`);
  }
  if (!domain) {
    throw new Error('A domain is required — it is what the edge serves this workload as.');
  }
  // Checked before anything is downloaded or packaged.
  const imgs = imageOptions({ images, imageHosts, imageReport, imageMaxWidth });

  mkdirSync(cacheDir, { recursive: true });

  const bin = builderPath
    ? resolveBuilderPath(builderPath)
    : await ensureBuilder({
        controlPlane,
        version: builderVersion,
        checksum: builderChecksum,
        lockfilePath,
        cacheDir,
        logger,
      });

  // Only when images are asked for: a builder from before image conversion
  // packages a site without them exactly as it always did, and would refuse
  // the flags with a usage error that says nothing useful. Asked for means
  // by an option, or, with no option given, by the site's ee.jsonc, which an
  // older builder ignores and so would package the images unconverted.
  const hint = builderPath
    ? 'Rebuild it from the current ee-cdn source (go build -tags nodynamic in ee-builder) and pass that with builderPath (--builder).'
    : `Use a published ee-builder that has them: if ${lockfilePath ?? 'your lockfile'} pins ee-builder ${builderVersion}, ` +
      'delete that entry so the current release is fetched, or pin a newer label with builderVersion (--builder-version). ' +
      'Releases published since 2026-10-23 (c64bedcb850a) have them. If yours does not, build ee-builder from source ' +
      '(go build -tags nodynamic) and pass it with builderPath (--builder).';
  const configLine = imgs ? 0 : configImagesLine(src);
  if (imgs) {
    const needed = neededImageFlags(imgs);
    // -image-max-width came after the conversion flags (#571), so the
    // releases the hint names for them may not have it.
    const widthHint = needed.includes(MAX_WIDTH_FLAG)
      ? ' -image-max-width (#571) is newer than the conversion flags, so a builder that converts images may still lack it.'
      : '';
    requireImageSupport(bin, hint + widthHint, '', needed);
  } else if (configLine) {
    requireImageSupport(
      bin,
      `${hint} To deploy with this builder without converting, set "images": "off" in ee.jsonc (or remove it) and pass no image option: --images is itself a flag this builder does not have.`,
      `${join(src, 'ee.jsonc')} line ${configLine} turns image conversion on, but `,
    );
  }

  // Written into the build output before packaging, on a dry run too, so a
  // dry-run bundle matches a real one (#395).
  ensurePragmas(src, { trailingSlash, cleanUrls }, logger);

  const out = scratchFile('site.ee');
  logger.info(`Packaging ${src} as a Level ${level} workload…`);
  const result = runBuilder(bin, { src, out, level, domain, images: imgs });
  logger.info(`Content hash ${result.hash}`);
  if (imgs?.report) logger.info(`Image report written to ${imgs.report}`);

  // runBuilder reads the secret and salt out of ee-builder's stdout, and
  // returns null for either if the line is missing or the format shifts. At
  // Level 2 that silently produces an upload with no secret header -- the exact
  // "green upload, undecryptable workload" this change exists to stop, arrived
  // at from a different direction. At Level 1 it means no key to hand the
  // browser. astro.js has always refused to continue here; this path never did.
  if (level >= 1 && (!result.secret || !result.salt)) {
    rmSync(out, { force: true });
    throw new Error(
      `ee-builder returned no secret/salt for a Level ${level} workload. ` +
        'Refusing to upload: the content would be stored encrypted with no ' +
        'way to decrypt it.',
    );
  }

  if (dryRun) {
    logger.info(`Dry run — not uploading. Workload left at ${out}`);
    return { ...result, uploaded: false, workloadPath: out };
  }

  if (!token) {
    rmSync(out, { force: true });
    throw new Error(
      'No deploy token. Set EE_CDN_TOKEN (portal → Workload → Deploy Tokens).',
    );
  }

  const params = {
    domain,
    encryptionLevel: `level${level}`,
    fileCount: result.fileCount,
    name: name ?? domain,
    ...deployContext({ dir: src, generator }),
  };
  for (const key of METADATA) {
    if (metadata[key]) params[key] = metadata[key];
  }

  // Content already stored at this level for this project is deployed as it
  // is stored, not uploaded again (#560): a rebuilt Level 1 or 2 package has
  // new random bytes, which the control plane refuses under the same hash.
  let published;
  try {
    published = await publishWorkload({
      filePath: out,
      hash: result.hash,
      level,
      controlPlane,
      token,
      params,
      // Level 2 only -- see secretHeader in upload.js. This path forwarded no
      // secret material at all, so a `level: 2` site deploy uploaded ciphertext
      // the edge could never decrypt (#262).
      secret: level === 2 ? result.secret : null,
      // Level 1: the key from the content's first deploy, which must open
      // what is stored for the deploy to skip the upload.
      keys: [key],
      logger,
    });
  } finally {
    rmSync(out, { force: true });
  }

  // Deliberately not "Deployed". The upload is confirmed — the domain binding
  // is not. handleWorkloadStoreRaw treats PutDomainMapping as non-fatal (it
  // logs and returns 200 regardless) and reports nothing about it in the
  // response, so a failed binding is invisible from here. Claiming a deploy on
  // that evidence is how a live 404 reads as a green build.
  logger.info(`Requested domain binding ${domain} → ${result.hash.slice(0, 16)}…`);
  logger.info(
    'Propagation takes up to ~90s (alias cache 60s, edge domain cache 30s, ' +
      'heartbeat 30s). Confirm the binding actually took with:',
  );
  logger.info(`  curl -sS -o /dev/null -w '%{http_code}\\n' https://${domain}/`);
  if (published.deployId) {
    logger.info(`Deploy ${published.deployId}. To serve it again later: ee-deploy rollback ${published.deployId}`);
  }

  if (!published.uploaded) {
    // The new package's secret and salt open nothing that is stored, so they
    // are not handed back; a Level 1 deploy returns the stored content's key.
    const { secret: _s, salt: _t, ...rest } = result;
    return { ...rest, uploaded: false, alreadyStored: true, key: published.key ?? undefined, deployId: published.deployId ?? undefined };
  }
  return { ...result, uploaded: true, deployId: published.deployId ?? undefined };
}

function resolveBuilderPath(p) {
  const abs = isAbsolute(p) ? p : resolve(process.cwd(), p);
  if (!existsSync(abs)) throw new Error(`builderPath does not exist: ${abs}`);
  return abs;
}
