#!/usr/bin/env node
/**
 * Audit gate with explicit, expiring advisory exceptions.
 *
 * `npm audit --audit-level=low` is all-or-nothing: one advisory with no
 * compatible fix turns the check red on every PR, and a check that is always
 * red stops being read. This gate keeps the same strictness (ANY advisory
 * fails) except for advisories listed in `.github/audit-exceptions.json`, and
 * an exception is deliberately narrow:
 *
 *   - it names the advisory ids, the package and the directory it applies to;
 *   - it pins the install paths (`nodes`) and the dependent packages the
 *     advisory reaches today, so the same advisory arriving somewhere new
 *     fails as expanded exposure;
 *   - it records a severity ceiling, so an upgraded advisory fails;
 *   - it can state machine-checked assumptions its rationale rests on;
 *   - it expires, at most MAX_WINDOW_DAYS after it was accepted, and an expired
 *     exception fails.
 *
 * Accepted advisories stay visible: every run prints them, annotates them and
 * writes them to the job summary.
 *
 * A report that cannot be obtained or parsed fails. The gate never reports a
 * clean audit it did not see.
 *
 * Usage:
 *   node scripts/audit-gate.mjs [--dir <directory>] [--exceptions <file>]
 *                               [--input <audit.json>] [--today YYYY-MM-DD]
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_WINDOW_DAYS = 120;
export const EXPIRY_WARNING_DAYS = 14;

const SEVERITY = ['info', 'low', 'moderate', 'high', 'critical'];
const DAY = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const rank = (severity) => SEVERITY.indexOf(severity);
const dayOf = (iso) => Date.parse(`${iso}T00:00:00Z`);
const advisoryId = (via) => {
  const m = /GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/i.exec(via.url ?? '');
  return m ? m[0] : `npm-${via.source ?? 'unknown'}`;
};

/** Structural problems in the exceptions file. Any of these fails the gate. */
export function validateExceptions(file) {
  const problems = [];
  if (!file || file.version !== 1 || !Array.isArray(file.exceptions)) {
    return ['exceptions file must be {"version": 1, "exceptions": [...]}'];
  }
  file.exceptions.forEach((e, i) => {
    const at = `exceptions[${i}]`;
    const strings = (v) => Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string');
    if (!strings(e.ids)) problems.push(`${at}: ids must be a non-empty list of advisory ids`);
    if (typeof e.directory !== 'string') problems.push(`${at}: directory is required`);
    if (typeof e.package !== 'string') problems.push(`${at}: package is required`);
    if (rank(e.maxSeverity) < 0) problems.push(`${at}: maxSeverity must be one of ${SEVERITY}`);
    if (!strings(e.nodes)) problems.push(`${at}: nodes must list the accepted install paths`);
    if (!Array.isArray(e.dependents)) problems.push(`${at}: dependents must be a list`);
    if (typeof e.rationale !== 'string' || e.rationale.trim().length < 40)
      problems.push(`${at}: rationale must explain the decision`);
    if (!Number.isInteger(e.issue)) problems.push(`${at}: issue must be the tracking issue number`);
    const dated = ISO_DATE.test(e.accepted ?? '') && ISO_DATE.test(e.expires ?? '');
    if (!dated || Number.isNaN(dayOf(e.accepted)) || Number.isNaN(dayOf(e.expires))) {
      problems.push(`${at}: accepted and expires must be YYYY-MM-DD dates`);
    } else {
      const window = (dayOf(e.expires) - dayOf(e.accepted)) / DAY;
      if (window <= 0) problems.push(`${at}: expires must be after accepted`);
      if (window > MAX_WINDOW_DAYS) problems.push(`${at}: window is ${window} days; the maximum is ${MAX_WINDOW_DAYS}`);
    }
    for (const a of e.assumptions ?? []) {
      const absent = typeof a.file === 'string' && typeof a.absent === 'string';
      const importers = typeof a.importersOf === 'string' && Array.isArray(a.only);
      if (!absent && !importers) problems.push(`${at}: unrecognised assumption ${JSON.stringify(a)}`);
    }
  });
  return problems;
}

