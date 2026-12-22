'use strict';
// Read-only documents for file versions at a git revision, the diff editor, and colours for tree items.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { Repository, EMPTY_TREE } = require('./git');

const REV_SCHEME = 'gitcm-rev';
const NODE_SCHEME = 'gitcm-node';

/**
 * One side of a comparison: a revision, or the working tree when rev is null.
 * @typedef {{rev: string|null, label: string}} Side
 */
const workingTree = () => ({ rev: null, label: 'Local' });
const revision = (rev, label) => ({ rev, label: label || rev });

/** URI of a read-only document holding `rel` at `rev`. Keeps the file name so the language is detected. */
function revUri(root, rev, rel, label) {
    return vscode.Uri.file(path.join(root, ...rel.split('/'))).with({
        scheme: REV_SCHEME,
        query: JSON.stringify({ root, rev, path: rel, label }),
    });
}

/**
 * Read-only file system serving the raw bytes of a file at a revision. Unlike a text content provider this works
 * for every editor: text diff, image preview, hex editor, ... (VS Code picks the editor by file name).
 */
class RevisionFileSystem {
    constructor() {
        this._onDidChangeFile = new vscode.EventEmitter();
        this.onDidChangeFile = this._onDidChangeFile.event;
        /** @type {Map<string, Promise<Uint8Array>>} small cache: stat() and readFile() come in pairs */
        this._cache = new Map();
    }

    /** @param {vscode.Uri} uri */
    _content(uri) {
        const key = uri.toString();
        let p = this._cache.get(key);
        if (!p) {
            const q = JSON.parse(uri.query);
            p = new Repository(q.root).fileContent(q.rev, q.path).then(buf => buf ? new Uint8Array(buf) : new Uint8Array(0));
            p.catch(() => this._cache.delete(key));
            this._cache.set(key, p);
            if (this._cache.size > 50) this._cache.delete(this._cache.keys().next().value);
        }
        return p;
    }

    async stat(uri) {
        const data = await this._content(uri);
        return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: data.byteLength, permissions: vscode.FilePermission.Readonly };
    }

    readFile(uri) { return this._content(uri); }

    watch() { return new vscode.Disposable(() => { }); }
    readDirectory() { return []; }
    createDirectory(uri) { throw vscode.FileSystemError.NoPermissions(uri); }
    writeFile(uri) { throw vscode.FileSystemError.NoPermissions(uri); }
    delete(uri) { throw vscode.FileSystemError.NoPermissions(uri); }
    rename(uri) { throw vscode.FileSystemError.NoPermissions(uri); }
}

/**
 * Opens the diff editor for one file.
 * @param {Repository} repo
 * @param {Side} left @param {string} leftRel
 * @param {Side} right @param {string} rightRel
 */
async function openDiff(repo, left, leftRel, right, rightRel, preview = true) {
    const uriFor = (side, rel) => {
        if (side.rev === null) {
            const abs = repo.toAbsolute(rel);
            return fs.existsSync(abs) ? vscode.Uri.file(abs) : revUri(repo.root, EMPTY_TREE, rel, 'deleted');
        }
        return revUri(repo.root, side.rev, rel, side.label);
    };
    const name = rightRel.split('/').pop();
    const title = `${name} (${left.label} ↔ ${right.label})`;
    await vscode.commands.executeCommand('vscode.diff', uriFor(left, leftRel), uriFor(right, rightRel), title, { preview });
}

// --------------------------------------------------------------------------- tree colours

const KIND_STYLE = {
    Modified: { badge: 'M', color: 'gitDecoration.modifiedResourceForeground' },
    TypeChanged: { badge: 'T', color: 'gitDecoration.modifiedResourceForeground' },
    Renamed: { badge: 'R', color: 'gitDecoration.renamedResourceForeground' },
    Copied: { badge: 'C', color: 'gitDecoration.addedResourceForeground' },
    Added: { badge: 'A', color: 'gitDecoration.addedResourceForeground' },
    Deleted: { badge: 'D', color: 'gitDecoration.deletedResourceForeground' },
    Untracked: { badge: 'U', color: 'gitDecoration.untrackedResourceForeground' },
};

/** URI for a tree item: gives it the file-icon-theme icon and lets the decoration provider colour it. */
function nodeUri(relPath, kind, salt) {
    const query = kind ? `k=${kind}${salt ? '&s=' + salt : ''}` : '';
    return vscode.Uri.from({ scheme: NODE_SCHEME, path: '/' + relPath, query });
}

class ChangeDecorationProvider {
    /** @param {vscode.Uri} uri */
    provideFileDecoration(uri) {
        if (uri.scheme !== NODE_SCHEME) return undefined;
        const m = /(?:^|&)k=(\w+)/.exec(uri.query);
        const style = m && KIND_STYLE[m[1]];
        if (!style) return undefined;
        return new vscode.FileDecoration(style.badge, m[1], new vscode.ThemeColor(style.color));
    }
}

module.exports = {
    REV_SCHEME, NODE_SCHEME, RevisionFileSystem, ChangeDecorationProvider,
    openDiff, workingTree, revision, nodeUri,
};
