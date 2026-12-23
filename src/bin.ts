#!/usr/bin/env node
// Checked before anything else is loaded: an older Node.js stops with a confusing error inside a
// dependency instead of saying what is wrong.
const [major = 0] = process.versions.node.split('.').map(Number);
if (major < 22) {
  console.error(`agent-move needs Node.js 22 or later; this is ${process.version}. Install the current version from https://nodejs.org and run it again.`);
  process.exit(1);
}
await import('./cli.js');
export {};
