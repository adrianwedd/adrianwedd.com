#!/usr/bin/env node
// A stand-in for the `gh` calls watchdog-issue.sh makes, backed by a JSON
// state file (FAKE_GH_STATE) that persists between invocations so a test can
// run the script hour after hour against the same issue.
//
// State: { issues: [{ number, title, state, labels, user: { login },
// created_at, body, comments: [{ user: { login }, created_at, body }] }],
// fail?: [regex], log: [string] }
//
// `fail` patterns are matched against the call as logged ("issue comment",
// "api repos/o/r/issues/1/comments", ...); a match exits 1 the way gh does
// on a 5xx. Writes made by the script are authored by the Actions bot and
// stamped with the current time; a test ages them by editing the state.
import { readFileSync, writeFileSync } from 'node:fs';

const BOT = 'github-actions[bot]';
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(process.env.FAKE_GH_STATE, 'utf8'));
state.issues ??= [];
state.log ??= [];
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const save = () => writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(state, null, 1));
const done = (out = '') => {
  save();
  process.stdout.write(out);
  process.exit(0);
};

const call = args[0] === 'api' ? `api ${args.find((a, i) => i > 0 && !a.startsWith('-'))}` : `${args[0]} ${args[1]}`;
state.log.push(call);
for (const re of state.fail ?? []) {
  if (new RegExp(re).test(call)) {
    save();
    console.error('gh: HTTP 502: Bad Gateway (fake)');
    process.exit(1);
  }
}

if (call === 'issue list') {
  const label = flag('--label');
  const open = state.issues.filter((i) => i.state === 'open' && (!label || i.labels.includes(label)));
  done(JSON.stringify(open.slice(0, Number(flag('--limit') ?? 30)).map(({ number, title }) => ({ number, title }))));
}
if (call === 'label create') done();
if (call === 'issue create') {
  const number = 1 + Math.max(0, ...state.issues.map((i) => i.number));
  state.issues.push({
    number,
    title: flag('--title'),
    state: 'open',
    labels: [flag('--label')].filter(Boolean),
    user: { login: BOT },
    created_at: now(),
    body: flag('--body'),
    comments: [],
  });
  done(`https://example.invalid/issues/${number}\n`);
}
const issue = (n) => {
  const found = state.issues.find((i) => String(i.number) === String(n));
  if (!found) {
    save();
    console.error('gh: Not Found (HTTP 404)');
    process.exit(1);
  }
  return found;
};
if (call === 'issue comment') {
  issue(args[2]).comments.push({ user: { login: BOT }, created_at: now(), body: flag('--body') });
  done();
}
if (call === 'issue close') {
  const i = issue(args[2]);
  i.comments.push({ user: { login: BOT }, created_at: now(), body: flag('--comment') });
  i.state = 'closed';
  done();
}
let m;
if (args[0] === 'api') {
  const [path, query = ''] = args.find((a, i) => i > 0 && !a.startsWith('-')).split('?');
  const params = new URLSearchParams(query);
  if ((m = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(path))) {
    const { comments, ...rest } = issue(m[1]);
    done(JSON.stringify({ ...rest, comments: comments.length }));
  }
  if ((m = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(path))) {
    const since = params.get('since') ?? '';
    const all = issue(m[1]).comments.filter((c) => c.created_at >= since);
    const per = Number(params.get('per_page') ?? 30);
    // Like the real `gh api --paginate`: one JSON array per page, concatenated.
    let out = '';
    for (let i = 0; i === 0 || i < all.length; i += per) {
      out += JSON.stringify(all.slice(i, i + per));
      if (!args.includes('--paginate')) break;
    }
    done(out);
  }
}
save();
console.error(`fake gh (issues): no route for: ${args.join(' ')}`);
process.exit(2);
