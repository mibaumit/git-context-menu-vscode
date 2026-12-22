'use strict';
// Smoke test for src/git.js. Run with any Node, e.g. VS Code's: see README.
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { Repository } = require('../src/git');

let fails = 0;
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) fails++; };
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
const w = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcm-smoke-'));
    sh(root, 'init', '-q', '-b', 'main'); sh(root, 'config', 'user.email', 't@t'); sh(root, 'config', 'user.name', 'Tester');
    w(root, 'docs/dev/a.md', 'line1\nline2\n');
    w(root, 'docs/dev/old name.md', Array.from({ length: 50 }, (_, i) => 'content ' + i).join('\n') + '\n');
    w(root, 'docs/gone.md', 'x\n');
    w(root, 'top.txt', 'top\n');
    sh(root, 'add', '-A'); sh(root, 'commit', '-q', '-m', 'first'); sh(root, 'tag', 'v1.0');
    sh(root, 'checkout', '-q', '-b', 'feature');
    w(root, 'docs/dev/a.md', 'line1\nchanged\n');
    fs.mkdirSync(path.join(root, 'docs/moved/deep'), { recursive: true });
    sh(root, 'mv', 'docs/dev/old name.md', 'docs/moved/deep/new name.md');
    sh(root, 'rm', '-q', 'docs/gone.md');
    sh(root, 'commit', '-q', '-am', 'second');
    w(root, 'docs/untracked.md', 'u\n');
    w(root, 'docs/dev/a.md', 'line1\nchanged again\n');

    const repo = Repository.forPath(path.join(root, 'docs', 'dev', 'a.md'));
    check(repo && path.resolve(repo.root) === path.resolve(root), 'findRoot');
    check(repo.toRelative(path.join(root, 'docs', 'dev')) === 'docs/dev', 'toRelative');
    check(repo.toRelative(root) === '', 'toRelative(root)');

    const refs = await repo.refs();
    refs.forEach(r => console.log(`   ${r.kind.padEnd(16)} ${r.shortName.padEnd(10)} ${r.hash} ${r.date} ${r.subject}${r.isCurrent ? ' (current)' : ''}`));
    check(refs.some(r => r.shortName === 'main' && r.kind === 'Local Branches'), 'refs: main');
    check(refs.some(r => r.shortName === 'feature' && r.isCurrent), 'refs: feature current');
    check(refs.some(r => r.shortName === 'v1.0' && r.kind === 'Tags'), 'refs: tag');

    const ch = await repo.changesAgainstWorkingTree('refs/heads/main', 'docs');
    ch.forEach(c => console.log(`   ${c.kind.padEnd(10)} ${c.path} <- ${c.oldPath}`));
    check(ch.some(c => c.kind === 'Modified' && c.path === 'docs/dev/a.md'), 'dir diff: modified');
    check(ch.some(c => c.kind === 'Renamed' && c.path === 'docs/moved/deep/new name.md' && c.oldPath === 'docs/dev/old name.md'), 'dir diff: rename');
    check(ch.some(c => c.kind === 'Deleted' && c.path === 'docs/gone.md'), 'dir diff: deleted');
    check(ch.some(c => c.kind === 'Untracked' && c.path === 'docs/untracked.md'), 'dir diff: untracked');
    check(!ch.some(c => c.path === 'top.txt'), 'dir diff: scoped');
    check((await repo.changesAgainstWorkingTree('HEAD', '')).length === 2, 'whole repo vs HEAD');

    check(await repo.pathAtRevision('main', 'docs/moved/deep/new name.md') === 'docs/dev/old name.md', 'path at revision (rename)');
    const content = await repo.fileContent('main', 'docs/dev/a.md');
    check(content && content.toString().includes('line2'), 'content at main');
    check(await repo.fileContent('main', 'docs/untracked.md') === null, 'missing at rev -> null');

    const hist = await repo.history('docs/moved/deep/new name.md', true);
    hist.forEach(h => console.log(`   ${h.shortHash} ${h.date} ${h.author} ${h.subject} :: ${h.fileChange && h.fileChange.kind} ${h.fileChange && h.fileChange.oldPath} -> ${h.fileChange && h.fileChange.path}`));
    check(hist.length === 2 && hist[0].fileChange.kind === 'Renamed' && hist[1].fileChange.path === 'docs/dev/old name.md', 'file history follows rename');
    const dh = await repo.history('docs', false);
    check(dh.length === 2, 'folder history');
    check((await repo.commitChanges(dh[0], 'docs')).length === 3, 'commit changes');
    const rc = await repo.commitChanges(dh[1], '');
    check(rc.length === 4 && rc.every(c => c.kind === 'Added'), 'root commit changes');

    check(await repo.resolveCommit('HEAD~1') !== null, 'resolve HEAD~1');
    check(await repo.resolveCommit('nope') === null, 'resolve invalid');

    const ex = await repo.addToExclude(['/docs/untracked.md', '/docs/untracked.md']);
    const ex2 = await repo.addToExclude(['/docs/untracked.md']);
    check(ex.file.endsWith(path.join('.git', 'info', 'exclude')) && ex.added.length === 1 && ex2.added.length === 0, 'exclude dedupes');
    check(!(await repo.changesAgainstWorkingTree('HEAD', 'docs')).some(c => c.path === 'docs/untracked.md'), 'excluded file no longer listed');

    await repo.rollback(['docs/dev/a.md']);
    check(fs.readFileSync(path.join(root, 'docs/dev/a.md'), 'utf8') === 'line1\nchanged\n', 'rollback');
    w(root, 'docs/new.md', 'n\n');
    await repo.add(['docs/new.md']);
    check((await repo.changesAgainstWorkingTree('HEAD', 'docs')).some(c => c.path === 'docs/new.md' && c.kind === 'Added'), 'add');

    // --- upstream, unpushed commits, staged-only and unstaged changes, nested repositories
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'gcm-remote-'));
    sh(remote, 'init', '-q', '--bare');
    sh(root, 'commit', '-q', '-m', 'third');
    sh(root, 'remote', 'add', 'origin', remote);
    sh(root, 'push', '-q', '-u', 'origin', 'feature');
    check(await repo.upstream() === 'refs/remotes/origin/feature', 'upstream of current branch');
    check((await repo.refs()).some(r => r.shortName === 'origin/feature' && r.isUpstream), 'refs: upstream flagged');
    w(root, 'docs/unpushed.md', 'u\n');
    sh(root, 'add', 'docs/unpushed.md'); sh(root, 'commit', '-q', '-m', 'not pushed yet');
    w(root, 'docs/staged.md', 's\n'); sh(root, 'add', 'docs/staged.md');            // staged only
    w(root, 'docs/dev/a.md', 'line1\nunstaged\n');                                  // unstaged only
    sh(root, 'init', '-q', 'docs/nested-repo');                                    // untracked nested repository
    const vsUpstream = (await repo.changesAgainstWorkingTree('refs/remotes/origin/feature', '')).map(c => c.kind[0] + ' ' + c.path);
    console.log('   vs upstream: ' + vsUpstream.join(', '));
    check(vsUpstream.includes('A docs/unpushed.md'), 'vs upstream: unpushed commit');
    check(vsUpstream.includes('A docs/staged.md'), 'vs upstream: staged-only file');
    check(vsUpstream.includes('M docs/dev/a.md'), 'vs upstream: unstaged change');
    const vsCurrent = (await repo.changesAgainstWorkingTree('refs/heads/feature', '')).map(c => c.kind[0] + ' ' + c.path);
    console.log('   vs current branch: ' + vsCurrent.join(', '));
    check(!vsCurrent.includes('A docs/unpushed.md'), 'vs current branch: committed file not listed');
    check(vsCurrent.includes('A docs/staged.md') && vsCurrent.includes('M docs/dev/a.md'), 'vs current branch: staged + unstaged listed');
    check(!vsUpstream.some(c => c.includes('nested-repo')), 'untracked nested repository skipped');

    try { fs.rmSync(remote, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* read-only git objects */ }
    console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
    process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
