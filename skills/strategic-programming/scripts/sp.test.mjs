import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, realpathSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SP = join(dirname(fileURLToPath(import.meta.url)), 'sp.mjs');

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com',
});

function git(repo, ...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function write(repo, path, content) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

const lines = (n, tag = 'l') => Array.from({ length: n }, (_, i) => `${tag}${i}\n`).join('');

function makeRepo(files = { 'a.ts': lines(5) }) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sp-test-')));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'T');
  git(repo, 'config', 'user.email', 't@example.com');
  for (const [p, c] of Object.entries(files)) write(repo, p, c);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

function run(repo, args, stdin, env) {
  const r = spawnSync('node', [SP, ...args], { cwd: repo, input: stdin, encoding: 'utf8', env: { ...process.env, ...env } });
  return { stdout: r.stdout, stderr: r.stderr, code: r.status };
}

function audit(repo, env) {
  const r = run(repo, ['audit', '--json'], undefined, env);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('start then audit counts only the change since start', () => {
  const repo = makeRepo();
  write(repo, 'pre.ts', lines(9));
  const s = run(repo, ['start']);
  assert.equal(s.code, 0, s.stderr);
  assert.match(s.stdout, /^start: [0-9a-f]{12} \(1 uncommitted files\)\n$/);
  assert.equal(git(repo, 'status', '--porcelain'), '?? pre.ts', 'start writes nothing in the working tree');

  write(repo, 'a.ts', 'new0\nl1\nl2\nl3\nl4\nnew5\nnew6\n');
  write(repo, 'a.test.ts', lines(4, 't'));
  const a = audit(repo);
  assert.equal(a.base.kind, 'start');
  assert.deepEqual(a.code, { added: 3, removed: 1 });
  assert.deepEqual(a.tests, { added: 4, removed: 0 });
  assert.deepEqual(a.newFiles, []);
  assert.deepEqual(a.files.find((f) => f.path === 'a.test.ts'), {
    path: 'a.test.ts', added: 4, removed: 0, test: true, status: 'A',
  });
  assert.equal(a.size, 'small');
  assert.deepEqual(
    [a.exports, a.shared, a.testBeside, a.unlistedHome, a.duplicates],
    [[], [], [], null, null],
  );
});

test('audit without start uses the merge base and says so', () => {
  const repo = makeRepo();
  write(repo, 'a.ts', lines(6));
  const r = run(repo, ['audit']);
  assert.equal(r.code, 0, r.stderr);
  const [first, ...rest] = r.stdout.split('\n');
  assert.match(first, /^base: merge-base [0-9a-f]{12}$/);
  assert.ok(rest.includes('M a.ts +1 -0'), r.stdout);
  assert.deepEqual(audit(repo).base, { ref: git(repo, 'rev-parse', 'HEAD'), kind: 'merge-base' });
});

test('with no default branch the base is the root commit', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sp-test-')));
  git(repo, 'init', '-q', '-b', 'trunk');
  write(repo, 'a.ts', lines(2));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  write(repo, 'a.ts', lines(3));
  assert.deepEqual(audit(repo).base, { ref: git(repo, 'rev-parse', 'HEAD'), kind: 'root' });
});

test('a branch made from origin/main with no local main audits from origin/main', () => {
  const up = makeRepo();
  write(up, 'old.ts', lines(4));
  git(up, 'add', '-A');
  git(up, 'commit', '-q', '-m', 'main 2');
  const bare = realpathSync(mkdtempSync(join(tmpdir(), 'sp-bare-')));
  git(bare, 'clone', '-q', '--bare', up, '.');
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sp-clone-')));
  git(repo, 'clone', '-q', bare, '.');
  git(repo, 'switch', '-q', '-c', 'feat', 'origin/main');
  git(repo, 'branch', '-q', '-D', 'main');
  write(repo, 'b.ts', lines(2));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'feat');
  const expected = { ref: git(repo, 'rev-parse', 'origin/main'), kind: 'merge-base' };
  for (const unsetHead of [false, true]) {
    if (unsetHead) git(repo, 'remote', 'set-head', 'origin', '-d');
    const a = audit(repo);
    assert.deepEqual(a.base, expected, `origin/HEAD unset: ${unsetHead}`);
    assert.deepEqual(a.files.map((f) => f.path), ['b.ts']);
  }
});

test('detached HEAD on a branch audits from the merge base with main', () => {
  const repo = makeRepo();
  write(repo, 'z.md', 'second\n');
  git(repo, 'add', 'z.md');
  git(repo, 'commit', '-q', '-m', 'main 2');
  const mainSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '-q', '-c', 'feat');
  write(repo, 'b.ts', lines(2));
  git(repo, 'add', 'b.ts');
  git(repo, 'commit', '-q', '-m', 'feat');
  git(repo, 'switch', '-q', '--detach');
  const a = audit(repo);
  assert.deepEqual(a.base, { ref: mainSha, kind: 'merge-base' });
  assert.deepEqual(a.newFiles, ['b.ts']);
});

test('an empty repo audits from the empty tree as root', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sp-test-')));
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'a.ts', lines(2));
  const a = audit(repo);
  assert.equal(a.base.kind, 'root');
  assert.deepEqual(a.newFiles, ['a.ts']);
});

test('duplicates wait for --dup', () => {
  const repo = makeRepo();
  write(repo, 'a.ts', lines(6));
  const r = run(repo, ['audit']);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.split('\n').includes('duplicates: run audit --dup'), r.stdout);
  assert.equal(audit(repo).duplicates, null);
});

// git alone on PATH: no npx, so nothing can reach the network.
function noNpxEnv() {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'sp-bin-')));
  const gitBin = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  execFileSync('ln', ['-s', gitBin, join(bin, 'git')]);
  return { ...process.env, PATH: bin };
}

test('audit --dup without npx says duplicates are not measured and still reports', () => {
  const repo = makeRepo();
  write(repo, 'a.ts', lines(6));
  write(repo, 'b.ts', lines(3));
  const env = noNpxEnv();
  const text = spawnSync(process.execPath, [SP, 'audit', '--dup'], { cwd: repo, encoding: 'utf8', env });
  assert.equal(text.status, 0, text.stderr);
  const out = text.stdout.split('\n');
  assert.match(out[0], /^base: merge-base /);
  assert.ok(out.includes('A b.ts +3 -0'), text.stdout);
  assert.ok(out.includes('duplicates: not measured (npx not found)'), text.stdout);
  const json = spawnSync(process.execPath, [SP, 'audit', '--dup', '--json'], { cwd: repo, encoding: 'utf8', env });
  assert.equal(json.status, 0, json.stderr);
  const a = JSON.parse(json.stdout);
  assert.equal(a.duplicates, null);
  assert.deepEqual(a.newFiles, ['b.ts']);
  assert.equal(git(repo, 'status', '--porcelain'), 'M a.ts\n?? b.ts');
});

test('audit --dup with no changed code needs no jscpd', () => {
  const repo = makeRepo();
  write(repo, 'a.test.ts', lines(6, 't'));
  write(repo, 'README.md', 'docs\n');
  const r = spawnSync(process.execPath, [SP, 'audit', '--dup', '--json'], { cwd: repo, encoding: 'utf8', env: noNpxEnv() });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).duplicates, { count: 0, clones: [] });
});

// A fake npx first on PATH: it records its cwd and args, then acts on FAKE_MODE with the
// `-o <dir>` it was given (report = copy FAKE_REPORT to <dir>/report.json).
const FAKE_NPX = `#!/bin/sh
pwd -P > "$FAKE_LOG"
if [ -f package.json ]; then cat package.json >> "$FAKE_LOG"; else echo no-package >> "$FAKE_LOG"; fi
out=
for a in "$@"; do printf '%s\\n' "$a" >> "$FAKE_LOG"; done
while [ $# -gt 0 ]; do
  [ "$1" = -o ] && out=$2
  [ "$1" = --config ] && cp "$2" "$FAKE_LOG.config"
  shift
done
[ -n "$out" ] && mkdir -p "$out"
case "$FAKE_MODE" in
  fail) echo boom >&2; exit 1 ;;
  bad) printf 'not json' > "$out/report.json" ;;
  none) ;;
  hang) sleep 30 & echo $! > "$FAKE_PID"; wait ;;
  *) cp "$FAKE_REPORT" "$out/report.json" ;;
esac
`;

function fakeNpx(mode, extra = {}) {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'sp-fake-')));
  writeFileSync(join(bin, 'npx'), FAKE_NPX, { mode: 0o755 });
  return {
    bin,
    env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, FAKE_MODE: mode, FAKE_LOG: join(bin, 'log'), ...extra },
  };
}

