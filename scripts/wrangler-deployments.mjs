// Parse `wrangler deployments list --json`. Pure helpers + a thin I/O wrapper.
// CLI: `node scripts/wrangler-deployments.mjs <snapshot|current-version|message>`
// run from within a worker dir; prints to stdout for capture by the deploy step.
import { execSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// The newest deployment. Wrangler sorts its --json output oldest-first, but
// that is its choice, not a contract: when every entry carries `created_on`,
// trust the timestamps over the array order (ties go to the later entry).
export function latestDeployment(deployments) {
  if (!Array.isArray(deployments) || deployments.length === 0) return null;
  if (!deployments.every((d) => typeof d?.created_on === 'string')) return deployments.at(-1);
  return deployments.reduce((a, b) => (b.created_on >= a.created_on ? b : a));
}

export function extractDeployMessage(deployments) {
  return latestDeployment(deployments)?.annotations?.['workers/message'] ?? '';
}

// One observation of what is live: deployment identity, version and message
// taken from the SAME listing, so they cannot describe different deployments.
// Refuses a traffic split — the deploy step can only restore "one version at
// 100%", so it must not pretend to have captured anything else.
export function snapshot(deployments) {
  const d = latestDeployment(deployments);
  if (!d) return { ok: false, reason: 'no deployments listed' };
  const deploymentId = d.id ?? d.created_on;
  if (!deploymentId) return { ok: false, reason: 'newest deployment has no id or created_on' };
  const versions = d.versions ?? [];
  if (versions.length !== 1 || versions[0].percentage !== 100 || !versions[0].version_id) {
    return {
      ok: false,
      reason: `newest deployment is not a single version at 100% (${versions.length} version(s))`,
    };
  }
  return {
    ok: true,
    deploymentId: String(deploymentId),
    versionId: versions[0].version_id,
    // Single line: it is read line-wise and echoed into workflow commands.
    message: (d.annotations?.['workers/message'] ?? '').replace(/[\r\n\t]+/g, ' '),
  };
}

export function currentVersionId(deployments) {
  const d = latestDeployment(deployments);
  if (!d?.versions?.length) return null;
  const at100 = d.versions.find((v) => v.percentage === 100);
  return (at100 ?? d.versions.at(-1)).version_id ?? null;
}

export function listDeployments(cwd) {
  const wrangler = process.env.WRANGLER_BIN ?? 'npx wrangler';
  const out = execSync(`${wrangler} deployments list --json`, { cwd, encoding: 'utf8' });
  return JSON.parse(out);
}

function main() {
  const cmd = process.argv[2];
  const deployments = listDeployments(process.cwd());
  if (cmd === 'snapshot') {
    const snap = snapshot(deployments);
    if (!snap.ok) {
      process.stderr.write(`snapshot: ${snap.reason}\n`);
      process.exit(1);
    }
    process.stdout.write(`${snap.deploymentId}\n${snap.versionId}\n${snap.message}\n`);
  } else if (cmd === 'current-version') {
    const v = currentVersionId(deployments);
    if (!v) process.exit(1);
    process.stdout.write(v);
  } else if (cmd === 'message') {
    process.stdout.write(extractDeployMessage(deployments));
  } else {
    process.stderr.write('usage: wrangler-deployments.mjs <snapshot|current-version|message>\n');
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
