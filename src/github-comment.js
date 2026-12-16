// Posts a pull request's preview address as one comment, and updates that
// comment on every later push instead of adding another (#754). The GitHub
// Action runs this after a preview deploy; Git-connected builds (#763) write
// the same comment, found by the same marker.
//
// The marker names the preview address, which is fixed for one site's
// previews of one pull request. A pull request that previews several sites
// (a matrix, or two workflows in a monorepo) gets one comment per site, and
// no site's comment overwrites another's.
//
// A comment that can't be written is a warning, never a failure: the deploy
// has already succeeded, and its address is in the step's output and log.

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The first line of the preview comment for this address. */
export function markerFor(url) {
  const site = createHash('sha256').update(String(url)).digest('hex').slice(0, 16);
  return `<!-- ee-cdn-preview site=${site} -->`;
}

// Comments are read in pages of 100; a pull request with more than this many
// pages of comments gets a new preview comment rather than an endless scan.
const MAX_PAGES = 30;

export function commentBody({ url, pr, commit }) {
  // A pull_request run checks out the pull request merged into its base
  // branch, so the preview is that merge, not the head commit alone.
  const at = /^[0-9a-f]{7,40}$/i.test(commit ?? '') ? `, from commit ${commit.slice(0, 7)} merged into the base branch` : '';
  return [
    markerFor(url),
    `**Preview:** ${url}`,
    '',
    `Deployed by Evolving Edge for pull request #${pr}${at}. This address stays the same and follows every later push. Only members of the project can open it, after signing in to the portal.`,
  ].join('\n');
}

/**
 * Create or update the pull request's preview comment.
 * Returns { action: 'created' | 'updated', id }.
 */
export async function upsertPreviewComment({ token, apiUrl = 'https://api.github.com', repo, pr, url, commit, fetch = globalThis.fetch }) {
  if (!token) throw new Error('no github-token');
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo ?? '')) throw new Error(`not a repository: "${repo}"`);
  if (!/^[1-9][0-9]{0,9}$/.test(String(pr ?? ''))) throw new Error(`not a pull request number: "${pr}"`);
  if (!/^https:\/\/\S+$/.test(url ?? '')) throw new Error(`not a preview address: "${url}"`);

  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ee-cdn-cli',
  };
  const base = `${apiUrl.replace(/\/+$/, '')}/repos/${repo}/issues`;
  const call = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const err = new Error(`${method} ${path}: HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  };

  // Only a comment a bot wrote counts: anyone can paste the marker into a
  // comment of their own. Another app's comment with the marker (#763) can't
  // be edited with this token, so on a refusal the next one is tried.
  const marker = markerFor(url);
  const candidates = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const comments = await call('GET', `/${pr}/comments?per_page=100&page=${page}`);
    candidates.push(...comments.filter((c) => c?.user?.type === 'Bot' && typeof c.body === 'string' && c.body.split('\n', 1)[0] === marker));
    if (comments.length < 100) break;
  }

  const body = commentBody({ url, pr, commit });
  for (const existing of candidates) {
    if (existing.body === body) return { action: 'unchanged', id: existing.id };
    try {
      await call('PATCH', `/comments/${existing.id}`, { body });
      return { action: 'updated', id: existing.id };
    } catch (err) {
      if (err.status !== 403 && err.status !== 404) throw err;
    }
  }
  const created = await call('POST', `/${pr}/comments`, { body });
  return { action: 'created', id: created.id };
}

async function main(env = process.env) {
  try {
    const r = await upsertPreviewComment({
      token: env.GITHUB_TOKEN,
      apiUrl: env.GITHUB_API_URL,
      repo: env.GITHUB_REPOSITORY,
      pr: env.PR_NUMBER,
      url: env.PREVIEW_URL,
      commit: env.PR_HEAD_SHA,
    });
    console.log(`Preview comment ${r.action} on pull request #${env.PR_NUMBER}.`);
  } catch (err) {
    const hint = err.status === 403 || err.status === 404
      ? ' Give the job "permissions: pull-requests: write", or set comment: false. A pull request from a fork gets a read-only token.'
      : '';
    console.log(`::warning::The preview was deployed, but its pull-request comment wasn't written: ${err.message}.${hint}`);
  }
}

// Node resolves symlinks in import.meta.url but not in argv[1]; compare real
// paths, or a symlinked action path would skip main() without a word.
const isEntry = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (process.argv[1] && isEntry()) {
  await main();
}