function auditDup(repo, env, json = false) {
  const r = spawnSync(process.execPath, [SP, 'audit', '--dup', ...(json ? ['--json'] : [])], { cwd: repo, encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  return json ? JSON.parse(r.stdout) : r.stdout.split('\n').find((l) => l.startsWith('duplicates: '));
}

const clone = (a, b, isNew, at = 1) => ({
  format: 'typescript', lines: 5, isNew,
  firstFile: { name: a, start: at, end: at + 4 }, secondFile: { name: b, start: at, end: at + 4 },
});

function makeDupRepo() {
  const repo = makeRepo({ 'a.ts': lines(5), 'u1.ts': lines(5, 'u'), 'u2.ts': lines(5, 'u') });
  write(repo, 'a.ts', lines(6));
  write(repo, 'b.ts', lines(5));
  return repo;
}

function dupState(repo) {
  return join(repo, '.git', 'strategic-programming', createHash('sha1').update(repo).digest('hex').slice(0, 12));
}

function reportFile(dir, duplicates) {
  const path = join(dir, 'fake-report.json');
  writeFileSync(path, JSON.stringify({ duplicates }));
  return path;
}

test('audit --dup counts only new clones naming a changed file, with paths relative to the repo', () => {
  const repo = makeDupRepo();
  const { bin, env } = fakeNpx('report');
  env.FAKE_REPORT = reportFile(bin, [
    clone('a.ts', 'b.ts', false),
    clone('./a.ts', 'b.ts', true, 10),
    clone('u1.ts', 'u2.ts', true),
    clone(join(repo, 'b.ts'), join(repo, 'u1.ts'), true, 20),
  ]);
  const a = auditDup(repo, env, true);
  assert.deepEqual(a.duplicates, {
    count: 2,
    clones: [
      { a: { path: 'a.ts', start: 10, end: 14 }, b: { path: 'b.ts', start: 10, end: 14 }, lines: 5 },
      { a: { path: 'b.ts', start: 20, end: 24 }, b: { path: 'u1.ts', start: 20, end: 24 }, lines: 5 },
    ],
  });
  assert.equal('duplicatesNote' in a, false);
  assert.equal(auditDup(repo, env), 'duplicates: 2 new (a.ts:10-14 ~ b.ts:10-14; b.ts:20-24 ~ u1.ts:20-24)');
  assert.equal(git(repo, 'status', '--porcelain'), 'M a.ts\n?? b.ts');
});

test('audit --dup lists five clones, then …', () => {
  const repo = makeDupRepo();
  const { bin, env } = fakeNpx('report');
  env.FAKE_REPORT = reportFile(bin, Array.from({ length: 6 }, (_, i) => clone('a.ts', 'b.ts', true, i * 10 + 1)));
  const line = auditDup(repo, env);
  assert.match(line, /^duplicates: 6 new \(/);
  assert.equal(line.match(/ ~ /g).length, 5);
  assert.ok(line.endsWith('; …)'), line);
});

test('audit --dup runs jscpd outside the repo with an empty config of its own', () => {
  const repo = makeDupRepo();
  write(repo, '.jscpd.json', '{"ignore":["**/*.ts"]}\n');
  write(repo, '.npmrc', 'registry=http://127.0.0.1:9/\n');
  write(repo, 'package.json', '{"jscpd":{"ignore":["**/*.ts"]}}\n');
  const { bin, env } = fakeNpx('report');
  env.FAKE_REPORT = reportFile(bin, []);
  assert.equal(auditDup(repo, env), 'duplicates: none');
  const [cwd, pkg, ...args] = readFileSync(env.FAKE_LOG, 'utf8').trimEnd().split('\n');
  const state = dupState(repo);
  // npm takes the nearest package.json as the project (and reads its .npmrc): one of its own.
  assert.ok(cwd.startsWith(`${realpathSync(state)}/dup.`), `cwd ${cwd}`);
  assert.equal(pkg, '{}');
  assert.deepEqual(args.slice(0, 2), ['-y', 'jscpd@5.4.1']);
  assert.equal(args.at(-1), repo, 'the repo top is the scan path');
  assert.ok(args.includes('--config'), args.join(' '));
  assert.equal(readFileSync(`${env.FAKE_LOG}.config`, 'utf8').trim(), '{}');
  assert.deepEqual(readdirSync(state).filter((f) => f.startsWith('dup')), [], 'the run dir is removed');
});

test('audit --dup reports a failing jscpd with its first stderr line, in text and json', () => {
  const repo = makeDupRepo();
  const { env } = fakeNpx('fail');
  assert.equal(auditDup(repo, env), 'duplicates: not measured (jscpd failed: boom)');
  const a = auditDup(repo, env, true);
  assert.equal(a.duplicates, null);
  assert.equal(a.duplicatesNote, 'jscpd failed: boom');
});

test('audit --dup says an invalid report is unreadable', () => {
  const repo = makeDupRepo();
  assert.equal(auditDup(repo, fakeNpx('bad').env), 'duplicates: not measured (jscpd report unreadable)');
});

test('a stale report from an earlier run is never read', () => {
  const repo = makeDupRepo();
  audit(repo);
  const state = dupState(repo);
  const stale = JSON.stringify({ duplicates: [clone('a.ts', 'b.ts', true)] });
  for (const d of ['dup', `dup.${process.pid}`, 'dup.1']) {
    mkdirSync(join(state, d), { recursive: true });
    writeFileSync(join(state, d, 'report.json'), stale);
  }
  assert.equal(auditDup(repo, fakeNpx('fail').env), 'duplicates: not measured (jscpd failed: boom)');
  assert.equal(auditDup(repo, fakeNpx('none').env), 'duplicates: not measured (jscpd report unreadable)');
});

test('a failed jscpd run leaves no base worktree behind and keeps the others', () => {
  const repo = makeDupRepo();
  const cpd = join(tmpdir(), `cpd-base-ref-test-${process.pid}`);
  rmSync(cpd, { recursive: true, force: true });
  const other = join(realpathSync(mkdtempSync(join(tmpdir(), 'sp-wt-'))), 'wt');
  git(repo, 'worktree', 'add', '-q', '--detach', cpd);
  git(repo, 'worktree', 'add', '-q', '--detach', other);
  assert.equal(auditDup(repo, fakeNpx('fail').env), 'duplicates: not measured (jscpd failed: boom)');
  const listed = git(repo, 'worktree', 'list', '--porcelain').split('\n')
    .filter((l) => l.startsWith('worktree ')).map((l) => realpathSync(l.slice(9)));
  assert.deepEqual(listed, [repo, realpathSync(other)]);
  assert.equal(existsSync(cpd), false);
});

test('a jscpd that hangs is killed with its children at the timeout', () => {
  const repo = makeDupRepo();
  const { bin, env } = fakeNpx('hang', { SP_DUP_TIMEOUT_MS: '500' });
  env.FAKE_PID = join(bin, 'pid');
  const t = Date.now();
  assert.equal(auditDup(repo, env), 'duplicates: not measured (jscpd timed out after 0.5 s)');
  assert.ok(Date.now() - t < 10_000);
  const pid = Number(readFileSync(env.FAKE_PID, 'utf8'));
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) {
    try { process.kill(pid, 0); execFileSync('sleep', ['0.05']); } catch { alive = false; }
  }
  assert.equal(alive, false, `child ${pid} still running`);
});

test('audit outside a git repository says so and exits 0', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sp-norepo-')));
  const r = run(dir, ['audit']);
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', 'sp: not a git repository\n']);
});

test('lockfiles, json and binary files are not counted', () => {
  const repo = makeRepo({ 'a.ts': lines(5), 'package-lock.json': '{}\n', 'x.json': '{}\n' });
  run(repo, ['start']);
  write(repo, 'package-lock.json', '{"a":1}\n');
  write(repo, 'x.json', '{"b":2}\n');
  writeFileSync(join(repo, 'img.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]));
  const a = audit(repo);
  assert.deepEqual(a.files, []);
  assert.deepEqual(a.code, { added: 0, removed: 0 });
  assert.equal(a.size, 'small');
});

test('a rename is not a new file', () => {
  const repo = makeRepo();
  run(repo, ['start']);
  git(repo, 'mv', 'a.ts', 'b.ts');
  const a = audit(repo);
  assert.deepEqual(a.newFiles, []);
  assert.deepEqual(a.files, [{ path: 'b.ts', added: 0, removed: 0, test: false, status: 'R' }]);
  assert.equal(a.size, 'small');
});

test('an untracked non-code file present at start is not a rename source', () => {
  const repo = makeRepo();
  write(repo, 'x.ts.orig', lines(20, 'x'));
  run(repo, ['start']);
  write(repo, 'y.ts', lines(20, 'x') + 'one more\n');
  const a = audit(repo);
  assert.deepEqual(a.files.map((f) => [f.path, f.status]), [['y.ts', 'A']]);
  assert.deepEqual(a.newFiles, ['y.ts']);
});

test('a code file renamed to a non-code name is deleted, staged or not', () => {
  const deleted = [{ path: 'a.ts', added: 0, removed: 5, test: false, status: 'D' }];
  const staged = makeRepo();
  run(staged, ['start']);
  git(staged, 'mv', 'a.ts', 'a.md');
  assert.deepEqual(audit(staged).files, deleted);

  const unstaged = makeRepo();
  run(unstaged, ['start']);
  write(unstaged, 'a.md', readFileSync(join(unstaged, 'a.ts'), 'utf8'));
  rmSync(join(unstaged, 'a.ts'));
  assert.deepEqual(audit(unstaged).files, deleted);
});

test('an unstaged rm of a code file is a deletion', () => {
  const repo = makeRepo({ 'a.ts': lines(5), 'b.ts': lines(2) });
  rmSync(join(repo, 'a.ts'));
  assert.ok(run(repo, ['audit']).stdout.includes('\nD a.ts +0 -5\n'));
  assert.deepEqual(audit(repo).files.map((f) => [f.path, f.status]), [['a.ts', 'D']]);
});

test('pathspec settings in the environment do not hide changes', () => {
  const repo = makeRepo();
  write(repo, 'a.ts', lines(6));
  for (const v of ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']) {
    assert.deepEqual(audit(repo, { [v]: '1' }).files.map((f) => f.path), ['a.ts'], v);
  }
});

test('stale private indexes are cleaned, fresh ones kept', () => {
  const repo = makeRepo();
  run(repo, ['start']);
  const state = join(repo, '.git', 'strategic-programming', createHash('sha1').update(repo).digest('hex').slice(0, 12));
  // 99999999 is above any pid limit (dead); this test process is alive.
  const dead = 'snapshot.99999999.index', lock = 'snapshot.99999998.index.lock';
  const live = `snapshot.${process.pid}.index`, fresh = 'snapshot.99999997.index';
  for (const f of [dead, lock, live, fresh]) writeFileSync(join(state, f), '');
  for (const f of [dead, lock, live]) utimesSync(join(state, f), 1e9, 1e9);
  write(repo, 'a.ts', lines(6));
  audit(repo);
  assert.deepEqual(readdirSync(state).filter((f) => f.startsWith('snapshot.')).sort(), [live, fresh].sort());
});

test('a graph nx wrote badly is remembered as failed; one already there is not', () => {
  const nx = '#!/bin/sh\nfor a in "$@"; do case "$a" in --file=*) printf "{bad" > "${a#--file=}";; esac; done\n';
  const repo = makeRepo({ 'a.ts': lines(5), 'nx.json': '{}\n', '.gitignore': 'node_modules/\n' });
  mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', '.bin', 'nx'), nx, { mode: 0o755 });
  const head = git(repo, 'rev-parse', 'HEAD').slice(0, 12);
  const state = join(repo, '.git', 'strategic-programming', createHash('sha1').update(repo).digest('hex').slice(0, 12));
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, `graph-${head}.json`), '{other');
  write(repo, 'a.ts', lines(6));
  assert.deepEqual(audit(repo).shared, []);
  assert.ok(!existsSync(join(state, `graph-${head}.json.failed`)), 'another process wrote that file');

  rmSync(join(state, `graph-${head}.json`));
  assert.deepEqual(audit(repo).shared, []);
  assert.ok(existsSync(join(state, `graph-${head}.json.failed`)), 'this process wrote it');
});

test('paths with spaces and accents are read whole', () => {
  const repo = makeRepo();
  run(repo, ['start']);
  write(repo, 'src/é dir/a b.ts', lines(3));
  const a = audit(repo);
  assert.deepEqual(a.newFiles, ['src/é dir/a b.ts']);
  assert.deepEqual(a.code, { added: 3, removed: 0 });
  assert.ok(run(repo, ['audit']).stdout.includes('A src/é dir/a b.ts +3 -0\n'));
});

test('the start point survives gc, and a lost one falls back to the merge base', () => {
  const repo = makeRepo();
  write(repo, 'pre.ts', lines(9));
  run(repo, ['start']);
  git(repo, 'gc', '-q', '--prune=now');
  assert.equal(audit(repo).base.kind, 'start');

  for (const ref of git(repo, 'for-each-ref', '--format=%(refname)', 'refs/strategic-programming/').split('\n')) {
    if (ref) git(repo, 'update-ref', '-d', ref);
  }
  git(repo, 'gc', '-q', '--prune=now');
  const r = run(repo, ['audit']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout.split('\n')[0], /^base: merge-base [0-9a-f]{12} \(start point missing\)$/);
  assert.equal(audit(repo).base.kind, 'merge-base');
});

test('an error is reported on stderr and audit still exits 0', () => {
  const repo = makeRepo();
  run(repo, ['start']);
  const hash = createHash('sha1').update(repo).digest('hex').slice(0, 12);
  writeFileSync(join(repo, '.git', 'strategic-programming', hash, 'start.json'), '{not json');
  const r = run(repo, ['audit']);
  assert.equal(r.code, 0);
  assert.match(r.stderr, /^sp: .+\n$/);
});

test('start and audit leave the real index alone and no private index behind', () => {
  const repo = makeRepo({ 'a.ts': lines(5), 'b.ts': lines(5) });
  write(repo, 'a.ts', lines(6));
  git(repo, 'add', 'a.ts');
  utimesSync(join(repo, 'b.ts'), 1e9, 1e9); // same content, new mtime: a status refresh would rewrite the index
  const index = join(repo, '.git', 'index');
  const before = [git(repo, 'diff', '--cached', '--name-only'), readFileSync(index).toString('hex')];
  run(repo, ['start']);
  utimesSync(join(repo, 'b.ts'), 2e9, 2e9);
  audit(repo);
  assert.deepEqual([git(repo, 'diff', '--cached', '--name-only'), readFileSync(index).toString('hex')], before);
  const hash = createHash('sha1').update(repo).digest('hex').slice(0, 12);
  assert.deepEqual(readdirSync(join(repo, '.git', 'strategic-programming', hash)), ['start.json']);
});

test('ignored and generated files are not counted', () => {
  const repo = makeRepo({ 'a.ts': lines(5), '.gitignore': 'out/\n', '.gitattributes': 'gen/*.ts linguist-generated\n' });
  run(repo, ['start']);
  write(repo, 'out/x.ts', lines(3));
  write(repo, 'gen/x.ts', lines(3));
  write(repo, '.pnp.cjs', lines(3));
  write(repo, '.pnp.loader.mjs', lines(3));
  write(repo, 'a.ts', lines(6));
  const a = audit(repo);
  assert.deepEqual(a.files.map((f) => f.path), ['a.ts']);
  assert.deepEqual(a.newFiles, []);
});

test('two code files or a new code file is full', () => {
  const two = makeRepo({ 'a.ts': lines(5), 'b.py': lines(5) });
  run(two, ['start']);
  write(two, 'a.ts', lines(6));
  write(two, 'b.py', lines(4));
  assert.equal(audit(two).size, 'full');

  const added = makeRepo();
  run(added, ['start']);
  write(added, 'c.go', lines(1));
  const a = audit(added);
  assert.deepEqual(a.newFiles, ['c.go']);
  assert.equal(a.size, 'full');
});

test('start in a repo with no commits, then audit reports', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sp-test-')));
  git(repo, 'init', '-q', '-b', 'main');
  const s = run(repo, ['start']);
  assert.deepEqual([s.code, s.stderr], [0, '']);
  write(repo, 'a.ts', lines(2));
  const r = run(repo, ['audit']);
  assert.deepEqual([r.code, r.stderr], [0, '']);
  assert.match(r.stdout, /^base: start [0-9a-f]{12}\n/);
  assert.ok(r.stdout.includes('A a.ts +2 -0\n'), r.stdout);
});

function makeWorkspace(workspaces, extra = {}) {
  const pkg = (name, deps = {}) => JSON.stringify({ name, version: '1.0.0', ...deps }) + '\n';
  return makeRepo({
    'package.json': JSON.stringify({ name: 'root', private: true, ...(workspaces && { workspaces }) }) + '\n',
    'packages/utils/package.json': pkg('utils'),
    'packages/utils/index.ts': lines(3),
    'packages/utils-x/package.json': pkg('utils-x'),
    'packages/utils-x/index.ts': lines(3),
    'packages/solo/package.json': pkg('solo'),
    'packages/solo/index.ts': lines(3),
    'apps/a/package.json': pkg('a', { dependencies: { utils: '*', solo: '*' } }),
    'apps/a/index.ts': lines(3),
    'apps/b/package.json': pkg('b', { devDependencies: { utils: '*' } }),
    'apps/b/index.ts': lines(3),
    ...extra,
  });
}

