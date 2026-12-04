// Staging card: status reads the keeper job, the server and the worktree's commit; the switch runs
// local-main.sh install (on) or uninstall + stop (off). A fake script stands in for Mapcouch's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-staging-'));
const wt = path.join(dir, 'wt'), state = path.join(dir, 'state'), plist = path.join(dir, 'job.plist'), calls = path.join(dir, 'calls');
fs.mkdirSync(path.join(wt, 'scripts'), { recursive: true });
fs.writeFileSync(path.join(wt, 'scripts/local-main.sh'),
  `echo "$1" >> ${calls}\ncase "$1" in install) touch ${plist};; uninstall) rm -f ${plist};; esac\n`);
const git = (...a) => execFileSync('git', ['-C', wt, ...a], { stdio: 'pipe' });
git('init', '-q'); git('-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'Latest main');
Object.assign(process.env, { CHITO_STAGING_WT: wt, CHITO_STAGING_HOME: state, CHITO_STAGING_PLIST: plist,
  CHITO_STAGING_URL: 'http://127.0.0.1:9', CHITO_DEPLOY_REPO: path.join(dir, 'none') });
const { stagingStatus, setStaging } = await import('../lib/staging.js');

test('staging status: off and down, with the commit the worktree holds', async () => {
  const s = await stagingStatus();
  assert.equal(s.on, false);
  assert.equal(s.up, false);
  assert.equal(s.subject, 'Latest main');
  assert.match(s.sha, /^[0-9a-f]{40}$/);
});

test('turning staging on installs the job; off uninstalls it and stops the server', async () => {
  assert.equal((await setStaging(true)).on, true);
  assert.equal((await setStaging(false)).on, false);
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), ['install', 'uninstall', 'stop']);
  assert.ok(fs.existsSync(path.join(state, 'chito-local-main.sh')), 'runs a copy, not the worktree file');
});
