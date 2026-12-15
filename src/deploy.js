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
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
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
  preview = null,
  siteDomain = null,
  git = gitContext(),
  logger = console,
}) {
  const src = isAbsolute(dir) ? dir : resolve(process.cwd(), dir);
  if (!existsSync(src) || !statSync(src).isDirectory()) {
    throw new Error(`Not a directory: ${src}`);
  }
  const pv = previewOptions({ domain, preview });
  // The host the site is served from, for packaging only: with images on,
  // ee-builder rewrites absolute URLs on it, so a preview packaged without it
  // differs from the deploy to the domain. A preview binds no domain, so it
  // names the host with siteDomain (--site-domain); it is never sent.
  const packDomain = domain ?? siteDomain ?? null;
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
  if (pv && imgs && !packDomain) {
    logger.warn(
      'Preview with image conversion and no --site-domain: absolute URLs on the site\'s own host are not ' +
        'converted, so this package can differ from a deploy to the domain. Pass --site-domain <host>.',
    );
  }
  const result = runBuilder(bin, { src, out, level, domain: packDomain, images: imgs });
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
    domain, // never set on a preview: previewOptions refuses it
    encryptionLevel: `level${level}`,
    fileCount: result.fileCount,
    name: name ?? domain,
    ...deployContext({ dir: src, generator }),
    ...previewParams(pv),
    // The deploy record's commit and branch, when the run knows them. A
    // branch preview names its branch, whatever the checkout says.
    commit: git.commit,
    branch: pv?.branch ?? git.branch,
  };
  for (const key of METADATA) {
    if (metadata[key]) params[key] = metadata[key];
  }
  if (pv && params.buildId) {
    // Given a build and no domain, the control plane fills in the build's
    // domain and binds it: a preview would move the live site. So a preview
    // never names its build (#754).
    delete params.buildId;
    // warn, not info: --quiet keeps warnings (stderr), and quiet CI is where
    // EE_CDN_BUILD_ID is most likely set (#1274).
    logger.warn('Preview: the build ID is not sent, since it would bind the build\'s domain.');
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

  if (pv) {
    // A preview moves no domain: say where it is, not that anything is live.
    logger.info(`Preview deploy${published.deployId ? ` ${published.deployId}` : ''} stored. No domain was changed.`);
    if (published.previewAliasUrl) {
      logger.info(`Preview for ${pv.branch ? `branch ${pv.branch}` : `pull request #${pv.pr}`}: ${published.previewAliasUrl}`);
    }
    if (published.previewUrl) logger.info(`Preview of this deploy: ${published.previewUrl}`);
    if ((pv.branch || pv.pr) && !published.previewAliasUrl) {
      // The deploy's own address doesn't follow later pushes (#1277).
      logger.warn(
        `No address was made for ${pv.branch ? `branch ${pv.branch}` : `pull request #${pv.pr}`}, ` +
          'so no link follows its later pushes. The control plane makes one only for a project-scoped deploy ' +
          'token in a workspace; check EE_CDN_TOKEN is the project\'s token, and EE_CDN_PROJECT_ID (--project).',
      );
    }
    if (!published.previewUrl && !published.previewAliasUrl) {
      logger.warn('The control plane returned no preview address: previews may not be turned on for it.');
    }
    logger.info('Previews are for members of the project: sign in to the portal to open them.');
    return finish(result, published);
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
  if (published.previewUrl) logger.info(`Preview of this deploy: ${published.previewUrl}`);
  return finish(result, published);
}

/** The result deploySite returns, from the package and what publishing said. */
function finish(result, published) {
  const addresses = {
    deployId: published.deployId ?? undefined,
    previewUrl: published.previewUrl ?? undefined,
    previewAliasUrl: published.previewAliasUrl ?? undefined,
  };
  if (!published.uploaded) {
    // The new package's secret and salt open nothing that is stored, so they
    // are not handed back; a Level 1 deploy returns the stored content's key.
    const { secret: _s, salt: _t, ...rest } = result;
    return { ...rest, uploaded: false, alreadyStored: true, key: published.key ?? undefined, ...addresses };
  }
  return { ...result, uploaded: true, ...addresses };
}

/**
 * A preview deploy's options (#754), checked: null for a deploy to a domain.
 * `preview` is true for a deploy-only preview, or { branch } or { pr } for a
 * branch's or pull request's address, which never points at production, so
 * it can't be combined with a domain.
 */
export function previewOptions({ domain = null, preview = null } = {}) {
  if (!preview) {
    if (!domain) throw new Error('A domain is required — it is what the edge serves this workload as. For a preview, use --preview, --branch or --pr.');
    return null;
  }
  if (domain) throw new Error('A preview deploy changes no domain: drop --domain, or drop --preview, --branch and --pr.');
  const { branch = null, pr = null } = preview === true ? {} : preview;
  if (branch != null && pr != null) throw new Error('Name a branch or a pull request, not both.');
  if (branch != null) {
    // The control plane's rule: at most 255 bytes of UTF-8, valid, with no
    // control characters (C0, DEL or C1) and no replacement character.
    if (typeof branch !== 'string' || branch === '' || !branch.isWellFormed() || Buffer.byteLength(branch) > 255 || /[\u0000-\u001f\u007f-\u009f\ufffd]/.test(branch)) {
      throw new Error(`Not a branch name: ${JSON.stringify(branch)}`);
    }
    return { branch };
  }
  if (pr != null) {
    const s = String(pr);
    if (!/^[1-9][0-9]{0,9}$/.test(s)) throw new Error(`A pull request is a number (got ${JSON.stringify(s)})`);
    return { pr: s };
  }
  return {};
}

function previewParams(pv) {
  if (!pv) return {};
  if (pv.branch) return { previewBranch: pv.branch };
  if (pv.pr) return { previewPr: pv.pr };
  return {};
}

/**
 * The commit and branch of this run, for the deploy record, from what GitHub
 * Actions sets; nothing elsewhere. No git command is run. On a pull request
 * GITHUB_SHA is GitHub's temporary merge commit, so the head commit is read
 * from the event payload instead.
 */
export function gitContext(env = process.env, readEvent = (p) => JSON.parse(readFileSync(p, 'utf8'))) {
  if (!env.GITHUB_ACTIONS) return { commit: undefined, branch: undefined };
  let sha = env.GITHUB_SHA;
  if ((env.GITHUB_EVENT_NAME ?? '').startsWith('pull_request') && env.GITHUB_EVENT_PATH) {
    try {
      sha = readEvent(env.GITHUB_EVENT_PATH)?.pull_request?.head?.sha;
    } catch {
      sha = undefined;
    }
  }
  const commit = /^[0-9a-f]{40}$/i.test(sha ?? '') ? sha.toLowerCase() : undefined;
  // On a pull request GITHUB_REF_NAME is "<n>/merge"; the head branch is
  // GITHUB_HEAD_REF. On a push it is the branch, when the ref is a branch.
  const branch = env.GITHUB_HEAD_REF || (env.GITHUB_REF_TYPE === 'branch' ? env.GITHUB_REF_NAME : undefined) || undefined;
  return { commit, branch };
}

function resolveBuilderPath(p) {
  const abs = isAbsolute(p) ? p : resolve(process.cwd(), p);
  if (!existsSync(abs)) throw new Error(`builderPath does not exist: ${abs}`);
  return abs;
}
