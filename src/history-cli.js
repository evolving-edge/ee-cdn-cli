/**
 * `ee-deploy history`, `ee-deploy rollback <deploy>` and
 * `ee-deploy promote <deploy>` (#752). See history.js.
 */
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';

import { DEFAULT_CONTROL_PLANE } from './builder.js';
import { currentDeploy, formatDeploy, getDeploy, listDeploys, moveDeploy, moveDomain, planMove } from './history.js';

export const HISTORY_COMMANDS = new Set(['history', 'rollback', 'promote']);

export const HISTORY_USAGE = `
ee-deploy history | rollback | promote — earlier deploys, without rebuilding

USAGE
  ee-deploy history [--domain <host>] [--build <id>] [--limit <n>]
  ee-deploy rollback <deploy> [--yes]
  ee-deploy promote  <deploy> [--yes]

COMMANDS
  history   List the project's deploys, newest first. * marks the one a
            domain serves now. Each deploy prints its ID (dep_…).
  rollback  Serve an earlier deploy again on the domain it was deployed to.
  promote   Serve a deploy on its deployment target's domain (--build when
            it was made).

  Nothing is built or uploaded: the domain is pointed at content already
  stored. Gateways can serve the previous deploy for up to 30 seconds after.
  Each rollback and promote is a deploy of its own in the history.

  Level 1: moving the domain to other content breaks links shared with the
  key (#key=…) of what it served, and visitors need the key of the deploy
  moved to. rollback and promote say so first, and ask; with no terminal to
  ask on (CI), they stop unless --yes is given.

OPTIONS
  --project <id>         Project ID. Defaults to $EE_CDN_PROJECT_ID. Needed with
                         a global token; a project token uses its own.
  --org <id>             Organisation ID
  --domain <host>        history: one domain's deploys
  --build <id>           history: one deployment target's deploys
  --limit <n>            history: how many (1-100, default 20)
  --yes, -y              Move without asking, even past a Level 1 warning
  --json                 Print the control plane's answer as JSON
  --token <token>        Defaults to $EE_CDN_TOKEN
  --control-plane <url>  Default ${DEFAULT_CONTROL_PLANE}
  --help, -h

A directory named history, rollback or promote is deployed as ./history.

EXAMPLES
  ee-deploy history --domain blog.example.com
  ee-deploy rollback dep_2x7k…
`;

/** Runs a history command from argv (after the command name). Resolves to an exit code. */
export async function runHistoryCommand(command, argv, { env = process.env, out = console, stdin = process.stdin } = {}) {
  const fail = (message, code = 2) => {
    out.error(`ee-deploy ${command}: ${message}`);
    return code;
  };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        project: { type: 'string' },
        org: { type: 'string' },
        domain: { type: 'string', short: 'd' },
        build: { type: 'string' },
        limit: { type: 'string' },
        yes: { type: 'boolean', short: 'y', default: false },
        json: { type: 'boolean', default: false },
        token: { type: 'string' },
        'control-plane': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    return fail(`${err.message}\n\nRun \`ee-deploy ${command} --help\` for usage.`);
  }
  const { values: opts, positionals } = parsed;
  if (opts.help) {
    out.log(HISTORY_USAGE.trim());
    return 0;
  }
  const token = opts.token ?? env.EE_CDN_TOKEN;
  if (!token) return fail('No deploy token. Set EE_CDN_TOKEN (portal → Workload → Deploy Tokens) or pass --token.');
  const api = {
    controlPlane: opts['control-plane'] ?? DEFAULT_CONTROL_PLANE,
    token,
    projectId: opts.project ?? env.EE_CDN_PROJECT_ID,
    orgId: opts.org,
  };

  try {
    if (command === 'history') {
      if (positionals.length) return fail(`unexpected arguments: ${positionals.join(' ')}`);
      const limit = opts.limit === undefined ? undefined : Number(opts.limit);
      if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 100)) {
        return fail(`--limit must be 1 to 100 (got "${opts.limit}")`);
      }
      const page = await listDeploys({ ...api, domain: opts.domain, targetId: opts.build, limit });
      if (opts.json) out.log(JSON.stringify(page, null, 2));
      else if (page.deploys.length === 0) out.log('No deploys recorded yet.');
      else for (const d of page.deploys) out.log(formatDeploy(d));
      return 0;
    }

    const [id, ...extra] = positionals;
    if (!id) return fail('needs a deploy ID (dep_…); list them with `ee-deploy history`');
    if (!id.startsWith('dep_')) return fail(`"${id}" is not a deploy ID (dep_…); list them with \`ee-deploy history\``);
    if (extra.length) return fail(`unexpected arguments: ${extra.join(' ')}`);

    const to = await getDeploy({ ...api, id });
    if (command === 'rollback' && !to.domain) {
      return fail(`${id} was not deployed to a domain, so there is nothing to roll back. Promote it instead: ee-deploy promote ${id}`, 1);
    }
    if (command === 'promote' && !to.targetId) {
      return fail(`${id} names no deployment target, so there is no domain to promote it to. Roll back to it instead: ee-deploy rollback ${id}`, 1);
    }
    const domain = moveDomain(to, command);
    let from = null;
    try {
      from = await currentDeploy({ ...api, domain });
    } catch {
      // Unknown: planMove warns, and asks, when it can't tell.
    }
    if (from && from.id === to.id) {
      out.log(`${domain} already serves ${id}. Nothing to do.`);
      return 0;
    }
    const plan = planMove({ from, to, domain });
    for (const w of plan.warnings) out.error(`Warning: ${w}`);
    if (plan.confirm && !opts.yes) {
      if (!stdin.isTTY) return fail('stopped before moving the domain. Rerun with --yes to move it anyway.');
      const rl = createInterface({ input: stdin, output: process.stderr });
      const answer = await rl.question('Move the domain anyway? [y/N] ');
      rl.close();
      if (!/^y(es)?$/i.test(answer.trim())) return fail('nothing was changed.', 1);
    }

    const res = await moveDeploy({ ...api, id, action: command, env });
    if (opts.json) {
      out.log(JSON.stringify(res, null, 2));
      return 0;
    }
    if (res.alreadyServing) {
      out.log(`${res.domain ?? 'The domain'} already serves ${id}. Nothing to do.`);
      return 0;
    }
    out.log(`${res.domain} now serves ${id}'s content (${String(to.contentHash).slice(0, 16)}…, Level ${res.level}).`);
    out.log(`Recorded as ${res.deployId}${res.fromDeployId ? `, replacing ${res.fromDeployId}` : ''}.`);
    out.log(`Gateways can serve the previous deploy for up to ${res.propagationSeconds ?? 30} seconds.`);
    return 0;
  } catch (err) {
    return fail(err.message, 1);
  }
}
