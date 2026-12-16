/**
 * Preview deploys (#754): `ee-deploy --preview`, `--branch` and `--pr` store
 * and record a deploy without changing any domain, and print its addresses.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, afterEach, describe, it } from 'node:test';

import { deploySite, gitContext, previewOptions } from '../src/deploy.js';
import { deployAddresses } from '../src/upload.js';

const HASH = 'a'.repeat(64);
const SHA = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const scratch = mkdtempSync(join(tmpdir(), 'ee-preview-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A site, and a stand-in ee-builder that records its arguments. */
function setup() {
  const d = join(scratch, `t-${n++}`);
  mkdirSync(join(d, 'site'), { recursive: true });
  writeFileSync(join(d, 'site', 'index.html'), '<h1>hi</h1>');
  const bin = join(d, 'fake-ee-builder');
  writeFileSync(
    bin,
    `#!/bin/sh\n[ "$1" = "-h" ] && { printf '  -images string\\n  -image-hosts string\\n  -image-report string\\n  -image-max-width int\\n'; exit 0; }\necho "$@" > "${join(d, 'args.txt')}"\nout=""\nwhile [ $# -gt 0 ]; do [ "$1" = "-out" ] && out="$2"; shift; done\n` +
      `[ -n "$out" ] && printf 'bytes' > "$out"\necho "Content hash: ${HASH}"\necho "Files: 1"\n`,
    { mode: 0o755 },
  );
  return { dir: join(d, 'site'), bin, cache: join(d, 'cache') };
}

/** A control plane that records each request and answers a deploy with addresses. */
function controlPlane(answer = {}) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    const reply = (code, body) => ({
      ok: code >= 200 && code < 300,
      status: code,
      statusText: 'OK',
      text: async () => JSON.stringify(body),
    });
    if (u.pathname.endsWith('/api/limits')) return reply(404, {});
    calls.push({ path: u.pathname, query: u.searchParams, method: opts.method ?? 'GET' });
    if (u.pathname.endsWith('/status')) return reply(200, { hash: HASH, stored: false });
    if (u.pathname.endsWith('/store-raw')) return reply(200, { deployId: 'dep_x', ...answer });
    return reply(404, {});
  };
  return { calls, upload: () => calls.find((c) => c.path.endsWith('/store-raw')) };
}

const quiet = { info() {}, warn() {} };
const recording = () => {
  const lines = [];
  return { lines, info: (m) => lines.push(m), warn: (m) => lines.push(m) };
};

describe('a preview deploy', () => {
  it('sends no domain, names the pull request, and returns its addresses', async () => {
    const s = setup();
    const cp = controlPlane({
      previewUrl: 'https://deplabel.trueedge.dev/',
      previewAliasUrl: 'https://prlabel.trueedge.dev/',
    });
    const log = recording();
    const r = await deploySite({
      dir: s.dir, preview: { pr: '42' }, builderPath: s.bin, cacheDir: s.cache, token: 't',
      git: { commit: HEAD, branch: 'feature' }, logger: log,
    });
    const q = cp.upload().query;
    assert.equal(q.has('domain'), false, 'a preview leaves the domain unchanged');
    assert.equal(q.has('name'), false);
    assert.equal(q.get('previewPr'), '42');
    assert.equal(q.get('commit'), HEAD);
    assert.equal(q.get('branch'), 'feature');
    assert.equal(r.previewUrl, 'https://deplabel.trueedge.dev/');
    assert.equal(r.previewAliasUrl, 'https://prlabel.trueedge.dev/');
    assert.ok(log.lines.some((l) => l.includes('pull request #42: https://prlabel.trueedge.dev/')));
    assert.ok(log.lines.some((l) => l.includes('No domain was changed')));
    assert.ok(!log.lines.some((l) => l.includes('domain binding')), 'says nothing about a binding');
  });

  it('a branch preview names its branch, whatever the checkout says', async () => {
    const s = setup();
    const cp = controlPlane({ previewAliasUrl: 'https://brlabel.trueedge.dev/' });
    await deploySite({
      dir: s.dir, preview: { branch: 'feature/nav' }, builderPath: s.bin, cacheDir: s.cache, token: 't',
      git: { commit: undefined, branch: 'main' }, logger: quiet,
    });
    const q = cp.upload().query;
    assert.equal(q.get('previewBranch'), 'feature/nav');
    assert.equal(q.get('branch'), 'feature/nav');
    assert.equal(q.has('previewPr') || q.has('domain') || q.has('commit'), false);
  });

  it('a deploy-only preview names no branch or pull request', async () => {
    const s = setup();
    const cp = controlPlane({ previewUrl: 'https://deplabel.trueedge.dev/' });
    const log = recording();
    const r = await deploySite({ dir: s.dir, preview: true, builderPath: s.bin, cacheDir: s.cache, token: 't', git: {}, logger: log });
    const q = cp.upload().query;
    assert.equal(q.has('domain') || q.has('previewBranch') || q.has('previewPr'), false);
    assert.equal(r.previewUrl, 'https://deplabel.trueedge.dev/');
    assert.equal(r.previewAliasUrl, undefined);
  });

  it('warns when the control plane returns no preview address', async () => {
    const s = setup();
    controlPlane({});
    const log = recording();
    await deploySite({ dir: s.dir, preview: true, builderPath: s.bin, cacheDir: s.cache, token: 't', git: {}, logger: log });
    assert.ok(log.lines.some((l) => l.includes('returned no preview address')));
  });

  it('a deploy to a domain still sends it, and prints its own preview', async () => {
    const s = setup();
    const cp = controlPlane({ previewUrl: 'https://deplabel.trueedge.dev/' });
    const log = recording();
    await deploySite({ dir: s.dir, domain: 'blog.example.com', builderPath: s.bin, cacheDir: s.cache, token: 't', git: {}, logger: log });
    const q = cp.upload().query;
    assert.equal(q.get('domain'), 'blog.example.com');
    assert.equal(q.get('name'), 'blog.example.com');
    assert.ok(log.lines.some((l) => l.includes('Preview of this deploy: https://deplabel.trueedge.dev/')));
  });
});

