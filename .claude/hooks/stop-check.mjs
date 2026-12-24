#!/usr/bin/env node
// Claude Code Stop hook (BIV-2322): runs this repository's fast check,
// tools/pre-push, when Claude is about to finish, and sends Claude back with the
// output when it fails. biv-ship runs the same file before a push.
//
// It costs a session nothing when there is nothing new to judge: it skips a
// tree that is the same as main's, one that already passed, and a turn that
// only waits for its subagents. One failing tree sends a session back once, so
// a failure Claude cannot fix still lets it stop and say so. Adding a new file
// to git counts as new: a check that lists files with `git ls-files` could not
// see it before.
//
// braininavatgroup/repo-template owns this file; other repositories hold a copy
// written by its tools/agent-basics.mjs. Change it there.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECK = 'tools/pre-push';
// Under the hook's own 90-second timeout in .claude/settings.json, which would
// discard the result.
const LIMIT_MS = 75_000;
const root = fileURLToPath(new URL('../../', import.meta.url));
const git = (args, env = {}) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitPath = name => git(['rev-parse', '--path-format=absolute', '--git-path', name]);

// The tree a commit of everything here, untracked files included, would have.
// It uses a throwaway index and object folder, so the repository is not touched.
function workingTree() {
  const scratch = mkdtempSync(join(tmpdir(), 'stop-check-'));
  try {
    const index = join(scratch, 'index');
    if (existsSync(gitPath('index'))) copyFileSync(gitPath('index'), index);
    const env = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: gitPath('objects') };
    git(['add', '--all'], env);
    return git(['write-tree'], env);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const untracked = () => git(['ls-files', '--others', '--exclude-standard']);

function mainTree() {
  const base = spawnSync('git', ['merge-base', 'HEAD', 'origin/main'], { cwd: root, encoding: 'utf8' });
  // No origin/main or no shared history: nothing to compare with, so check.
  return base.status === 0 ? git(['rev-parse', `${base.stdout.trim()}^{tree}`]) : undefined;
}

const input = JSON.parse(readFileSync(0, 'utf8'));
const waiting = (input.background_tasks ?? []).some(task => ['subagent', 'workflow', 'teammate'].includes(task.type));
const tree = waiting ? undefined : workingTree();
if (!waiting && tree !== mainTree()) {
  const stateFile = gitPath('stop-check.json');
  const last = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
  const state = `${tree}\n${untracked()}`;
  if (last.state !== state || !last.passed) {
    const run = spawnSync(join(root, CHECK), { cwd: root, encoding: 'utf8', timeout: LIMIT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
    const passed = run.status === 0;
    writeFileSync(stateFile, JSON.stringify({ state, passed, session: input.session_id }));
    if (!passed) {
      const why = run.error ? run.error.message : `exit ${run.status ?? run.signal}`;
      if (last.state === state && last.session === input.session_id) {
        console.log(JSON.stringify({ systemMessage: `${CHECK} still fails (${why}). Claude was already told once.` }));
      } else {
        console.error(`${CHECK} failed (${why}). Fix what it reports before you finish. If you cannot, say so and why in your final message.\n\n${`${run.stdout ?? ''}${run.stderr ?? ''}`.slice(-4000)}`);
        process.exitCode = 2;
      }
    }
  }
}
