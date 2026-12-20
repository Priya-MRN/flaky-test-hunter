import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { planWorkCommand, runWorkCommand, type WorkCommand } from '../../src/night/exec.js';
import { gitExecutable } from '../../src/tools/exec.js';
import { tempDir } from './helpers.js';

function setup(t: import('node:test').TestContext): { root: string; clone: string; outside: string } {
  const base = realpathSync(tempDir(t));
  const root = join(base, 'work');
  const clone = join(root, 'night', 'sample-target');
  const outside = join(base, 'outside');
  mkdirSync(join(clone, 'test'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(clone, 'test', 'a.test.js'), '');
  return { root, clone, outside };
}

test('refuses commands, git subcommands and options outside the allowlist', async (t) => {
  const { root, clone } = setup(t);
  const refused: [WorkCommand | string, string[]][] = [
    ['rm', ['-rf', '.']],
    ['npm', ['test']],
    ['node', ['-e', 'console.log(1)']],
    ['node', ['--test', '--eval', 'console.log(1)']],
    ['node', ['--test', '../../../outside/x.test.js']],
    ['git', ['push', 'origin', 'main']],
    ['git', ['remote', 'add', 'origin', 'https://example.invalid/x.git']],
    ['git', ['fetch']],
    ['git', ['pull']],
    ['git', ['clone', 'https://example.invalid/x.git']],
    ['git', ['-c', 'core.hooksPath=x', 'status']],
    ['git', ['--git-dir=../x', 'status']],
    ['git', ['status', '--work-tree=..']],
    ['git', ['log', '--output=../leak.txt']],
    ['git', ['commit', '-F', '../../msg.txt']],
    ['git', ['config', '--global', 'user.name', 'x']],
    ['git', ['config', 'core.hooksPath', 'hooks']],
    ['git', ['init', '../elsewhere']],
  ];
  for (const [cmd, args] of refused) {
    await assert.rejects(planWorkCommand(root, { cmd: cmd as WorkCommand, args, cwd: clone }), /not allowed|only allowed|outside|Refused/, `${cmd} ${args.join(' ')}`);
  }
});

test('refuses a cwd outside the work root', async (t) => {
  const { root, outside } = setup(t);
  await assert.rejects(planWorkCommand(root, { cmd: 'git', args: ['status'], cwd: outside }), /outside the work root/);
});

test('allows the workflow commands and resolves git to an absolute path once', async (t) => {
  const { root, clone } = setup(t);
  const allowed: [WorkCommand, string[]][] = [
    ['node', ['--test', '--test-reporter=tap', '--test-isolation=none', 'test/a.test.js']],
    ['git', ['init', '-q', '-b', 'main']],
    ['git', ['config', '--local', 'user.email', 'nightshift@localhost']],
    ['git', ['switch', '-q', '-c', 'nightshift/n1/x', 'main']],
    ['git', ['log', 'refs/heads/main', '--fixed-strings', '--grep=Fix-Key: k']],
  ];
  for (const [cmd, args] of allowed) {
    const { invocation } = await planWorkCommand(root, { cmd, args, cwd: clone });
    assert.ok(isAbsolute(invocation.file), invocation.file);
  }
  assert.equal(gitExecutable(), gitExecutable());
});

test('runs git in the clone with the global config shut out', async (t) => {
  const { root, clone } = setup(t);
  const init = await runWorkCommand(root, { cmd: 'git', args: ['init', '-q', '-b', 'main'], cwd: clone });
  assert.equal(init.exitCode, 0, init.stderr);
  const status = await runWorkCommand(root, { cmd: 'git', args: ['status', '--porcelain'], cwd: clone });
  assert.equal(status.exitCode, 0, status.stderr);
  assert.equal(status.stdout.trim(), '?? test/');
});
