import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_EXT = new Set('ts tsx js jsx mjs cjs py go rs java kt swift rb php cs vue svelte'.split(' '));
const TEST_RE = [/(^|\/)(__tests__|tests?|e2e|spec)\//, /\.(test|spec)\.[a-z]+$/, /(^|\/)test_[^/]+\.py$/];
// The code files only, so untracked non-code dumps are never hashed by a snapshot.
const CODE_SPECS = [...CODE_EXT].map((e) => `:(glob)**/*.${e}`);
// Installed, vendored or built code is not the agent's: never measured (a renamed
// `node_modules.root-owned-<date>` the .gitignore misses included). `build/` is left out:
// Go and Gradle projects keep source there.
const VENDORED = /(^|\/)(node_modules([._-][^/]*)?|vendor|\.pnpm-store|dist|\.next|coverage)\//;
const vendored = (path) => VENDORED.test(path);
// The same directories as pathspecs, so a snapshot never hashes their untracked files.
const VENDORED_SPECS = ['node_modules', 'node_modules[._-]*', 'vendor', '.pnpm-store', 'dist', '.next', 'coverage']
  .map((d) => `:(exclude,glob)**/${d}/**`);

// These would turn the `:(glob)` pathspecs into literal (or case-folded) ones and hide changes.
const PATHSPEC_ENV = ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'];

function git(args, opts = {}) {
  const env = { ...(opts.env ?? process.env) };
  for (const v of PATHSPEC_ENV) delete env[v];
  return execFileSync('git', ['--no-optional-locks', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28, ...opts, env,
  });
}

function tryGit(args, opts) {
  try { return git(args, opts).trim(); } catch { return null; }
}

// null outside a git repository (start and audit then say so; the hook stays silent).
// `mkdir: false` leaves the state dir uncreated (turn and hook before the repo opted in).
function repoPaths(cwd = process.cwd(), { mkdir = true } = {}) {
  const top = tryGit(['rev-parse', '--show-toplevel'], { cwd });
  if (!top) return null;
  const common = resolve(top, git(['rev-parse', '--git-common-dir'], { cwd: top }).trim());
  const hash = createHash('sha1').update(top).digest('hex').slice(0, 12);
  const state = join(common, 'strategic-programming', hash);
  if (mkdir) mkdirSync(state, { recursive: true });
  return { top, common, state, anchor: `refs/strategic-programming/${hash}` };
}

// A killed run leaves its private index (and lock) behind; any older than a minute goes.
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Private indexes left by a killed run: older than 60 s and their process gone.
function pruneSnapshots(state) {
  for (const f of readdirSync(state)) {
    const m = f.match(/^snapshot\.(\d+)\.index/);
    if (!m || alive(Number(m[1]))) continue;
    try {
      if (Date.now() - statSync(join(state, f)).mtimeMs > 60_000) rmSync(join(state, f), { force: true });
    } catch { /* removed meanwhile */ }
  }
}

// Hashes the whole working tree (untracked included) into a tree, through a private copy of the index.
function snapshotTree({ top, state }) {
  pruneSnapshots(state);
  const index = join(state, `snapshot.${process.pid}.index`);
  const real = resolve(top, git(['rev-parse', '--git-path', 'index'], { cwd: top }).trim());
  try {
    if (existsSync(real)) copyFileSync(real, index);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    git(['add', '-A'], { cwd: top, env });
    return git(['write-tree'], { cwd: top, env }).trim();
  } finally {
    rmSync(index, { force: true });
  }
}

// The index with every code file's working-tree content (untracked included, ignored not):
// the same code entries `snapshotTree` gives, without hashing anything else.
// (`git add -A -- <pathspecs>` fails when one extension matches nothing, so ls-files feeds update-index.)
// Any path still unmerged (a conflict on a non-code file too) is then taken as it is on disk,
// or write-tree would fail.
function codeSnapshot({ top, state }) {
  pruneSnapshots(state);
  const index = join(state, `snapshot.${process.pid}.index`);
  const real = resolve(top, git(['rev-parse', '--git-path', 'index'], { cwd: top }).trim());
  try {
    if (existsSync(real)) copyFileSync(real, index);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    const update = (input) => git(['update-index', '-z', '--add', '--remove', '--stdin'],
      { cwd: top, env, input, stdio: ['pipe', 'pipe', 'ignore'] });
    const changed = git(['ls-files', '-z', '-m', '-d', '-o', '--exclude-standard', '--', ...CODE_SPECS, ...VENDORED_SPECS], { cwd: top, env });
    if (changed) update(changed);
    const unmerged = new Set(git(['ls-files', '-z', '-u'], { cwd: top, env }).split('\0').filter(Boolean)
      .map((e) => e.slice(e.indexOf('\t') + 1)));
    if (unmerged.size) update([...unmerged].join('\0') + '\0');
    return git(['write-tree'], { cwd: top, env }).trim();
  } finally {
    rmSync(index, { force: true });
  }
}

function emptyTree(top) {
  return git(['hash-object', '-w', '-t', 'tree', '--stdin'], { cwd: top, input: '', stdio: ['pipe', 'pipe', 'ignore'] }).trim();
}

function needRepo() {
  const paths = repoPaths();
  if (!paths) {
    process.stderr.write('sp: not a git repository\n');
    process.exit(0);
  }
  return paths;
}

function start() {
  const paths = needRepo();
  const { top, state, anchor } = paths;
  const head = tryGit(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: top }) ?? emptyTree(top);
  const dirty = git(['status', '--porcelain', '--untracked-files=all'], { cwd: top }).split('\n').filter(Boolean).length;
  let stash = head;
  if (dirty) {
    const tree = snapshotTree(paths);
    const parent = head === emptyTree(top) ? [] : ['-p', head];
    stash = git(['commit-tree', tree, ...parent, '-m', 'strategic-programming start'], { cwd: top }).trim();
  }
  // Keeps the start snapshot from being garbage-collected.
  git(['update-ref', anchor, stash], { cwd: top });
  writeFileSync(join(state, 'start.json'), JSON.stringify({ head, stash, at: new Date().toISOString() }) + '\n');
  process.stdout.write(`start: ${head.slice(0, 12)} (${dirty} uncommitted files)\n`);
  if (existsSync(join(top, 'nx.json'))) {
    try { nxGraph(top, state, 60_000); } catch { /* audit falls back */ }
  }
}

function defaultBranch(top) {
  const refs = [
    tryGit(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], { cwd: top }),
    'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master',
  ];
  return refs.find((r) => r && tryGit(['rev-parse', '--verify', '-q', r], { cwd: top })) ?? null;
}

function findBase({ top, state }) {
  const file = join(state, 'start.json');
  let note;
  if (existsSync(file)) {
    const { stash } = JSON.parse(readFileSync(file, 'utf8'));
    if (tryGit(['cat-file', '-e', stash], { cwd: top }) !== null) return { ref: stash, kind: 'start' };
    note = 'start point missing';
  }
  const withNote = (base) => (note ? { ...base, note } : base);
  if (!tryGit(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: top })) return withNote({ ref: emptyTree(top), kind: 'root' });
  const branch = defaultBranch(top);
  const mb = branch && tryGit(['merge-base', 'HEAD', branch], { cwd: top });
  if (mb) return withNote({ ref: mb, kind: 'merge-base' });
  return withNote({ ref: git(['rev-list', '--max-parents=0', 'HEAD'], { cwd: top }).trim().split('\n').pop(), kind: 'root' });
}

function isTest(path) {
  return TEST_RE.some((re) => re.test(path));
}

function isCode(path) {
  const m = /\.([^./]+)$/.exec(path);
  return Boolean(m && CODE_EXT.has(m[1])) && !/(^|\/)\.pnp\.(cjs|loader\.mjs)$/.test(path);
}

function generated(top, paths) {
  if (!paths.length) return new Set();
  const out = git(['check-attr', '-z', '--stdin', 'linguist-generated'], {
    cwd: top, input: paths.join('\0') + '\0', stdio: ['pipe', 'pipe', 'ignore'],
  }).split('\0');
  const gen = new Set();
  for (let i = 0; i + 2 < out.length; i += 3) {
    if (!['unspecified', 'unset', 'false'].includes(out[i + 2])) gen.add(out[i]);
  }
  return gen;
}