test('a change in a package two projects depend on needs the reviewer', () => {
  const pnpm = { 'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - \"apps/*\"\n" };
  for (const [workspaces, extra] of [[['packages/*', 'apps/*']], [{ packages: ['packages/*', 'apps/*'] }], [null, pnpm]]) {
    const repo = makeWorkspace(workspaces, extra);
    run(repo, ['start']);
    write(repo, 'packages/utils/index.ts', lines(4));
    const a = audit(repo);
    assert.deepEqual(a.shared, ['utils'], JSON.stringify(workspaces ?? extra));
    assert.equal(a.size, 'full+reviewer');
    assert.ok(run(repo, ['audit']).stdout.includes('\nsize: full+reviewer\nshared: utils\n'));
  }
});

test('a package one project depends on is not shared', () => {
  const repo = makeWorkspace(['packages/*', 'apps/*']);
  run(repo, ['start']);
  write(repo, 'packages/solo/index.ts', lines(4));
  const a = audit(repo);
  assert.deepEqual(a.shared, []);
  assert.equal(a.size, 'small');
  assert.ok(run(repo, ['audit']).stdout.includes('\nshared: none\n'));
});

test('a file belongs to its own package, not one whose name it starts with', () => {
  const repo = makeWorkspace(['packages/*', 'apps/*']);
  run(repo, ['start']);
  write(repo, 'packages/utils-x/index.ts', lines(4));
  assert.deepEqual(audit(repo).shared, []);
});

test('an excluded workspace is not a project', () => {
  const repo = makeWorkspace(['packages/*', '!packages/utils', 'apps/*']);
  run(repo, ['start']);
  write(repo, 'packages/utils/index.ts', lines(4));
  assert.deepEqual(audit(repo).shared, []);
});

test('a workspace list it cannot read still gives the report, with shared not measured and the size at least full', () => {
  const repo = makeWorkspace([42, 'packages/*', 'apps/*']);
  run(repo, ['start']);
  write(repo, 'packages/utils/index.ts', lines(4));
  const r = run(repo, ['audit']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^base: start /);
  assert.ok(r.stdout.includes('\nsize: full\nshared: not measured (graph)\n'), r.stdout);
  const a = audit(repo);
  assert.equal(a.shared, null);
  assert.equal(a.size, 'full', 'a one-file change is not small when the graph was not read');
});

test('new exports are listed, moved ones are not', () => {
  const repo = makeRepo({ 'a.ts': lines(5), 'm.ts': 'export function moved() {}\n', 'b.py': lines(2) });
  run(repo, ['start']);
  write(repo, 'a.ts', lines(5) + 'export function toRange() {}\nexport { a };\n');
  const a = audit(repo);
  assert.deepEqual(a.exports, [{ path: 'a.ts', name: 'toRange' }, { path: 'a.ts', name: 'a' }]);
  assert.ok(run(repo, ['audit']).stdout.includes('\nexports: toRange, a\n'));

  git(repo, 'checkout', '-q', '--', 'a.ts');
  git(repo, 'mv', 'm.ts', 'moved.ts');
  const m = audit(repo);
  assert.deepEqual(m.files.map((f) => [f.path, f.status]), [['moved.ts', 'R']]);
  assert.deepEqual(m.exports, []);
  assert.ok(run(repo, ['audit']).stdout.includes('\nexports: none\n'));

  write(repo, 'b.py', lines(3));
  assert.ok(run(repo, ['audit']).stdout.includes('\nexports: none; not measured (py)\n'));
  git(repo, 'reset', '-q', '--hard');
  write(repo, 'b.py', lines(3));
  assert.ok(run(repo, ['audit']).stdout.includes('\nexports: not measured (py)\n'));
});

test('exports are read from paths with spaces and accents', () => {
  const repo = makeRepo();
  run(repo, ['start']);
  write(repo, 'src/é dir/a "b".ts', 'export class Range {}\nexport type { T as U } from "./t";\n');
  assert.deepEqual(audit(repo).exports, [
    { path: 'src/é dir/a "b".ts', name: 'Range' },
    { path: 'src/é dir/a "b".ts', name: 'U' },
  ]);
});

test('a new export makes a one-file change not small', () => {
  const repo = makeRepo();
  run(repo, ['start']);
  write(repo, 'a.ts', lines(5) + 'export const x = 1;\nexport{y,\n  z as w}\n');
  const a = audit(repo);
  assert.deepEqual(a.exports, [{ path: 'a.ts', name: 'x' }, { path: 'a.ts', name: 'y' }, { path: 'a.ts', name: 'w' }]);
  assert.equal(a.size, 'full');
});

test('a new test file beside an existing one is flagged', () => {
  const repo = makeRepo({ 'src/a.ts': lines(3), 'src/a.test.ts': lines(3), 'lib/c.ts': lines(3) });
  run(repo, ['start']);
  write(repo, 'src/b.test.ts', lines(2));
  write(repo, 'lib/c.test.ts', lines(2));
  const a = audit(repo);
  assert.deepEqual(a.testBeside, [{ added: 'src/b.test.ts', existing: 'src/a.test.ts' }]);
  assert.ok(run(repo, ['audit']).stdout.includes('\ntests beside: src/b.test.ts (next to src/a.test.ts)\n'));

  const none = makeRepo();
  run(none, ['start']);
  write(none, 'a.ts', lines(6));
  assert.deepEqual(audit(none).testBeside, []);
  assert.ok(run(none, ['audit']).stdout.includes('\ntests beside: none\n'));
});

const CODE_MAP = [
  '# Code map', '',
  '| Concept | Home |', '|---|---|', '| dates | utils |', '',
  '| Concept | Home | Path | Precedent |', '|---|---|---|---|',
  '| date ranges | utils | `packages/utils/src/lib/js`, `docs/x` | toRange |',
  '| empty | none | | |', '',
].join('\n');

test('a new file in a shared package outside the map is flagged', () => {
  const repo = makeWorkspace(['packages/*', 'apps/*'], { 'docs/code-map.md': CODE_MAP });
  run(repo, ['start']);
  write(repo, 'packages/utils/src/other/x.ts', lines(2));
  write(repo, 'packages/utils/src/lib/js/y.ts', lines(2));
  write(repo, 'apps/a/src/z.ts', lines(2));
  const a = audit(repo);
  assert.deepEqual(a.unlistedHome, ['packages/utils/src/other/x.ts']);
  assert.ok(run(repo, ['audit']).stdout.includes('\nunlisted home: packages/utils/src/other/x.ts\n'));
});

test('the old .agents/code-map.md still works, and docs/code-map.md wins when both exist', () => {
  const legacy = makeWorkspace(['packages/*', 'apps/*'], { '.agents/code-map.md': CODE_MAP });
  run(legacy, ['start']);
  write(legacy, 'packages/utils/src/other/x.ts', lines(2));
  assert.deepEqual(audit(legacy).unlistedHome, ['packages/utils/src/other/x.ts']);
  const both = makeWorkspace(['packages/*', 'apps/*'], {
    'docs/code-map.md': '| Concept | Path |\n|---|---|\n| all | packages/utils |\n',
    '.agents/code-map.md': CODE_MAP,
  });
  run(both, ['start']);
  write(both, 'packages/utils/src/other/x.ts', lines(2));
  assert.deepEqual(audit(both).unlistedHome, []);
});

test('no code map means unlisted home is not measured', () => {
  const repo = makeWorkspace(['packages/*', 'apps/*']);
  run(repo, ['start']);
  write(repo, 'packages/utils/src/other/x.ts', lines(2));
  assert.equal(audit(repo).unlistedHome, null);
  const text = run(repo, ['audit']).stdout;
  assert.ok(text.includes('\ncode map: none\n'), text);
  assert.ok(!text.includes('unlisted home'), text);
});

test('an edited export is not new', () => {
  const repo = makeRepo({ 'a.ts': 'export function foo(a) {}\n' + lines(3) });
  run(repo, ['start']);
  write(repo, 'a.ts', 'export function foo(a, b) {}\n' + lines(3));
  const a = audit(repo);
  assert.deepEqual(a.exports, []);
  assert.equal(a.size, 'small');
});

test('an export moved into another existing file is not new', () => {
  const repo = makeRepo({ 'a.ts': lines(3) + 'export function f() {}\n', 'b.ts': lines(3) });
  run(repo, ['start']);
  write(repo, 'a.ts', lines(3));
  write(repo, 'b.ts', lines(3) + 'export function f() {}\n');
  assert.deepEqual(audit(repo).exports, []);
});

test('an added line starting with ++ is not a file header', () => {
  const repo = makeRepo();
  run(repo, ['start']);
  write(repo, 'a.ts', lines(5) + '++ x\nexport const later = 1;\n');
  assert.deepEqual(audit(repo).exports, [{ path: 'a.ts', name: 'later' }]);
});

test('export forms: declare, const enum, export * as, and no keyword taken for a name', () => {
  const repo = makeRepo();
  run(repo, ['start']);
  write(repo, 'a.ts', lines(5) + [
    'export default class extends Base {}',
    'export const enum Dir {}',
    "export * as ns from './x';",
    'export declare function d(): void;',
    'export class C implements I {}',
  ].join('\n') + '\n');
  assert.deepEqual(audit(repo).exports.map((e) => e.name), ['Dir', 'ns', 'd', 'C']);
});

// Workspace where packages/lib is shared too (apps a and b both depend on it).
function makeLibWorkspace(map) {
  const pkg = (name, deps = {}) => JSON.stringify({ name, version: '1.0.0', ...deps }) + '\n';
  return makeWorkspace(['packages/*', 'apps/*'], {
    'packages/lib/package.json': pkg('lib'),
    'packages/lib/index.ts': lines(3),
    'apps/a/package.json': pkg('a', { dependencies: { utils: '*', solo: '*', lib: '*' } }),
    'apps/b/package.json': pkg('b', { devDependencies: { utils: '*', lib: '*' } }),
    'docs/code-map.md': map,
  });
}

test('map paths: * stays in a segment, **/ matches zero or more directories, a leading / is ignored', () => {
  const repo = makeLibWorkspace('| Concept | Path |\n|---|---|\n| src | `packages/*/src` |\n| libs | `/packages/**/lib` |\n');
  run(repo, ['start']);
  for (const p of ['packages/utils/src/x.ts', 'packages/utils/lib/x.ts', 'packages/lib/x.ts', 'packages/utils/other/x.ts']) {
    write(repo, p, lines(2));
  }
  assert.deepEqual(audit(repo).unlistedHome, ['packages/utils/other/x.ts']);
});

test('a map path covers its own directory, not one whose name it starts with', () => {
  const repo = makeLibWorkspace('| Concept | Path |\n|---|---|\n| js | packages/utils/src/lib/js |\n');
  run(repo, ['start']);
  write(repo, 'packages/utils/src/lib/js/y.ts', lines(2));
  write(repo, 'packages/utils/src/lib/jsx/y.ts', lines(2));
  assert.deepEqual(audit(repo).unlistedHome, ['packages/utils/src/lib/jsx/y.ts']);
});

test('a fenced example table is not the code map', () => {
  const map = [
    '# Code map', '', 'Example:', '', '```md',
    '| Concept | Path |', '|---|---|', '| x | packages/utils/src/other |',
    '```', '', '~~~',
    '| Concept | Path |', '|---|---|', '| y | packages/utils/src/other |',
    '~~~', '',
    '| Concept | path |', '| :- | -: |', '| dates | packages/utils/src/lib |', '',
  ].join('\n');
  const repo = makeWorkspace(['packages/*', 'apps/*'], { 'docs/code-map.md': map });
  run(repo, ['start']);
  write(repo, 'packages/utils/src/other/x.ts', lines(2));
  write(repo, 'packages/utils/src/lib/y.ts', lines(2));
  assert.deepEqual(audit(repo).unlistedHome, ['packages/utils/src/other/x.ts']);
});

test('a code map without a Path column says so', () => {
  const repo = makeWorkspace(['packages/*', 'apps/*'], {
    'docs/code-map.md': '| Concept | Home |\n|---|---|\n| dates | utils |\n',
  });
  run(repo, ['start']);
  write(repo, 'packages/utils/src/other/x.ts', lines(2));
  assert.equal(audit(repo).unlistedHome, null);
  const text = run(repo, ['audit']).stdout;
  assert.ok(text.includes('\ncode map: no Path column\n'), text);
  assert.ok(!text.includes('code map: none'), text);
});

test('a graph it cannot read leaves unlisted home not measured', () => {
  // 42 in the workspace list makes packageGraph throw (42.startsWith).
  const repo = makeWorkspace([42, 'packages/*', 'apps/*'], { 'docs/code-map.md': CODE_MAP });
  run(repo, ['start']);
  write(repo, 'packages/utils/src/other/x.ts', lines(2));
  assert.equal(audit(repo).unlistedHome, null);
  const r = run(repo, ['audit']);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes('\nunlisted home: not measured (graph)\n'), r.stdout);
});

test('a modified file or a new test file in a shared package outside the map is not flagged', () => {
  const repo = makeWorkspace(['packages/*', 'apps/*'], { 'docs/code-map.md': CODE_MAP });
  run(repo, ['start']);
  write(repo, 'packages/utils/index.ts', lines(4));
  write(repo, 'packages/utils/src/other/x.test.ts', lines(2));
  const a = audit(repo);
  assert.deepEqual(a.shared, ['utils']);
  assert.deepEqual(a.unlistedHome, []);
});

// The hook is spawned from os.tmpdir(), so only the payload's cwd points it at the repo.
function call(cmd, payload) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const r = spawnSync('node', [SP, cmd], { cwd: tmpdir(), input, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
const hook = (payload) => call('hook', payload);
const turn = (payload) => call('turn', payload);

const MAP = { 'docs/code-map.md': '| Concept | Path |\n|---|---|\n| all | src |\n' };
// A repo that opted in to the hook through a committed code map.
const makeHookRepo = (files = { 'a.ts': lines(5) }) => makeRepo({ ...files, ...MAP });
const stateOf = (repo) => join(repo, '.git', 'strategic-programming', createHash('sha1').update(repo).digest('hex').slice(0, 12));

const ANSWER = 'Answer every flag above against your placement note: remove the code, justify it, '
  + 'or (unlisted home) add a code-map row or move the file. The numbers stand.';

test('blocks once when code changed, then stays silent on the same diff', () => {
  const repo = makeHookRepo();
  full(repo);
  const out = hook({ cwd: repo, stop_hook_active: false });
  assert.equal(out.decision, 'block');
  assert.ok(out.reason.startsWith('strategic-programming audit (see the strategic-programming skill):\nchange since the base: full'), out.reason);
  assert.deepEqual(Object.keys(out).sort(), ['decision', 'hookSpecificOutput', 'reason']);
  assert.deepEqual(out.hookSpecificOutput, { hookEventName: 'Stop', decision: 'block', reason: out.reason });
  assert.ok(out.reason.includes(ANSWER), out.reason);
  assert.equal(git(repo, 'status', '--porcelain'), 'M a.ts\n?? n6.ts', 'the hook writes nothing in the working tree');

  assert.deepEqual(hook({ cwd: repo, stop_hook_active: false }), {});
  write(repo, 'README.md', 'docs\n');
  assert.deepEqual(hook({ cwd: repo }), {}, 'a docs edit is not a new code diff');
  write(repo, 'a.ts', lines(7));
  assert.deepEqual(hook({ cwd: repo, stop_hook_active: false }), {}, 'one file edited since the audit is small');
  write(repo, 'a.test.ts', lines(2, 't'));
  assert.deepEqual(hook({ cwd: repo }), {}, 'a test beside it keeps the change small');
});

test('the hook still opts in through the old .agents/code-map.md', () => {
  const repo = makeRepo({ 'a.ts': lines(5), '.agents/code-map.md': MAP['docs/code-map.md'] });
  full(repo);
  assert.equal(hook({ cwd: repo, stop_hook_active: false }).decision, 'block');
});

test('silent when already continuing', () => {
  const repo = makeHookRepo();
  full(repo);
  assert.deepEqual(hook({ cwd: repo, stop_hook_active: true }), {});
  assert.deepEqual(hook({ cwd: repo, stopHookActive: true }), {});
  assert.equal(hook({ cwd: repo, stopHookActive: false }).decision, 'block');
});

test('silent without code changes', () => {
  const repo = makeHookRepo();
  write(repo, 'README.md', 'docs\n');
  assert.deepEqual(hook({ cwd: repo }), {});
  write(repo, 'a.test.ts', lines(3, 't'));
  assert.deepEqual(hook({ cwd: repo }), {});
  assert.ok(!readdirSync(stateOf(repo)).some((f) => f.startsWith('since')), 'a silent run writes no since record');
});

test('silent outside a repo or on bad input', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sp-norepo-')));
  assert.deepEqual(hook({ cwd: dir, stop_hook_active: false }), {});
  assert.deepEqual(hook('not json'), {});
  assert.deepEqual(hook(''), {});
  assert.deepEqual(hook('null'), {});
  assert.deepEqual(turn({ cwd: dir }), {});
  assert.deepEqual(turn('not json'), {});
  assert.deepEqual(turn(''), {});
});

// A feature branch off main that already holds a committed code change.
function makeBranchRepo() {
  const repo = makeHookRepo();
  git(repo, 'checkout', '-q', '-b', 'feat');
  write(repo, 'b.ts', lines(4));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'feat');
  return repo;
}

