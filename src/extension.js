'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const git = require('./git');
const { Repository, GitError } = git;
const { REV_SCHEME, RevisionFileSystem, ChangeDecorationProvider, openDiff, workingTree, revision } = require('./diff');
const { ComparisonProvider } = require('./comparison');
const { HistoryProvider } = require('./history');

/** @type {vscode.OutputChannel} */
let output;

/** @param {vscode.ExtensionContext} context */
function activate(context) {
    output = vscode.window.createOutputChannel('Git Compare Context Menu');
    context.subscriptions.push(output);

    // Use the same git executable as VS Code's built-in Git extension
    try {
        const gitExt = vscode.extensions.getExtension('vscode.git');
        const api = gitExt && gitExt.isActive && gitExt.exports.getAPI(1);
        if (api && api.git && api.git.path) git.setGitPath(api.git.path);
    } catch { /* fall back to git on PATH */ }
    const configured = vscode.workspace.getConfiguration('git').get('path');
    if (typeof configured === 'string' && configured) git.setGitPath(configured);
    else if (Array.isArray(configured) && configured.length) git.setGitPath(configured[0]);

    git.setLogger(r => {
        output.appendLine(`[${new Date().toLocaleTimeString()}] git ${r.args.join(' ')}${r.code ? `  -> exit ${r.code}` : ''}`);
        if (r.code && r.stderr.trim()) output.appendLine(r.stderr.trimEnd());
    });

    const comparison = new ComparisonProvider();
    const history = new HistoryProvider();
    const comparisonView = vscode.window.createTreeView('gitcm.comparison', { treeDataProvider: comparison, showCollapseAll: true });
    const historyView = vscode.window.createTreeView('gitcm.history', { treeDataProvider: history, showCollapseAll: true });
    comparison.attach(comparisonView);
    history.attach(historyView);

    context.subscriptions.push(
        comparisonView, historyView,
        vscode.workspace.registerFileSystemProvider(REV_SCHEME, new RevisionFileSystem(), { isReadonly: true, isCaseSensitive: true }),
        vscode.window.registerFileDecorationProvider(new ChangeDecorationProvider()),
    );

    const register = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, async (...args) => {
        try {
            await fn(...args);
        } catch (e) {
            output.appendLine('ERROR: ' + (e && e.stack || e));
            vscode.window.showErrorMessage(e instanceof GitError ? e.message : `Git: ${e.message}`, 'Show Log')
                .then(choice => { if (choice) output.show(); });
        }
    }));

    // ------------------------------------------------------------------ selection

    /** Resolves the explorer selection / editor to {repo, items:[{abs, rel, isDir}]}. */
    function target(uri, uris) {
        let list = Array.isArray(uris) && uris.length ? uris : uri instanceof vscode.Uri ? [uri] : [];
        if (!list.length && vscode.window.activeTextEditor) list = [vscode.window.activeTextEditor.document.uri];
        list = list.filter(u => u && u.scheme === 'file');
        if (!list.length) throw new GitError('Select a file or folder first.');
        const repo = Repository.forPath(list[0].fsPath);
        if (!repo) throw new GitError(`'${list[0].fsPath}' is not inside a git repository.`);
        const items = list.map(u => {
            const abs = u.fsPath;
            if (!Repository.forPath(abs) || path.resolve(Repository.forPath(abs).root) !== path.resolve(repo.root)) {
                throw new GitError('All selected items must be in the same git repository.');
            }
            let isDir = false;
            try { isDir = fs.statSync(abs).isDirectory(); } catch { /* deleted file */ }
            return { abs, rel: repo.toRelative(abs), isDir };
        });
        return { repo, items, first: items[0], describe: i => i.rel ? i.rel.split('/').join(path.sep) : path.basename(repo.root) };
    }

    // ------------------------------------------------------------------ compare

    async function compareWithRev(t, rev, label) {
        const { repo, first } = t;
        if (!first.isDir) {
            const oldRel = await repo.pathAtRevision(rev, first.rel);
            await openDiff(repo, revision(rev, label), oldRel, workingTree(), first.rel, false);
            return;
        }
        await comparison.show({
            repo,
            left: revision(rev, label),
            right: workingTree(),
            scope: t.describe(first),
            load: () => repo.changesAgainstWorkingTree(rev, first.rel),
            emptyHint: await emptyHint(repo, rev, label),
        });
    }

    /** Explains an empty comparison: comparing with the checked-out commit only shows uncommitted changes. */
    async function emptyHint(repo, rev, label) {
        const [target, head] = await Promise.all([repo.resolveCommit(rev), repo.resolveCommit('HEAD')]);
        if (!target || target !== head) return `No differences between ${label} and Local.`;
        const upstream = await repo.upstream();
        const up = upstream && upstream.replace(/^refs\/remotes\//, '');
        return `No uncommitted changes: ${label} is the commit you have checked out.`
            + (up ? ` Compare with ${up} to also see commits that are not pushed yet.` : '');
    }

    async function pickRef(t) {
        const refs = await t.repo.refs();
        const icons = { 'Local Branches': '$(git-branch)', 'Remote Branches': '$(cloud)', 'Tags': '$(tag)' };
        const item = (r, note) => ({
            label: `${icons[r.kind]} ${r.shortName}`,
            description: `${note ? note + '  ' : ''}${r.hash}  ${r.date}`,
            detail: r.subject,
            ref: r,
        });
        const items = [];
        const upstream = refs.find(r => r.isUpstream);
        const current = refs.find(r => r.isCurrent);
        if (upstream || current) {
            items.push({ label: 'Suggested', kind: vscode.QuickPickItemKind.Separator });
            if (upstream) items.push(item(upstream, '(upstream: unpushed commits + local changes)'));
            if (current) items.push(item(current, '(current: uncommitted changes only)'));
        }
        let group = null;
        for (const r of refs) {
            if (r === upstream || r === current) continue;
            if (r.kind !== group) {
                group = r.kind;
                items.push({ label: group, kind: vscode.QuickPickItemKind.Separator });
            }
            items.push(item(r));
        }

        return new Promise(resolve => {
            const qp = vscode.window.createQuickPick();
            qp.title = `Compare ${t.describe(t.first)} with Branch or Tag`;
            qp.placeholder = 'Select a branch or tag, or type any revision (commit hash, HEAD~3, ...)';
            qp.matchOnDescription = true;
            qp.matchOnDetail = true;
            qp.items = items;
            const preselect = items.find(i => i.ref && i.ref.isUpstream) || items.find(i => i.ref && !i.ref.isCurrent);
            if (preselect) qp.activeItems = [preselect];
            let result;
            qp.onDidAccept(() => {
                const sel = qp.selectedItems[0] || qp.activeItems[0];
                if (sel && sel.ref) result = { rev: sel.ref.fullName, label: sel.ref.shortName };
                else if (qp.value.trim()) result = { rev: qp.value.trim(), label: qp.value.trim() };
                qp.hide();
            });
            qp.onDidHide(() => { qp.dispose(); resolve(result); });
            qp.show();
        });
    }

    register('gitcm.compareWithBranch', async (uri, uris) => {
        const t = target(uri, uris);
        const picked = await pickRef(t);
        if (!picked) return;
        if (!(await t.repo.resolveCommit(picked.rev))) throw new GitError(`'${picked.rev}' is not a valid branch, tag or revision.`);
        await compareWithRev(t, picked.rev, picked.label);
    });

    register('gitcm.showDiff', async (uri, uris) => {
        await compareWithRev(target(uri, uris), 'HEAD', 'HEAD');
    });

    register('gitcm.compareWithRevision', async (uri, uris) => {
        const t = target(uri, uris);
        const commits = await t.repo.history(t.first.rel, !t.first.isDir);
        if (!commits.length) throw new GitError(`No commits found for ${t.describe(t.first)}.`);
        const picked = await vscode.window.showQuickPick(commits.map(c => ({
            label: `$(git-commit) ${c.subject || '(no message)'}`,
            description: `${c.shortHash}  ${c.author}  ${c.date}`,
            detail: c.refs || undefined,
            commit: c,
        })), {
            title: `Compare ${t.describe(t.first)} with Revision`,
            placeHolder: 'Select the revision to compare with your local version',
            matchOnDescription: true,
        });
        if (picked) await compareWithRev(t, picked.commit.hash, picked.commit.shortHash);
    });

    register('gitcm.showHistory', async (uri, uris) => {
        const t = target(uri, uris);
        await history.show({ repo: t.repo, rel: t.first.rel, isFile: !t.first.isDir, label: t.describe(t.first) });
    });

    // ------------------------------------------------------------------ index / working tree

    register('gitcm.add', async (uri, uris) => {
        const t = target(uri, uris);
        await t.repo.add(t.items.map(i => i.rel));
        vscode.window.setStatusBarMessage(`git add: ${t.items.length} item(s) added`, 4000);
    });

    register('gitcm.exclude', async (uri, uris) => {
        const t = target(uri, uris);
        const entries = t.items.filter(i => i.rel).map(i => '/' + i.rel + (i.isDir ? '/' : ''));
        if (!entries.length) return;
        const { file, added } = await t.repo.addToExclude(entries);
        output.appendLine(`Added to ${file}:\n  ${entries.join('\n  ')}`);
        vscode.window.setStatusBarMessage(`${added.length} entr${added.length === 1 ? 'y' : 'ies'} added to .git/info/exclude`, 4000);
    });

    register('gitcm.rollback', async (uri, uris) => {
        const t = target(uri, uris);
        const names = t.items.slice(0, 10).map(i => '  ' + t.describe(i)).join('\n')
            + (t.items.length > 10 ? `\n  ... and ${t.items.length - 10} more` : '');
        const ok = await vscode.window.showWarningMessage(
            'Rollback local changes?',
            { modal: true, detail: `Discards all staged and unstaged changes and restores the HEAD version of:\n\n${names}\n\nThis cannot be undone. Untracked files are not touched.` },
            'Rollback');
        if (ok !== 'Rollback') return;
        await t.repo.rollback(t.items.map(i => i.rel));
        vscode.window.setStatusBarMessage('Rollback done', 4000);
    });

    // ------------------------------------------------------------------ remote

    async function remote(uri, uris, op) {
        const t = target(uri, uris);
        const repo = t.repo;
        output.appendLine(`--- git ${op} in ${repo.root} ---`);
        const result = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `git ${op}`, cancellable: true },
            async (_p, token) => {
                const opts = { cancel: token };
                if (op === 'fetch') return repo.run(['fetch', '--all', '--prune'], opts);
                if (op === 'pull') return repo.run(['pull'], opts);
                const upstream = await repo.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
                if (upstream.code === 0) return repo.run(['push'], opts);
                const remotes = (await repo.run(['remote'])).text().split('\n').map(s => s.trim()).filter(Boolean);
                const r = remotes.includes('origin') ? 'origin' : remotes[0];
                if (!r) throw new GitError('The repository has no remote to push to.');
                return repo.run(['push', '--set-upstream', r, 'HEAD'], opts);
            });
        const text = (result.text() + '\n' + result.stderr).trim();
        if (text) output.appendLine(text);
        if (result.code === 0) {
            vscode.window.setStatusBarMessage(`git ${op} finished`, 5000);
        } else {
            const choice = await vscode.window.showErrorMessage(`git ${op} failed: ${result.stderr.trim().split('\n').pop()}`, 'Show Log');
            if (choice) output.show();
        }
    }
    register('gitcm.fetch', (uri, uris) => remote(uri, uris, 'fetch'));
    register('gitcm.pull', (uri, uris) => remote(uri, uris, 'pull'));
    register('gitcm.push', (uri, uris) => remote(uri, uris, 'push'));

    // ------------------------------------------------------------------ project root

    /**
     * Root folder of the repository to work on: the one passed by the Source Control view, else the single
     * open repository, else a choice (repository of the active editor first).
     */
    async function pickRepositoryRoot(arg) {
        if (arg && arg.rootUri instanceof vscode.Uri) return arg.rootUri;

        const roots = new Map();
        try {
            const ext = vscode.extensions.getExtension('vscode.git');
            const api = ext && (ext.isActive ? ext.exports : await ext.activate()).getAPI(1);
            for (const r of (api && api.repositories) || []) roots.set(path.resolve(r.rootUri.fsPath).toLowerCase(), r.rootUri.fsPath);
        } catch { /* built-in git extension disabled */ }
        for (const f of vscode.workspace.workspaceFolders || []) {
            const root = git.findRoot(f.uri.fsPath);
            if (root) roots.set(path.resolve(root).toLowerCase(), root);
        }
        const list = [...roots.values()];
        if (!list.length) throw new GitError('No git repository is open.');
        if (list.length === 1) return vscode.Uri.file(list[0]);

        const active = vscode.window.activeTextEditor && git.findRoot(vscode.window.activeTextEditor.document.uri.fsPath);
        const isActive = r => active && path.resolve(r).toLowerCase() === path.resolve(active).toLowerCase();
        list.sort((a, b) => (isActive(b) ? 1 : 0) - (isActive(a) ? 1 : 0) || a.localeCompare(b));
        const picked = await vscode.window.showQuickPick(list.map(r => ({
            label: `$(repo) ${path.basename(r)}`, description: r, root: r,
        })), { title: 'Select repository', placeHolder: 'Which repository?' });
        return picked && vscode.Uri.file(picked.root);
    }

    for (const name of ['showDiff', 'compareWithRevision', 'compareWithBranch', 'showHistory', 'fetch', 'pull', 'push']) {
        register(`gitcm.root.${name}`, async arg => {
            const rootUri = await pickRepositoryRoot(arg);
            if (rootUri) await vscode.commands.executeCommand(`gitcm.${name}`, rootUri);
        });
    }

    // ------------------------------------------------------------------ view commands

    register('gitcm.comparison.refresh', () => comparison.refresh());
    register('gitcm.comparison.swap', () => comparison.swap());
    register('gitcm.comparison.clear', () => comparison.clear());
    register('gitcm.history.refresh', () => history.refresh());
    register('gitcm.history.clear', () => history.clear());

    const repoOf = node => (node.commit ? history.state : comparison.state).repo;

    register('gitcm.change.openDiff', (node, preview) => {
        const p = preview === true;
        return node.commit ? history.openChange(node, p) : comparison.openChange(node.change, p);
    });
    register('gitcm.change.openFile', async node => {
        const abs = repoOf(node).toAbsolute(node.change.path);
        if (!fs.existsSync(abs)) throw new GitError(`${node.change.path} does not exist locally.`);
        await vscode.window.showTextDocument(vscode.Uri.file(abs), { preview: false });
    });
    register('gitcm.change.reveal', async node => {
        await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(repoOf(node).toAbsolute(node.change.path)));
    });
    register('gitcm.change.copyPath', async node => {
        await vscode.env.clipboard.writeText(repoOf(node).toAbsolute(node.change.path));
    });
    register('gitcm.commit.compareWithLocal', async node => {
        const s = history.state;
        const t = {
            repo: s.repo,
            first: { rel: s.rel, isDir: !s.isFile },
            describe: () => s.label,
        };
        await compareWithRev(t, node.commit.hash, node.commit.shortHash);
    });
    register('gitcm.commit.copyHash', async node => {
        await vscode.env.clipboard.writeText(node.commit.hash);
    });

    // exposed for the integration test (test/integration)
    return { comparison, history };
}

function deactivate() { }

module.exports = { activate, deactivate };
