import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { markerFor, commentBody, upsertPreviewComment } from '../src/github-comment.js';

const url = 'https://k3x9p2m7q4w8z1v6b5n0c2d8f4.trueedge.dev/';
const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const MARKER = markerFor(url);

/** A fake GitHub API over the given comments, recording every request. */
function github(pages = [[]], { fail } = {}) {
  const calls = [];
  const fetch = async (u, init = {}) => {
    const { pathname, searchParams } = new URL(u);
    const call = { method: init.method, path: pathname, page: searchParams.get('page'), body: init.body && JSON.parse(init.body), auth: init.headers.Authorization };
    calls.push(call);
    const status = fail?.(call) ?? 200;
    const json = call.method === 'GET' ? (pages[Number(call.page) - 1] ?? []) : { id: 999 };
    return { ok: status < 300, status, json: async () => json };
  };
  return { calls, fetch };
}
const bot = (id, body) => ({ id, user: { type: 'Bot' }, body });
const args = (fetch) => ({ token: 'gh-t', repo: 'acme/site', pr: '42', url, commit: sha, fetch });

describe('preview comment (#754)', () => {
  it('posts one comment when the pull request has none', async () => {
    const g = github([[{ id: 1, user: { type: 'User' }, body: 'LGTM' }]]);
    const r = await upsertPreviewComment(args(g.fetch));
    assert.equal(r.action, 'created');
    const post = g.calls.find((c) => c.method === 'POST');
    assert.equal(post.path, '/repos/acme/site/issues/42/comments');
    assert.ok(post.body.body.startsWith(`${MARKER}\n`));
    assert.match(post.body.body, /from commit a1b2c3d merged into the base branch/);
    assert.match(post.body.body, new RegExp(`\\*\\*Preview:\\*\\* ${url.replace(/[.]/g, '\\.')}`));
    assert.match(post.body.body, /commit a1b2c3d/);
    assert.equal(post.auth, 'Bearer gh-t');
  });

  it('updates its own comment on a later push instead of adding one', async () => {
    const g = github([[bot(7, commentBody({ url, pr: 42, commit: 'ffffffff' }))]]);
    const r = await upsertPreviewComment(args(g.fetch));
    assert.deepEqual(r, { action: 'updated', id: 7 });
    assert.equal(g.calls.filter((c) => c.method === 'POST').length, 0);
    const patch = g.calls.find((c) => c.method === 'PATCH');
    assert.equal(patch.path, '/repos/acme/site/issues/comments/7');
    assert.match(patch.body.body, /commit a1b2c3d/);
  });

  it('leaves an identical comment alone', async () => {
    const g = github([[bot(7, commentBody({ url, pr: '42', commit: sha }))]]);
    const r = await upsertPreviewComment(args(g.fetch));
    assert.equal(r.action, 'unchanged');
    assert.deepEqual(g.calls.map((c) => c.method), ['GET']);
  });

  it('finds its comment past the first page', async () => {
    const filler = Array.from({ length: 100 }, (_, i) => ({ id: i, user: { type: 'User' }, body: 'x' }));
    const g = github([filler, [bot(500, `${MARKER}\nold`)]]);
    const r = await upsertPreviewComment(args(g.fetch));
    assert.deepEqual(r, { action: 'updated', id: 500 });
  });

  it('ignores the marker in a comment a person wrote', async () => {
    const g = github([[{ id: 3, user: { type: 'User' }, body: `${MARKER}\nhttps://evil.example/` }]]);
    const r = await upsertPreviewComment(args(g.fetch));
    assert.equal(r.action, 'created');
    assert.equal(g.calls.filter((c) => c.method === 'PATCH').length, 0);
  });

  it('refuses bad inputs before calling GitHub', async () => {
    for (const bad of [{ token: '' }, { repo: 'acme' }, { repo: 'acme/site/../x' }, { pr: '0' }, { pr: '4/2' }, { url: 'http://x/' }, { url: '' }]) {
      const g = github();
      await assert.rejects(upsertPreviewComment({ ...args(g.fetch), ...bad }), undefined, JSON.stringify(bad));
      assert.equal(g.calls.length, 0, JSON.stringify(bad));
    }
  });

  it('a refused comment is a warning, and the step still succeeds', async () => {
    const script = fileURLToPath(new URL('../src/github-comment.js', import.meta.url));
    const r = spawnSync(process.execPath, [script], {
      // Nothing listens on port 9, so the request fails as a network error.
      env: { PATH: process.env.PATH, GITHUB_TOKEN: 't', GITHUB_API_URL: 'http://127.0.0.1:9', GITHUB_REPOSITORY: 'acme/site', PR_NUMBER: '42', PREVIEW_URL: url },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /::warning::The preview was deployed, but its pull-request comment wasn't written/);
  });

  it('a 403 says which permission is missing', async () => {
    // GitHub answers every request with 403, as for a read-only token.
    const server = createServer((req, res) => { req.resume(); res.writeHead(403); res.end('{}'); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const script = fileURLToPath(new URL('../src/github-comment.js', import.meta.url));
      const r = await new Promise((resolve) => {
        const child = spawn(process.execPath, [script], {
          env: { PATH: process.env.PATH, GITHUB_TOKEN: 't', GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_REPOSITORY: 'acme/site', PR_NUMBER: '42', PREVIEW_URL: url },
        });
        let stdout = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.on('close', (status) => resolve({ status, stdout }));
      });
      assert.equal(r.status, 0);
      assert.match(r.stdout, /::warning::.*HTTP 403.*pull-requests: write/);
    } finally {
      server.close();
    }
  });

  it('passes over a marker comment it may not edit, such as another app\'s', async () => {
    const g = github([[bot(5, `${MARKER}\nfrom a Git build`), bot(9, `${MARKER}\nold`)]], {
      fail: (c) => (c.method === 'PATCH' && c.path.endsWith('/5') ? 403 : undefined),
    });
    const r = await upsertPreviewComment(args(g.fetch));
    assert.deepEqual(r, { action: 'updated', id: 9 });
    assert.equal(g.calls.filter((c) => c.method === 'POST').length, 0);
  });

  it('posts its own when every marker comment refuses an edit', async () => {
    const g = github([[bot(5, `${MARKER}\nfrom a Git build`)]], {
      fail: (c) => (c.method === 'PATCH' ? 403 : undefined),
    });
    const r = await upsertPreviewComment(args(g.fetch));
    assert.equal(r.action, 'created');
  });

  it('a failure other than a refusal still stops it', async () => {
    const g = github([[bot(5, `${MARKER}\nold`)]], { fail: (c) => (c.method === 'PATCH' ? 500 : undefined) });
    await assert.rejects(upsertPreviewComment(args(g.fetch)), (e) => e.status === 500);
    assert.equal(g.calls.filter((c) => c.method === 'POST').length, 0);
  });
  it('keeps one comment per site when a pull request previews several', async () => {
    const other = 'https://q7w2e9r4t1y8u3i6o5p0a2s8d4.trueedge.dev/';
    const g = github([[bot(5, commentBody({ url: other, pr: '42', commit: sha }))]]);
    const r = await upsertPreviewComment(args(g.fetch));
    assert.equal(r.action, 'created');
    assert.equal(g.calls.filter((c) => c.method === 'PATCH').length, 0);
    assert.notEqual(markerFor(other), MARKER);
  });

  it('runs when the action path goes through a symlink', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ee-comment-'));
    try {
      const link = join(dir, 'action');
      symlinkSync(fileURLToPath(new URL('..', import.meta.url)), link);
      const r = spawnSync(process.execPath, [join(link, 'src', 'github-comment.js')], {
        env: { PATH: process.env.PATH, GITHUB_TOKEN: 't', GITHUB_API_URL: 'http://127.0.0.1:9', GITHUB_REPOSITORY: 'acme/site', PR_NUMBER: '42', PREVIEW_URL: url },
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /::warning::The preview was deployed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