// A change the hook must speak about: one edited and one new code file.
const full = (repo, n = 6) => { write(repo, 'a.ts', lines(n)); write(repo, `n${n}.ts`, lines(2)); };
const body = (out) => (out.reason ?? out.permissionDecisionReason).split('\n');
// A feature branch that already holds `n` committed new code files.
function makeBigBranch(n) {
  const repo = makeHookRepo();
  git(repo, 'checkout', '-q', '-b', 'feat');
  for (let i = 0; i < n; i++) write(repo, `big/f${i}.ts`, lines(2));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'big');
  return repo;
}

test('a turn with no code change stays silent even when the branch has code', () => {
  const repo = makeBranchRepo();
  assert.deepEqual(turn({ cwd: repo, session_id: 's1' }), {});
  assert.deepEqual(hook({ cwd: repo, session_id: 's1' }), {});
  assert.ok(!readdirSync(stateOf(repo)).some((f) => f.startsWith('since')), 'a silent run writes no since record');
  assert.equal(hook({ cwd: repo, session_id: 'never-sent-a-prompt' }).decision, 'block',
    'without a turn record the hook judges the diff since the base');
  assert.equal(git(repo, 'status', '--porcelain'), '', 'turn and hook write nothing in the working tree');
});

test('a turn where the agent changed code blocks', () => {
  const repo = makeBranchRepo();
  turn({ cwd: repo, sessionId: 's1' });
  full(repo);
  const out = hook({ cwd: repo, sessionId: 's1' });
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /\nM a\.ts \+1 -0\n/);
  assert.ok(!out.reason.includes('b.ts'), out.reason);
});

test('a turn that changed only tests or docs stays silent', () => {
  const repo = makeBranchRepo();
  turn({ cwd: repo, session_id: 's1' });
  write(repo, 'a.test.ts', lines(2, 't'));
  write(repo, 'notes.md', 'x\n');
  assert.deepEqual(hook({ cwd: repo, session_id: 's1' }), {});
});

test('user edits between turns are not judged', () => {
  const repo = makeHookRepo();
  turn({ cwd: repo, session_id: 's1' });
  full(repo);
  assert.equal(hook({ cwd: repo, session_id: 's1' }).decision, 'block');
  write(repo, 'a.ts', lines(8));
  turn({ cwd: repo, session_id: 's1' });
  assert.deepEqual(hook({ cwd: repo, session_id: 's1' }), {});
});

test('sessions are separate', () => {
  const repo = makeHookRepo();
  turn({ cwd: repo, session_id: 's1' });
  full(repo);
  turn({ cwd: repo, session_id: 's2' });
  assert.deepEqual(hook({ cwd: repo, session_id: 's2' }), {}, 's2 did not change code in its turn');
  assert.ok(!readdirSync(stateOf(repo)).some((f) => f.startsWith('since')), 'a silent run writes no since record');
  assert.equal(hook({ cwd: repo, session_id: 's1' }).decision, 'block');
});

test('without a session id the hook judges the base diff and turn records nothing', () => {
  const repo = makeBranchRepo();
  assert.deepEqual(turn({ cwd: repo }), {});
  assert.ok(!readdirSync(stateOf(repo)).some((f) => f.startsWith('turn-')), 'no record without an id');
  turn({ cwd: repo, session_id: 's1' });
  assert.equal(hook({ cwd: repo }).decision, 'block', 'a session record is not used for an id-less Stop');
  assert.deepEqual(hook({ cwd: repo }), {});
});

test('main moving under the same content stays silent', () => {
  const repo = makeBranchRepo();
  turn({ cwd: repo, session_id: 's1' });
  full(repo);
  assert.equal(hook({ cwd: repo, session_id: 's1' }).decision, 'block');
  git(repo, 'switch', '-q', 'main');
  write(repo, 'c.ts', lines(3));
  git(repo, 'add', 'c.ts');
  git(repo, 'commit', '-q', '-m', 'main 2');
  git(repo, 'switch', '-q', 'feat');
  git(repo, 'merge', '-q', '--no-edit', 'main');
  assert.equal(audit(repo).base.ref, git(repo, 'rev-parse', 'main'));
  assert.deepEqual(hook({ cwd: repo, session_id: 's1' }), {});
});

test('a merge conflict on a non-code file does not stop the snapshot', () => {
  const repo = makeHookRepo({ 'a.ts': lines(5), 'notes.md': 'base\n' });
  git(repo, 'switch', '-q', '-c', 'feat');
  write(repo, 'notes.md', 'feat\n');
  git(repo, 'commit', '-q', '-am', 'feat');
  git(repo, 'switch', '-q', 'main');
  write(repo, 'notes.md', 'main\n');
  git(repo, 'commit', '-q', '-am', 'main 2');
  git(repo, 'switch', '-q', 'feat');
  assert.equal(spawnSync('git', ['merge', '-q', 'main'], { cwd: repo }).status, 1);
  assert.match(git(repo, 'status', '--porcelain'), /^UU notes\.md$/m);
  turn({ cwd: repo, session_id: 's1' });
  assert.ok(readdirSync(stateOf(repo)).some((f) => f.startsWith('turn-')), 'turn records');
  full(repo);
  assert.deepEqual(audit(repo).files.map((f) => f.path), ['a.ts', 'n6.ts']);
  assert.equal(hook({ cwd: repo, session_id: 's1' }).decision, 'block');
});

test('turn and hook leave the real index alone and no private index behind', () => {
  const repo = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5) });
  write(repo, 'a.ts', lines(6));
  git(repo, 'add', 'a.ts');
  utimesSync(join(repo, 'b.ts'), 1e9, 1e9);
  const index = join(repo, '.git', 'index');
  const before = readFileSync(index).toString('hex');
  turn({ cwd: repo, session_id: 's1' });
  write(repo, 'b.ts', lines(6));
  write(repo, 'c.ts', lines(2));
  assert.equal(hook({ cwd: repo, session_id: 's1' }).decision, 'block');
  assert.equal(readFileSync(index).toString('hex'), before);
  assert.ok(!readdirSync(stateOf(repo)).some((f) => f.startsWith('snapshot.')), readdirSync(stateOf(repo)).join());
});

test('no opt-in means silent', () => {
  const repo = makeRepo();
  assert.deepEqual(turn({ cwd: repo, session_id: 's1' }), {});
  write(repo, 'a.ts', lines(6));
  assert.deepEqual(hook({ cwd: repo, session_id: 's1' }), {});
  assert.ok(!existsSync(join(repo, '.git', 'strategic-programming')), 'turn and hook create no state dir without opt-in');

  // `start` runs in every repo the skill touches; only a committed code map opts a repo in.
  const started = makeRepo();
  run(started, ['start']);
  assert.deepEqual(turn({ cwd: started, session_id: 's1' }), {});
  write(started, 'a.ts', lines(6));
  assert.deepEqual(hook({ cwd: started, session_id: 's1' }), {}, 'a recorded start alone does not opt in');
  assert.deepEqual(hook({ cwd: started }), {});
  assert.ok(!readdirSync(stateOf(started)).some((f) => f.startsWith('turn-') || f.startsWith('since')),
    readdirSync(stateOf(started)).join());
});

test('after a block, committing the same change stays silent', () => {
  const repo = makeBranchRepo();
  turn({ cwd: repo, session_id: 's1' });
  full(repo);
  assert.equal(hook({ cwd: repo, session_id: 's1' }).decision, 'block');
  git(repo, 'commit', '-q', '-am', 'work');
  assert.deepEqual(hook({ cwd: repo, session_id: 's1' }), {});
});

