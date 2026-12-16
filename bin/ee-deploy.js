#!/usr/bin/env node
/**
 * ee-deploy — publish any directory of static files to the Evolving Edge CDN.
 *
 * Framework-agnostic by design. Astro has an integration; everything else —
 * Hugo, Eleventy, Jekyll, Zola, Publii, hand-written HTML — comes through here:
 *
 *   ee-deploy ./public --domain blog.example.com --project proj_abc
 *   ee-deploy ./public --pr 42 --project proj_abc      (a preview; no domain moves)
 *
 * Publii specifically: set deployment to "Manual", which writes the site to a
 * folder, then point this at that folder.
 */
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';

import { deploySite, previewOptions } from '../src/deploy.js';
import { DEFAULT_CONTROL_PLANE, IMAGE_FORMATS, parseImageMaxWidth } from '../src/builder.js';
import { detectOutputDir } from '../src/detect.js';
import { HISTORY_COMMANDS, runHistoryCommand } from '../src/history-cli.js';

const { version } = createRequire(import.meta.url)('../package.json');

const USAGE = `
ee-deploy — publish a directory to the Evolving Edge CDN

USAGE
  ee-deploy [directory] --domain <host> [options]
  ee-deploy [directory] --preview | --branch <name> | --pr <number> [options]
  ee-deploy history | rollback <deploy> | promote <deploy>
                         Earlier deploys, and serving one again without
                         rebuilding. \`ee-deploy rollback --help\` for more.

WHERE IT GOES (one of)
  --domain, -d <host>    Hostname the edge serves this workload as
  --preview              Store and record the deploy without changing any
                         domain, and print its preview address. Previews open
                         for members of the project, after signing in.
  --branch <name>        A preview at the branch's own address, which moves to
                         the newest deploy of that branch. Implies --preview
  --pr <number>          The same for a pull request. Implies --preview
  --site-domain <host>   A preview's production host, used only to package it
                         as a deploy to that domain would be (with --images,
                         absolute URLs on it are converted). Never bound.

DIRECTORY
  [directory]            Built site to publish (e.g. ./public, ./dist, ./_site).
                         Optional: without it, the output folder is detected
                         from the project (Astro, Next.js static export, Nuxt,
                         SvelteKit, Docusaurus, VitePress, Gatsby, Hexo,
                         Eleventy, Hugo, Jekyll, MkDocs, mdBook, Sphinx, Zola,
                         Vite). Nothing is guessed: if detection is unsure,
                         it says what it found and asks.

OPTIONS
  --project <id>         Project ID (proj_…). Required if your token is
                         project-scoped, which it should be.
  --name <name>          Workload name. Defaults to the domain.
                         In GitHub Actions the deploy also records its commit
                         and branch, from what Actions sets.
  --level <0|1|2>        Encryption level. Default 0 (public static site).
  --key <key>            Level 1 only: the key from this content's first deploy
                         (the value after #key=). When the content is already
                         stored, the deploy uses what is stored instead of
                         uploading, and needs this key to open it.
                         Defaults to $EE_CDN_LEVEL1_KEY
  --token <token>        Deploy token. Defaults to $EE_CDN_TOKEN.
  --control-plane <url>  Default ${DEFAULT_CONTROL_PLANE}
  --build <id>           Build config ID, for server-side defaults
  --org <id>             Organisation ID
  --trailing-slash       Redirect /about to /about/ (writes "# ee:trailing-slash on"
                         into _redirects; the site's own setting wins)
  --clean-urls           Serve /about from about.html (writes "# ee:clean-urls on")
  --images <format>      Convert JPEG and PNG images to webp or avif while
                         packaging, rewriting every reference to them; "off"
                         overrides ee.jsonc. Needs an ee-builder with the
                         -images flag (ee-builder -h lists it)
  --image-host <host>    Another host the site is served from, so absolute
                         URLs on it count as the site's own. Repeatable;
                         --domain always counts
  --image-report <path>  Write the conversion report as JSON to <path>
  --image-max-width <px> Scale JPEG and PNG images wider than <px> down to
                         that width before packaging, keeping their names and
                         formats. Changes the deployed image files; off unless
                         given. Needs an ee-builder with -image-max-width
  --builder <path>       Use a local ee-builder instead of downloading one
  --builder-version <v>  Pin the ee-builder version instead of "latest".
                         Defaults to $EE_BUILDER_VERSION
  --lockfile <path>      Builder checksum lockfile. Default .ee-builder-lock.json
  --cache-dir <path>     Where to keep the downloaded ee-builder.
                         Default $XDG_CACHE_HOME/evolving-edge or ~/.cache/evolving-edge
  --dry-run              Package but do not upload; leaves the .ee on disk
  --quiet, -q            Errors only
  --version, -v
  --help, -h

ENVIRONMENT
  EE_CDN_TOKEN           Deploy token, from the portal (Workload → Deploy Tokens)
  EE_CDN_PROJECT_ID      Default for --project
  EE_CDN_BUILD_ID        Default for --build
  EE_BUILDER_VERSION     Default for --builder-version
  EE_CDN_LEVEL1_KEY      Default for --key

EXAMPLES
  ee-deploy ./public --domain blog.example.com --project proj_abc
  ee-deploy ./_site  --domain example.com --dry-run
  ee-deploy ./public --pr 42 --project proj_abc
  ee-deploy ./public --branch feature/new-nav --project proj_abc
  ee-deploy ./output --domain blog.example.com --images webp --image-host www.example.com
  ee-deploy ./output --domain blog.example.com --image-max-width 2560
`;