describe('preview options', () => {
  it('needs a domain or a preview, and not both', () => {
    assert.throws(() => previewOptions({}), /domain is required/);
    assert.throws(() => previewOptions({ domain: 'x.com', preview: true }), /changes no domain/);
    assert.throws(() => previewOptions({ domain: 'x.com', preview: { pr: '1' } }), /changes no domain/);
    assert.equal(previewOptions({ domain: 'x.com' }), null);
  });

  it('checks branch and pull request as the control plane does', () => {
    assert.deepEqual(previewOptions({ preview: { pr: 7 } }), { pr: '7' });
    for (const bad of ['0', '07', '-1', '1.5', 'abc', '12345678901', '']) {
      assert.throws(() => previewOptions({ preview: { pr: bad } }), /number/, bad);
    }
    assert.deepEqual(previewOptions({ preview: { branch: 'feature/é' } }), { branch: 'feature/é' });
    assert.throws(() => previewOptions({ preview: { branch: '' } }), /branch/);
    assert.throws(() => previewOptions({ preview: { branch: 'a\nb' } }), /branch/);
    assert.throws(() => previewOptions({ preview: { branch: 'x'.repeat(256) } }), /branch/);
    assert.throws(() => previewOptions({ preview: { branch: 'a', pr: '1' } }), /not both/);
    // C1 controls, the replacement character and a lone surrogate, as the
    // control plane refuses them.
    for (const bad of ['a\u0085b', 'a\u009fb', 'a\ufffdb', 'a\ud800b', 'a\u007fb']) {
      assert.throws(() => previewOptions({ preview: { branch: bad } }), /branch/, JSON.stringify(bad));
    }
  });
});

