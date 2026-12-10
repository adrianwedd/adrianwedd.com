#!/usr/bin/env node
// A stand-in for `gh api` that serves the GitHub Actions REST endpoints
// watchdog-liveness.sh reads, from a JSON fixture (FAKE_GH_FIXTURE).
//
// Fixture: { runs: [{ id, repo, workflow_id, path, name, status, conclusion,
// created_at, head_branch, event, html_url, jobs: [{ name, status,
// conclusion, started_at, runner_name, attempt? }] }], fail?: [regex],
// hide_from_repo_listing?: [run id] }
//
// Workflows the fixture says nothing about get one fresh, successful run, so
// the freshness and upptime sections stay quiet and a test sees only the
// findings its own runs produce. Filters follow the API: `status` matches a
// run's status or conclusion, and `created` takes >, >=, <, <= or a..b.
//
// Three behaviours of the real `gh api` are modelled because a test that
// ignored them could pass against code that fails live:
//   - Pages. Lists are cut at per_page (default 30). `--paginate` fetches
//     every page and applies --jq to EACH page, concatenating the output.
//   - Method. Any -f/-F field makes the request a POST unless -X GET is
//     given; a POST to these routes fails.
//   - Attempts. The jobs route serves the latest attempt unless filter=all.
//     `attempt` on a fixture job exists only to drive that; the real API
//     filters server-side and the script never reads such a field.
import { readFileSync, appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args[0] !== 'api') {
  console.error(`fake gh: only \`gh api\` is supported, got: ${args.join(' ')}`);
  process.exit(2);
}
let endpoint = '';
let jq = null;
let paginate = false;
let method = null;
let hasField = false;
const params = {};
for (let i = 1; i < args.length; i++) {
  const a = args[i];
  if (a === '--paginate') paginate = true;
  else if (a === '--jq' || a === '-q') jq = args[++i];
  else if (a === '-X' || a === '--method') method = args[++i].toUpperCase();
  else if (a === '-f' || a === '-F' || a === '--raw-field' || a === '--field') {
    hasField = true;
    const kv = args[++i];
    const eq = kv.indexOf('=');
    params[kv.slice(0, eq)] = kv.slice(eq + 1);
  } else if (!a.startsWith('-') && !endpoint) endpoint = a;
}
const [path, query = ''] = endpoint.split('?');
for (const [k, v] of new URLSearchParams(query)) params[k] = v;

if (process.env.FAKE_GH_LOG) {
  appendFileSync(process.env.FAKE_GH_LOG, `${path} ${JSON.stringify(params)}\n`);
}

if ((method ?? (hasField ? 'POST' : 'GET')) !== 'GET') {
  console.error('gh: Not Found (HTTP 404) — fake gh serves GET only; -f without -X GET is a POST');
  process.exit(1);
}

const fx = JSON.parse(readFileSync(process.env.FAKE_GH_FIXTURE, 'utf8'));
const callKey = `${path} ${JSON.stringify(params)}`;
for (const re of fx.fail ?? []) {
  if (new RegExp(re).test(callKey)) {
    console.error('gh: HTTP 502: Bad Gateway (fake)');
    process.exit(1);
  }
}

