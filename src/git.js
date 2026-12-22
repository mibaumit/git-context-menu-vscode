'use strict';
// Git command line wrapper. No dependency on the vscode module, so it can be tested with plain Node.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** @typedef {'Modified'|'Added'|'Deleted'|'Renamed'|'Copied'|'TypeChanged'|'Untracked'|'Unknown'} ChangeKind */
/** @typedef {{kind: ChangeKind, path: string, oldPath: string}} ChangeEntry */
/** @typedef {{fullName: string, shortName: string, kind: string, hash: string, date: string, subject: string, isCurrent: boolean}} GitRef */
/** @typedef {{hash: string, shortHash: string, author: string, date: string, parents: string[], refs: string, subject: string, fileChange?: ChangeEntry}} GitCommit */

let gitPath = 'git';
let logger = null;

function setGitPath(p) { if (p) gitPath = p; }
function setLogger(fn) { logger = fn; }

class GitError extends Error { }

/**
 * Runs git and resolves with {code, stdout: Buffer, stderr: string}. Never rejects for a non-zero exit code.
 * @param {string} cwd
 * @param {string[]} args
 */
function run(cwd, args, options = {}) {
    const allArgs = ['-c', 'core.quotepath=off', '-c', 'color.ui=false', '--no-pager', ...args];
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(gitPath, allArgs, {
                cwd,
                windowsHide: true,
                env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...(options.env || {}) },
            });
        } catch (e) {
            reject(new GitError(`Could not start git (${gitPath}): ${e.message}`));
            return;
        }
        const out = [];
        const err = [];
        child.stdout.on('data', d => out.push(d));
        child.stderr.on('data', d => err.push(d));
        child.on('error', e => reject(new GitError(`Could not start git (${gitPath}): ${e.message}`)));
        child.on('close', code => {
            const result = { code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), args };
            result.text = () => result.stdout.toString('utf8');
            if (logger) {
                try { logger(result); } catch { /* ignore */ }
            }
            resolve(result);
        });
        if (options.cancel) options.cancel.onCancellationRequested(() => child.kill());
    });
}

function check(result) {
    if (result.code !== 0) {
        throw new GitError(`git ${result.args.join(' ')} failed (exit ${result.code}):\n${result.stderr.trim()}`);
    }
    return result;
}

const rootCache = new Map();

/** Cheap repository lookup without starting git: walks up looking for .git. */
function findRoot(p) {
    if (!p) return null;
    let dir;
    try { dir = fs.statSync(p).isDirectory() ? p : path.dirname(p); }
    catch { dir = path.dirname(p); }
    if (rootCache.has(dir)) return rootCache.get(dir);
    let current = dir;
    let result = null;
    while (true) {
        if (fs.existsSync(path.join(current, '.git'))) { result = current; break; }
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
    rootCache.set(dir, result);
    return result;
}

function parseKind(status) {
    switch ((status || '?')[0]) {
        case 'M': return 'Modified';
        case 'A': return 'Added';
        case 'D': return 'Deleted';
        case 'R': return 'Renamed';
        case 'C': return 'Copied';
        case 'T': return 'TypeChanged';
        case '?': return 'Untracked';
        default: return 'Unknown';
    }
}

/** Parses `git diff --name-status -z` output. @returns {ChangeEntry[]} */
function parseNameStatusZ(text) {
    const t = text.split('\0');
    const list = [];
    let i = 0;
    while (i < t.length) {
        const status = t[i++];
        if (!status) continue;
        const kind = parseKind(status);
        if ((kind === 'Renamed' || kind === 'Copied') && i + 1 < t.length) {
            list.push({ kind, oldPath: t[i], path: t[i + 1] });
            i += 2;
        } else if (i < t.length) {
            list.push({ kind, path: t[i], oldPath: t[i] });
            i++;
        }
    }
    return list;
}

function isBelow(p, dir) {
    if (!dir) return true;
    if (!p) return false;
    const a = p.toLowerCase();
    const d = dir.replace(/\/+$/, '').toLowerCase();
    return a === d || a.startsWith(d + '/');
}

/** Pathspec for a repository relative path ('' = whole repository). */
function spec(rel) { return rel ? ':(literal)' + rel : ':/'; }

const byPath = (a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: 'base' });

