#!/usr/bin/env node
// The two GNU `date` forms watchdog-liveness.sh uses, for running its tests on
// macOS, whose BSD date has no -d. Only used when the system date lacks -d;
// on Linux (CI) the tests run against real GNU date.
//   date -u +%s
//   date -u -d STRING +%s   (GNU reads "" as midnight today, exit 0)
const args = process.argv.slice(2);
const d = args.indexOf('-d');
if (!args.includes('+%s')) {
  console.error(`gnu-date shim: unsupported arguments: ${args.join(' ')}`);
  process.exit(2);
}
let ms = Date.now();
if (d !== -1) {
  const s = args[d + 1] ?? '';
  if (s === '') {
    const t = new Date();
    ms = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
  } else {
    ms = Date.parse(s);
    if (Number.isNaN(ms)) {
      console.error(`date: invalid date '${s}'`);
      process.exit(1);
    }
  }
}
console.log(Math.floor(ms / 1000));