const nowIso = (minsAgo) => new Date(Date.now() - minsAgo * 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
const runs = fx.runs ?? [];

function createdMatches(created, f) {
  if (f.includes('..')) {
    const [a, b] = f.split('..');
    return created >= a && created <= b;
  }
  const m = /^(>=|<=|>|<)?(.*)$/.exec(f);
  const [, op = '', v] = m;
  if (op === '>') return created > v;
  if (op === '>=') return created >= v;
  if (op === '<') return created < v;
  if (op === '<=') return created <= v;
  return created.startsWith(v);
}

function filterRuns(list) {
  return list
    .filter((r) => !params.status || r.status === params.status || r.conclusion === params.status)
    .filter((r) => !params.branch || r.head_branch === params.branch)
    .filter((r) => !params.event || r.event === params.event)
    .filter((r) => !params.created || createdMatches(r.created_at, params.created))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

// One response body per page; without --paginate only the first is served.
function pages(key, list) {
  const per = Math.min(100, Number(params.per_page ?? 30));
  const out = [];
  for (let i = 0; i === 0 || i < list.length; i += per) {
    out.push({ total_count: list.length, [key]: list.slice(i, i + per) });
    if (!paginate) break;
  }
  return out;
}

const strip = ({ jobs, repo, ...r }) => r;
let body;
let m;
if ((m = /^repos\/([^/]+\/[^/]+)\/actions\/workflows$/.exec(path))) {
  const repo = m[1];
  // `workflows` in the fixture supplies states the run list cannot express
  // (disabled_inactivity, disabled_manually). Repos the fixture says nothing
  // about fall back to the workflows their runs reveal.
  const supplied = (fx.workflows ?? []).filter((w) => !w.repo || w.repo === repo);
  let list;
  if (supplied.length) {
    list = supplied.map((w, i) => ({ id: w.id ?? 900 + i, path: w.path, state: w.state ?? 'active' }));
  } else {
    const wfs = new Map(runs.filter((r) => r.repo === repo).map((r) => [r.path, r.workflow_id]));
    if (!wfs.size) wfs.set('.github/workflows/uptime.yml', 1);
    list = [...wfs].map(([p, id]) => ({ id, path: p, state: 'active' }));
  }
  body = pages('workflows', list);
} else if ((m = /^repos\/([^/]+\/[^/]+)\/actions\/workflows\/([^/]+)\/runs$/.exec(path))) {
  const [, repo, wf] = m;
  let mine = runs.filter((r) => r.repo === repo && (String(r.workflow_id) === wf || r.path.endsWith(`/${wf}`)));
  if (!mine.length && !/^\d+$/.test(wf)) {
    mine = [
      {
        id: 1,
        repo,
        path: `.github/workflows/${wf}`,
        workflow_id: 1,
        name: wf,
        status: 'completed',
        conclusion: 'success',
        created_at: nowIso(5),
        head_branch: 'main',
        event: 'schedule',
        html_url: 'https://example.invalid/1',
      },
    ];
  }
  body = pages('workflow_runs', filterRuns(mine).map(strip));
} else if ((m = /^repos\/([^/]+\/[^/]+)\/actions\/runs$/.exec(path))) {
  // hide_from_repo_listing reproduces the repo-wide status filter lagging
  // behind a run's real status (observed 2026-12-09); the run stays visible
  // through its workflow's own endpoint.
  const hidden = new Set((fx.hide_from_repo_listing ?? []).map(String));
  body = pages(
    'workflow_runs',
    filterRuns(runs.filter((r) => r.repo === m[1] && !(params.status && hidden.has(String(r.id))))).map(strip),
  );
} else if ((m = /^repos\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)\/jobs$/.exec(path))) {
  const run = runs.find((r) => r.repo === m[1] && String(r.id) === m[2]);
  if (!run) {
    console.error('gh: Not Found (HTTP 404)');
    process.exit(1);
  }
  const latest = Math.max(1, ...run.jobs.map((j) => j.attempt ?? 1));
  const jobs = params.filter === 'all' ? run.jobs : run.jobs.filter((j) => (j.attempt ?? 1) === latest);
  body = pages('jobs', jobs);
} else {
  console.error(`gh: Not Found (HTTP 404) — fake gh has no route for ${path}`);
  process.exit(1);
}

for (const b of body) {
  const json = JSON.stringify(b);
  if (jq === null) {
    process.stdout.write(json);
    continue;
  }
  const r = spawnSync('jq', ['-r', jq], { input: json, encoding: 'utf8' });
  process.stdout.write(r.stdout ?? '');
  process.stderr.write(r.stderr ?? '');
  if (r.status !== 0) process.exit(r.status ?? 1);
}
process.exit(0);