// Code paths only, on both sides: a rename pairs two code files, never a code file with
// a non-code one (`a.ts` -> `a.md` is a deletion, `x.ts.orig` is no source for `y.ts`).
function readDiff(top, base, tree) {
  const range = [base, tree, '--', ...CODE_SPECS];
  const status = new Map();
  const ns = git(['diff-tree', '-r', '-M', '-z', '--name-status', ...range], { cwd: top }).split('\0');
  for (let i = 0; i + 1 < ns.length;) {
    const code = ns[i][0];
    const path = 'RC'.includes(code) ? ns[i + 2] : ns[i + 1];
    status.set(path, code === 'R' ? 'R' : code === 'A' || code === 'C' ? 'A' : code === 'D' ? 'D' : 'M');
    i += 'RC'.includes(code) ? 3 : 2;
  }
  const files = [];
  const num = git(['diff-tree', '-r', '-M', '-z', '--numstat', ...range], { cwd: top }).split('\0');
  for (let i = 0; i < num.length && num[i];) {
    const [added, removed, inline] = num[i].split('\t');
    const path = inline === '' ? num[i + 2] : inline;
    // A rename or copy also keeps its source path, so the export read can see what left it.
    const from = inline === '' ? num[i + 1] : undefined;
    i += inline === '' ? 3 : 1;
    if (added === '-' || !isCode(path) || vendored(path)) continue;
    files.push({
      path, added: +added, removed: +removed, test: isTest(path), status: status.get(path), ...(from !== undefined && { from }),
    });
  }
  const gen = generated(top, files.map((f) => f.path));
  return files.filter((f) => !gen.has(f.path));
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

// Workspace globs: `*` and `?` match within one path segment, `**` any depth. No braces.
function expand(top, pattern) {
  let dirs = [''];
  for (const seg of pattern.replace(/^\.\//, '').split('/').filter(Boolean)) {
    const re = new RegExp(`^${seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
    const sub = (dir) => readdirSync(join(top, dir), { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.'))
      .map((e) => (dir ? `${dir}/${e.name}` : e.name));
    const deep = (dir) => [dir, ...sub(dir).flatMap(deep)];
    dirs = dirs.flatMap((dir) => {
      if (seg === '**') return deep(dir);
      if (!/[*?]/.test(seg)) return existsSync(join(top, dir, seg)) ? [dir ? `${dir}/${seg}` : seg] : [];
      return sub(dir).filter((d) => re.test(d.slice(d.lastIndexOf('/') + 1)));
    });
  }
  return dirs;
}

// pnpm-workspace.yaml's `packages:` list, read line by line (no YAML parser).
function pnpmPatterns(top) {
  let text;
  try { text = readFileSync(join(top, 'pnpm-workspace.yaml'), 'utf8'); } catch { return []; }
  const out = [];
  let inList = false;
  for (const line of text.split('\n')) {
    if (/^packages\s*:/.test(line)) { inList = true; continue; }
    if (inList && /^\S/.test(line)) break;
    const m = inList && line.match(/^\s*-\s*(['"]?)([^'"#]+?)\1\s*(#.*)?$/);
    if (m) out.push(m[2]);
  }
  return out;
}

function packageGraph(top) {
  const ws = readJson(join(top, 'package.json'))?.workspaces;
  const patterns = Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : pnpmPatterns(top);
  const excluded = new Set(patterns.filter((p) => p.startsWith('!')).flatMap((p) => expand(top, p.slice(1))));
  const roots = new Set(patterns.filter((p) => !p.startsWith('!')).flatMap((p) => expand(top, p)));
  const pkgs = [...roots].filter((r) => !excluded.has(r))
    .map((root) => ({ root, pkg: readJson(join(top, root, 'package.json')) }))
    .filter(({ pkg }) => typeof pkg?.name === 'string');
  const names = new Set(pkgs.map(({ pkg }) => pkg.name));
  return pkgs.map(({ root, pkg }) => ({
    name: pkg.name,
    root,
    deps: ['dependencies', 'devDependencies', 'peerDependencies']
      .flatMap((k) => Object.keys(pkg[k] ?? {})).filter((d) => names.has(d)),
  }));
}

// The repo's own installed nx only: no npx (it may hit the registry), and a failure
// is remembered per HEAD so the Stop hook (30 s budget) never pays it twice.
// `start` builds it with the larger budget: a cold graph of a large monorepo took 26 s.
function nxGraph(top, state, timeout = 20_000) {
  const bin = join(top, 'node_modules', '.bin', 'nx');
  if (!existsSync(bin)) return null;
  const head = tryGit(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: top })?.slice(0, 12) ?? 'none';
  const name = `graph-${head}.json`;
  const file = join(state, name);
  const failed = `${file}.failed`;
  if (existsSync(failed)) return null;
  let wrote = false;
  if (!existsSync(file)) {
    // Other HEADs' graphs go; another process's temp file goes only once it is a minute old.
    for (const f of readdirSync(state)) {
      if (!f.startsWith('graph-') || f === name) continue;
      const temp = /^graph-[^.]+\.\d+\.json$/.test(f);
      try {
        if (!temp || Date.now() - statSync(join(state, f)).mtimeMs > 60_000) rmSync(join(state, f), { force: true });
      } catch { /* removed meanwhile */ }
    }
    // nx writes a private file, renamed into place: a reader never sees half a graph.
    const temp = join(state, `graph-${head}.${process.pid}.json`);
    try {
      execFileSync(bin, ['graph', `--file=${temp}`], { cwd: top, stdio: 'ignore', timeout });
    } catch {
      rmSync(temp, { force: true });
      writeFileSync(failed, '');
      return null;
    }
    try { renameSync(temp, file); wrote = true; } catch { rmSync(temp, { force: true }); }
  }
  const graph = readJson(file)?.graph;
  if (!graph?.nodes || !graph?.dependencies) {
    // Our own nx output that does not parse is a failure for this HEAD; a file another
    // process wrote may still be in progress or be fixed by it, so it is left unmarked.
    if (wrote) writeFileSync(failed, '');
    return null;
  }
  return Object.entries(graph.nodes).map(([name, node]) => ({
    name,
    root: String(node.data?.root ?? '').replace(/^\.(\/|$)|\/$/g, ''),
    // An e2e project depends on the app it tests; that does not make the app shared.
    e2e: node.type === 'e2e',
    deps: (graph.dependencies[name] ?? []).map((d) => d.target).filter((t) => t in graph.nodes),
  }));
}

// For each path, the name of the shared project (two or more other projects depend on it) that owns it, or null.
// A graph it cannot read gives null (not measured) and the report still prints.
function sharedOwners({ top, state }, paths) {
  if (!paths.length) return [];
  try {
    const projects = (existsSync(join(top, 'nx.json')) && nxGraph(top, state)) || packageGraph(top);
    const dependents = new Map();
    for (const p of projects) {
      if (p.e2e) continue;
      for (const d of new Set(p.deps)) if (d !== p.name) dependents.set(d, (dependents.get(d) ?? 0) + 1);
    }
    const owner = (path) => projects
      .filter((p) => !p.root || path === p.root || path.startsWith(`${p.root}/`))
      .sort((a, b) => b.root.length - a.root.length)[0];
    return paths.map((path) => {
      const p = owner(path);
      return p && (dependents.get(p.name) ?? 0) >= 2 ? p.name : null;
    });
  } catch {
    return null;
  }
}

const JS_EXT = new Set('ts tsx js jsx mjs cjs'.split(' '));
const ext = (path) => /\.([^./]+)$/.exec(path)?.[1] ?? '';
const EXPORT_DECL = /^export\s+(declare\s+)?(default\s+)?(async\s+)?((const\s+)?enum|function\*?|class|const|let|var|interface|type|abstract\s+class)\s+(?<name>[A-Za-z_$][\w$]*)/;
const EXPORT_STAR = /^export\s*\*\s*as\s+(?<name>[A-Za-z_$][\w$]*)/;
const EXPORT_LIST = /^export\s*(type\s*)?\{/;
// `export default class extends Base` has no name; these words are never one.
const NOT_A_NAME = new Set(['extends', 'implements', 'enum']);

// Undoes git's C-style quoting of a path in a patch header (\" \\ \t \n and octal bytes).
function unquote(s) {
  if (!s.startsWith('"')) return s;
  const bytes = [];
  const esc = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
  for (let i = 1; i < s.length - 1; i++) {
    if (s[i] !== '\\') { bytes.push(...Buffer.from(s[i])); continue; }
    const c = s[++i];
    if (/[0-7]/.test(c)) { bytes.push(parseInt(s.slice(i, i + 3), 8)); i += 2; }
    else bytes.push(esc[c] ?? c.charCodeAt(0));
  }
  return Buffer.from(bytes).toString('utf8');
}

// Names in `export { a, b as c }`, possibly spread over several added lines; the exported name wins.
function listNames(text) {
  return text.replace(EXPORT_LIST, '').replace(/\}.*$/s, '').split(',')
    .map((s) => s.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop().trim())
    .filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
}

// Export names on one patch line; a multi-line `export {` list carries over in `side.pending`.
function scanExport(side, text, emit) {
  if (side.pending !== null) {
    side.pending += ` ${text}`;
    if (text.includes('}')) { listNames(side.pending).forEach(emit); side.pending = null; }
    return;
  }
  const decl = EXPORT_DECL.exec(text) ?? EXPORT_STAR.exec(text);
  if (decl) { if (!NOT_A_NAME.has(decl.groups.name)) emit(decl.groups.name); }
  else if (EXPORT_LIST.test(text)) {
    if (text.includes('}')) listNames(text).forEach(emit);
    else side.pending = text;
  }
}

// New exports of the TS/JS files among `files`: names on added lines (-U0) that no removed
// line of the whole diff exported, so an edited signature or a move between files adds none.
// The patch covers only those files and rename sources (-M). Header paths are checked
// against the -z file list; `---`/`+++` are headers only between `diff --git` and the first `@@`.
function readExports(top, base, tree, files) {
  const js = files.filter((f) => !f.test && JS_EXT.has(ext(f.path)));
  if (!js.some((f) => f.added)) return [];
  const newPaths = new Set(js.map((f) => f.path));
  const oldPaths = new Set([...js.map((f) => f.from ?? f.path), ...files.map((f) => f.from).filter((p) => p && JS_EXT.has(ext(p)))]);
  const pathspecs = [...new Set([...newPaths, ...oldPaths])];
  const patch = git(['--literal-pathspecs', '-c', 'core.quotePath=true', 'diff-tree', '-r', '-M', '-p', '-U0', '--no-color',
    '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', base, tree, '--', ...pathspecs], { cwd: top });
  const found = [];
  const removed = new Set();
  const header = (line, prefix, wanted) => {
    const p = unquote(line.slice(4).replace(/\t$/, ''));
    return p.startsWith(prefix) && wanted.has(p.slice(2)) ? p.slice(2) : null;
  };
  let inHeader = false;
  let oldPath = null;
  let newPath = null;
  const add = { pending: null };
  const del = { pending: null };
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) { inHeader = true; oldPath = newPath = add.pending = del.pending = null; continue; }
    if (inHeader) {
      if (line.startsWith('--- ')) oldPath = header(line, 'a/', oldPaths);
      else if (line.startsWith('+++ ')) newPath = header(line, 'b/', newPaths);
      else if (line.startsWith('@@')) inHeader = false;
      continue;
    }
    const text = line.slice(1).trim();
    if (line.startsWith('+') && newPath) { del.pending = null; scanExport(add, text, (name) => found.push({ path: newPath, name })); }
    else if (line.startsWith('-') && oldPath) { add.pending = null; scanExport(del, text, (name) => removed.add(name)); }
    else add.pending = del.pending = null;
  }
  return found.filter((e) => !removed.has(e.name));
}

// Each added test file whose directory already held a test file at the base.
function readTestBeside(top, base, files) {
  const out = [];
  const cache = new Map();
  for (const f of files) {
    if (!f.test || f.status !== 'A') continue;
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
    if (!cache.has(dir)) {
      const listing = tryGit(['ls-tree', '-z', dir ? `${base}:${dir}` : base], { cwd: top }) ?? '';
      cache.set(dir, listing.split('\0').filter(Boolean)
        .map((e) => ({ type: e.split(' ')[1], path: (dir ? `${dir}/` : '') + e.slice(e.indexOf('\t') + 1) }))
        .filter((e) => e.type === 'blob' && isTest(e.path) && isCode(e.path))
        .map((e) => e.path).sort());
    }
    const existing = cache.get(dir).find((p) => p !== f.path);
    if (existing) out.push({ added: f.path, existing });
  }
  return out;
}

// The code map lives in docs/, where search tools look; .agents/ was its first home and still counts.
const CODE_MAPS = [['docs', 'code-map.md'], ['.agents', 'code-map.md']];
const codeMapPath = (top) => CODE_MAPS.map((p) => join(top, ...p)).find((f) => existsSync(f)) ?? null;

// Path entries of the first Markdown table in the code map whose header has a Path
// column (any case), outside ``` and ~~~ fences. null when the file is missing, 'no-path'
// when it has no such table.
function readCodeMap(top) {
  let text;
  const file = codeMapPath(top);
  if (!file) return null;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const cells = (line) => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
  const rows = text.split('\n');
  let fence = null;
  for (let i = 0; i + 1 < rows.length; i++) {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(rows[i])?.[1];
    if (fence) { if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null; continue; }
    if (mark) { fence = mark; continue; }
    if (!/^\s*\|/.test(rows[i]) || !cells(rows[i + 1]).every((c) => /^:?-+:?$/.test(c))) continue;
    const col = cells(rows[i]).findIndex((c) => c.replace(/[*_`]/g, '').toLowerCase() === 'path');
    if (col < 0) continue;
    const entries = [];
    for (let j = i + 2; j < rows.length && /^\s*\|/.test(rows[j]); j++) {
      for (const e of (cells(rows[j])[col] ?? '').split(',')) {
        const entry = e.trim().replace(/`/g, '').trim().replace(/^\.?\//, '').replace(/\/+$/, '');
        if (entry) entries.push(entry);
      }
    }
    return entries;
  }
  return 'no-path';
}

// A directory or file entry covers itself and everything under it; `*` and `?` stay in a segment,
// `**` crosses them and `**/` also matches no directory. No braces.
function mapCovers(entry, path) {
  const re = entry.split(/(\*\*\/|\*\*|\*|\?)/).map((part) => (part === '**/' ? '(?:.*/)?' : part === '**' ? '.*'
    : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('');
  return new RegExp(`^${re}(/.*)?$`).test(path);
}

const sum = (fs) => fs.reduce((t, f) => ({ added: t.added + f.added, removed: t.removed + f.removed }), { added: 0, removed: 0 });
const MAX_JUDGED_FILES = 2_000;
const MAX_JUDGED_LINES = 50_000;

function measured(what, fn, fallback) {
  try { return fn(); } catch (err) {
    process.stderr.write(`sp: ${what} not measured: ${String(err.message).split('\n')[0]}\n`);
    return fallback;
  }
}

// The audit of the change since the base: the report object, why unlisted home is not
// measured (null when it is), and the snapshot tree it measured. `tree` reuses a snapshot
// the caller just took; `base` replaces the recorded one.
function buildReport(paths, tree = codeSnapshot(paths), base = findBase(paths)) {
  return reportOf(paths, base, tree, readDiff(paths.top, base.ref, tree));
}

// The audit of `files`, the code diff from `base.ref` to `tree` (code files only: every
// measure below reads code paths). `cap` (the hook): a code diff past MAX_JUDGED_FILES or
// MAX_JUDGED_LINES is not measured further; the report then carries `tooLarge` and only
// base, files, code and tests.
function reportOf(paths, base, tree, files, { cap = false } = {}) {
  const code = files.filter((f) => !f.test);
  if (cap && (code.length > MAX_JUDGED_FILES || sum(code).added > MAX_JUDGED_LINES)) {
    const report = { base, files, code: sum(code), tests: sum(files.filter((f) => f.test)), tooLarge: true };
    return { report, unmeasured: null, tree };
  }
  const newFiles = code.filter((f) => f.status === 'A').map((f) => f.path);
  const owners = sharedOwners(paths, code.map((f) => f.path));
  // null: the graph was not read, so no change can be proven outside a shared package.
  const shared = owners === null ? null : [...new Set(owners.filter(Boolean))].sort();
  const exports = measured('exports', () => readExports(paths.top, base.ref, tree, files), null);
  const codeMap = measured('code map', () => readCodeMap(paths.top), null);
  // Why unlisted home is null, for the text report: no map, no Path column, or no graph.
  const unmeasured = codeMap === null ? 'code map: none' : codeMap === 'no-path' ? 'code map: no Path column'
    : owners === null ? 'unlisted home: not measured (graph)' : null;
  const unlistedHome = unmeasured ? null : code
    .filter((f, i) => f.status === 'A' && owners[i] && !codeMap.some((e) => mapCovers(e, f.path)))
    .map((f) => f.path);
  const small = shared !== null && code.length <= 1 && newFiles.length === 0 && exports?.length === 0;
  const report = {
    base,
    size: shared?.length ? 'full+reviewer' : small ? 'small' : 'full',
    code: sum(code),
    tests: sum(files.filter((f) => f.test)),
    files: files.map(({ from, ...f }) => f),
    newFiles,
    exports,
    shared,
    testBeside: measured('tests beside', () => readTestBeside(paths.top, base.ref, files), null),
    unlistedHome,
    duplicates: null,
  };
  return { report, unmeasured, tree };
}

const JSCPD = 'jscpd@5.4.1';
const DUP_TIMEOUT = Number(process.env.SP_DUP_TIMEOUT_MS) > 0 ? Number(process.env.SP_DUP_TIMEOUT_MS) : 120_000;

// `--baseline-from-ref` checks the base out as a worktree in <tmpdir>/cpd-base-ref-*; a killed
// jscpd leaves it registered. Only those go, never another worktree.
function removeBaseWorktrees(top) {
  const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const prefixes = [join(tmpdir(), 'cpd-base-ref-'), join(real(tmpdir()), 'cpd-base-ref-')];
  const list = tryGit(['worktree', 'list', '--porcelain'], { cwd: top }) ?? '';
  for (const line of list.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const path = line.slice('worktree '.length);
    if (![path, real(path)].some((p) => prefixes.some((pre) => p.startsWith(pre)))) continue;
    tryGit(['worktree', 'remove', '--force', path], { cwd: top });
  }
  tryGit(['worktree', 'prune'], { cwd: top });
}

// Run dirs of audits that were killed: their process is gone (or the pre-pid `dup`).
function pruneDupDirs(state) {
  for (const f of readdirSync(state)) {
    const m = f.match(/^dup(?:\.(\d+))?$/);
    if (m && !(m[1] && alive(Number(m[1])))) rmSync(join(state, f), { recursive: true, force: true });
  }
}

// Runs jscpd from <run>: npm takes the nearest package.json as the project and reads that
// project's .npmrc, so <run> gets an empty one of its own (the state dir sits inside the repo).
// `--config` with `{}` keeps the repo's .jscpd.json / package.json `jscpd` key out. jscpd runs in
// its own process group so a timeout kills npx, node and jscpd alike.
function runJscpd(top, run, base) {
  writeFileSync(join(run, 'package.json'), '{}\n');
  writeFileSync(join(run, 'jscpd.json'), '{}\n');
  const exts = [...CODE_EXT].join(',');
  const args = ['-y', JSCPD, '--config', join(run, 'jscpd.json'), '--baseline-from-ref', base,
    '--pattern', `**/*.{${exts}}`, '--ignore', '**/node_modules/**,**/.git/**',
    '-r', 'json', '-o', run, '--report-name', 'report', '-s', '--no-tips', top];
  const r = spawnSync('npx', args, {
    cwd: run, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: DUP_TIMEOUT,
    killSignal: 'SIGKILL', detached: true, maxBuffer: 1 << 26, env: { ...process.env, JSCPD_NO_TIPS: '1' },
  });
  if (r.error?.code === 'ENOENT') return 'npx not found';
  if (r.error?.code === 'ETIMEDOUT' || r.signal) {
    // spawnSync killed npx only; its children (node, the jscpd binary) share its group.
    if (r.pid) { try { process.kill(-r.pid, 'SIGKILL'); } catch { /* group already gone */ } }
    return `jscpd timed out after ${DUP_TIMEOUT / 1000} s`;
  }
  if (r.error) return `jscpd failed: ${String(r.error.message).split('\n')[0].slice(0, 160)}`;
  if (r.status !== 0) {
    const msg = String(r.stderr ?? '').split('\n').find((l) => l.trim()) ?? `exit ${r.status}`;
    return `jscpd failed: ${msg.trim().slice(0, 160)}`;
  }
  return null;
}

// New duplicate blocks touching a changed (A/M/R) non-test code file, from jscpd's own baseline:
// `--baseline-from-ref <base>` scans the base's tree with the same options and marks each clone of
// the working tree `isNew` when the base had no such clone. The whole repo is scanned (code files
// only, .gitignore respected) so a copy of an unchanged file is found; the report is then cut to
// clones naming a changed file. Never `--changed`/`--update-baseline`: they write in the repo root.
// Returns `{ duplicates, why }`: duplicates null and a reason when not measured.
function readDuplicates({ top, state }, report) {
  const changed = new Set(report.files.filter((f) => !f.test && f.status !== 'D').map((f) => f.path));
  if (!changed.size) return { duplicates: { count: 0, clones: [] }, why: null };
  let base = report.base.ref;
  // jscpd takes a commit, not a tree: the empty-tree root gets a parentless commit of it.
  if (tryGit(['cat-file', '-t', base], { cwd: top }) === 'tree') {
    base = git(['commit-tree', base, '-m', 'strategic-programming dup base'], { cwd: top }).trim();
  }
  pruneDupDirs(state);
  const run = join(state, `dup.${process.pid}`);
  rmSync(run, { recursive: true, force: true });
  mkdirSync(run);
  let json = null;
  let failed;
  try {
    failed = runJscpd(top, run, base);
    if (!failed) json = readJson(join(run, 'report.json'));
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
  if (!failed && !Array.isArray(json?.duplicates)) failed = 'jscpd report unreadable';
  if (failed) {
    removeBaseWorktrees(top);
    return { duplicates: null, why: failed };
  }
  const tops = [top, realpathSync(top)];
  const rel = (name) => {
    let p = String(name ?? '');
    if (isAbsolute(p)) {
      const t = tops.find((x) => p.startsWith(`${x}/`));
      p = t ? p.slice(t.length + 1) : relative(top, p);
    }
    return p.replace(/^(\.\/)+/, '');
  };
  const loc = (f) => ({ path: rel(f?.name), start: f?.start, end: f?.end });
  const clones = json.duplicates
    .filter((d) => d.isNew === true)
    .map((d) => ({ a: loc(d.firstFile), b: loc(d.secondFile), lines: d.lines }))
    .filter((c) => changed.has(c.a.path) || changed.has(c.b.path));
  return { duplicates: { count: clones.length, clones }, why: null };
}

function dupLine(dup, why) {
  if (why) return `duplicates: not measured (${why})`;
  if (!dup) return 'duplicates: run audit --dup';
  if (!dup.count) return 'duplicates: none';
  const at = (l) => `${l.path}:${l.start}-${l.end}`;
  const shown = dup.clones.slice(0, 5).map((c) => `${at(c.a)} ~ ${at(c.b)}`);
  return `duplicates: ${dup.count} new (${shown.join('; ')}${dup.count > 5 ? '; …' : ''})`;
}

const USAGE = 'usage: node sp.mjs start | audit [--json] [--dup] [--base <ref>] | hook | turn | session | ask | asked | edited\n';

// `--base <ref>` measures from the merge base of HEAD with <ref>, whatever `start` recorded:
// the whole branch, when several agents each ran `start` in one worktree.
function audit(args) {
  const at = args.findIndex((a) => a === '--base' || a.startsWith('--base='));
  const ref = at < 0 ? null : args[at] === '--base' ? args[at + 1] : args[at].slice('--base='.length);
  if (at >= 0 && (!ref || ref.startsWith('-'))) { process.stderr.write(USAGE); process.exitCode = 2; return; }
  const paths = needRepo();
  let base;
  if (ref) {
    const mb = tryGit(['merge-base', 'HEAD', ref], { cwd: paths.top });
    if (!mb) { process.stderr.write(`sp: unknown base ${ref}\n`); process.exitCode = 2; return; }
    base = { ref: mb, kind: 'merge-base' };
  }
  const { report, unmeasured } = buildReport(paths, undefined, base);
  let why = null;
  if (args.includes('--dup')) {
    try { ({ duplicates: report.duplicates, why } = readDuplicates(paths, report)); }
    catch (err) { why = String(err.message).split('\n')[0].slice(0, 160); }
    if (why) report.duplicatesNote = why;
  }
  process.stdout.write(args.includes('--json') ? JSON.stringify(report) + '\n'
    : `${formatText(report, unmeasured)}${dupLine(report.duplicates, why)}\n`);
}

const SELF = fileURLToPath(import.meta.url);

// The hook payload, or null: a terminal, an unreadable stdin (EAGAIN), bad JSON or a non-object are no input.
function readPayload() {
  if (process.stdin.isTTY) return null;
  let input = '';
  try { input = readFileSync(0, 'utf8'); } catch { return null; }
  try {
    const payload = JSON.parse(input);
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

// The payload's own repo (`own: true`) and each other linked worktree of it, each opted in by
// a code map at its top (a recorded start is not enough: `start` runs in every repo the skill
// touches). Editors run hooks in the window's folder, while the work, and the map, often sit in
// a linked worktree (`git worktree add`).
function worktreeRepos(own) {
  const out = [];
  const add = (paths, isOwn) => { if (codeMapPath(paths.top)) out.push({ ...paths, own: isOwn }); };
  add(own, true);
  for (const dir of worktreeTops(own.top)) {
    if (resolve(dir) === resolve(own.top) || !codeMapPath(dir)) continue;
    const paths = repoPaths(dir, { mkdir: false });
    if (paths && paths.top !== own.top) add(paths, false);
  }
  return out;
}

function worktreeTops(top) {
  const list = tryGit(['worktree', 'list', '--porcelain'], { cwd: top }) ?? '';
  return list.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
}

// Every repo the hook judges for this session. Several chats often run from one main checkout,
// each on its own worktree, so a session judges only the repos it edited (the `edited` record,
// kept for the session's lifetime). Without a record (no session id, or a harness that never
// sends PostToolUse) only the payload's own repo is judged, never another worktree.
// Two chats editing the SAME worktree still see each other's edits in the turn diff.
// `all` (the turn start): every candidate, so a worktree first edited mid-turn has a record.
function hookRepos(payload, { all = false } = {}) {
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const own = repoPaths(cwd, { mkdir: false });
  if (!own) return [];
  const tops = editedTops(own, payload);
  const candidates = worktreeRepos(own);
  const out = all ? candidates : tops === null ? candidates.filter((r) => r.own) : [];
  for (const top of tops ?? []) {
    if (out.some((r) => r.top === top) || !codeMapPath(top)) continue;
    const found = candidates.find((r) => r.top === top);
    const paths = found ?? (existsSync(top) && repoPaths(top, { mkdir: false }));
    if (paths && paths.top === top) out.push({ ...paths, own: top === own.top });
  }
  for (const r of out) mkdirSync(r.state, { recursive: true });
  return out;
}

// The first non-empty string among `values`, hashed as a session id; null without one.
function idHash(values) {
  const id = values.find((v) => typeof v === 'string' && v);
  return id ? createHash('sha1').update(id).digest('hex').slice(0, 12) : null;
}

// The session id (VS Code sends session_id, Copilot CLI sessionId), hashed; null without one.
function sessionHash(payload) {
  return idHash([payload.session_id, payload.sessionId, payload.SessionId]);
}

// One turn-start record per session; null without an id: an id-less turn cannot be told
// apart from another session's.
function turnFile({ state }, payload) {
  const hash = sessionHash(payload);
  return hash ? join(state, `turn-${hash}`) : null;
}

// The repo tops a session edited, one per line, in the common git dir every worktree shares.
function editedFile(own, payload) {
  const hash = sessionHash(payload);
  return hash ? join(own.common, 'strategic-programming', `edited-${hash}`) : null;
}

// null: the session has no record (or no id).
function editedTops(own, payload) {
  const file = editedFile(own, payload);
  if (!file) return null;
  try { return [...new Set(readFileSync(file, 'utf8').split('\n').filter(Boolean))]; } catch { return null; }
}

function silently(fn) {
  let out = {};
  try { out = fn() ?? {}; } catch { out = {}; }
  process.stdout.write(JSON.stringify(out) + '\n');
  process.exitCode = 0;
}

// Records the code snapshot the agent's turn starts from, in every judged repo.
function recordTurn(payload) {
  for (const paths of hookRepos(payload, { all: true })) {
    const file = turnFile(paths, payload);
    if (file) writeFileSync(file, `${codeSnapshot(paths)}\n`);
  }
}

// UserPromptSubmit: a turn starts. Prints {}.
function turn() {
  silently(() => {
    const payload = readPayload();
    if (payload) recordTurn(payload);
  });
}

// The tool an agent uses to talk to the user mid-turn (TaskSync's ask_user): a session that
// keeps its turn open through it never reaches Stop, so the question is its end of turn.
const ASK_TOOLS = new Set(['ask_user']);
const toolOf = (payload) => [payload.tool_name, payload.toolName].find((v) => typeof v === 'string') ?? '';

// Tools that write files (Claude Code, Copilot CLI, VS Code), and shell tools: a shell command
// counts for each worktree whose absolute path it names (never for a bare `cd`-less command).
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'edit', 'create', 'apply_patch',
  'replace_string_in_file', 'create_file', 'insert_edit_into_file', 'multi_replace_string_in_file']);
const SHELL_TOOLS = new Set(['bash', 'Bash', 'run_in_terminal', 'powershell']);
const WRITES = /[^2&]>(?!&)|\b(sed|perl)\s+(-\w+\s+)*-i|\btee\b|\b(mv|cp|rm|touch|patch)\s|\bgit\s+(apply|am|checkout|restore|switch|mv|rm|merge|rebase|cherry-pick|reset|stash\s+pop)\b|--(write|fix)\b|\bcodemod\b|\bjscodeshift\b/;
const PATH_KEYS = new Set(['file_path', 'path', 'filePath', 'notebook_path']);
const PATCH_FILE = /^\*\*\* (?:Update|Add|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm;

// The tool's arguments: an object, or a string that is JSON or raw text (an apply_patch body).
function toolArgs(payload) {
  const args = payload.tool_input ?? payload.toolInput ?? payload.toolArgs ?? payload.tool_args;
  if (typeof args !== 'string') return args ?? {};
  try { return JSON.parse(args); } catch { return args; }
}

// The file paths an edit tool's arguments name: path keys at any depth, and patch headers.
function editPaths(args) {
  const out = [];
  const walk = (v, key) => {
    if (typeof v === 'string') {
      if (PATH_KEYS.has(key)) out.push(v);
      for (const m of v.matchAll(PATCH_FILE)) out.push((m[1] ?? m[2]).trim());
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(args, null);
  return out;
}

// The repo top holding `path`, from its nearest existing directory (a new file's may not exist yet).
function repoOf(path) {
  let dir = dirname(path);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  return repoPaths(dir, { mkdir: false })?.top ?? null;
}

// The worktree tops a shell command names by absolute path. Longest first, each match masked,
// so `/repo/.worktrees/x/a.ts` names the nested worktree and not `/repo` as well.
function shellTops(command, tops) {
  const out = [];
  let rest = command;
  for (const top of [...tops].sort((x, y) => y.length - x.length)) {
    const re = new RegExp(`${top.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[/\\s'"\`;:)&|<>])`, 'g');
    if (!re.test(rest)) continue;
    out.push(top);
    rest = rest.replace(re, '\0');
  }
  return out;
}

// PostToolUse on a file edit: records the edited repo tops for the session. Prints {}.
function edited() {
  silently(() => {
    const payload = readPayload();
    const tool = payload && toolOf(payload);
    if (!tool || !(EDIT_TOOLS.has(tool) || SHELL_TOOLS.has(tool))) return null;
    const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
    const own = repoPaths(cwd, { mkdir: false });
    const file = own && editedFile(own, payload);
    if (!file) return null;
    const args = toolArgs(payload);
    let tops;
    if (EDIT_TOOLS.has(tool)) {
      // One git call per directory, not per file: a patch can touch hundreds of files.
      const dirs = new Set(editPaths(args).map((p) => dirname(resolve(cwd, p))));
      tops = [...dirs].map((d) => repoOf(join(d, '_')));
    } else {
      const command = typeof args === 'string' ? args : [args.command, args.cmd, args.script].find((v) => typeof v === 'string') ?? '';
      tops = shellTops(command, worktreeTops(own.top)).map((t) => repoPaths(t, { mkdir: false })?.top);
      // A command naming no worktree works where it runs (`sed -i src/a.ts`): the editor's repo,
      // only when it looks like a write, or every `ls` would sign the session up for others' edits.
      if (!tops.length && WRITES.test(command)) tops = [own.top];
    }
    const known = editedTops(own, payload) ?? [];
    const fresh = [...new Set(tops.filter(Boolean))].filter((t) => !known.includes(t));
    if (!fresh.length) return null;
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, fresh.map((t) => `${t}\n`).join(''));
    return null;
  });
}

// SessionStart: the session's first turn start. Seen in three sessions on one machine since
// 29 Nov 2026: Copilot CLI did not run the plugin's UserPromptSubmit hook for a session's first
// prompt (cause unknown), so the first turn had no turn start and was measured from the base, the
// whole branch. Only a fresh start counts (Copilot CLI's `new`, Claude Code's `startup`): a resume
// or a compact can come mid-turn, after a write the hook did not see, and a snapshot then would
// hold it. An existing turn start is never replaced, and a repo the session already wrote in gets
// none. Prints {}.
const FRESH_STARTS = new Set(['new', 'startup']);
function session() {
  silently(() => {
    const payload = readPayload();
    if (!payload || !FRESH_STARTS.has(payload.source)) return;
    const own = repoPaths(typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd(), { mkdir: false });
    const written = own ? editedTops(own, payload) ?? [] : [];
    for (const paths of hookRepos(payload, { all: true })) {
      const file = turnFile(paths, payload);
      if (file && !written.includes(paths.top) && !existsSync(file)) writeFileSync(file, `${codeSnapshot(paths)}\n`);
    }
  });
}

// PostToolUse ask_user: the user's reply starts the next turn. Prints {}.
function asked() {
  silently(() => {
    const payload = readPayload();
    if (payload && ASK_TOOLS.has(toolOf(payload))) recordTurn(payload);
  });
}

// `{ changed, from, tree, files }`: the code files (vendored and generated left out) that differ
// between the turn-start tree `from` and `tree` (the code snapshot now), and whether a non-test one
// is among them; null when the session has no usable record.
function turnChangedCode(paths, payload) {
  const file = turnFile(paths, payload);
  if (!file) return null;
  let from;
  try { from = readFileSync(file, 'utf8').trim(); } catch { return null; }
  if (!/^[0-9a-f]{40,64}$/.test(from) || tryGit(['cat-file', '-e', `${from}^{tree}`], { cwd: paths.top }) === null) return null;
  const tree = codeSnapshot(paths);
  const files = readDiff(paths.top, from, tree);
  return { changed: files.some((f) => !f.test), from, tree, files };
}

// One since record per session and repo (`since` without a session id): per session, so one
// chat's audit never hides another's.
function sinceFile({ state }, payload) {
  const hash = sessionHash(payload);
  return join(state, hash ? `since-${hash}` : 'since');
}

// `{ tree, paths, spoke, asked }`: the tree the session's unreported change is measured from,
// the paths its turns changed since then (null: no turn record, every path counts), whether
// the hook has spoken to it, and `asked`: each path the hook has listed to it, with the blob the
// path had then (null: absent), kept for the session's lifetime. null when the file is missing,
// unreadable, or its tree no longer exists.
function readSince(paths, payload) {
  const rec = readJson(sinceFile(paths, payload));
  if (typeof rec?.tree !== 'string' || !/^[0-9a-f]{40,64}$/.test(rec.tree)) return null;
  if (rec.paths !== null && !Array.isArray(rec.paths)) return null;
  if (tryGit(['cat-file', '-e', `${rec.tree}^{tree}`], { cwd: paths.top }) === null) return null;
  const asked = {};
  if (rec.asked && typeof rec.asked === 'object' && !Array.isArray(rec.asked)) {
    for (const [p, b] of Object.entries(rec.asked)) if (b === null || typeof b === 'string') asked[p] = b;
  }
  return { tree: rec.tree, paths: rec.paths, spoke: rec.spoke === true, ...(rec.handed === true ? { handed: true } : {}), asked };
}

// The blob of each of `list` in `tree` (null: absent), in one git call.
function blobsIn(top, tree, list) {
  const want = new Set(list);
  const out = new Map([...want].map((p) => [p, null]));
  if (!want.size) return out;
  // Past a thousand paths, the whole tree is cheaper than the arguments.
  const args = want.size > 1000 ? [] : ['--', ...want];
  // Literal: a file named `:(top)x.ts` or `:!y.ts` is a name here, not pathspec magic.
  const text = git(['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', tree, ...args], { cwd: top });
  for (const entry of text.split('\0')) {
    const tab = entry.indexOf('\t');
    const path = entry.slice(tab + 1);
    if (tab > 0 && want.has(path)) out.set(path, entry.slice(0, tab).split(' ')[2]);
  }
  return out;
}

// The paths of `list` the hook already listed to the session with the content they have in
// `tree`: they are not asked again.
function askedSame(top, asked, tree, list) {
  const known = [...new Set(list)].filter((p) => Object.hasOwn(asked ?? {}, p));
  if (!known.length) return new Set();
  const now = blobsIn(top, tree, known);
  return new Set(known.filter((p) => asked[p] === now.get(p)));
}

// Through a temp file and a rename, so a reader never sees half a record.
function writeSince(paths, payload, { asked, ...rest }) {
  const record = asked && Object.keys(asked).length ? { ...rest, asked } : rest;
  const file = sinceFile(paths, payload);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(record)}\n`);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// The names of the code paths that differ between two trees; null when git cannot tell.
function changedNames(top, from, to) {
  const out = tryGit(['diff-tree', '-r', '-z', '--name-only', from, to, '--', ...CODE_SPECS], { cwd: top });
  return out === null ? null : new Set(out.split('\0').filter(Boolean));
}

// A session's hand-offs from its subagents in one repo, one JSON line each:
// `{ tree, paths }`, the subagent's from-point (or null) and the paths it hands up.
function handedFile({ state }, payload) {
  const hash = sessionHash(payload);
  return hash ? join(state, `handed-${hash}`) : null;
}

// Claims the session's hand-offs (a rename, so a subagent stopping meanwhile starts a new file),
// with any claimed file a pass that died left behind, and folds them into its since record:
// the paths join, and the from-point is the candidate (the session's own first, then each
// hand-off's, the base for one without) whose diff to now holds the most of the wanted paths,
// a tie keeping the earlier.
// That is the oldest point without a clock: it may ask again about a file a subagent changed
// before the session's last audit, and never misses one. The record is written (`handed`)
// before the claimed files go, so a pass killed in between folds the same entries again.
// Returns the record, folded or as it was.
function claimHanded(paths, payload, rec, turned) {
  try { return foldHanded(paths, payload, rec, turned); } catch { return rec; }
}

// A claim name nothing has taken: the pid, the time and a counter.
function claimName(file) {
  for (let i = 0; ; i++) {
    const name = `${file}.${process.pid}.${Date.now()}.${i}`;
    if (!existsSync(name)) return name;
  }
}

function foldHanded(paths, payload, rec, turned) {
  const file = handedFile(paths, payload);
  if (!file) return rec;
  try { renameSync(file, claimName(file)); } catch { /* nothing waiting */ }
  const claimed = readdirSync(paths.state).filter((f) => f.startsWith(`${basename(file)}.`)).map((f) => join(paths.state, f))
    .filter((f) => { try { return statSync(f).isFile(); } catch { return false; } });
  if (!claimed.length) return rec;
  const entries = [];
  for (const f of claimed) {
    let text = '';
    try { text = readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!Array.isArray(e?.paths)) continue;
      const tree = typeof e.tree === 'string' && /^[0-9a-f]{40,64}$/.test(e.tree)
        && tryGit(['cat-file', '-e', `${e.tree}^{tree}`], { cwd: paths.top }) !== null ? e.tree : null;
      entries.push({ tree, paths: e.paths.filter((x) => typeof x === 'string') });
    }
  }
  let next = rec;
  const now = entries.length ? turned?.tree ?? codeSnapshot(paths) : null;
  // A handed path the hook already listed to this session, with the same content now, is dropped.
  const own = (turned?.files ?? []).map((f) => f.path);
  const same = now ? askedSame(paths.top, rec?.asked, now, [...entries.flatMap((e) => e.paths), ...own]) : new Set();
  const handed = entries.flatMap((e) => e.paths).filter((p) => !same.has(p));
  if (handed.length) {
    const union = rec && rec.paths === null ? null : [...new Set([...(rec?.paths ?? []), ...handed])].sort();
    const wanted = new Set([...(union ?? handed), ...own].filter((p) => !same.has(p)));
    const mine = rec?.tree ?? turned?.from ?? findBase(paths).ref;
    let best = mine;
    let most = -1;
    // A hand-off without a from-point of its own is measured from the base.
    let base;
    const from = (e) => e.tree ?? (base ??= findBase(paths).ref);
    for (const tree of [mine, ...entries.map(from)]) {
      const n = [...(changedNames(paths.top, tree, now) ?? [])].filter((x) => wanted.has(x)).length;
      if (n > most) { best = tree; most = n; }
    }
    next = { tree: best, paths: union, spoke: rec?.spoke ?? false, handed: true, asked: rec?.asked ?? {} };
    writeSince(paths, payload, next);
  }
  for (const f of claimed) rmSync(f, { force: true });
  return next;
}

// The code paths that differ between the merge base with the default branch and `tree`: what
// the branch itself changed, so a merge of the default branch adds nothing. null (no filter) when
// there is no default branch or merge base, and on the default branch itself, where the merge
// base is HEAD and would hide what the session committed. A detached HEAD is not the default branch.
function sinceMergeBase(top, tree) {
  const ref = defaultBranch(top);
  if (!ref) return null;
  const name = ref.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\/[^/]+\//, '');
  if (tryGit(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: top }) === name) return null;
  const mb = tryGit(['merge-base', 'HEAD', ref], { cwd: top });
  return mb ? changedNames(top, mb, tree) : null;
}

// The code this session changed in one repo since the hook last spoke to it (since its first
// turn, if never): `{ since, tree, files, base, whole, label, tracked }`, or null when
// there is nothing to judge. A session with a turn record (`tracked`) counts only the paths its
// turns changed, so the owner's edits between turns stay out. Without one (no session id, or the
// harness never sent the turn start) only the payload's own repo is judged, from the base, then
// from where the hook last spoke. A path counts only while it is in the whole change since the
// base (`whole`), so files a merge of the default branch brought in are not the session's. With
// a `start` base the merged files still differ from the start snapshot, so on a branch other
// than the default one a path must also differ from the merge base with it (`sinceMergeBase`).
// `strict` (the ask_user gate) judges nothing without a turn record;
// `foldOnly` (Stop while the agent answers an audit) only adds to the record the turn's paths
// that differ from `since`.
function unreported(paths, payload, { strict = false, foldOnly = false } = {}) {
  const turned = turnChangedCode(paths, payload);
  // A fold-only pass claims nothing: the hand-offs wait for the next real stop.
  const rec = foldOnly ? readSince(paths, payload) : claimHanded(paths, payload, readSince(paths, payload), turned);
  // `handed`: the record holds a subagent's change; it is judged even if this turn changed nothing,
  // until the hook speaks or judges it Small.
  const handed = rec?.handed === true;
  if (!turned && !handed && (strict || !paths.own || foldOnly)) return null;
  if (turned && !turned.files.length && !handed) return null;
  const tracked = Boolean(turned) || (handed && rec.paths !== null);
  const tree = turned ? turned.tree : codeSnapshot(paths);
  const base = findBase(paths);
  const since = rec?.tree ?? (tracked ? turned.from : base.ref);
  const delta = readDiff(paths.top, since, tree);
  // A turn path joins only while it differs from `since`: a file the audit already covered
  // stays out, so the owner's later edit of it is not the session's.
  const moved = new Set(delta.map((f) => f.path));
  const want = tracked && rec?.paths !== null
    ? [...new Set([...(rec?.paths ?? []), ...(turned?.files ?? []).map((f) => f.path).filter((p) => moved.has(p))])].sort() : null;
  const next = { tree: since, paths: want, spoke: rec?.spoke ?? false, ...(handed ? { handed } : {}), asked: rec?.asked ?? {} };
  // An untracked session gets a record only once the hook speaks to it.
  if ((tracked || rec) && JSON.stringify(next) !== JSON.stringify(rec)) writeSince(paths, payload, next);
  if (foldOnly || (turned && !turned.changed && !handed)) return null;
  const whole = readDiff(paths.top, base.ref, tree);
  const inWhole = new Set(whole.map((f) => f.path));
  const branchOwn = base.kind === 'start' ? sinceMergeBase(paths.top, tree) : null;
  const wanted = want && new Set(want);
  // A path the hook already listed to this session comes back only once its content changed.
  const same = askedSame(paths.top, rec?.asked, tree, delta.map((f) => f.path));
  const files = delta.filter((f) => (!wanted || wanted.has(f.path)) && inWhole.has(f.path)
    && (!branchOwn || branchOwn.has(f.path)) && !same.has(f.path));
  if (!files.some((f) => !f.test)) {
    if (handed) settle(paths, payload, next);
    return null;
  }
  const label = rec?.spoke ? 'since the last audit' : tracked ? "this session's change" : 'change since the base';
  return { since, tree, files, base, whole, label, tracked, record: next };
}

// A judged hand-off: the record without `handed`, so it is not judged again every turn.
function settle(paths, payload, { handed, ...record }) {
  writeSince(paths, payload, record);
}

const fileLine = (f) => `${f.status} ${f.path} +${f.added} -${f.removed}`;

// The hook's caps: file lines, and names in each flag list. The full text goes to a file.
const MAX_HOOK_FILES = 20;
const MAX_HOOK_NAMES = 10;

// The first `max` items, then `… and <n> more` for the rest.
const cut = (items, max) => (items.length > max ? [...items.slice(0, max), `… and ${items.length - max} more`] : items);

// The text of an unreported change: its label, size and totals, its files, then the flags.
function deltaText(r, unmeasured, { label, maxFiles = Infinity, maxNames = Infinity } = {}) {
  return [
    `${label}: ${r.size}  code +${r.code.added} -${r.code.removed}  tests +${r.tests.added} -${r.tests.removed}`,
    ...cut(r.files.map(fileLine), maxFiles),
    ...flagLines(r, unmeasured, maxNames),
  ].join('\n') + '\n';
}

// The full-list file of a session's audit in one repo (`audit.txt` without a session id).
function fullListFile({ state }, payload) {
  const hash = sessionHash(payload);
  return join(state, hash ? `audit-${hash}.txt` : 'audit.txt');
}

// Keeps the uncut text in the full-list file when the shown one was cut, and returns the line
// naming it; otherwise removes a stale file and returns ''. A file that cannot be written or
// removed only drops the line: the audit is still given, cut.
function fullListLine(paths, payload, shown, whole) {
  const file = fullListFile(paths, payload);
  try {
    if (whole === null || shown === whole) { rmSync(file, { force: true }); return ''; }
    writeFileSync(file, whole);
    return `full list: ${file}\n`;
  } catch {
    return '';
  }
}

// The whole change since the base as totals only: its audit is the skill's step 8.
function wholeText(base, files) {
  const part = (fs) => { const t = sum(fs); return `${fs.length} files +${t.added} -${t.removed}`; };
  return `whole change since ${base.kind} ${base.ref.slice(0, 12)}: `
    + `code ${part(files.filter((f) => !f.test))}  tests ${part(files.filter((f) => f.test))}\n`
    + 'whole-change audit: step 8, before the pull request\n';
}

// One repo's part of the audit: the unreported change, cut to the caps (with the line naming
// the full list when cut), then the whole change as totals.
function hookText({ paths, built, u }, payload) {
  const r = built.report;
  const head = paths.own ? '' : `repo: ${paths.top}\n`;
  const delta = r.tooLarge
    ? `diff too large to judge (${r.files.filter((f) => !f.test).length} files, +${r.code.added}); check the base or .gitignore\n`
    : deltaText(r, built.unmeasured, { label: u.label, maxFiles: MAX_HOOK_FILES, maxNames: MAX_HOOK_NAMES });
  const whole = r.tooLarge ? null : deltaText(r, built.unmeasured, { label: u.label });
  return head + delta + fullListLine(paths, payload, delta, whole) + wholeText(u.base, u.whole);
}

// The audit text for every judged repo whose unreported change is past Small, or null. A Small
// one stays unreported and adds to the next turn's; a repo that speaks starts a new one from now.
// The whole text is composed before any repo is recorded as spoken, so nothing that throws can
// lose an audit; a record that fails to write only repeats it next turn.
function auditTurn(payload, { strict = false, foldOnly = false } = {}) {
  const parts = [];
  for (const paths of hookRepos(payload)) {
    const u = unreported(paths, payload, { strict, foldOnly });
    if (!u) continue;
    const built = reportOf(paths, { ref: u.since, kind: 'since' }, u.tree, u.files, { cap: true });
    if (built.report.size === 'small') {
      if (u.record.handed) try { settle(paths, payload, u.record); } catch { /* judged again next stop */ }
      continue;
    }
    parts.push({ paths, built, u });
  }
  if (!parts.length) return null;
  const body = parts.map((part) => hookText(part, payload)).join('\n');
  // `audit --dup` compares with the start point: only a repo where `start` was run has one.
  const text = 'strategic-programming audit (see the strategic-programming skill):\n'
    + `${body}\nAnswer every flag above against your `
    + 'placement note: remove the code, justify it, or (unlisted home) add a code-map row or move the file. The numbers stand.'
    + (parts.some(({ built, u }) => !built.report.tooLarge && u.base.kind === 'start')
      ? ` For a Full change also run \`node "${SELF}" audit --dup\` in that repo.` : '');
  for (const { paths, u } of parts) {
    try {
      // Every file of the audit counts as asked, also those past the cut.
      const asked = { ...u.record.asked, ...Object.fromEntries(blobsIn(paths.top, u.tree, u.files.map((f) => f.path))) };
      writeSince(paths, payload, { tree: u.tree, paths: u.tracked ? [] : null, spoke: true, asked });
    } catch { /* the audit is given again next turn */ }
  }
  return text;
}

// A subagent's hand-off in one repo: `{ tree, paths }`, its from-point (its since record's tree,
// else its turn start, else null) and its unreported paths: with a record, the record's paths
// and the turn paths that still differ from its tree, so a second stop hands nothing already
// audited; without one, its turn's paths, or (own repo, no turn record) all since the base.
// Its own hand-offs are claimed first, so a grandchild's files go up with it. null: nothing to hand.
function handOff(paths, payload) {
  const turned = turnChangedCode(paths, payload);
  const rec = claimHanded(paths, payload, readSince(paths, payload), turned);
  let tree = null;
  let mine;
  if (rec) {
    tree = rec.tree;
    const moved = changedNames(paths.top, rec.tree, turned?.tree ?? codeSnapshot(paths)) ?? new Set();
    mine = rec.paths === null ? [...moved] : [...rec.paths, ...(turned?.files ?? []).map((f) => f.path).filter((p) => moved.has(p))];
  } else if (turned) {
    tree = turned.from;
    mine = turned.files.map((f) => f.path);
  } else if (paths.own) {
    mine = readDiff(paths.top, findBase(paths).ref, codeSnapshot(paths)).map((f) => f.path);
  }
  return mine?.length ? { tree, paths: [...new Set(mine)].sort() } : null;
}

// A subagent's stop (its parent id set and not its own): in each repo it judged, its hand-off is
// appended to the parent's hand-off file, which the parent claims at its own next stop, and the
// repo joins the parent's edited record. The subagent never touches the parent's since record.
// Runs before the subagent's own audit, which resets the subagent's record.
function handUp(payload) {
  const parentId = [payload.parentAgentId, payload.parent_agent_id].find((v) => typeof v === 'string' && v);
  const parent = { cwd: payload.cwd, sessionId: parentId };
  const self = sessionHash(payload);
  if (!parentId || !self || sessionHash(parent) === self) return;
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const own = repoPaths(cwd, { mkdir: false });
  for (const paths of hookRepos(payload)) {
    const entry = handOff(paths, payload);
    if (!entry) continue;
    appendFileSync(handedFile(paths, parent), `${JSON.stringify(entry)}\n`);
    // A parent without an edited record judged its own repo: it keeps it.
    const file = editedFile(own, parent);
    const known = editedTops(own, parent);
    const add = [...new Set([...(known ? [] : [own.top]), paths.top])].filter((t) => !known?.includes(t));
    if (add.length) {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, add.map((t) => `${t}\n`).join(''));
    }
  }
}

// Stop hook: blocks the end of a turn with the audit. While the agent answers one
// (stop_hook_active), its edits only join the next. Always exits 0.
function hook() {
  silently(() => {
    const payload = readPayload();
    if (!payload) return null;
    try { handUp(payload); } catch { /* the subagent's own audit still stands */ }
    if (payload.stop_hook_active || payload.stopHookActive) { auditTurn(payload, { foldOnly: true }); return null; }
    const reason = auditTurn(payload);
    return reason && { decision: 'block', reason, hookSpecificOutput: { hookEventName: 'Stop', decision: 'block', reason } };
  });
}

// PreToolUse ask_user: holds the question once with the audit, like Stop. Always exits 0.
function ask() {
  silently(() => {
    const payload = readPayload();
    if (!payload || !ASK_TOOLS.has(toolOf(payload))) return null;
    const audit = auditTurn(payload, { strict: true });
    if (!audit) return null;
    const reason = `${audit} Put the answers in your message, then call ask_user again.`;
    return {
      permissionDecision: 'deny', permissionDecisionReason: reason,
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    };
  });
}

// The five flag lines of a report: shared, new files, exports, tests beside, unlisted home.
// `maxNames` (the hook) cuts each list of names; the `audit` command prints them all.
function flagLines(r, unmeasured, maxNames = Infinity) {
  const names = (items) => cut(items, maxNames).join(', ');
  // TS/JS files give names or "none"; other languages are named as not measured.
  const code = r.files.filter((f) => !f.test);
  const other = [...new Set(code.map((f) => ext(f.path)).filter((e) => !JS_EXT.has(e)))].sort();
  const js = code.some((f) => JS_EXT.has(ext(f.path)));
  const exportsLine = r.exports === null ? 'not measured (error)'
    : [js || !other.length ? (names(r.exports.map((e) => e.name)) || 'none') : '',
      other.length ? `not measured (${other.join(', ')})` : ''].filter(Boolean).join('; ');
  return [
    `shared: ${r.shared === null ? 'not measured (graph)' : r.shared.length ? names(r.shared) : 'none'}`,
    `new files: ${r.newFiles.length ? names(r.newFiles) : 'none'}`,
    `exports: ${exportsLine}`,
    `tests beside: ${r.testBeside === null ? 'not measured (error)'
      : r.testBeside.length ? names(r.testBeside.map((t) => `${t.added} (next to ${t.existing})`)) : 'none'}`,
    r.unlistedHome === null ? unmeasured : `unlisted home: ${r.unlistedHome.length ? names(r.unlistedHome) : 'none'}`,
  ];
}

function formatText(r, unmeasured) {
  const [shared, ...flags] = flagLines(r, unmeasured);
  return [
    `base: ${r.base.kind} ${r.base.ref.slice(0, 12)}${r.base.note ? ` (${r.base.note})` : ''}`,
    `size: ${r.size}`,
    shared,
    `code: +${r.code.added} -${r.code.removed}  tests: +${r.tests.added} -${r.tests.removed}`,
    ...r.files.map(fileLine),
    ...flags,
  ].join('\n') + '\n';
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'start') start();
  else if (cmd === 'audit') audit(rest);
  else if (cmd === 'hook') hook();
  else if (cmd === 'turn') turn();
  else if (cmd === 'session') session();
  else if (cmd === 'ask') ask();
  else if (cmd === 'asked') asked();
  else if (cmd === 'edited') edited();
  // Sessions started under 1.4.0 still call `child` from SubagentStart until they end: accepted, does nothing.
  else if (cmd === 'child') { if (!process.stdin.isTTY) try { readFileSync(0); } catch { /* nothing to drain */ } }
  else {
    process.stderr.write(USAGE);
    process.exitCode = 2;
  }
} catch (err) {
  process.stderr.write(`sp: ${String(err.message).split('\n')[0]}\n`);
  process.exitCode = 0;
}