describe('the commit and branch a run records', () => {
  it('reads GitHub Actions, and nothing elsewhere', () => {
    assert.deepEqual(gitContext({}), { commit: undefined, branch: undefined });
    assert.deepEqual(
      gitContext({ GITHUB_ACTIONS: 'true', GITHUB_SHA: SHA.toUpperCase(), GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main' }),
      { commit: SHA, branch: 'main' },
    );
    // A tag is not a branch.
    assert.equal(gitContext({ GITHUB_ACTIONS: 'true', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v1' }).branch, undefined);
  });

  it('on a pull request, uses the head commit and branch, not the merge commit', () => {
    const env = {
      GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: '/event.json',
      GITHUB_SHA: SHA, GITHUB_HEAD_REF: 'feature', GITHUB_REF_NAME: '42/merge', GITHUB_REF_TYPE: 'branch',
    };
    assert.deepEqual(gitContext(env, () => ({ pull_request: { head: { sha: HEAD } } })), { commit: HEAD, branch: 'feature' });
    assert.equal(gitContext(env, () => { throw new Error('unreadable'); }).commit, undefined);
  });
});

describe('deploy addresses from a response', () => {
  it('keeps only https addresses', () => {
    assert.deepEqual(deployAddresses({ deployId: 'dep_1', previewUrl: 'https://a.trueedge.dev/', previewAliasUrl: 'javascript:x' }),
      { deployId: 'dep_1', previewUrl: 'https://a.trueedge.dev/', previewAliasUrl: null });
    assert.deepEqual(deployAddresses(null), { deployId: null, previewUrl: null, previewAliasUrl: null });
  });
});

describe('ee-deploy', () => {
  const bin = fileURLToPath(new URL('../bin/ee-deploy.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [bin, scratch, ...args], { encoding: 'utf8', env: { ...process.env, EE_CDN_TOKEN: 't' } });

  it('refuses --domain with a preview, both --branch and --pr, and no destination', () => {
    for (const [args, msg] of [
      [['--domain', 'x.com', '--pr', '1'], /changes no domain/],
      [['--domain', 'x.com', '--preview'], /changes no domain/],
      [['--branch', 'a', '--pr', '1'], /one or the other/],
      [[], /--domain is required/],
      [['--pr', '01'], /number/],
    ]) {
      const r = run(...args);
      assert.equal(r.status, 2, args.join(' '));
      assert.match(r.stderr, msg, args.join(' '));
    }
  });
});

describe('a preview and a build ID', () => {
  it('never sends the build, whose domain the control plane would bind', async () => {
    const s = setup();
    const cp = controlPlane({ previewAliasUrl: 'https://prlabel.trueedge.dev/' });
    const log = recording();
    await deploySite({
      dir: s.dir, preview: { pr: '9' }, builderPath: s.bin, cacheDir: s.cache, token: 't', git: {},
      metadata: { projectId: 'proj_a', buildId: 'build_1' }, logger: log,
    });
    const q = cp.upload().query;
    assert.equal(q.has('buildId'), false);
    assert.equal(q.has('domain'), false);
    assert.equal(q.get('projectId'), 'proj_a');
    assert.ok(log.lines.some((l) => l.includes('build ID is not sent')));
  });

  it('a deploy to a domain still sends it', async () => {
    const s = setup();
    const cp = controlPlane({});
    await deploySite({
      dir: s.dir, domain: 'x.com', builderPath: s.bin, cacheDir: s.cache, token: 't', git: {},
      metadata: { buildId: 'build_1' }, logger: quiet,
    });
    assert.equal(cp.upload().query.get('buildId'), 'build_1');
  });
});

describe('packaging a preview', () => {
  const args = (s) => readFileSync(join(s.dir, '..', 'args.txt'), 'utf8');

  it('packages with --site-domain, and never sends it', async () => {
    const s = setup();
    const cp = controlPlane({ previewUrl: 'https://deplabel.trueedge.dev/' });
    await deploySite({ dir: s.dir, preview: true, siteDomain: 'blog.example.com', builderPath: s.bin, cacheDir: s.cache, token: 't', git: {}, logger: quiet });
    assert.match(args(s), /-domain blog\.example\.com/);
    assert.equal(cp.upload().query.has('domain'), false);
  });

  it('warns about images on a preview with no --site-domain, and not with one', async () => {
    for (const [siteDomain, warned] of [[null, true], ['blog.example.com', false]]) {
      const s = setup();
      controlPlane({ previewUrl: 'https://deplabel.trueedge.dev/' });
      const log = recording();
      await deploySite({ dir: s.dir, preview: true, siteDomain, images: 'webp', builderPath: s.bin, cacheDir: s.cache, token: 't', git: {}, logger: log });
      assert.equal(log.lines.some((l) => l.includes('no --site-domain')), warned, String(siteDomain));
      assert.match(args(s), /-images webp/);
    }
  });
});

describe('ee-deploy --site-domain', () => {
  const bin = fileURLToPath(new URL('../bin/ee-deploy.js', import.meta.url));

  it('refuses --site-domain without a preview', () => {
    const r = spawnSync(process.execPath, [bin, scratch, '--domain', 'x.com', '--site-domain', 'x.com'], { encoding: 'utf8', env: { ...process.env, EE_CDN_TOKEN: 't' } });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--site-domain is for a preview/);
  });
});

describe('ee-deploy --quiet --dry-run on a preview', () => {
  it('prints the hash and succeeds, as a dry run uploads nothing', () => {
    const d = mkdtempSync(join(scratch, 'dry-'));
    mkdirSync(join(d, 'site'));
    writeFileSync(join(d, 'site', 'index.html'), '<h1>hi</h1>');
    const fake = join(d, 'fake-ee-builder');
    writeFileSync(fake, `#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do [ "$1" = "-out" ] && out="$2"; shift; done\n[ -n "$out" ] && printf 'bytes' > "$out"\necho "Content hash: ${HASH}"\necho "Files: 1"\n`, { mode: 0o755 });
    const bin = fileURLToPath(new URL('../bin/ee-deploy.js', import.meta.url));
    const r = spawnSync(process.execPath, [bin, join(d, 'site'), '--pr', '3', '--dry-run', '-q', '--builder', fake, '--cache-dir', join(d, 'c')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), HASH);
  });
});

describe('notices a script sees (#1274, #1277)', () => {
  const warnOnly = () => {
    const lines = [];
    return { lines, info() {}, warn: (m) => lines.push(m) };
  };

  it('a dropped build ID is a warning, so --quiet still shows it', async () => {
    const s = setup();
    controlPlane({ previewAliasUrl: 'https://prlabel.trueedge.dev/' });
    const log = warnOnly();
    await deploySite({ dir: s.dir, preview: { pr: '9' }, builderPath: s.bin, cacheDir: s.cache, token: 't', git: {}, metadata: { buildId: 'b' }, logger: log });
    assert.ok(log.lines.some((l) => l.includes('build ID is not sent')));
  });

  it('warns when a branch or pull request gets no address of its own', async () => {
    for (const preview of [{ pr: '9' }, { branch: 'feat' }]) {
      const s = setup();
      controlPlane({ previewUrl: 'https://deplabel.trueedge.dev/' });
      const log = warnOnly();
      await deploySite({ dir: s.dir, preview, builderPath: s.bin, cacheDir: s.cache, token: 't', git: {}, logger: log });
      assert.ok(log.lines.some((l) => l.includes('No address was made for') && l.includes('project-scoped')), JSON.stringify(preview));
    }
    // Not for a deploy-only preview, which asks for no such address.
    const s = setup();
    controlPlane({ previewUrl: 'https://deplabel.trueedge.dev/' });
    const log = warnOnly();
    await deploySite({ dir: s.dir, preview: true, builderPath: s.bin, cacheDir: s.cache, token: 't', git: {}, logger: log });
    assert.equal(log.lines.length, 0);
  });
});

describe('ee-deploy --quiet against a control plane', () => {
  const bin = fileURLToPath(new URL('../bin/ee-deploy.js', import.meta.url));

  /** Run ee-deploy against a local control plane answering store-raw with answer. */
  async function quietRun(args, answer, { detect = false } = {}) {
    const server = createServer((req, res) => {
      const path = new URL(req.url, 'http://x').pathname;
      req.resume();
      req.on('end', () => {
        if (path.endsWith('/store-raw')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ deployId: 'dep_x', ...answer }));
        } else if (path.endsWith('/status')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ hash: HASH, stored: false }));
        } else {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const s = setup();
    // detect: no directory is named, so ee-deploy finds a Hugo site's public/.
    let cwd;
    if (detect) {
      cwd = join(s.dir, '..', 'hugo-site');
      mkdirSync(join(cwd, 'public'), { recursive: true });
      writeFileSync(join(cwd, 'hugo.toml'), 'title = "x"\n');
      writeFileSync(join(cwd, 'public', 'index.html'), '<h1>hi</h1>');
    }
    try {
      return await new Promise((resolve) => {
        const child = spawn(process.execPath, [bin, ...(detect ? [] : [s.dir]), ...args, '-q', '--builder', s.bin, '--cache-dir', s.cache,
          '--control-plane', `http://127.0.0.1:${server.address().port}`, '--project', 'proj_a'],
        { cwd, env: { ...process.env, EE_CDN_TOKEN: 't', GITHUB_ACTIONS: '' } });
        child.stdout.setEncoding('utf8');
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('close', (status) => resolve({ status, stdout: stdout.trim(), rawStdout: stdout, stderr }));
      });
    } finally {
      server.close();
    }
  }

  it('prints only the address when it finds the output folder itself', async () => {
    const r = await quietRun(['--pr', '5'], { previewAliasUrl: 'https://pr.trueedge.dev/' }, { detect: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.rawStdout, 'https://pr.trueedge.dev/\n');
    assert.match(r.stderr, /Deploying \.\/public \(detected: Hugo\)/);
  });

  it('prints the pull request\'s address', async () => {
    const r = await quietRun(['--pr', '5'], { previewUrl: 'https://dep.trueedge.dev/', previewAliasUrl: 'https://pr.trueedge.dev/' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'https://pr.trueedge.dev/');
  });

  it('fails, printing nothing, when the pull request got no address', async () => {
    const r = await quietRun(['--pr', '5'], { previewUrl: 'https://dep.trueedge.dev/' });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /no address for the branch or pull request/);
    assert.match(r.stderr, /No address was made for pull request #5/);
  });

  it('a deploy-only preview prints its own address', async () => {
    const r = await quietRun(['--preview'], { previewUrl: 'https://dep.trueedge.dev/' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'https://dep.trueedge.dev/');
  });

  it('fails when previews are off', async () => {
    const r = await quietRun(['--preview'], {});
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /no preview address/);
  });

  it('shows a dropped build ID under --quiet', async () => {
    const r = await quietRun(['--pr', '5', '--build', 'b_1'], { previewAliasUrl: 'https://pr.trueedge.dev/' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /build ID is not sent/);
  });
});
