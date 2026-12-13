/**
 * Tests for deploy history, rollback and promote (#752). fetch is replaced
 * with a fake control plane holding a few deploys of one domain.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { getDeploy, listDeploys, moveDeploy, planMove, formatDeploy } from '../src/history.js';
import { runHistoryCommand } from '../src/history-cli.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const CP = 'https://cp.example/';
const rec = (id, level, live, extra = {}) => ({
  id,
  projectId: 'proj_a',
  domain: 'blog.example.com',
  contentHash: `${id}-hash`.padEnd(64, '0'),
  level: `level${level}`,
  source: 'cli',
  createdAt: '2026-12-13T15:00:00.123456Z',
  live,
  ...extra,
});

/** A control plane with the given deploys; the first live one is served. */
function fakeControlPlane(deploys, { moveStatus = 200, moveBody } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const u = new URL(url);
    calls.push({ method, path: u.pathname, query: Object.fromEntries(u.searchParams), auth: init.headers?.Authorization });
    const parts = u.pathname.split('/').filter(Boolean); // api deploys <id> [action]
    if (method === 'GET' && u.pathname === '/api/deploys') {
      let list = deploys;
      if (u.searchParams.get('domain')) list = list.filter((d) => d.domain === u.searchParams.get('domain'));
      if (u.searchParams.get('targetId')) list = list.filter((d) => d.targetId === u.searchParams.get('targetId'));
      return new Response(JSON.stringify({ deploys: list, nextCursor: '' }));
    }
    if (method === 'GET' && parts.length === 3) {
      const d = deploys.find((x) => x.id === parts[2]);
      return d
        ? new Response(JSON.stringify(d))
        : new Response(JSON.stringify({ error: 'no deploy with that ID in this project' }), { status: 404 });
    }
    if (method === 'POST' && parts.length === 4) {
      const body = moveBody ?? {
        deployId: 'dep_move',
        action: parts[3],
        toDeployId: parts[2],
        fromDeployId: deploys.find((d) => d.live)?.id ?? '',
        domain: 'blog.example.com',
        level: 0,
        propagationSeconds: 30,
      };
      return new Response(JSON.stringify(body), { status: moveStatus });
    }
    return new Response('{"error":"unexpected"}', { status: 500 });
  };
  return calls;
}

function capture() {
  const lines = { log: [], error: [] };
  return { out: { log: (m) => lines.log.push(m), error: (m) => lines.error.push(m) }, lines };
}

const env = { EE_CDN_TOKEN: 'tok', EE_CDN_PROJECT_ID: 'proj_a' };
const notTTY = { isTTY: false };

describe('deploy history client (#752)', () => {
  it('reads one deploy and a page, with the token and the project', async () => {
    const calls = fakeControlPlane([rec('dep_a', 0, true)]);
    const d = await getDeploy({ controlPlane: CP, token: 'tok', id: 'dep_a', projectId: 'proj_a' });
    assert.equal(d.id, 'dep_a');
    const page = await listDeploys({ controlPlane: CP, token: 'tok', projectId: 'proj_a', domain: 'blog.example.com', limit: 5 });
    assert.equal(page.deploys.length, 1);
    assert.deepEqual(calls[1].query, { projectId: 'proj_a', domain: 'blog.example.com', limit: '5' });
    assert.equal(calls[0].auth, 'Bearer tok');
  });

  it('a missing deploy says how to find one', async () => {
    fakeControlPlane([]);
    await assert.rejects(getDeploy({ controlPlane: CP, token: 'tok', id: 'dep_x' }), /404 .*ee-deploy history/s);
  });

  it('moves with the CLI version and CI flag, and reads already_serving as done', async () => {
    const calls = fakeControlPlane([rec('dep_a', 0, false), rec('dep_b', 0, true)]);
    const res = await moveDeploy({ controlPlane: CP, token: 'tok', id: 'dep_a', action: 'rollback', projectId: 'proj_a', env: { CI: 'true' } });
    assert.equal(res.deployId, 'dep_move');
    const post = calls.at(-1);
    assert.equal(post.method, 'POST');
    assert.equal(post.path, '/api/deploys/dep_a/rollback');
    assert.equal(post.query.projectId, 'proj_a');
    assert.equal(post.query.ci, '1');
    assert.match(post.query.cliVersion, /^\d+\.\d+\.\d+/);

    fakeControlPlane([], { moveStatus: 404, moveBody: { error: "this deploy's content is no longer stored" } });
    await assert.rejects(
      moveDeploy({ controlPlane: CP, token: 'tok', id: 'dep_a', action: 'rollback', env: {} }),
      (err) => /no longer stored/.test(err.message) && !/ee-deploy history/.test(err.message),
    );

    fakeControlPlane([], { moveStatus: 409, moveBody: { error: 'the domain already serves this deploy', code: 'already_serving', domain: 'blog.example.com' } });
    const again = await moveDeploy({ controlPlane: CP, token: 'tok', id: 'dep_a', action: 'rollback', env: {} });
    assert.equal(again.alreadyServing, true);
  });

  it('a move refused by the owner or claim check gets no token hint; a missing permission does (#1244)', async () => {
    fakeControlPlane([], { moveStatus: 403, moveBody: { error: 'this content is already deployed by another project' } });
    await assert.rejects(
      moveDeploy({ controlPlane: CP, token: 'tok', id: 'dep_a', action: 'rollback', env: {} }),
      (err) => /403 this content is already deployed by another project/.test(err.message) && !/workload:write/.test(err.message),
    );
    fakeControlPlane([], { moveStatus: 403, moveBody: { error: 'Insufficient permissions' } });
    await assert.rejects(
      moveDeploy({ controlPlane: CP, token: 'tok', id: 'dep_a', action: 'promote', env: {} }),
      /403 Insufficient permissions.*workload:write/s,
    );
  });
});

