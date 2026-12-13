/**
 * Deploy history, rollback and promote (#751, #752).
 *
 * The control plane keeps a record of every deploy (dep_…), and which one each
 * domain serves. Rolling back points the domain at an earlier deploy's content;
 * promoting points a deployment target's domain at one of its deploys. Neither
 * builds nor uploads anything: an encrypted build never reproduces its bytes,
 * so going back has to be a pointer move.
 *
 * A Level 1 site is opened with the key in its link (#key=…), and each deploy's
 * content has its own key. Moving the domain to other content breaks the links
 * shared for what it served, and visitors then need the key of what it serves
 * now. planMove works that out before anything moves, so the caller can say so.
 */
import { deployContext } from './deploy.js';

function base(controlPlane) {
  return controlPlane.replace(/\/$/, '');
}

async function call({ controlPlane, token, method = 'GET', path, query = {} }) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  }
  const qs = q.toString();
  const res = await fetch(`${base(controlPlane)}${path}${qs ? `?${qs}` : ''}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { error: text.trim() };
  }
  return { status: res.status, json };
}

function hint(status, json) {
  switch (status) {
    case 400:
      return '\nA global deploy token must name the project: pass --project (or set EE_CDN_PROJECT_ID).';
    case 401:
      return '\nThe token was rejected. Pass --token or set EE_CDN_TOKEN.';
    case 403:
      return '\nThe token may not do this. Moving a domain needs a deploy token with the workload:write role, for the deploy\'s project.';
    case 404:
      return '\nNo deploy with that ID in this project. List them with `ee-deploy history`.';
    case 409:
      return json.code === 'already_serving' ? '' : '\nAnother deploy to this domain may have finished first: check `ee-deploy history` and try again.';
    case 503:
      return '\nDeploy history is unavailable on the control plane. Nothing was changed; try again shortly.';
    default:
      return '';
  }
}

// The 403 requireAuth sends when the token lacks the role.
function isPermissionError(status, json) {
  return status === 403 && json.error === 'Insufficient permissions';
}

function failure(action, status, json, { hints = true } = {}) {
  // A move answers 403, 404 and 409 for several causes (a domain claimed by
  // another project, a workload the project doesn't own, content no longer
  // stored, a target gone, another deploy first), each explained in its
  // error, so a hint chosen by status alone would mislead there. Only the
  // token's own missing permission gets the token hint (#1244).
  const extra = hints || ![403, 404, 409].includes(status) || isPermissionError(status, json) ? hint(status, json) : '';
  return new Error(`${action} failed: ${status} ${json.error || `HTTP ${status}`}${extra}`);
}

/** One deploy record, with `live`. */
export async function getDeploy({ controlPlane, token, id, projectId, orgId }) {
  const { status, json } = await call({
    controlPlane,
    token,
    path: `/api/deploys/${encodeURIComponent(id)}`,
    query: { projectId, orgId },
  });
  if (status !== 200) throw failure(`Reading ${id}`, status, json);
  return json;
}

/** A page of a project's deploys, newest first: { deploys, nextCursor }. */
export async function listDeploys({ controlPlane, token, projectId, orgId, domain, targetId, limit, cursor }) {
  const { status, json } = await call({
    controlPlane,
    token,
    path: '/api/deploys',
    query: { projectId, orgId, domain, targetId, limit, cursor },
  });
  if (status !== 200) throw failure('Listing deploys', status, json);
  return { deploys: json.deploys ?? [], nextCursor: json.nextCursor ?? '' };
}

/**
 * Roll back to, or promote, a deploy. action is "rollback" or "promote".
 * Resolves to the control plane's answer: the move's deployId, toDeployId,
 * fromDeployId, domain, level and propagationSeconds.
 */
export async function moveDeploy({ controlPlane, token, id, action, projectId, orgId, env = process.env }) {
  const { cliVersion, os, ci } = deployContext({ dir: process.cwd(), generator: 'none', env });
  const { status, json } = await call({
    controlPlane,
    token,
    method: 'POST',
    path: `/api/deploys/${encodeURIComponent(id)}/${action}`,
    query: { projectId, orgId, cliVersion, os, ci },
  });
  if (status === 409 && json.code === 'already_serving') {
    return { alreadyServing: true, domain: json.domain, toDeployId: id };
  }
  if (status !== 200) throw failure(action === 'promote' ? 'Promoting' : 'Rolling back', status, json, { hints: false });
  return json;
}

/**
 * The domain a move of `to` changes: the one it was deployed to (rollback),
 * or its deployment target's, as the control plane reads it (promote). ""
 * when the control plane did not say.
 */
export function moveDomain(to, action) {
  return (action === 'rollback' ? to.domain : to.promoteDomain) || '';
}

/**
 * The deploy `domain` serves now, from its history: its live record. null
 * when the history doesn't say (no domain known, an admin repointed it, or
 * the live record is past the first 100).
 */
export async function currentDeploy({ controlPlane, token, domain, projectId, orgId }) {
  if (!domain) return null;
  const { deploys } = await listDeploys({ controlPlane, token, projectId, orgId, domain, limit: 100 });
  return deploys.find((d) => d.live && d.domain === domain) ?? null;
}

const levelNumber = (level) => Number(String(level ?? '').replace('level', '')) || 0;
const levelKnown = (level) => /^level[012]$/.test(String(level ?? ''));

/**
 * What moving the domain from `from` (null when unknown) to `to` means for
 * the people who use the site: warnings to show, and whether to ask before
 * moving. Only Level 1 changes what a visitor's link must carry, and when
 * what the domain serves now is unknown it may be Level 1, so that asks too.
 */
export function planMove({ from, to, domain = '' }) {
  const warnings = [];
  const same = from && from.contentHash === to.contentHash;
  if (from && levelNumber(from.level) === 1 && !same) {
    warnings.push(
      `The domain now serves ${from.id}, a Level 1 deploy. Links shared with its key (#key=…) will stop opening the site.`,
    );
  }
  if (!same && ((from && !levelKnown(from.level)) || !levelKnown(to.level))) {
    warnings.push(
      'A deploy in this move has no recorded level, so it may be Level 1: links shared with a key (#key=…) may stop opening the site.',
    );
  }
  if (!from) {
    warnings.push(
      `Which deploy ${domain || 'the domain'} serves now could not be read. If it is Level 1, links shared with its key (#key=…) will stop opening the site.`,
    );
  }
  if (levelNumber(to.level) === 1 && !same) {
    warnings.push(
      `${to.id} is Level 1: visitors need its own key, the #key=… from the deploy that first stored it (or --key then). Share links with that key.`,
    );
  }
  return { warnings, confirm: warnings.length > 0 };
}

/** One line per deploy, for `ee-deploy history`. */
export function formatDeploy(d) {
  const when = String(d.createdAt ?? '').replace(/\.\d+/, '').replace('T', ' ');
  const what = d.action ? `${d.action} to ${d.toDeployId}` : d.source;
  const parts = [
    d.live ? '* ' : '  ',
    d.id,
    `  ${when}`,
    `  L${levelNumber(d.level)}`,
    `  ${d.domain || '(no domain)'}`,
    `  ${String(d.contentHash ?? '').slice(0, 12)}`,
    `  ${what}`,
  ];
  if (d.commit) parts.push(`  ${d.commit.slice(0, 7)}${d.branch ? ` (${d.branch})` : ''}`);
  return parts.join('');
}
