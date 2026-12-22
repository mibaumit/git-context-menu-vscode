'use strict';
// Runs inside a real VS Code extension host:
//   Code.exe --extensionDevelopmentPath=<repo> --extensionTestsPath=<repo>/test/integration --user-data-dir=<tmp> --disable-extensions
const vscode = require('vscode');
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
const w = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function run() {
    const results = [];
    const step = async (name, fn) => {
        try { await fn(); results.push('PASS ' + name); }
        catch (e) { results.push('FAIL ' + name + ': ' + (e && e.message)); }
    };

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcm-int-'));
    sh(root, 'init', '-q', '-b', 'main'); sh(root, 'config', 'user.email', 't@t'); sh(root, 'config', 'user.name', 'Tester');
    w(root, 'docs/dev/a.md', 'line1\nline2\n');
    w(root, 'docs/dev/old.md', Array.from({ length: 40 }, (_, i) => 'content ' + i).join('\n') + '\n');
    sh(root, 'add', '-A'); sh(root, 'commit', '-q', '-m', 'first');
    sh(root, 'checkout', '-q', '-b', 'feature');
    fs.mkdirSync(path.join(root, 'docs/moved'), { recursive: true });
    sh(root, 'mv', 'docs/dev/old.md', 'docs/moved/old.md');
    w(root, 'docs/dev/a.md', 'line1\nchanged\n');
    sh(root, 'commit', '-q', '-am', 'second');

    const ext = vscode.extensions.all.find(e => e.packageJSON.name === 'git-compare-context-menu');
    let api;
    await step('extension activates', async () => {
        assert.ok(ext, 'extension not found');
        api = await ext.activate();
        assert.ok(api && api.comparison && api.history);
    });

    await step('Git submenu contributed to explorer and editor menus', async () => {
        const menus = ext.packageJSON.contributes.menus;
        assert.ok(menus['explorer/context'].some(m => m.submenu === 'gitcm.submenu'));
        assert.ok(menus['editor/context'].some(m => m.submenu === 'gitcm.submenu'));
        assert.strictEqual(menus['gitcm.submenu'].length, 10);
        const cmds = await vscode.commands.getCommands(true);
        for (const id of ['gitcm.add', 'gitcm.compareWithBranch', 'gitcm.showHistory', 'gitcm.rollback', 'gitcm.push'])
            assert.ok(cmds.includes(id), id + ' not registered');
    });

    await step('folder compare fills the Comparison tree', async () => {
        // same code path as Compare with Branch or Tag, without the quick pick
        const { Repository } = require(path.join(ext.extensionPath, 'src', 'git.js'));
        const repo = Repository.forPath(root);
        await api.comparison.show({
            repo, left: { rev: 'main', label: 'main' }, right: { rev: null, label: 'Local' }, scope: 'docs',
            load: () => repo.changesAgainstWorkingTree('main', 'docs'),
        });
        const roots = api.comparison.getChildren();
        assert.strictEqual(roots.length, 1);
        assert.strictEqual(roots[0].name, 'docs');
        assert.strictEqual(roots[0].count, 2);
        const moved = roots[0].children.find(n => n.type === 'dir' && n.name === 'moved').children[0];
        const item = api.comparison.getTreeItem(moved);
        assert.ok(String(item.description).startsWith('moved from ..'), 'description: ' + item.description);
        assert.strictEqual(api.comparison.view.title, 'Difference Between main and Local');
    });

    await step('clicking a changed file opens a diff with the branch version on the left', async () => {
        const dev = api.comparison.getChildren()[0].children.find(n => n.type === 'dir' && n.name === 'dev');
        await vscode.commands.executeCommand('gitcm.change.openDiff', dev.children[0], true);
        await sleep(500);
        const input = vscode.window.tabGroups.activeTabGroup.activeTab.input;
        assert.ok(input instanceof vscode.TabInputTextDiff, 'not a diff tab');
        assert.strictEqual(input.original.scheme, 'gitcm-rev');
        const left = await vscode.workspace.openTextDocument(input.original);
        assert.strictEqual(left.getText(), 'line1\nline2\n');
        assert.strictEqual(input.modified.fsPath.toLowerCase(), path.join(root, 'docs', 'dev', 'a.md').toLowerCase());
    });

    await step('Show Diff on a file (HEAD vs Local)', async () => {
        w(root, 'docs/dev/a.md', 'line1\nlocal edit\n');
        await vscode.commands.executeCommand('gitcm.showDiff', vscode.Uri.file(path.join(root, 'docs', 'dev', 'a.md')));
        await sleep(500);
        const input = vscode.window.tabGroups.activeTabGroup.activeTab.input;
        assert.ok(input instanceof vscode.TabInputTextDiff);
        const left = await vscode.workspace.openTextDocument(input.original);
        assert.strictEqual(left.getText(), 'line1\nchanged\n');
        assert.ok(vscode.window.tabGroups.activeTabGroup.activeTab.label.includes('HEAD'), vscode.window.tabGroups.activeTabGroup.activeTab.label);
    });

    await step('Show Diff on a folder uses the tree', async () => {
        await vscode.commands.executeCommand('gitcm.showDiff', vscode.Uri.file(path.join(root, 'docs')));
        const files = [];
        const walk = n => n.type === 'file' ? files.push(n.change.path) : (n.children || []).forEach(walk);
        api.comparison.getChildren().forEach(walk);
        assert.deepStrictEqual(files, ['docs/dev/a.md']);
    });

    await step('Show History lists commits; expanding shows files', async () => {
        await vscode.commands.executeCommand('gitcm.showHistory', vscode.Uri.file(path.join(root, 'docs')));
        const commits = await api.history.getChildren();
        assert.strictEqual(commits.length, 2);
        const files = await api.history.getChildren(commits[0]);
        assert.strictEqual(files.length, 2);
        await vscode.commands.executeCommand('gitcm.change.openDiff', files[0], true);
    });

    await step('Compare with Local from a history commit', async () => {
        const commits = await api.history.getChildren();
        await vscode.commands.executeCommand('gitcm.commit.compareWithLocal', commits[1]);
        assert.ok(api.comparison.view.title.startsWith('Difference Between'), api.comparison.view.title);
        assert.ok(api.comparison.getChildren().length > 0);
    });

    await step('repository root folder: compare and history', async () => {
        await vscode.commands.executeCommand('gitcm.showDiff', vscode.Uri.file(root));
        assert.strictEqual(api.comparison.view.description, path.basename(root));
        const files = [];
        const walk = n => n.type === 'file' ? files.push(n.change.path) : (n.children || []).forEach(walk);
        api.comparison.getChildren().forEach(walk);
        assert.deepStrictEqual(files, ['docs/dev/a.md']);
        const repo = api.comparison.state.repo;
        const vsMain = await repo.changesAgainstWorkingTree('main', '');
        assert.strictEqual(vsMain.length, 2, 'root vs main: ' + vsMain.map(c => c.path).join(','));
        await vscode.commands.executeCommand('gitcm.showHistory', vscode.Uri.file(root));
        assert.strictEqual((await api.history.getChildren()).length, 2);
    });

    await step('Project Root submenu in Explorer "..." and Source Control menus', async () => {
        const menus = ext.packageJSON.contributes.menus;
        assert.ok(menus['view/title'].some(m => m.submenu === 'gitcm.rootSubmenu' && m.when.includes('workbench.explorer.fileView')));
        assert.ok(menus['scm/title'].some(m => m.submenu === 'gitcm.rootSubmenu'));
        assert.strictEqual(menus['gitcm.rootSubmenu'].length, 7);
        // Source Control view passes its SourceControl (with rootUri) as argument
        api.comparison.clear();
        await vscode.commands.executeCommand('gitcm.root.showDiff', { rootUri: vscode.Uri.file(root) });
        assert.strictEqual(api.comparison.view.description, path.basename(root));
        await vscode.commands.executeCommand('gitcm.root.showHistory', { rootUri: vscode.Uri.file(root) });
        assert.strictEqual(api.history.view.description, path.basename(root));
    });

    await step('Add and .git/info/exclude', async () => {
        w(root, 'docs/new.md', 'n\n');
        w(root, 'docs/local.md', 'l\n');
        await vscode.commands.executeCommand('gitcm.add', vscode.Uri.file(path.join(root, 'docs', 'new.md')));
        assert.ok(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: root }).toString().includes('docs/new.md'));
        await vscode.commands.executeCommand('gitcm.exclude', vscode.Uri.file(path.join(root, 'docs', 'local.md')));
        assert.ok(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8').includes('/docs/local.md'));
    });

    fs.writeFileSync(path.join(__dirname, '..', '..', 'integration-result.txt'), results.join('\n') + '\n');
    if (results.some(r => r.startsWith('FAIL'))) throw new Error(results.join('\n'));
}

module.exports = { run };