class Repository {
    /** @param {string} root */
    constructor(root) { this.root = root; }

    static forPath(p) {
        const root = findRoot(p);
        return root ? new Repository(root) : null;
    }

    run(args, options) { return run(this.root, args, options); }

    toRelative(abs) {
        const rel = path.relative(this.root, abs);
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new GitError(`'${abs}' is not inside repository '${this.root}'.`);
        return rel.split(path.sep).join('/');
    }

    toAbsolute(rel) { return path.join(this.root, ...rel.split('/')); }

    // ------------------------------------------------------------------ refs

    async currentBranch() {
        const r = await this.run(['symbolic-ref', '--short', '-q', 'HEAD']);
        return r.code === 0 ? r.text().trim() : null;
    }

    /** Upstream of the current branch, e.g. "refs/remotes/origin/main", or null. */
    async upstream() {
        const r = await this.run(['rev-parse', '--symbolic-full-name', '@{u}']);
        return r.code === 0 ? r.text().trim() : null;
    }

    /** @returns {Promise<GitRef[]>} */
    async refs() {
        const [current, upstream] = await Promise.all([this.currentBranch(), this.upstream()]);
        const r = check(await this.run(['for-each-ref', '--sort=-committerdate',
            '--format=%(refname)%1f%(refname:short)%1f%(objectname:short)%1f%(committerdate:format:%Y-%m-%d %H:%M)%1f%(*committerdate:format:%Y-%m-%d %H:%M)%1f%(contents:subject)',
            'refs/heads', 'refs/remotes', 'refs/tags']));
        const list = [];
        for (const line of r.text().split('\n')) {
            if (!line) continue;
            const f = line.split('\x1f');
            if (f.length < 6) continue;
            const full = f[0];
            if (full.startsWith('refs/remotes/') && full.endsWith('/HEAD')) continue;
            const kind = full.startsWith('refs/heads/') ? 'Local Branches' : full.startsWith('refs/remotes/') ? 'Remote Branches' : 'Tags';
            const shortName = full.replace(/^refs\/(heads|remotes|tags)\//, '');
            list.push({
                fullName: full, shortName, kind, hash: f[2], date: f[3] || f[4], subject: f[5],
                isCurrent: kind === 'Local Branches' && shortName === current,
                isUpstream: full === upstream,
            });
        }
        const order = { 'Local Branches': 0, 'Remote Branches': 1, 'Tags': 2 };
        return list.sort((a, b) => order[a.kind] - order[b.kind]); // stable: keeps date order inside groups
    }

    async resolveCommit(rev) {
        const r = await this.run(['rev-parse', '--verify', '--quiet', rev + '^{commit}']);
        return r.code === 0 ? r.text().trim() : null;
    }

    // ------------------------------------------------------------------ content

    /** File content at a revision with checkout filters applied; null if it does not exist there. @returns {Promise<Buffer|null>} */
    async fileContent(rev, rel) {
        if (!rev || rev === EMPTY_TREE) return null;
        const s = `${rev}:${rel}`;
        const exists = await this.run(['cat-file', '-e', s]);
        if (exists.code !== 0) return null;
        let r = await this.run(['cat-file', '--filters', s]);
        if (r.code !== 0) r = check(await this.run(['cat-file', '-p', s]));
        return r.stdout;
    }

    // ------------------------------------------------------------------ diffs

    /** Files differing between rev and the working tree below relDir (renames detected repository wide). @returns {Promise<ChangeEntry[]>} */
    async changesAgainstWorkingTree(rev, rel, includeUntracked = true) {
        const r = check(await this.run(['diff', '--name-status', '-z', '-M', '--no-ext-diff', rev, '--']));
        const changes = parseNameStatusZ(r.text()).filter(c => isBelow(c.path, rel) || isBelow(c.oldPath, rel));
        if (includeUntracked) {
            const u = await this.run(['ls-files', '--others', '--exclude-standard', '-z', '--', spec(rel)]);
            if (u.code === 0) {
                const known = new Set(changes.map(c => c.path));
                for (const p of u.text().split('\0')) {
                    // "dir/" = untracked nested repository (e.g. a worktree): nothing to diff, skip it
                    if (p && !p.endsWith('/') && !known.has(p)) changes.push({ kind: 'Untracked', path: p, oldPath: p });
                }
            }
        }
        return changes.sort(byPath);
    }

    /** Files changed in a commit against its first parent, below rel. @param {GitCommit} commit */
    async commitChanges(commit, rel) {
        const r = check(commit.parents.length
            ? await this.run(['diff', '--name-status', '-z', '-M', '--no-ext-diff', commit.parents[0], commit.hash, '--'])
            : await this.run(['diff-tree', '--root', '-r', '--name-status', '-z', '-M', '--no-commit-id', commit.hash, '--']));
        return parseNameStatusZ(r.text()).filter(c => isBelow(c.path, rel) || isBelow(c.oldPath, rel)).sort(byPath);
    }

    /** Path a file had at rev, if it was renamed since. */
    async pathAtRevision(rev, rel) {
        const exists = await this.run(['cat-file', '-e', `${rev}:${rel}`]);
        if (exists.code === 0) return rel;
        const r = await this.run(['diff', '--name-status', '-z', '-M', '--diff-filter=R', rev, '--']);
        if (r.code !== 0) return rel;
        const rename = parseNameStatusZ(r.text()).find(c => c.path === rel);
        return rename ? rename.oldPath : rel;
    }

    // ------------------------------------------------------------------ history

    /** @returns {Promise<GitCommit[]>} */
    async history(rel, isFile, max = 1000) {
        const args = ['log', '--format=%x1e%H%x1f%h%x1f%an%x1f%ad%x1f%P%x1f%D%x1f%s', '--date=format:%Y-%m-%d %H:%M', '-n', String(max)];
        if (isFile) args.push('--follow', '--name-status', '-M');
        args.push('--', spec(rel));
        const r = check(await this.run(args));
        const list = [];
        for (const chunk of r.text().split('\x1e')) {
            if (!chunk.trim()) continue;
            const lines = chunk.split('\n');
            const f = lines[0].split('\x1f');
            if (f.length < 7) continue;
            const c = {
                hash: f[0], shortHash: f[1], author: f[2], date: f[3],
                parents: f[4].split(' ').filter(Boolean), refs: f[5], subject: f[6].replace(/\r$/, ''),
            };
            if (isFile) {
                for (const l of lines.slice(1)) {
                    const parts = l.replace(/\r$/, '').split('\t');
                    if (parts.length < 2 || !parts[0]) continue;
                    const p = parts[parts.length - 1];
                    c.fileChange = { kind: parseKind(parts[0]), path: p, oldPath: parts.length >= 3 ? parts[1] : p };
                }
            }
            list.push(c);
        }
        return list;
    }

    // ------------------------------------------------------------------ index / working tree

    async add(rels) { check(await this.run(['add', '--', ...rels.map(spec)])); }

    async rollback(rels) { check(await this.run(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...rels.map(spec)])); }

    async excludeFilePath() {
        const r = check(await this.run(['rev-parse', '--git-path', 'info/exclude']));
        const p = r.text().trim();
        return path.isAbsolute(p) ? path.normalize(p) : path.join(this.root, p);
    }

    /** Appends entries to .git/info/exclude; returns the entries that were new. */
    async addToExclude(entries) {
        const file = await this.excludeFilePath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const have = new Set(existing.split('\n').map(l => l.replace(/\r$/, '')));
        const toAdd = [...new Set(entries)].filter(e => !have.has(e));
        if (toAdd.length) {
            const prefix = existing.length && !existing.endsWith('\n') ? '\n' : '';
            fs.appendFileSync(file, prefix + toAdd.join('\n') + '\n');
        }
        return { file, added: toAdd };
    }
}

module.exports = { Repository, GitError, findRoot, parseNameStatusZ, isBelow, setGitPath, setLogger, run, EMPTY_TREE };