/**
 * Pure decision. `audit` is `npm audit --json` output; `checkAssumption`
 * returns null when an assumption holds, else a description of the violation.
 */
export function evaluate({ audit, exceptions, directory = '.', today, checkAssumption = () => null }) {
  const failures = [];
  const warnings = [];
  const accepted = [];

  if (!ISO_DATE.test(today ?? '') || Number.isNaN(dayOf(today))) {
    return { ok: false, failures: [`invalid date ${today}`], warnings, accepted };
  }
  const shape = validateExceptions(exceptions);
  if (shape.length) return { ok: false, failures: shape, warnings, accepted };

  const vulns = audit?.vulnerabilities;
  if (audit?.error || !vulns || typeof vulns !== 'object' || !audit.metadata?.vulnerabilities) {
    const why = audit?.error?.summary ?? audit?.error?.code ?? 'no vulnerabilities report in the output';
    return { ok: false, failures: [`npm audit did not produce a report: ${why}`], warnings, accepted };
  }

  const scoped = exceptions.exceptions.filter((e) => e.directory === directory);
  const used = new Set();
  const now = dayOf(today);

  // The advisories a package reaches, following dependency edges to their source.
  const rootsCache = new Map();
  const rootsOf = (name, trail = new Set()) => {
    if (rootsCache.has(name)) return rootsCache.get(name);
    if (trail.has(name)) return [];
    trail.add(name);
    const out = new Map();
    for (const via of vulns[name]?.via ?? []) {
      if (typeof via === 'string') {
        for (const r of rootsOf(via, trail)) out.set(`${r.pkg}|${r.id}`, r);
      } else {
        const id = advisoryId(via);
        out.set(`${name}|${id}`, { pkg: name, id, severity: via.severity, title: via.title });
      }
    }
    const list = [...out.values()];
    rootsCache.set(name, list);
    return list;
  };

  for (const [name, vuln] of Object.entries(vulns)) {
    const own = (vuln.via ?? []).filter((v) => typeof v !== 'string');
    for (const root of rootsOf(name)) {
      const e = scoped.find((x) => x.package === root.pkg && x.ids.includes(root.id));
      const label = `${root.id} (${root.pkg}, ${root.severity})`;
      if (!e) {
        if (root.pkg === name) failures.push(`new advisory: ${label}: ${root.title ?? 'no title'}`);
        continue; // dependents of an unexcepted advisory are reported once, at its source
      }
      used.add(e);
      if (root.pkg !== name) {
        if (!e.dependents.includes(name))
          failures.push(`expanded exposure: ${name} now depends on ${label}, which the exception does not cover`);
        continue;
      }
      if (now > dayOf(e.expires)) {
        failures.push(`expired exception: ${label} expired ${e.expires} (#${e.issue})`);
        continue;
      }
      if (rank(root.severity) < 0 || rank(root.severity) > rank(e.maxSeverity)) {
        failures.push(`severity raised: ${label} exceeds the accepted ceiling ${e.maxSeverity}`);
        continue;
      }
      const extra = (vuln.nodes ?? []).filter((n) => !e.nodes.includes(n));
      if (extra.length) {
        failures.push(`expanded exposure: ${label} is now also installed at ${extra.join(', ')}`);
        continue;
      }
      const days = Math.round((dayOf(e.expires) - now) / DAY);
      accepted.push({
        id: root.id,
        package: root.pkg,
        severity: root.severity,
        expires: e.expires,
        days,
        issue: e.issue,
      });
      if (days <= EXPIRY_WARNING_DAYS)
        warnings.push(`exception for ${label} expires in ${days} day(s), on ${e.expires} (#${e.issue})`);
    }
    if (own.length === 0 && rootsOf(name).length === 0)
      failures.push(`unexplained audit entry: ${name} has no advisory behind it`);
  }

  for (const e of used) {
    for (const a of e.assumptions ?? []) {
      const broken = checkAssumption(a);
      if (broken) failures.push(`assumption no longer holds for ${e.ids.join(', ')}: ${broken}`);
    }
  }
  for (const e of scoped) {
    if (!used.has(e)) warnings.push(`exception for ${e.ids.join(', ')} (${e.package}) matches nothing; remove it`);
  }

  return { ok: failures.length === 0, failures, warnings, accepted };
}

