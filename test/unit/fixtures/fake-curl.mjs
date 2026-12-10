#!/usr/bin/env node
// Stands in for the check-in `curl`: appends the JSON body of each POST to
// FAKE_CURL_LOG and prints the status code the script asks for with -w.
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
const data = args[args.indexOf('--data') + 1];
appendFileSync(process.env.FAKE_CURL_LOG, `${data}\n`);
process.stdout.write(process.env.FAKE_CURL_STATUS ?? '200');