// The editor's folder is the main checkout; the work and the map are in a linked worktree.
function makeWorktreeSetup() {
  const main = makeRepo();
  const wt = realpathSync(mkdtempSync(join(tmpdir(), 'sp-wt-')));
  rmSync(wt, { recursive: true });
  git(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
  write(wt, 'docs/code-map.md', MAP['docs/code-map.md']);
  return { main, wt };
}

test('a worktree with a code map that the session edited is judged when the hook runs from the main checkout', () => {
  const { main, wt } = makeWorktreeSetup();
  assert.deepEqual(turn({ cwd: main, session_id: 's1' }), {});
  full(wt);
  assert.deepEqual(call('edited', { cwd: main, session_id: 's1', tool_name: 'Edit', tool_input: { file_path: join(wt, 'a.ts') } }), {});
  const out = hook({ cwd: main, session_id: 's1' });
  assert.equal(out.decision, 'block');
  assert.ok(out.reason.includes(`\nrepo: ${wt}\n`), out.reason);
  assert.match(out.reason, /\nM a\.ts \+1 -0\n/);
  assert.deepEqual(hook({ cwd: main, session_id: 's1' }), {}, 'once per distinct diff');
});

test('a worktree the turn did not change stays silent, even with old work in it', () => {
  const { main, wt } = makeWorktreeSetup();
  write(wt, 'a.ts', lines(6));
  turn({ cwd: main, session_id: 's1' });
  assert.deepEqual(hook({ cwd: main, session_id: 's1' }), {});
  assert.deepEqual(hook({ cwd: main }), {}, 'no turn record: only the window repo itself falls back to the base diff');
});

const ask = (payload) => call('ask', payload);
const asked = (payload) => call('asked', payload);

test('ask_user is held once with the audit when the turn changed code', () => {
  const repo = makeHookRepo();
  turn({ cwd: repo, session_id: 's1' });
  full(repo);
  assert.deepEqual(ask({ cwd: repo, session_id: 's1', tool_name: 'read_file' }), {}, 'other tools pass');
  const out = ask({ cwd: repo, session_id: 's1', tool_name: 'ask_user' });
  assert.equal(out.permissionDecision, 'deny');
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  const reason = out.hookSpecificOutput.permissionDecisionReason;
  assert.equal(out.permissionDecisionReason, reason);
  assert.ok(reason.startsWith('strategic-programming audit (see the strategic-programming skill):\nthis session\'s change: '), reason);
  assert.ok(reason.includes('then call ask_user again'), reason);
  assert.deepEqual(ask({ cwd: repo, session_id: 's1', tool_name: 'ask_user' }), {}, 'the same diff passes the second time');
  assert.deepEqual(hook({ cwd: repo, session_id: 's1' }), {}, 'and Stop does not repeat it');
});

test('ask_user passes when the turn changed no code', () => {
  const repo = makeBranchRepo();
  turn({ cwd: repo, session_id: 's1' });
  assert.deepEqual(ask({ cwd: repo, session_id: 's1', tool_name: 'ask_user' }), {});
  assert.deepEqual(ask({ cwd: repo, tool_name: 'ask_user' }), {}, 'no session id: never held, a question is not an end of turn');
});

test('the reply to ask_user starts a new turn, so edits made while waiting are not judged', () => {
  const repo = makeHookRepo();
  turn({ cwd: repo, sessionId: 's1' });
  full(repo);
  assert.equal(ask({ cwd: repo, sessionId: 's1', toolName: 'ask_user' }).permissionDecision, 'deny', 'camelCase payloads too');
  assert.deepEqual(ask({ cwd: repo, sessionId: 's1', toolName: 'ask_user' }), {});
  assert.deepEqual(asked({ cwd: repo, sessionId: 's1', toolName: 'ask_user' }), {});
  full(repo, 8);
  assert.deepEqual(asked({ cwd: repo, sessionId: 's1', toolName: 'read_file' }), {}, 'other tools do not re-record');
  assert.equal(ask({ cwd: repo, sessionId: 's1', toolName: 'ask_user' }).permissionDecision, 'deny',
    'without a re-record the edit counts as the agent\'s');
  full(repo, 9);
  asked({ cwd: repo, sessionId: 's1', toolName: 'ask_user' });
  assert.deepEqual(ask({ cwd: repo, sessionId: 's1', toolName: 'ask_user' }), {}, 'an edit before the reply is the owner\'s');
});

const edited = (payload) => call('edited', payload);
const sidHash = (id) => createHash('sha1').update(id).digest('hex').slice(0, 12);
// The session's edited record lives in the common git dir, shared by every worktree.
const editedTops = (main, id) => {
  try {
    return readFileSync(join(main, '.git', 'strategic-programming', `edited-${sidHash(id)}`), 'utf8').split('\n').filter(Boolean).sort();
  } catch { return null; }
};

// Two chats on one main checkout, each on its own worktree with a code map.
function makeTwoWorktrees() {
  const { main, wt } = makeWorktreeSetup();
  const wt2 = realpathSync(mkdtempSync(join(tmpdir(), 'sp-wt2-')));
  rmSync(wt2, { recursive: true });
  git(main, 'worktree', 'add', '-q', '-b', 'feat2', wt2);
  write(wt2, 'docs/code-map.md', MAP['docs/code-map.md']);
  return { main, wt1: wt, wt2 };
}

test('another session\'s edit in another worktree is not judged by this session', () => {
  const { main, wt1, wt2 } = makeTwoWorktrees();
  turn({ cwd: main, session_id: 'A' });
  turn({ cwd: main, session_id: 'B' });
  full(wt2); // session B's edit
  assert.deepEqual(hook({ cwd: main, session_id: 'A' }), {}, 'A has no edited record: only its own repo is judged');
  edited({ cwd: main, session_id: 'A', tool_name: 'Edit', tool_input: { file_path: join(wt1, 'notes.md') } });
  assert.deepEqual(hook({ cwd: main, session_id: 'A' }), {}, 'A edited wt1 only, and no code there');
  edited({ cwd: main, session_id: 'B', tool_name: 'Edit', tool_input: { file_path: join(wt2, 'a.ts') } });
  const b = hook({ cwd: main, session_id: 'B' });
  assert.equal(b.decision, 'block');
  assert.ok(b.reason.includes(`repo: ${wt2}\n`), b.reason);
  assert.ok(!b.reason.includes(`repo: ${wt1}\n`), b.reason);
});

test('without an edited record only the payload\'s own repo is judged, never other worktrees', () => {
  const { main, wt } = makeWorktreeSetup();
  write(main, 'docs/code-map.md', MAP['docs/code-map.md']);
  turn({ cwd: main, session_id: 's1' });
  write(main, 'a.ts', lines(7));
  write(main, 'm.ts', lines(2));
  full(wt);
  const out = hook({ cwd: main, session_id: 's1' });
  assert.equal(out.decision, 'block');
  assert.ok(!out.reason.includes('repo: '), out.reason);
  assert.match(out.reason, /\nM a\.ts \+2 -0\n/);
  assert.doesNotMatch(out.reason, /\nM a\.ts \+1 -0\n/);
});

test('one session blocked on a diff does not hide it from another session', () => {
  const repo = makeHookRepo();
  turn({ cwd: repo, session_id: 'A' });
  turn({ cwd: repo, session_id: 'B' });
  full(repo);
  assert.equal(hook({ cwd: repo, session_id: 'A' }).decision, 'block');
  assert.deepEqual(hook({ cwd: repo, session_id: 'A' }), {}, 'A sees it once');
  assert.equal(hook({ cwd: repo, session_id: 'B' }).decision, 'block', 'B still gets it');
  assert.deepEqual(hook({ cwd: repo, session_id: 'B' }), {});
});

test('edited records the repo of each edit tool payload shape, and ignores other tools', () => {
  const { main, wt1, wt2 } = makeTwoWorktrees();
  const id = 'shapes';
  assert.deepEqual(edited({ cwd: main, session_id: id, tool_name: 'Read', tool_input: { file_path: join(wt1, 'a.ts') } }), {});
  assert.deepEqual(edited({ cwd: main, session_id: id, tool_name: 'bash', tool_input: { command: 'ls' } }), {});
  assert.equal(editedTops(main, id), null, 'a read or an unrelated command records nothing');
  // Claude Code / VS Code: tool_name + tool_input object.
  edited({ cwd: main, session_id: id, tool_name: 'Write', tool_input: { file_path: join(wt1, 'new/dir/x.ts') } });
  assert.deepEqual(editedTops(main, id), [wt1]);
  edited({ cwd: main, session_id: id, tool_name: 'Write', tool_input: { file_path: join(wt1, 'b.ts') } });
  assert.deepEqual(editedTops(main, id), [wt1], 'one line per repo');
  // Copilot CLI: toolName + toolArgs as a JSON string.
  const c = 'copilot';
  edited({ cwd: main, sessionId: c, toolName: 'edit', toolArgs: JSON.stringify({ path: join(wt2, 'a.ts') }) });
  assert.deepEqual(editedTops(main, c), [wt2]);
  // apply_patch: the patch text names the files, absolute or relative to cwd.
  const p = 'patch';
  edited({ cwd: wt1, sessionId: p, toolName: 'apply_patch',
    toolArgs: `*** Begin Patch\n*** Update File: ${join(wt2, 'a.ts')}\n@@\n-x\n+y\n*** Add File: c.ts\n+z\n*** End Patch\n` });
  assert.deepEqual(editedTops(main, p), [wt1, wt2].sort());
  // VS Code nested edits.
  const v = 'vscode';
  edited({ cwd: main, session_id: v, tool_name: 'multi_replace_string_in_file',
    tool_input: { replacements: [{ filePath: join(wt2, 'a.ts'), oldString: 'a', newString: 'b' }] } });
  assert.deepEqual(editedTops(main, v), [wt2]);
  // A shell command mentioning a worktree path.
  const s = 'shell';
  edited({ cwd: main, session_id: s, tool_name: 'Bash', tool_input: { command: `cd ${wt2} && sed -i s/a/b/ a.ts` } });
  assert.deepEqual(editedTops(main, s), [wt2]);
  edited({ cwd: main, sessionId: 'nosid-check', toolName: 'run_in_terminal', toolArgs: { command: `echo x > ${wt1}/a.ts` } });
  assert.deepEqual(editedTops(main, 'nosid-check'), [wt1]);
  // A write naming no worktree lands where it runs; a read there records nothing.
  const r = 'relative';
  edited({ cwd: main, session_id: r, tool_name: 'bash', tool_input: { command: 'grep -rn foo src 2>&1 | head' } });
  assert.equal(editedTops(main, r), null, 'a read with a stderr redirect is not a write');
  edited({ cwd: main, session_id: r, tool_name: 'bash', tool_input: { command: 'sed -i s/a/b/ src/a.ts' } });
  assert.deepEqual(editedTops(main, r), [main]);
  assert.deepEqual(edited({ cwd: main, tool_name: 'Edit', tool_input: { file_path: join(wt1, 'a.ts') } }), {}, 'no session id: nothing');
  assert.deepEqual(edited('not json'), {});
});

// A new worktree on a new branch at the head of a parent branch (an open pull request) whose
// committed code main lacks; main is origin/HEAD and `start` was never run.
function makeStackedWorktree() {
  const repo = makeHookRepo();
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(repo, 'checkout', '-q', '-b', 'parent');
  for (let i = 0; i < 3; i++) write(repo, `src/p${i}.ts`, lines(40, `p${i}`));
  write(repo, 'src/p0.test.ts', lines(30, 't'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'parent work');
  git(repo, 'checkout', '-q', 'main');
  const wt = realpathSync(mkdtempSync(join(tmpdir(), 'sp-stacked-')));
  rmSync(wt, { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'child', wt, 'parent');
  return { repo, wt };
}

const sessionStart = (payload) => call('session', payload);

test('a session that only read in a stacked worktree is not asked about the branch it started on', () => {
  const { wt } = makeStackedWorktree();
  const out = realpathSync(mkdtempSync(join(tmpdir(), 'sp-session-state-')));
  const s = { cwd: wt, sessionId: 'chat-b' };
  assert.deepEqual(sessionStart({ ...s, source: 'new', initialPrompt: 'go', timestamp: Date.now() }), {});
  const bash = (command) => edited({ ...s, toolName: 'bash', toolArgs: JSON.stringify({ command }) });
  for (const c of ['git log --oneline -5', 'git branch --show-current', 'ls src', 'grep -rn p0 src',
    'sed -n 1,5p src/p0.ts', 'cat src/p1.ts', 'wc -l src/p2.ts']) bash(c);
  edited({ ...s, toolName: 'view', toolArgs: JSON.stringify({ path: join(wt, 'src/p0.ts') }) });
  edited({ ...s, toolName: 'skill', toolArgs: JSON.stringify({ skill: 'x' }) });
  edited({ ...s, toolName: 'sql', toolArgs: JSON.stringify({ query: 'select 1' }) });
  bash(`F=${out}/files; mkdir -p $F`);
  bash(`jq -r .content /tmp/x.txt > $F/spk-1792-design.md`);
  bash(`node ${out}/zs.mjs run start spk-1793`);
  assert.equal(git(wt, 'status', '--porcelain'), '', 'the session changed nothing in the worktree');
  assert.deepEqual(ask({ ...s, toolName: 'ask_user' }), {});
  assert.deepEqual(hook(s), {}, 'the parent branch\'s committed code is not this session\'s');
  full(wt);
  bash('sed -i s/a/b/ a.ts');
  const later = hook(s);
  assert.equal(later.decision, 'block', 'what the session writes later is still asked');
  assert.ok(later.reason.startsWith('strategic-programming audit (see the strategic-programming skill):\nthis session\'s change: '), later.reason);
  assert.ok(!later.reason.includes('src/p0.ts'), later.reason);
});

test('a session whose first tool call writes after SessionStart is asked about what it wrote only', () => {
  const { wt } = makeStackedWorktree();
  const s = { cwd: wt, sessionId: 'chat-d' };
  assert.deepEqual(sessionStart({ ...s, source: 'new', initialPrompt: 'go', timestamp: Date.now() }), {});
  full(wt);
  edited({ ...s, toolName: 'edit', toolArgs: JSON.stringify({ path: join(wt, 'a.ts') }) });
  const out = hook(s);
  assert.equal(out.decision, 'block');
  assert.ok(out.reason.startsWith('strategic-programming audit (see the strategic-programming skill):\nthis session\'s change: '), out.reason);
  assert.match(out.reason, /\nM a\.ts \+1 -0\n/);
  assert.ok(!out.reason.includes('src/p'), out.reason);
});

test('a SessionStart with a turn record already there leaves it byte for byte', () => {
  const repo = makeHookRepo();
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  const file = join(stateOf(repo), `turn-${sidHash('s1')}`);
  const before = readFileSync(file);
  full(repo);
  for (const source of ['resume', 'compact', 'new']) assert.deepEqual(sessionStart({ ...s, source }), {});
  assert.deepEqual(readFileSync(file), before);
  assert.equal(hook(s).decision, 'block', 'the edits since the turn start still count');
  assert.deepEqual(sessionStart({ cwd: repo, source: 'new' }), {}, 'no session id: nothing');
  assert.deepEqual(sessionStart('not json'), {});
});

test('the plugin runs sp.mjs session at SessionStart', () => {
  const hooks = JSON.parse(readFileSync(join(dirname(SP), '..', '..', '..', 'hooks', 'hooks.json'), 'utf8')).hooks;
  const commands = hooks.SessionStart.flatMap((e) => e.hooks.map((h) => h.command));
  assert.ok(commands.some((c) => /strategic-programming\/scripts\/sp\.mjs" session$/.test(c)), commands.join('\n'));
});

test('without SessionStart, a first shell call that writes code unseen is still asked at Stop', () => {
  const repo = makeHookRepo();
  const s = { cwd: repo, sessionId: 'gen' };
  write(repo, 'src/gen.ts', lines(4));
  edited({ ...s, toolName: 'bash', toolArgs: JSON.stringify({ command: 'node gen.mjs' }) });
  const out = hook(s);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /\nA src\/gen\.ts \+4 -0\n/);
});

test('a session start that comes after the session wrote in a repo gives no turn start there', () => {
  const repo = makeHookRepo();
  const s = { cwd: repo, session_id: 'late' };
  full(repo);
  edited({ ...s, tool_name: 'Edit', tool_input: { file_path: join(repo, 'a.ts') } });
  assert.deepEqual(sessionStart({ ...s, source: 'new' }), {});
  assert.ok(!existsSync(join(stateOf(repo), `turn-${sidHash('late')}`)));
  assert.equal(hook(s).decision, 'block', 'its writes are still measured, from the base');
});

test('only a fresh session start gives a turn start: a resume or a compact can follow an unseen write', () => {
  const repo = makeHookRepo();
  const s = { cwd: repo, sessionId: 'mid' };
  write(repo, 'src/gen.ts', lines(4));
  edited({ ...s, toolName: 'bash', toolArgs: JSON.stringify({ command: 'node gen.mjs' }) });
  for (const source of ['resume', 'compact', 'clear', undefined]) assert.deepEqual(sessionStart({ ...s, source }), {});
  assert.ok(!existsSync(join(stateOf(repo), `turn-${sidHash('mid')}`)));
  const out = hook(s);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /\nA src\/gen\.ts \+4 -0\n/);
  const other = makeHookRepo();
  assert.deepEqual(sessionStart({ cwd: other, session_id: 'cc', source: 'startup' }), {});
  assert.ok(existsSync(join(stateOf(other), `turn-${sidHash('cc')}`)), 'Claude Code names a fresh start "startup"');
});

test('session outside a repo, or in a repo without a code map, prints {} and writes no state', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sp-norepo-')));
  assert.deepEqual(sessionStart({ cwd: dir, sessionId: 'x', source: 'new' }), {});
  assert.deepEqual(readdirSync(dir), []);
  const repo = makeRepo();
  assert.deepEqual(sessionStart({ cwd: repo, sessionId: 'x', source: 'new' }), {});
  assert.ok(!existsSync(join(repo, '.git', 'strategic-programming')));
});

test('vendored paths are not measured, and a huge diff gets a one-line note in the hook', () => {
  const repo = makeHookRepo();
  write(repo, 'apps/x/node_modules.root-owned-2026-10-30/pkg/index.js', lines(30));
  write(repo, 'node_modules/y/index.js', lines(3));
  write(repo, 'vendor/z.go', lines(3));
  write(repo, 'web/dist/bundle.js', lines(3));
  write(repo, 'a.ts', lines(6));
  write(repo, 'pkg/build/gen.ts', lines(3));
  assert.deepEqual(audit(repo).files.map((f) => f.path).sort(), ['a.ts', 'pkg/build/gen.ts']);

  const big = makeHookRepo();
  write(big, 'huge.ts', lines(50_001));
  const out = hook({ cwd: big });
  assert.equal(out.decision, 'block');
  assert.ok(out.reason.includes('diff too large to judge (1 files, +50001); check the base or .gitignore'), out.reason);
  assert.doesNotMatch(out.reason, /\nsize: /);
});

test('a one-file edit on a branch that already holds 500 new files stays silent', () => {
  const repo = makeBigBranch(500);
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  write(repo, 'a.ts', lines(6));
  assert.deepEqual(hook(s), {});
});

test('small turns add up, then one audit lists them, and later audits do not repeat it', () => {
  const repo = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5), 'c.ts': lines(5) });
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  write(repo, 'a.ts', lines(6));
  assert.deepEqual(hook(s), {}, 'one edited file is small');
  turn(s);
  write(repo, 'b.ts', lines(6));
  const first = hook(s);
  assert.equal(first.decision, 'block');
  assert.equal(body(first)[1], "this session's change: full  code +2 -0  tests +0 -0", first.reason);
  assert.deepEqual(body(first).slice(2, 4), ['M a.ts +1 -0', 'M b.ts +1 -0']);
  turn(s);
  write(repo, 'c.ts', lines(6));
  assert.deepEqual(hook(s), {}, 'one file since the audit is small');
  turn(s);
  write(repo, 'a.ts', lines(7));
  const second = hook(s);
  assert.equal(second.decision, 'block');
  assert.equal(body(second)[1], 'since the last audit: full  code +2 -0  tests +0 -0', second.reason);
  assert.deepEqual(body(second).slice(2, 4), ['M a.ts +1 -0', 'M c.ts +1 -0']);
  assert.ok(!body(second).some((l) => l.includes('b.ts')), second.reason);
});