describe('planMove: what a Level 1 move breaks (#752)', () => {
  it('Level 0 to Level 0 needs no warning', () => {
    assert.deepEqual(planMove({ from: rec('dep_b', 0, true), to: rec('dep_a', 0, false) }), { warnings: [], confirm: false });
  });
  it('leaving Level 1 content breaks its #key= links', () => {
    const p = planMove({ from: rec('dep_b', 1, true), to: rec('dep_a', 0, false) });
    assert.equal(p.confirm, true);
    assert.match(p.warnings[0], /dep_b.*#key=/);
  });
  it('moving to Level 1 content needs that content\'s key', () => {
    const p = planMove({ from: rec('dep_b', 0, true), to: rec('dep_a', 1, false) });
    assert.equal(p.confirm, true);
    assert.match(p.warnings.join('\n'), /dep_a is Level 1/);
  });
  it('a deploy with no recorded level may be Level 1, so it asks', () => {
    assert.equal(planMove({ from: { ...rec('dep_b', 0, true), level: '' }, to: rec('dep_a', 0, false) }).confirm, true);
    assert.equal(planMove({ from: rec('dep_b', 0, true), to: { ...rec('dep_a', 0, false), level: '' } }).confirm, true);
  });
  it('the same content at Level 1 breaks nothing', () => {
    const from = rec('dep_b', 1, true);
    const to = { ...rec('dep_a', 1, false), contentHash: from.contentHash };
    assert.equal(planMove({ from, to }).confirm, false);
  });
  it('an unknown current deploy may be Level 1, so it is said and asked, whatever the move is to', () => {
    assert.equal(planMove({ from: null, to: rec('dep_a', 1, false) }).confirm, true);
    const p = planMove({ from: null, to: rec('dep_a', 0, false), domain: 'blog.example.com' });
    assert.equal(p.confirm, true);
    assert.match(p.warnings[0], /blog\.example\.com serves now could not be read.*#key=/);
  });
});

describe('ee-deploy rollback / promote / history (#752)', () => {
  it('rolls back and says what changed', async () => {
    const calls = fakeControlPlane([rec('dep_a', 0, false), rec('dep_b', 0, true)]);
    const { out, lines } = capture();
    const code = await runHistoryCommand('rollback', ['dep_a', '--control-plane', CP], { env, out, stdin: notTTY });
    assert.equal(code, 0, lines.error.join('\n'));
    assert.ok(calls.some((c) => c.method === 'POST' && c.path === '/api/deploys/dep_a/rollback'));
    assert.match(lines.log.join('\n'), /blog\.example\.com now serves dep_a.*\n.*dep_move, replacing dep_b.*\n.*30 seconds/);
  });

  it('stops before a Level 1 move without a terminal, and moves nothing', async () => {
    const calls = fakeControlPlane([rec('dep_a', 0, false), rec('dep_b', 1, true)]);
    const { out, lines } = capture();
    const code = await runHistoryCommand('rollback', ['dep_a', '--control-plane', CP], { env, out, stdin: notTTY });
    assert.equal(code, 2);
    assert.match(lines.error.join('\n'), /#key=.*\n.*--yes/s);
    assert.ok(!calls.some((c) => c.method === 'POST'), 'moved the domain without asking');
  });

  it('moves past a Level 1 warning with --yes', async () => {
    const calls = fakeControlPlane([rec('dep_a', 0, false), rec('dep_b', 1, true)]);
    const { out } = capture();
    const code = await runHistoryCommand('rollback', ['dep_a', '--yes', '--control-plane', CP], { env, out, stdin: notTTY });
    assert.equal(code, 0);
    assert.ok(calls.some((c) => c.method === 'POST'));
  });

  it('says when the domain already serves the deploy, without moving', async () => {
    const calls = fakeControlPlane([rec('dep_a', 0, true)]);
    const { out, lines } = capture();
    assert.equal(await runHistoryCommand('rollback', ['dep_a', '--control-plane', CP], { env, out, stdin: notTTY }), 0);
    assert.match(lines.log[0], /already serves dep_a/);
    assert.ok(!calls.some((c) => c.method === 'POST'));
  });

  it('refuses what cannot be moved, before asking the control plane to', async () => {
    fakeControlPlane([rec('dep_p', 0, false, { domain: '' }), rec('dep_n', 0, false)]);
    for (const [cmd, id, pattern] of [
      ['rollback', 'dep_p', /not deployed to a domain.*promote/],
      ['promote', 'dep_n', /no deployment target.*rollback/],
      ['rollback', 'blog', /not a deploy ID/],
      ['rollback', undefined, /needs a deploy ID/],
    ]) {
      const { out, lines } = capture();
      const code = await runHistoryCommand(cmd, [...(id ? [id] : []), '--control-plane', CP], { env, out, stdin: notTTY });
      assert.notEqual(code, 0);
      assert.match(lines.error.join('\n'), pattern);
    }
  });

  it('promotes a deploy of a target', async () => {
    const calls = fakeControlPlane([
      rec('dep_prev', 0, false, { domain: '', targetId: 'bc_1', promoteDomain: 'blog.example.com' }),
      rec('dep_live', 0, true),
    ]);
    const { out, lines } = capture();
    const code = await runHistoryCommand('promote', ['dep_prev', '--control-plane', CP], { env, out, stdin: notTTY });
    assert.equal(code, 0, lines.error.join('\n'));
    // What the target's domain serves is read by that domain, whatever made it.
    assert.ok(calls.some((c) => c.path === '/api/deploys' && c.query.domain === 'blog.example.com'));
    assert.ok(calls.some((c) => c.method === 'POST' && c.path === '/api/deploys/dep_prev/promote'));
  });

  it('promotes when the deploy is live on another domain than its target\'s now', async () => {
    // The target moved from old.example.com to blog.example.com; dep_x still
    // serves old.example.com. That is not "nothing to do".
    const calls = fakeControlPlane([
      rec('dep_x', 0, true, { domain: 'old.example.com', targetId: 'bc_1', promoteDomain: 'blog.example.com' }),
      rec('dep_now', 0, true),
    ]);
    const { out, lines } = capture();
    const code = await runHistoryCommand('promote', ['dep_x', '--control-plane', CP], { env, out, stdin: notTTY });
    assert.equal(code, 0, lines.error.join('\n'));
    assert.ok(calls.some((c) => c.method === 'POST' && c.path === '/api/deploys/dep_x/promote'), 'did not promote');
  });

  it('stops in CI when what the domain serves now cannot be read, even moving to Level 0', async () => {
    // No live record for the domain (an admin repointed it, say).
    const calls = fakeControlPlane([rec('dep_a', 0, false), rec('dep_b', 0, false)]);
    const { out, lines } = capture();
    const code = await runHistoryCommand('rollback', ['dep_a', '--control-plane', CP], { env, out, stdin: notTTY });
    assert.equal(code, 2);
    assert.match(lines.error.join('\n'), /could not be read.*\n.*--yes/s);
    assert.ok(!calls.some((c) => c.method === 'POST'));
  });

  it('lists the history with the live one marked', async () => {
    fakeControlPlane([rec('dep_b', 0, true, { action: 'rollback', toDeployId: 'dep_a' }), rec('dep_a', 1, false, { commit: 'abcdef1234', branch: 'main' })]);
    const { out, lines } = capture();
    assert.equal(await runHistoryCommand('history', ['--domain', 'blog.example.com', '--control-plane', CP], { env, out }), 0);
    assert.match(lines.log[0], /^\* dep_b .*rollback to dep_a/);
    assert.match(lines.log[1], /^ {2}dep_a .*L1 .*abcdef1 \(main\)/);
  });

  it('needs a token', async () => {
    const { out, lines } = capture();
    assert.equal(await runHistoryCommand('history', [], { env: {}, out }), 2);
    assert.match(lines.error[0], /EE_CDN_TOKEN/);
  });

  it('formats a deploy with no domain', () => {
    assert.match(formatDeploy(rec('dep_x', 0, false, { domain: '' })), /\(no domain\)/);
  });
});