/** Checks an assumption against the repository at `root`. */
export function repoAssumptionChecker(root) {
  return (a) => {
    if (a.file !== undefined) {
      const path = resolve(root, a.file);
      if (!existsSync(path)) return `${a.file} does not exist`;
      return readFileSync(path, 'utf8').includes(a.absent) ? `${a.file} now contains "${a.absent}"` : null;
    }
    const mod = a.importersOf.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const pattern = `(from|import|require\\()[[:space:]]*\\(?['"]${mod}['"/]`;
    const r = spawnSync(
      'git',
      ['grep', '-l', '-E', pattern, '--', '*.js', '*.mjs', '*.cjs', '*.ts', '*.tsx', '*.astro', '*.mdx'],
      { cwd: root, encoding: 'utf8' },
    );
    if (r.status !== 0 && r.status !== 1) return `could not list importers of ${a.importersOf}: ${r.stderr.trim()}`;
    const found = r.stdout.split('\n').filter(Boolean).sort();
    const extra = found.filter((f) => !a.only.includes(f));
    return extra.length ? `${a.importersOf} is now also imported by ${extra.join(', ')}` : null;
  };
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const root = resolve(fileURLToPath(import.meta.url), '..', '..');
  const directory = opt('dir', '.');
  const exceptionsPath = resolve(root, opt('exceptions', '.github/audit-exceptions.json'));
  const today = opt('today', new Date().toISOString().slice(0, 10));

  let raw;
  const input = opt('input');
  if (input) {
    raw = readFileSync(input, 'utf8');
  } else {
    // npm ≥11 for the bulk advisory endpoint; see the audit step in deploy.yml.
    const r = spawnSync('npx', ['-y', 'npm@11', 'audit', '--include=dev', '--json'], {
      cwd: resolve(root, directory),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    raw = r.stdout ?? '';
    if (r.error) raw = JSON.stringify({ error: { summary: String(r.error) } });
  }

  let audit;
  let exceptions;
  try {
    audit = JSON.parse(raw);
  } catch {
    audit = { error: { summary: 'output was not JSON' } };
  }
  try {
    exceptions = JSON.parse(readFileSync(exceptionsPath, 'utf8'));
  } catch (err) {
    exceptions = null;
    console.error(`cannot read ${exceptionsPath}: ${err.message}`);
  }

  const result = evaluate({ audit, exceptions, directory, today, checkAssumption: repoAssumptionChecker(root) });

  const lines = [`### Dependency audit: \`${directory}\``, ''];
  if (result.accepted.length) {
    lines.push('Accepted advisories (still present, excepted until the date shown):', '');
    lines.push('| Advisory | Package | Severity | Expires | Tracking |', '|---|---|---|---|---|');
    for (const a of result.accepted) {
      lines.push(`| ${a.id} | ${a.package} | ${a.severity} | ${a.expires} (${a.days} d) | #${a.issue} |`);
      console.log(
        `::notice title=Accepted advisory::${a.id} in ${a.package} (${a.severity}) is excepted until ${a.expires}, tracked in #${a.issue}`,
      );
    }
    lines.push('');
  }
  for (const w of result.warnings) console.log(`::warning title=Audit exception::${w}`);
  for (const f of result.failures) console.log(`::error title=Dependency audit::${f}`);
  lines.push(...result.warnings.map((w) => `- warning: ${w}`), ...result.failures.map((f) => `- **failed:** ${f}`));
  lines.push('', result.ok ? 'Result: pass. No advisory outside the accepted list.' : 'Result: fail.');
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