test('the audit names the new work and gives the whole change as totals', () => {
  const repo = makeBigBranch(500);
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  write(repo, 'x.ts', 'export const x = 1;\n');
  write(repo, 'y.ts', lines(3));
  const out = hook(s);
  assert.equal(out.decision, 'block');
  const b = body(out);
  assert.equal(b[1], "this session's change: full  code +4 -0  tests +0 -0", out.reason);
  for (const line of ['A x.ts +1 -0', 'A y.ts +3 -0', 'new files: x.ts, y.ts', 'exports: x']) {
    assert.ok(b.includes(line), `${line}\n${out.reason}`);
  }
  assert.ok(!out.reason.includes('big/f'), out.reason);
  assert.match(out.reason, /\nwhole change since merge-base [0-9a-f]{12}: code 502 files \+1004 -0  tests 0 files \+0 -0\n/);
  assert.ok(out.reason.includes('\nwhole-change audit: step 8, before the pull request\n'), out.reason);
  assert.ok(b.length <= 40, out.reason);
  assert.ok(out.reason.includes(ANSWER), out.reason);
});

test('the owner\'s edits between turns stay out of the sum', () => {
  const repo = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5), 'c.ts': lines(5) });
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  write(repo, 'a.ts', lines(6));
  assert.deepEqual(hook(s), {});
  write(repo, 'c.ts', lines(9)); // the owner
  turn(s);
  write(repo, 'b.ts', lines(6));
  const out = hook(s);
  assert.equal(out.decision, 'block');
  assert.ok(body(out).includes('M a.ts +1 -0') && body(out).includes('M b.ts +1 -0'), out.reason);
  assert.ok(!out.reason.includes('c.ts'), out.reason);
});

test('files a merge of the default branch brought in are not the session\'s', () => {
  const repo = makeBranchRepo();
  const s = { cwd: repo, session_id: 's1' };
  git(repo, 'switch', '-q', 'main');
  write(repo, 'm1.ts', lines(3));
  write(repo, 'm2.ts', lines(3));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'main 2');
  git(repo, 'switch', '-q', 'feat');
  turn(s);
  git(repo, 'merge', '-q', '--no-edit', 'main');
  assert.deepEqual(hook(s), {});
});

test('files a merge of the default branch brought in after start are not the session\'s', () => {
  const repo = makeBranchRepo();
  run(repo, ['start']);
  const s = { cwd: repo, session_id: 's1' };
  git(repo, 'switch', '-q', 'main');
  write(repo, 'm1.ts', lines(3));
  write(repo, 'm2.ts', lines(3));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'main 2');
  git(repo, 'switch', '-q', 'feat');
  turn(s);
  git(repo, 'merge', '-q', '--no-edit', 'main');
  assert.deepEqual(hook(s), {});
  turn(s);
  write(repo, 'own1.ts', lines(2));
  write(repo, 'own2.ts', lines(2));
  const out = hook(s);
  assert.equal(out.decision, 'block');
  for (const line of ['A own1.ts +2 -0', 'A own2.ts +2 -0']) assert.ok(body(out).includes(line), `${line}\n${out.reason}`);
  const fileLines = body(out).filter((l) => l.startsWith('A ') || l.startsWith('M '));
  assert.ok(!fileLines.some((l) => /\bm[12]\.ts\b/.test(l)), out.reason);
});

test('on the default branch, start still measures what the session committed', () => {
  const repo = makeHookRepo();
  run(repo, ['start']);
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  write(repo, 'c1.ts', lines(2));
  write(repo, 'c2.ts', lines(2));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'own');
  const out = hook(s);
  assert.equal(out.decision, 'block');
  for (const line of ['A c1.ts +2 -0', 'A c2.ts +2 -0']) assert.ok(body(out).includes(line), `${line}\n${out.reason}`);
});

test('edits made while answering an audit count toward the next one', () => {
  const repo = makeHookRepo();
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  full(repo);
  assert.equal(hook(s).decision, 'block');
  write(repo, 'p.ts', lines(2));
  write(repo, 'q.ts', lines(2));
  assert.deepEqual(hook({ ...s, stop_hook_active: true }), {});
  turn(s);
  assert.deepEqual(hook(s), {}, 'no code change this turn');
  turn(s);
  write(repo, 'a.ts', lines(9));
  const out = hook(s);
  assert.equal(out.decision, 'block');
  assert.ok(body(out)[1].startsWith('since the last audit: full'), out.reason);
  for (const line of ['A p.ts +2 -0', 'A q.ts +2 -0', 'M a.ts +3 -0']) assert.ok(body(out).includes(line), `${line}\n${out.reason}`);
});

test('a since record whose tree is gone falls back to the turn start', () => {
  const repo = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5), 'c.ts': lines(5) });
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  write(repo, 'a.ts', lines(6));
  assert.deepEqual(hook(s), {});
  writeFileSync(join(stateOf(repo), `since-${sidHash('s1')}`),
    `${JSON.stringify({ tree: 'f'.repeat(40), paths: ['a.ts'], spoke: false, absorbed: {} })}\n`);
  turn(s);
  write(repo, 'b.ts', lines(6));
  write(repo, 'c.ts', lines(6));
  const out = hook(s);
  assert.equal(out.decision, 'block');
  assert.ok(body(out).includes('M b.ts +1 -0') && body(out).includes('M c.ts +1 -0'), out.reason);
  assert.ok(!out.reason.includes('a.ts'), out.reason);
});

test('the owner\'s later edit of an audited file is not the session\'s', () => {
  const repo = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5), 'c.ts': lines(5) });
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  write(repo, 'a.ts', lines(6));
  write(repo, 'b.ts', lines(6));
  assert.equal(hook(s).decision, 'block');
  assert.deepEqual(hook({ ...s, stop_hook_active: true }), {});
  const rec = JSON.parse(readFileSync(join(stateOf(repo), `since-${sidHash('s1')}`), 'utf8'));
  assert.deepEqual(rec.paths, [], 'audited files do not come back on a later call of the same turn');
  write(repo, 'a.ts', lines(9)); // the owner
  turn(s);
  write(repo, 'c.ts', lines(6));
  assert.deepEqual(hook(s), {}, 'only c.ts is the session\'s: small');
  turn(s);
  write(repo, 'b.ts', lines(7));
  const out = hook(s);
  assert.equal(out.decision, 'block');
  assert.deepEqual(body(out).slice(2, 4), ['M b.ts +1 -0', 'M c.ts +1 -0'], out.reason);
  assert.ok(!body(out).some((l) => l.includes('a.ts')), out.reason);
});

test('in two worktrees, only the one past a small change is named', () => {
  const { main, wt1, wt2 } = makeTwoWorktrees();
  const s = { cwd: main, session_id: 'A' };
  turn(s);
  write(wt1, 'a.ts', lines(6));
  write(wt2, 'a.ts', lines(6));
  write(wt2, 'n.ts', lines(2));
  edited({ ...s, tool_name: 'Edit', tool_input: { file_path: join(wt1, 'a.ts') } });
  edited({ ...s, tool_name: 'Edit', tool_input: { file_path: join(wt2, 'a.ts') } });
  const out = hook(s);
  assert.equal(out.decision, 'block');
  assert.ok(out.reason.includes(`repo: ${wt2}\n`), out.reason);
  assert.ok(!out.reason.includes(`repo: ${wt1}\n`), out.reason);
});

test('without a session id the hook measures from the base, then from where it last spoke', () => {
  const repo = makeBranchRepo();
  const first = hook({ cwd: repo });
  assert.equal(first.decision, 'block');
  assert.equal(body(first)[1], 'change since the base: full  code +4 -0  tests +0 -0', first.reason);
  assert.deepEqual(hook({ cwd: repo }), {});
  write(repo, 'a.ts', lines(6));
  assert.deepEqual(hook({ cwd: repo }), {});
  write(repo, 'c.ts', lines(2));
  const out = hook({ cwd: repo });
  assert.equal(out.decision, 'block');
  assert.equal(body(out)[1], 'since the last audit: full  code +3 -0  tests +0 -0', out.reason);
  assert.ok(body(out).includes('M a.ts +1 -0') && body(out).includes('A c.ts +2 -0'), out.reason);
  assert.ok(!out.reason.includes('b.ts'), out.reason);
});

test('ask_user passes on a small change and is held once past it', () => {
  const repo = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5) });
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  write(repo, 'a.ts', lines(6));
  assert.deepEqual(ask({ ...s, tool_name: 'ask_user' }), {});
  write(repo, 'b.ts', lines(6));
  const out = ask({ ...s, tool_name: 'ask_user' });
  assert.equal(out.permissionDecision, 'deny');
  const reason = out.permissionDecisionReason;
  assert.ok(reason.startsWith('strategic-programming audit (see the strategic-programming skill):\nthis session\'s change: '), reason);
  assert.ok(reason.includes('then call ask_user again'), reason);
  assert.deepEqual(ask({ ...s, tool_name: 'ask_user' }), {});
  assert.deepEqual(hook(s), {});
});

test('a turn that changed nothing writes no since record', () => {
  const repo = makeBranchRepo();
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  assert.deepEqual(hook(s), {});
  assert.ok(!readdirSync(stateOf(repo)).some((f) => f.startsWith('since')), readdirSync(stateOf(repo)).join());
});

const auditFiles = (repo) => readdirSync(stateOf(repo)).filter((f) => f.startsWith('audit'));

test('lists are cut at 20 files and 10 names, and the full text is in a file', () => {
  const repo = makeHookRepo();
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  for (let i = 0; i < 60; i++) write(repo, `n/f${String(i).padStart(2, '0')}.ts`, `export const v${i} = ${i};\n`);
  const out = hook(s);
  assert.equal(out.decision, 'block');
  const b = body(out);
  assert.equal(b.filter((l) => /^A n\/f\d+\.ts /.test(l)).length, 20, out.reason);
  assert.ok(b.includes('… and 40 more'), out.reason);
  assert.match(out.reason, /\nnew files: (n\/f\d+\.ts, ){10}… and 50 more\n/);
  assert.match(out.reason, /\nexports: (v\d+, ){10}… and 50 more\n/);
  assert.ok(b.length <= 40, out.reason);
  const file = /\nfull list: (.+)\n/.exec(out.reason)?.[1];
  assert.ok(file?.startsWith(stateOf(repo)), out.reason);
  assert.equal(file, join(stateOf(repo), `audit-${sidHash('s1')}.txt`));
  assert.equal(readFileSync(file, 'utf8').split('\n').filter((l) => /^A n\/f\d+\.ts /.test(l)).length, 60);
  assert.match(out.reason, /\nfull list: .+\nwhole change since /, 'the file line comes before the whole change');

  turn(s);
  full(repo);
  assert.ok(!hook(s).reason.includes('full list:'));
  assert.deepEqual(auditFiles(repo), [], 'an audit that fits removes the stale file');
});

test('an audit that fits names no file', () => {
  const repo = makeHookRepo();
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  full(repo);
  const out = hook(s);
  assert.equal(out.decision, 'block');
  assert.ok(!out.reason.includes('full list:'), out.reason);
  assert.deepEqual(auditFiles(repo), []);
});

test('the --dup hint is given only when start was run', () => {
  const hint = `For a Full change also run \`node "${SP}" audit --dup\` in that repo.`;
  const a = makeHookRepo();
  turn({ cwd: a, session_id: 's1' });
  full(a);
  const outA = hook({ cwd: a, session_id: 's1' });
  assert.equal(outA.decision, 'block');
  assert.ok(!outA.reason.includes('--dup'), outA.reason);

  const b = makeHookRepo();
  assert.equal(run(b, ['start']).code, 0);
  turn({ cwd: b, session_id: 's1' });
  full(b);
  const outB = hook({ cwd: b, session_id: 's1' });
  assert.ok(outB.reason.includes(hint), outB.reason);
  assert.ok(outB.reason.includes('whole change since start '), outB.reason);
});

test('a full list that cannot be written does not cost the audit', () => {
  const repo = makeHookRepo();
  const s = { cwd: repo, session_id: 's1' };
  turn(s);
  for (let i = 0; i < 25; i++) write(repo, `n/f${String(i).padStart(2, '0')}.ts`, `export const v${i} = ${i};\n`);
  mkdirSync(join(stateOf(repo), `audit-${sidHash('s1')}.txt`));
  const out = hook(s);
  assert.equal(out.decision, 'block');
  assert.ok(body(out).includes('… and 5 more'), out.reason);
  assert.ok(!body(out).some((l) => l.startsWith('full list:')), out.reason);
});

// Runs `sp.mjs child` from os.tmpdir() with `input` on stdin, as SubagentStart did.
function child(input) {
  const r = spawnSync('node', [SP, 'child'], { cwd: tmpdir(), input, encoding: 'utf8' });
  return { stdout: r.stdout, stderr: r.stderr, code: r.status };
}

// Every file name under the repo's strategic-programming folders.
const spFiles = (repo) => {
  const dir = join(repo, '.git', 'strategic-programming');
  return existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : [];
};

test('a parent is asked about the files its subagent wrote, after the subagent\'s own audit', () => {
  const repo = makeHookRepo();
  const P = { cwd: repo, sessionId: 'P' };
  const C = { cwd: repo, sessionId: 'C' };
  turn(P);
  child(JSON.stringify({ cwd: repo, sessionId: 'P', agentId: 'C', parentAgentId: 'P' }));
  turn(C);
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  const kid = hook(C);
  assert.equal(kid.decision, 'block');
  for (const line of ['A n1.ts +2 -0', 'A n2.ts +2 -0']) assert.ok(body(kid).includes(line), `${line}\n${kid.reason}`);
  const out = hook(P);
  assert.equal(out.decision, 'block', 'the parent is asked too');
  for (const line of ['A n1.ts +2 -0', 'A n2.ts +2 -0']) assert.ok(body(out).includes(line), `${line}\n${out.reason}`);
  assert.deepEqual(hook(P), {});
});

test('child is a silent no-op that writes nothing, whatever is on stdin', () => {
  const repo = makeHookRepo();
  turn({ cwd: repo, sessionId: 'P' });
  const before = spFiles(repo);
  for (const input of [
    JSON.stringify({ cwd: repo, sessionId: 'P', agentId: 'C', parentAgentId: 'P' }),
    JSON.stringify({ cwd: repo, session_id: 'P', agent_id: 'C' }),
    'not json {',
    '',
  ]) {
    const r = child(input);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, '', input);
    assert.equal(r.stderr, '', input);
  }
  assert.deepEqual(spFiles(repo), before);
});

