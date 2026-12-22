'use strict';
// "History" view: commits touching a file or folder; expand a commit to see (and diff) its files.

const vscode = require('vscode');
const { EMPTY_TREE } = require('./git');
const { openDiff, nodeUri, revision } = require('./diff');

/** @typedef {import('./git').GitCommit} GitCommit */

function parentSide(commit) {
    return commit.parents.length ? revision(commit.parents[0], commit.parents[0].slice(0, 8)) : revision(EMPTY_TREE, 'empty');
}

class HistoryProvider {
    constructor() {
        this._onDidChange = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._onDidChange.event;
        this.state = null;
        this.commits = [];
        this.error = null;
        /** @type {vscode.TreeView} */
        this.view = null;
    }

    attach(view) { this.view = view; }

    /** @param {{repo: import('./git').Repository, rel: string, isFile: boolean, label: string}} state */
    async show(state) {
        this.state = state;
        await vscode.commands.executeCommand('setContext', 'gitcm.hasHistory', true);
        if (this.view) {
            this.view.title = 'History';
            this.view.description = state.label;
        }
        await vscode.commands.executeCommand('gitcm.history.focus');
        await this.refresh();
    }

    async refresh() {
        if (!this.state) return;
        this.commits = [];
        this.error = null;
        this._onDidChange.fire();
        try {
            this.commits = await vscode.window.withProgress({ location: { viewId: 'gitcm.history' } },
                () => this.state.repo.history(this.state.rel, this.state.isFile));
            if (this.view) this.view.message = `${this.commits.length} commit${this.commits.length === 1 ? '' : 's'}`;
        } catch (e) {
            this.error = e.message;
        }
        this._onDidChange.fire();
    }

    clear() {
        this.state = null;
        this.commits = [];
        if (this.view) { this.view.description = undefined; this.view.message = undefined; }
        vscode.commands.executeCommand('setContext', 'gitcm.hasHistory', false);
        this._onDidChange.fire();
    }

    async getChildren(node) {
        if (!this.state) return [];
        if (!node) {
            if (this.error) return [{ type: 'info', text: this.error }];
            return this.commits.map(commit => ({ type: 'commit', commit }));
        }
        if (node.type !== 'commit') return [];
        const changes = this.state.isFile && node.commit.fileChange
            ? [node.commit.fileChange]
            : await this.state.repo.commitChanges(node.commit, this.state.rel);
        return changes.map(change => ({ type: 'file', change, commit: node.commit }));
    }

    getTreeItem(node) {
        if (node.type === 'info') {
            const item = new vscode.TreeItem(node.text);
            item.iconPath = new vscode.ThemeIcon('error');
            return item;
        }
        if (node.type === 'commit') {
            const c = node.commit;
            const item = new vscode.TreeItem(c.subject || '(no message)', vscode.TreeItemCollapsibleState.Collapsed);
            item.description = `${c.shortHash}  ${c.author}  ${c.date}`;
            const md = new vscode.MarkdownString();
            md.appendMarkdown(`**${c.shortHash}** — ${c.author}, ${c.date}\n\n`);
            md.appendText(c.subject);
            if (c.refs) md.appendMarkdown(`\n\n_${c.refs}_`);
            item.tooltip = md;
            item.iconPath = new vscode.ThemeIcon('git-commit');
            item.contextValue = 'gitcm.commit';
            item.id = 'commit:' + c.hash;
            return item;
        }
        const ch = node.change;
        const item = new vscode.TreeItem(ch.path.split('/').pop(), vscode.TreeItemCollapsibleState.None);
        item.resourceUri = nodeUri(ch.path, ch.kind, node.commit.shortHash);
        item.iconPath = vscode.ThemeIcon.File;
        const dir = ch.path.includes('/') ? ch.path.slice(0, ch.path.lastIndexOf('/')) : '';
        item.description = ch.oldPath !== ch.path ? `${dir}  ← ${ch.oldPath}` : dir;
        item.tooltip = `${ch.kind}: ${ch.path}`;
        item.contextValue = 'gitcm.change';
        item.id = `file:${node.commit.hash}:${ch.path}`;
        item.command = { command: 'gitcm.change.openDiff', title: 'Show Diff', arguments: [node, true] };
        return item;
    }

    /** Diff of a file in a commit against the commit's first parent. */
    async openChange(node, preview = true) {
        const c = node.commit;
        await openDiff(this.state.repo, parentSide(c), node.change.oldPath, revision(c.hash, c.shortHash), node.change.path, preview);
    }
}

module.exports = { HistoryProvider };
