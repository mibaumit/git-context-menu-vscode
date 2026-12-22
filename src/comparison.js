'use strict';
// "Comparison" view: tree of the files that differ between two sides.

const vscode = require('vscode');
const { openDiff, nodeUri } = require('./diff');

const SEP = process.platform === 'win32' ? '\\' : '/';

/**
 * @typedef {import('./git').ChangeEntry} ChangeEntry
 * @typedef {{type: 'dir', name: string, path: string, count: number, children: Node[]}
 *         | {type: 'file', change: ChangeEntry}
 *         | {type: 'info', text: string}} Node
 */

/** Builds the folder tree, collapsing chains of single folders ("bruno\api-collection"). @returns {Node[]} */
function buildTree(changes) {
    const root = { dirs: new Map(), files: [] };
    for (const c of changes) {
        const parts = c.path.split('/');
        let node = root;
        for (const part of parts.slice(0, -1)) {
            if (!node.dirs.has(part)) node.dirs.set(part, { name: part, dirs: new Map(), files: [] });
            node = node.dirs.get(part);
        }
        node.files.push(c);
    }
    const count = n => n.files.length + [...n.dirs.values()].reduce((s, d) => s + count(d), 0);
    const cmp = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });

    const convert = (n, parentPath) => {
        const dirs = [...n.dirs.values()].sort((a, b) => cmp(a.name, b.name)).map(d => {
            let name = d.name;
            let cur = d;
            while (cur.files.length === 0 && cur.dirs.size === 1) {
                cur = [...cur.dirs.values()][0];
                name += SEP + cur.name;
            }
            const p = (parentPath ? parentPath + '/' : '') + name.split(SEP).join('/');
            return { type: 'dir', name, path: p, count: count(cur), children: convert(cur, p) };
        });
        const files = n.files
            .sort((a, b) => cmp(a.path.split('/').pop(), b.path.split('/').pop()))
            .map(change => ({ type: 'file', change }));
        return [...dirs, ...files];
    };
    return convert(root, '');
}

/** "moved from ..\..\old\" / "renamed from old.md". */
function describe(c) {
    if (c.kind === 'Untracked') return 'unversioned';
    if (c.kind === 'Deleted') return 'deleted';
    if (!c.oldPath || c.oldPath === c.path) return '';
    const dir = p => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    const name = p => p.split('/').pop();
    const verb = c.kind === 'Copied' ? 'copied' : 'moved';
    if (dir(c.path) === dir(c.oldPath)) return `renamed from ${name(c.oldPath)}`;
    const from = dir(c.path) ? dir(c.path).split('/') : [];
    const to = dir(c.oldPath) ? dir(c.oldPath).split('/') : [];
    let i = 0;
    while (i < from.length && i < to.length && from[i] === to[i]) i++;
    const rel = [...Array(from.length - i).fill('..'), ...to.slice(i)].join(SEP);
    const relDir = rel ? rel + SEP : '.' + SEP;
    return name(c.oldPath) === name(c.path) ? `${verb} from ${relDir}` : `${verb} from ${relDir}${name(c.oldPath)}`;
}

function summary(changes) {
    if (!changes.length) return 'No differences';
    const counts = {};
    for (const c of changes) counts[c.kind] = (counts[c.kind] || 0) + 1;
    const parts = Object.entries(counts).map(([k, n]) => `${n} ${k.toLowerCase()}`);
    return `${changes.length} file${changes.length === 1 ? '' : 's'}: ${parts.join(', ')}`;
}

class ComparisonProvider {
    constructor() {
        this._onDidChange = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._onDidChange.event;
        /** @type {Node[]} */
        this.roots = [];
        this.state = null;
        this.swapped = false;
        /** @type {vscode.TreeView} */
        this.view = null;
    }

    attach(view) { this.view = view; }

    /**
     * @param {{repo: import('./git').Repository, left: any, right: any, scope: string, load: () => Promise<ChangeEntry[]>}} state
     */
    async show(state) {
        this.state = state;
        this.swapped = false;
        await vscode.commands.executeCommand('setContext', 'gitcm.hasComparison', true);
        this.updateTitle();
        await vscode.commands.executeCommand('gitcm.comparison.focus');
        await this.refresh();
    }

    updateTitle() {
        if (!this.view || !this.state) return;
        const { left, right, scope } = this.state;
        this.view.title = `Difference Between ${left.label} and ${right.label}`;
        this.view.description = scope;
    }

    async refresh() {
        if (!this.state) return;
        this.roots = [{ type: 'info', text: 'Loading...' }];
        this._onDidChange.fire();
        try {
            const changes = await vscode.window.withProgress(
                { location: { viewId: 'gitcm.comparison' } },
                () => this.state.load());
            this.roots = changes.length ? buildTree(changes) : [{ type: 'info', text: 'No differences' }];
            if (this.view) this.view.message = changes.length ? summary(changes) : (this.state.emptyHint || summary(changes));
        } catch (e) {
            this.roots = [{ type: 'info', text: e.message }];
            if (this.view) this.view.message = 'Error';
        }
        this._onDidChange.fire();
    }

    clear() {
        this.state = null;
        this.roots = [];
        if (this.view) {
            this.view.title = 'Comparison';
            this.view.description = undefined;
            this.view.message = undefined;
        }
        vscode.commands.executeCommand('setContext', 'gitcm.hasComparison', false);
        this._onDidChange.fire();
    }

    swap() {
        this.swapped = !this.swapped;
        const { left, right } = this.state;
        const [l, r] = this.swapped ? [right, left] : [left, right];
        vscode.window.setStatusBarMessage(`Diffs now open as ${l.label} ↔ ${r.label}`, 4000);
    }

    /** @param {ChangeEntry} change */
    async openChange(change, preview = true) {
        const { repo, left, right } = this.state;
        if (this.swapped) await openDiff(repo, right, change.path, left, change.oldPath, preview);
        else await openDiff(repo, left, change.oldPath, right, change.path, preview);
    }

    getChildren(node) {
        if (!node) return this.roots;
        return node.type === 'dir' ? node.children : [];
    }

    /** @param {Node} node */
    getTreeItem(node) {
        if (node.type === 'info') {
            const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
            item.iconPath = new vscode.ThemeIcon('info');
            return item;
        }
        if (node.type === 'dir') {
            const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Expanded);
            item.resourceUri = nodeUri(node.path);
            item.iconPath = vscode.ThemeIcon.Folder;
            item.description = `${node.count} file${node.count === 1 ? '' : 's'}`;
            item.id = 'dir:' + node.path;
            return item;
        }
        const c = node.change;
        const item = new vscode.TreeItem(c.path.split('/').pop(), vscode.TreeItemCollapsibleState.None);
        item.resourceUri = nodeUri(c.path, c.kind);
        item.iconPath = vscode.ThemeIcon.File;
        item.description = describe(c);
        item.tooltip = `${c.kind}: ${c.path}` + (c.oldPath !== c.path ? `\nfrom ${c.oldPath}` : '');
        item.contextValue = 'gitcm.change';
        item.id = 'file:' + c.path;
        item.command = { command: 'gitcm.change.openDiff', title: 'Show Diff', arguments: [node, true] };
        return item;
    }
}

module.exports = { ComparisonProvider, buildTree, describe };