test('the plugin does not wire SubagentStart', () => {
  const hooks = JSON.parse(readFileSync(join(dirname(SP), '..', '..', '..', 'hooks', 'hooks.json'), 'utf8')).hooks;
  assert.ok(!('SubagentStart' in hooks), JSON.stringify(hooks.SubagentStart));
});

test('a since record that still carries an absorbed key is honoured', () => {
  const repo = makeHookRepo();
  const s = { cwd: repo, sessionId: 's1' };
  turn(s);
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  assert.equal(hook(s).decision, 'block');
  const file = join(stateOf(repo), `since-${sidHash('s1')}`);
  const rec = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, `${JSON.stringify({ ...rec, absorbed: { [sidHash('C')]: 2 } })}\n`);
  assert.deepEqual(hook(s), {}, 'what the record says was audited is not told again');
  write(repo, 'n3.ts', lines(2));
  write(repo, 'n4.ts', lines(2));
  const out = hook(s);
  assert.equal(out.decision, 'block');
  for (const line of ['A n3.ts +2 -0', 'A n4.ts +2 -0']) assert.ok(body(out).includes(line), `${line}\n${out.reason}`);
  assert.ok(!out.reason.includes('n1.ts') && !out.reason.includes('n2.ts'), out.reason);
});

// A subagent's stop, as the harness sends it: its own id, and its parent's.
const sub = (cwd, id, parent) => ({ cwd, sessionId: id, agentId: id, agentType: 'Worker', parentAgentId: parent, stop_hook_active: false });
const lists = (out, ...files) => {
  assert.equal(out.decision, 'block', JSON.stringify(out));
  for (const f of files) assert.ok(body(out).some((l) => l.startsWith(`A ${f} `) || l.startsWith(`M ${f} `)), `${f}\n${out.reason}`);
};

test('a parent is asked about what a background subagent wrote between its turns', () => {
  const repo = makeHookRepo();
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  assert.deepEqual(hook(P), {});
  turn({ cwd: repo, sessionId: 'C' });
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  lists(hook(sub(repo, 'C', 'P')), 'n1.ts', 'n2.ts');
  turn(P);
  lists(hook(P), 'n1.ts', 'n2.ts');
  assert.deepEqual(hook(P), {}, 'the parent is asked once');
  assert.equal(git(repo, 'status', '--porcelain'), '?? n1.ts\n?? n2.ts', 'the hook writes nothing in the working tree');
});

test('a background subagent that never sent a turn start is handed up too, with snake_case keys', () => {
  const repo = makeHookRepo();
  const P = { cwd: repo, session_id: 'P' };
  turn(P);
  assert.deepEqual(hook(P), {});
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  lists(hook({ cwd: repo, session_id: 'C', agent_id: 'C', parent_agent_id: 'P' }), 'n1.ts', 'n2.ts');
  turn(P);
  lists(hook(P), 'n1.ts', 'n2.ts');
  assert.deepEqual(hook(P), {});
});

test('the parent\'s own edit of its open turn and its subagent\'s files are asked together', () => {
  const repo = makeHookRepo();
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  write(repo, 'a.ts', lines(6));
  turn({ cwd: repo, sessionId: 'C' });
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  hook(sub(repo, 'C', 'P'));
  lists(hook(P), 'a.ts', 'n1.ts', 'n2.ts');
});

test('a subagent still writing when the parent\'s next turn starts: its later files are asked, the first once', () => {
  const repo = makeHookRepo();
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  turn({ cwd: repo, sessionId: 'C' });
  write(repo, 'n1.ts', lines(2));
  const first = hook(P);
  turn(P);
  write(repo, 'n2.ts', lines(2));
  write(repo, 'n3.ts', lines(2));
  hook(sub(repo, 'C', 'P'));
  turn(P);
  const out = hook(P);
  lists(out, 'n2.ts', 'n3.ts');
  const told = [first, out].filter((o) => o.reason && body(o).includes('A n1.ts +2 -0')).length;
  assert.ok(told <= 1, `n1.ts told ${told} times`);
});

test('a parent that never saw the subagent\'s first file in a stop still gets it, from the older turn start', () => {
  const repo = makeHookRepo();
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  assert.deepEqual(hook(P), {});
  turn({ cwd: repo, sessionId: 'C' });
  write(repo, 'n1.ts', lines(2));
  turn(P);
  assert.deepEqual(hook(P), {}, 'the parent\'s turn changed nothing');
  write(repo, 'n2.ts', lines(2));
  hook(sub(repo, 'C', 'P'));
  turn(P);
  lists(hook(P), 'n1.ts', 'n2.ts');
});

test('the owner\'s edit after a subagent stopped stays out of the parent\'s audit', () => {
  const repo = makeHookRepo({ 'a.ts': lines(5), 'o.ts': lines(5) });
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  assert.deepEqual(hook(P), {});
  turn({ cwd: repo, sessionId: 'C' });
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  hook(sub(repo, 'C', 'P'));
  write(repo, 'o.ts', lines(9)); // the owner
  turn(P);
  const out = hook(P);
  lists(out, 'n1.ts', 'n2.ts');
  assert.ok(!out.reason.includes('o.ts'), out.reason);
});

test('two subagents: one audit for the parent lists the files of both', () => {
  const repo = makeHookRepo();
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  assert.deepEqual(hook(P), {});
  turn({ cwd: repo, sessionId: 'C1' });
  turn({ cwd: repo, sessionId: 'C2' });
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  hook(sub(repo, 'C1', 'P'));
  write(repo, 'm1.ts', lines(2));
  write(repo, 'm2.ts', lines(2));
  hook(sub(repo, 'C2', 'P'));
  turn(P);
  lists(hook(P), 'n1.ts', 'n2.ts', 'm1.ts', 'm2.ts');
  assert.deepEqual(hook(P), {});
});

test('a small subagent change keeps the parent silent until a second one takes it past small', () => {
  const repo = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5) });
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  assert.deepEqual(hook(P), {});
  turn({ cwd: repo, sessionId: 'C1' });
  write(repo, 'a.ts', lines(6));
  assert.deepEqual(hook(sub(repo, 'C1', 'P')), {}, 'a small change is not blocked');
  turn(P);
  assert.deepEqual(hook(P), {}, 'the parent\'s change is still small');
  turn({ cwd: repo, sessionId: 'C2' });
  write(repo, 'b.ts', lines(6));
  assert.deepEqual(hook(sub(repo, 'C2', 'P')), {});
  turn(P);
  lists(hook(P), 'a.ts', 'b.ts');
});

test('a subagent of a subagent: the top session is asked about its files', () => {
  const repo = makeHookRepo();
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  assert.deepEqual(hook(P), {});
  turn({ cwd: repo, sessionId: 'C' });
  assert.deepEqual(hook(sub(repo, 'C', 'P')), {});
  turn({ cwd: repo, sessionId: 'G' });
  write(repo, 'g1.ts', lines(2));
  write(repo, 'g2.ts', lines(2));
  lists(hook(sub(repo, 'G', 'C')), 'g1.ts', 'g2.ts');
  turn({ cwd: repo, sessionId: 'C' });
  hook(sub(repo, 'C', 'P'));
  turn(P);
  lists(hook(P), 'g1.ts', 'g2.ts');
});

test('no parent id, or one equal to the session id, hands nothing to another session', () => {
  for (const extra of [{}, { parentAgentId: 'C' }, { parent_agent_id: 'C' }, { parentAgentId: '' }]) {
    const repo = makeHookRepo();
    turn({ cwd: repo, sessionId: 'P' });
    turn({ cwd: repo, sessionId: 'C' });
    const before = spFiles(repo);
    write(repo, 'n1.ts', lines(2));
    write(repo, 'n2.ts', lines(2));
    lists(hook({ cwd: repo, sessionId: 'C', agentId: 'C', ...extra }), 'n1.ts', 'n2.ts');
    const own = new Set([`since-${sidHash('C')}`, `audit-${sidHash('C')}.txt`]);
    const fresh = spFiles(repo).filter((f) => !before.includes(f));
    assert.deepEqual(fresh.filter((f) => !own.has(f.split('/').pop())), [], JSON.stringify(extra));
  }
});

test('a parent in the main checkout is asked about the worktree its subagent wrote in', () => {
  const { main, wt } = makeWorktreeSetup();
  const P = { cwd: main, sessionId: 'P' };
  turn(P);
  assert.deepEqual(hook(P), {});
  turn({ cwd: main, sessionId: 'C' });
  write(wt, 'n1.ts', lines(2));
  write(wt, 'n2.ts', lines(2));
  edited({ cwd: main, sessionId: 'C', tool_name: 'Edit', tool_input: { file_path: join(wt, 'n1.ts') } });
  lists(hook(sub(main, 'C', 'P')), 'n1.ts', 'n2.ts');
  turn(P);
  const out = hook(P);
  lists(out, 'n1.ts', 'n2.ts');
  assert.ok(out.reason.includes(`\nrepo: ${wt}\n`), out.reason);
});

test('a parent that never sent a turn start is asked from the subagent\'s turn start', () => {
  const { main, wt } = makeWorktreeSetup();
  turn({ cwd: main, sessionId: 'C' });
  write(wt, 'n1.ts', lines(2));
  write(wt, 'n2.ts', lines(2));
  edited({ cwd: main, sessionId: 'C', tool_name: 'Edit', tool_input: { file_path: join(wt, 'n1.ts') } });
  hook(sub(main, 'C', 'P'));
  const out = hook({ cwd: main, sessionId: 'P' });
  lists(out, 'n1.ts', 'n2.ts');
  assert.ok(out.reason.includes(`\nrepo: ${wt}\n`), out.reason);
});

test('a hand-off that cannot be written does not cost the subagent its audit', () => {
  const repo = makeHookRepo();
  turn({ cwd: repo, sessionId: 'P' });
  turn({ cwd: repo, sessionId: 'C' });
  mkdirSync(join(stateOf(repo), `handed-${sidHash('P')}`));
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  lists(hook(sub(repo, 'C', 'P')), 'n1.ts', 'n2.ts');
  assert.equal(git(repo, 'status', '--porcelain'), '?? n1.ts\n?? n2.ts', 'the hook writes nothing in the working tree');
});

test('audit --base measures the whole branch from its merge base, whatever start recorded', () => {
  const repo = makeRepo();
  git(repo, 'checkout', '-q', '-b', 'feat');
  write(repo, 'b.ts', lines(3));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'one');
  assert.equal(run(repo, ['start']).code, 0);
  write(repo, 'c.ts', lines(3));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'two');
  assert.deepEqual(audit(repo).files.map((f) => f.path), ['c.ts']);
  const r = run(repo, ['audit', '--json', '--base', 'main']);
  assert.equal(r.code, 0, r.stderr);
  const whole = JSON.parse(r.stdout);
  assert.deepEqual(whole.files.map((f) => f.path), ['b.ts', 'c.ts']);
  assert.equal(whole.base.kind, 'merge-base');
  assert.equal(whole.base.ref, git(repo, 'rev-parse', 'main'));
  assert.match(run(repo, ['audit', '--base', 'main']).stdout, /^base: merge-base [0-9a-f]{12}\n/);
});

test('audit --base with an unknown ref or no value exits 2', () => {
  const repo = makeRepo();
  const bad = run(repo, ['audit', '--base', 'nope']);
  assert.equal(bad.code, 2);
  assert.equal(bad.stderr, 'sp: unknown base nope\n');
  assert.equal(bad.stdout, '');
  const none = run(repo, ['audit', '--json', '--base']);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /^usage: node sp\.mjs .*audit \[--json\] \[--dup\] \[--base <ref>\]/);
  assert.match(run(repo, ['nothing']).stderr, /audit \[--json\] \[--dup\] \[--base <ref>\]/);
});

// Removes the test's temp folders when it ends.
const cleanup = (t, ...dirs) => t.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const handedFiles = (repo, id) => readdirSync(stateOf(repo)).filter((f) => f.startsWith(`handed-${sidHash(id)}`));

test('two staggered subagents: the parent is asked about the first one\'s early files too', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn({ cwd: repo, sessionId: 'C2' });
  write(repo, 'm1.ts', lines(2));
  write(repo, 'm2.ts', lines(2));
  turn({ cwd: repo, sessionId: 'C1' });
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  hook(sub(repo, 'C1', 'P'));
  turn(P);
  lists(hook(P), 'n1.ts', 'n2.ts');
  write(repo, 'm3.ts', lines(2));
  write(repo, 'm4.ts', lines(2));
  hook(sub(repo, 'C2', 'P'));
  turn(P);
  lists(hook(P), 'm1.ts', 'm2.ts', 'm3.ts', 'm4.ts');
});

test('a subagent\'s files written before the parent\'s own audit are still asked', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn({ cwd: repo, sessionId: 'C' });
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  turn(P);
  full(repo);
  const own = hook(P);
  lists(own, 'a.ts', 'n6.ts');
  assert.ok(!own.reason.includes('n1.ts'), own.reason);
  lists(hook(sub(repo, 'C', 'P')), 'n1.ts', 'n2.ts');
  turn(P);
  lists(hook(P), 'n1.ts', 'n2.ts');
  assert.deepEqual(hook(P), {});
});

// Runs `sp.mjs <cmd>` without waiting, so two hook calls overlap.
function callLater(cmd, payload) {
  return new Promise((done, fail) => {
    const p = spawn('node', [SP, cmd], { cwd: tmpdir() });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', fail);
    p.on('close', (code) => (code === 0 ? done(JSON.parse(out)) : fail(new Error(`exit ${code}`))));
    p.stdin.end(JSON.stringify(payload));
  });
}

test('two subagent stops at the same instant both reach the parent', async (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  for (let i = 0; i < 20; i++) {
    turn(P);
    turn({ cwd: repo, sessionId: `A${i}` });
    write(repo, `a${i}x.ts`, lines(2));
    write(repo, `a${i}y.ts`, lines(2));
    turn({ cwd: repo, sessionId: `B${i}` });
    write(repo, `b${i}x.ts`, lines(2));
    write(repo, `b${i}y.ts`, lines(2));
    await Promise.all([callLater('hook', sub(repo, `A${i}`, 'P')), callLater('hook', sub(repo, `B${i}`, 'P'))]);
    turn(P);
    lists(hook(P), `a${i}x.ts`, `a${i}y.ts`, `b${i}x.ts`, `b${i}y.ts`);
  }
});