function fail(message, { usage = false } = {}) {
  console.error(`ee-deploy: ${message}`);
  if (usage) console.error('\nRun `ee-deploy --help` for usage.');
  process.exit(2);
}

// history, rollback and promote (#752). A directory with one of these names
// is deployed as ./history.
const command = process.argv[2];
if (HISTORY_COMMANDS.has(command)) {
  process.exit(await runHistoryCommand(command, process.argv.slice(3)));
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      domain: { type: 'string', short: 'd' },
      preview: { type: 'boolean', default: false },
      branch: { type: 'string' },
      'site-domain': { type: 'string' },
      pr: { type: 'string' },
      project: { type: 'string' },
      name: { type: 'string' },
      level: { type: 'string' },
      key: { type: 'string' },
      token: { type: 'string' },
      'control-plane': { type: 'string' },
      build: { type: 'string' },
      org: { type: 'string' },
      builder: { type: 'string' },
      'builder-version': { type: 'string' },
      'trailing-slash': { type: 'boolean', default: false },
      'clean-urls': { type: 'boolean', default: false },
      images: { type: 'string' },
      'image-host': { type: 'string', multiple: true },
      'image-report': { type: 'string' },
      'image-max-width': { type: 'string' },
      lockfile: { type: 'string' },
      'cache-dir': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      quiet: { type: 'boolean', short: 'q', default: false },
      version: { type: 'boolean', short: 'v', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
} catch (err) {
  fail(err.message, { usage: true });
}

const { values: opts, positionals } = parsed;

if (opts.help) {
  console.log(USAGE.trim());
  process.exit(0);
}
if (opts.version) {
  console.log(version);
  process.exit(0);
}

let dir = positionals[0];
if (positionals.length === 0) {
  try {
    const found = detectOutputDir(process.cwd());
    dir = found.dir;
    // Quiet, stdout carries only the hash or the preview's address, which
    // a script (the GitHub Action) reads whole.
    (opts.quiet ? console.error : console.log)(`Deploying ./${found.rel} (detected: ${found.label})`);
  } catch (err) {
    fail(err.message);
  }
}
if (positionals.length > 1) {
  fail(`expected one directory, got ${positionals.length}: ${positionals.join(', ')}`);
}

const domain = opts.domain;
// --branch and --pr are previews too (#754): they never point at production.
const preview = opts.branch !== undefined ? { branch: opts.branch }
  : opts.pr !== undefined ? { pr: opts.pr }
  : opts.preview ? true : null;
if (opts.branch !== undefined && opts.pr !== undefined) fail('--branch and --pr: name one or the other', { usage: true });
if (opts['site-domain'] !== undefined && !preview) fail('--site-domain is for a preview; a deploy to a domain packages with --domain', { usage: true });
try {
  previewOptions({ domain, preview });
} catch (err) {
  fail(err.message.replace('A domain is required', '--domain is required'), { usage: true });
}

if (opts.images !== undefined && !IMAGE_FORMATS.has(opts.images)) {
  fail(`--images must be webp, avif or off (got "${opts.images}")`, { usage: true });
}

if (opts['image-max-width'] !== undefined) {
  try {
    parseImageMaxWidth(opts['image-max-width']);
  } catch (err) {
    fail(`--${err.message.replace(/^image max width/, 'image-max-width')}`, { usage: true });
  }
}

const level = opts.level === undefined ? 0 : Number(opts.level);
if (!Number.isInteger(level) || level < 0 || level > 2) {
  fail(`--level must be 0, 1 or 2 (got "${opts.level}")`);
}
if (opts.key !== undefined && level !== 1) {
  fail('--key is a Level 1 key, and this deploy is not --level 1', { usage: true });
}

// A project-scoped token uploading without a project ID is refused by the
// control plane with a 403 that is easy to misread. Say so before the round
// trip rather than after.
const projectId = opts.project ?? process.env.EE_CDN_PROJECT_ID;
if (!projectId && !opts['dry-run']) {
  console.error(
    'ee-deploy: warning — no --project and no EE_CDN_PROJECT_ID. If your token\n' +
      '           is project-scoped the control plane will reject this with a 403.',
  );
}

// Packaging takes time and prints a content hash, which reads like progress.
// A missing token is only discovered at upload, so check it up front.
if (!opts['dry-run'] && !(opts.token ?? process.env.EE_CDN_TOKEN)) {
  fail('No deploy token. Set EE_CDN_TOKEN (portal → Workload → Deploy Tokens) or pass --token.');
}

const logger = opts.quiet
  ? { info() {}, warn: console.warn }
  : { info: (m) => console.log(m), warn: (m) => console.warn(m) };

try {
  const result = await deploySite({
    dir,
    trailingSlash: opts['trailing-slash'],
    cleanUrls: opts['clean-urls'],
    images: opts.images ?? null,
    imageHosts: opts['image-host'] ?? [],
    imageReport: opts['image-report'] ?? null,
    imageMaxWidth: opts['image-max-width'] ?? null,
    builderVersion: opts['builder-version'] ?? process.env.EE_BUILDER_VERSION ?? 'latest',
    domain,
    preview,
    siteDomain: opts['site-domain'] ?? null,
    name: opts.name,
    level,
    key: level === 1 ? (opts.key ?? process.env.EE_CDN_LEVEL1_KEY ?? null) : null,
    controlPlane: opts['control-plane'] ?? DEFAULT_CONTROL_PLANE,
    token: opts.token ?? process.env.EE_CDN_TOKEN,
    dryRun: opts['dry-run'],
    builderPath: opts.builder ?? null,
    lockfilePath: opts.lockfile ?? '.ee-builder-lock.json',
    ...(opts['cache-dir'] ? { cacheDir: opts['cache-dir'] } : {}),
    metadata: {
      projectId,
      orgId: opts.org,
      buildId: opts.build ?? process.env.EE_CDN_BUILD_ID,
    },
    logger,
  });
  // Quiet: the hash, or a preview's address, for a script to read. A preview
  // without the address it asked for prints nothing and fails, so a script
  // never posts a hash, or a one-deploy link as a branch's or pull request's
  // address (#1277).
  if (opts.quiet) {
    const wantsAlias = preview && preview !== true;
    const address = wantsAlias ? result.previewAliasUrl : result.previewUrl;
    // A dry run uploads nothing and so has no address: the hash, as always.
    if (!preview || opts['dry-run']) console.log(result.hash);
    else if (address) console.log(address);
    else {
      console.error(`ee-deploy: the deploy was stored, but the control plane returned no ${wantsAlias ? 'address for the branch or pull request' : 'preview address'}.`);
      process.exit(1);
    }
  }
  process.exit(0);
} catch (err) {
  console.error(`ee-deploy: ${err.message}`);
  process.exit(1);
}
