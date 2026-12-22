// SPDX-License-Identifier: MIT
// Builds the GitHub release body for a version, in the project's release-notes style.
//
// Usage: node .github/scripts/release-notes.js <version> [previous-tag] [pr-number]
//
// The top of the notes comes from .github/release-notes/v<version>.md when the release PR
// adds one (an optional "Upgrading from" line, then the bullets). Without that file, the
// version's section of CHANGELOG.md is used. The Install block, the tested-against line and
// the "Full changes" link are added below. A notes file that already has "## Install" is
// used as it is.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO = 'TheTeeDot/homebridge-arrowhead';
const PACKAGE = 'homebridge-arrowhead';
const root = path.resolve(__dirname, '..', '..');

function changelogSection(version) {
  const text = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `## ${version}`);
  if (start === -1) return null;
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end === -1) end = lines.length;
  const body = lines.slice(start + 1, end).join('\n').trim();
  return body || null;
}

function build(version, previousTag, prNumber) {
  const notesFile = path.join(root, '.github', 'release-notes', `v${version}.md`);
  let top = fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8').trim() : null;
  if (top && /^## Install\b/m.test(top)) return top + '\n';
  if (!top) top = changelogSection(version);
  if (!top) throw new Error(`No release notes for ${version}: add .github/release-notes/v${version}.md or a "## ${version}" section to CHANGELOG.md`);

  const out = [top, '', '', '## Install', '```', `sudo npm install -g ${PACKAGE}@${version}`,
    '# or from GitHub:', `sudo npm install -g github:${REPO}#v${version}`, '```',
    'Tested against a real Arrowhead ECi panel (firmware 10.3.61, MODE 4).'];
  if (previousTag) {
    const merged = prNumber ? ` (merged in #${prNumber})` : '';
    out.push('', `**Full changes:** https://github.com/${REPO}/compare/${previousTag}...v${version}${merged}`);
  }
  return out.join('\n') + '\n';
}

module.exports = { build, changelogSection };

if (require.main === module) {
  const [version, previousTag, prNumber] = process.argv.slice(2);
  if (!version) {
    console.error('Usage: release-notes.js <version> [previous-tag] [pr-number]');
    process.exit(2);
  }
  try {
    process.stdout.write(build(version, previousTag || '', prNumber || ''));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