test('a hand-off waits through the parent\'s answering stop', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn({ cwd: repo, sessionId: 'C' });
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  turn(P);
  full(repo);
  lists(hook(P), 'a.ts', 'n6.ts');
  hook(sub(repo, 'C', 'P'));
  assert.deepEqual(hook({ ...P, stop_hook_active: true }), {});
  turn(P);
  lists(hook(P), 'n1.ts', 'n2.ts');
});

test('a subagent\'s second stop hands nothing it was asked about, so the owner\'s later edits pass', (t) => {
  const repo = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5) });
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  turn({ cwd: repo, sessionId: 'C' });
  write(repo, 'a.ts', lines(6));
  write(repo, 'b.ts', lines(6));
  lists(hook(sub(repo, 'C', 'P')), 'a.ts', 'b.ts');
  lists(hook(P), 'a.ts', 'b.ts');
  assert.deepEqual(hook({ ...P, stop_hook_active: true }), {});
  assert.deepEqual(hook({ ...sub(repo, 'C', 'P'), stop_hook_active: true }), {});
  write(repo, 'a.ts', lines(9)); // the owner
  write(repo, 'b.ts', lines(9));
  turn(P);
  assert.deepEqual(hook(P), {});
});

test('a claimed hand-off left by a pass that died is folded at the next stop', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  const from = git(repo, 'rev-parse', 'HEAD^{tree}');
  turn(P);
  assert.deepEqual(hook(P), {});
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  writeFileSync(join(stateOf(repo), `handed-${sidHash('P')}.99999`),
    `${JSON.stringify({ tree: from, paths: ['n1.ts', 'n2.ts'] })}\nnot json\n`);
  turn(P);
  lists(hook(P), 'n1.ts', 'n2.ts');
  assert.deepEqual(handedFiles(repo, 'P'), [], 'the claimed file is removed');
  assert.deepEqual(hook(P), {});
});

test('a pending hand-off is asked at the ask_user gate', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn({ cwd: repo, sessionId: 'C' });
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  turn(P);
  full(repo);
  lists(hook(P), 'a.ts', 'n6.ts');
  hook(sub(repo, 'C', 'P'));
  turn(P);
  const out = ask({ ...P, tool_name: 'ask_user' });
  assert.equal(out.permissionDecision, 'deny', JSON.stringify(out));
  for (const f of ['n1.ts', 'n2.ts']) assert.ok(body(out).includes(`A ${f} +2 -0`), `${f}\n${out.permissionDecisionReason}`);
});

test('a small hand-off stays silent, is not judged again, and carries over', (t) => {
  // A subagent edits a.ts before the parent's turn starts; the parent's turn changes only a test.
  const smallHandOff = () => {
    const repo = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5) });
    cleanup(t, repo);
    const P = { cwd: repo, sessionId: 'P' };
    turn({ cwd: repo, sessionId: 'C' });
    write(repo, 'a.ts', lines(6));
    turn(P);
    write(repo, 'p.test.ts', lines(2, 't'));
    assert.deepEqual(hook(P), {}, 'a turn that changed only tests');
    assert.deepEqual(hook(sub(repo, 'C', 'P')), {}, 'a small change is not blocked');
    turn(P);
    assert.deepEqual(hook(P), {}, 'the handed change is small');
    return { repo, P };
  };
  const one = smallHandOff();
  turn(one.P);
  assert.deepEqual(hook(one.P), {}, 'a stop that changes nothing');
  turn(one.P);
  write(one.repo, 'b.ts', lines(6));
  lists(hook(one.P), 'a.ts', 'b.ts');

  const two = smallHandOff();
  write(two.repo, 'a.ts', `${lines(6)}export const z = 1;\n`); // the owner
  turn(two.P);
  assert.deepEqual(hook(two.P), {}, 'the hand-off is not judged again');
});

function makeTwoCommitBranch() {
  const repo = makeRepo();
  git(repo, 'checkout', '-q', '-b', 'feat');
  write(repo, 'b.ts', lines(3));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'one');
  assert.equal(run(repo, ['start']).code, 0);
  write(repo, 'c.ts', lines(3));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'two');
  return repo;
}

test('audit --base=<ref> measures like --base <ref>, and --base followed by a flag is a usage error', (t) => {
  const repo = makeTwoCommitBranch();
  cleanup(t, repo);
  const eq = run(repo, ['audit', '--json', '--base=main']);
  assert.equal(eq.code, 0, eq.stderr);
  const spaced = JSON.parse(run(repo, ['audit', '--json', '--base', 'main']).stdout);
  assert.deepEqual(JSON.parse(eq.stdout), spaced);
  assert.deepEqual(spaced.files.map((f) => f.path), ['b.ts', 'c.ts']);
  for (const args of [['--base', '--dup'], ['--base=', '--json'], ['--base', '--json']]) {
    const r = run(repo, ['audit', ...args]);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /^usage: node sp\.mjs /, args.join(' '));
    assert.equal(r.stdout, '');
  }
  const bad = run(repo, ['audit', '--base=nope']);
  assert.equal(bad.code, 2);
  assert.equal(bad.stderr, 'sp: unknown base nope\n');
});

test('audit --dup --base=<ref> compares with the merge base', (t) => {
  const repo = makeTwoCommitBranch();
  const { bin, env } = fakeNpx('report');
  cleanup(t, repo, bin);
  env.FAKE_REPORT = reportFile(bin, []);
  const r = spawnSync(process.execPath, [SP, 'audit', '--dup', '--base=main'], { cwd: repo, encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^base: merge-base /);
  assert.ok(r.stdout.includes('\nduplicates: none\n'), r.stdout);
  const args = readFileSync(env.FAKE_LOG, 'utf8').split('\n');
  assert.equal(args[args.indexOf('--baseline-from-ref') + 1], git(repo, 'rev-parse', 'main'));
});

// The files an audit lists: its `A`, `M` and `D` lines.
const listed = (out) => (out.reason ? body(out).filter((l) => /^[AMD] /.test(l)).map((l) => l.split(' ')[1]) : []);

test('three subagents in one worktree: the parent is asked about each file once', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  for (const c of ['C1', 'C2', 'C3']) turn({ cwd: repo, sessionId: c });
  const asks = {};
  for (const c of ['C1', 'C2', 'C3']) {
    write(repo, `${c}a.ts`, lines(2));
    write(repo, `${c}b.ts`, lines(2));
    hook(sub(repo, c, 'P'));
    turn(P);
    for (const f of listed(hook(P))) asks[f] = (asks[f] ?? 0) + 1;
  }
  assert.deepEqual(asks, { 'C1a.ts': 1, 'C1b.ts': 1, 'C2a.ts': 1, 'C2b.ts': 1, 'C3a.ts': 1, 'C3b.ts': 1 });
});

test('a subagent that stops after the parent\'s audit hands up its files, not the parent\'s', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn({ cwd: repo, sessionId: 'C' });
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  turn(P);
  write(repo, 'p1.ts', lines(2));
  write(repo, 'p2.ts', lines(2));
  assert.deepEqual(listed(hook(P)), ['p1.ts', 'p2.ts']);
  hook(sub(repo, 'C', 'P'));
  assert.deepEqual(listed(hook(P)), ['n1.ts', 'n2.ts']);
});

test('two staggered subagents: the second stop does not repeat the first one\'s files', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn({ cwd: repo, sessionId: 'C2' });
  write(repo, 'm1.ts', lines(2));
  write(repo, 'm2.ts', lines(2));
  turn({ cwd: repo, sessionId: 'C1' });
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  hook(sub(repo, 'C1', 'P'));
  turn(P);
  assert.deepEqual(listed(hook(P)), ['n1.ts', 'n2.ts']);
  write(repo, 'm3.ts', lines(2));
  write(repo, 'm4.ts', lines(2));
  hook(sub(repo, 'C2', 'P'));
  turn(P);
  assert.deepEqual(listed(hook(P)), ['m1.ts', 'm2.ts', 'm3.ts', 'm4.ts']);
});

test('a file a subagent changed after the parent was asked about it is asked again, the others not', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  turn({ cwd: repo, sessionId: 'C' });
  write(repo, 'a.ts', lines(6));
  write(repo, 'p1.ts', lines(2));
  assert.deepEqual(listed(hook(P)), ['a.ts', 'p1.ts']);
  write(repo, 'a.ts', lines(8));
  write(repo, 'q.ts', lines(2));
  hook(sub(repo, 'C', 'P'));
  turn(P);
  assert.deepEqual(listed(hook(P)), ['a.ts', 'q.ts']);
});

test('a file asked, then deleted by a subagent, is asked again; one asked as deleted is not', (t) => {
  const gone = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5) });
  cleanup(t, gone);
  const P = { cwd: gone, sessionId: 'P' };
  turn(P);
  write(gone, 'a.ts', lines(6));
  write(gone, 'b.ts', lines(6));
  assert.deepEqual(listed(hook(P)), ['a.ts', 'b.ts']);
  turn({ cwd: gone, sessionId: 'C' });
  rmSync(join(gone, 'a.ts'));
  rmSync(join(gone, 'b.ts'));
  hook(sub(gone, 'C', 'P'));
  turn(P);
  const again = hook(P);
  assert.deepEqual(listed(again), ['a.ts', 'b.ts']);
  assert.ok(body(again).includes('D a.ts +0 -6'), again.reason);

  const dead = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5) });
  cleanup(t, dead);
  const Q = { cwd: dead, sessionId: 'P' };
  turn({ cwd: dead, sessionId: 'C' });
  turn(Q);
  rmSync(join(dead, 'a.ts'));
  write(dead, 'p1.ts', lines(2));
  assert.deepEqual(listed(hook(Q)), ['a.ts', 'p1.ts']);
  hook(sub(dead, 'C', 'P'));
  turn(Q);
  assert.deepEqual(hook(Q), {}, 'the deleted file was asked as deleted');
});

test('a directory in the way of the hand-off file does not silence the parent\'s own audits', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  mkdirSync(join(stateOf(repo), `handed-${sidHash('P')}`));
  full(repo);
  lists(hook(P), 'a.ts', 'n6.ts');
  turn(P);
  full(repo, 8);
  lists(hook(P), 'a.ts', 'n8.ts');
});

test('a leftover claim file named with this process\'s pid is folded, not overwritten', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  const from = git(repo, 'rev-parse', 'HEAD^{tree}');
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  write(repo, 'm1.ts', lines(2));
  write(repo, 'm2.ts', lines(2));
  turn(P);
  const file = join(stateOf(repo), `handed-${sidHash('P')}`);
  writeFileSync(file, `${JSON.stringify({ tree: from, paths: ['m1.ts', 'm2.ts'] })}\n`);
  // The shell writes a leftover named with its own pid, which node keeps through exec.
  const left = JSON.stringify({ tree: from, paths: ['n1.ts', 'n2.ts'] });
  const r = spawnSync('sh', ['-c', `printf '%s\\n' '${left}' > "${file}.$$"; exec node "${SP}" hook`],
    { cwd: tmpdir(), input: JSON.stringify(P), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(listed(out), ['m1.ts', 'm2.ts', 'n1.ts', 'n2.ts']);
});

test('a hand-off of a file the parent was asked about counts only the lines since', (t) => {
  const repo = makeHookRepo({ 'a.ts': lines(5), 'b.ts': lines(5) });
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  turn({ cwd: repo, sessionId: 'C' });
  full(repo);
  lists(hook(P), 'a.ts', 'n6.ts');
  write(repo, 'a.ts', lines(9));
  write(repo, 'b.ts', lines(6));
  hook(sub(repo, 'C', 'P'));
  turn(P);
  const out = hook(P);
  assert.deepEqual(listed(out), ['a.ts', 'b.ts']);
  assert.ok(body(out).includes('M a.ts +3 -0'), out.reason);
});

test('the files past the cut of a long audit count as asked', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  turn({ cwd: repo, sessionId: 'C' });
  for (let i = 0; i < 25; i++) write(repo, `n/f${String(i).padStart(2, '0')}.ts`, lines(2));
  const first = hook(P);
  assert.ok(body(first).includes('… and 5 more'), first.reason);
  hook(sub(repo, 'C', 'P'));
  turn(P);
  assert.deepEqual(hook(P), {});
});

test('a file named like pathspec magic is asked again once it changed', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  write(repo, ':(top)x.ts', lines(2));
  write(repo, 'b2.ts', lines(2));
  assert.deepEqual(listed(hook(P)), [':(top)x.ts', 'b2.ts']);
  const rec = JSON.parse(readFileSync(join(stateOf(repo), `since-${sidHash('P')}`), 'utf8'));
  assert.match(rec.asked[':(top)x.ts'] ?? 'null', /^[0-9a-f]{40,64}$/);
  turn(P);
  write(repo, ':(top)x.ts', lines(4));
  write(repo, 'c2.ts', lines(2));
  assert.deepEqual(listed(hook(P)), [':(top)x.ts', 'c2.ts']);
});

test('a file named like an exclude pathspec does not make the audit come back', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  const P = { cwd: repo, sessionId: 'P' };
  turn(P);
  write(repo, ':!y.ts', lines(2));
  write(repo, 'z.ts', lines(2));
  assert.deepEqual(listed(hook(P)), [':!y.ts', 'z.ts']);
  assert.deepEqual(hook(P), {}, 'the record moved on');
});

test('a claim that fails does not cost the parent its own audit', (t) => {
  const repo = makeHookRepo();
  cleanup(t, repo);
  // No turn record: the parent is judged from the base and its record is written only once it is
  // audited, so the only write that fails is the fold's, into a since record that is a directory.
  const P = { cwd: repo, sessionId: 'P' };
  turn({ cwd: repo, sessionId: 'other' });
  mkdirSync(join(stateOf(repo), `since-${sidHash('P')}`));
  writeFileSync(join(stateOf(repo), `handed-${sidHash('P')}.1.1.0`),
    `${JSON.stringify({ tree: git(repo, 'rev-parse', 'HEAD^{tree}'), paths: ['n1.ts'] })}\n`);
  write(repo, 'n1.ts', lines(2));
  write(repo, 'n2.ts', lines(2));
  lists(hook(P), 'n1.ts', 'n2.ts');
});
