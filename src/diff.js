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

class RevisionContentProvider {
    /** @param {vscode.Uri} uri */
    async provideTextDocumentContent(uri) {
        const q = JSON.parse(uri.query);
        const buf = await new Repository(q.root).fileContent(q.rev, q.path);
        if (!buf) return '';
        if (buf.subarray(0, 8000).includes(0)) return `Binary file (${buf.length} bytes) at ${q.label || q.rev}`;
        let text = buf.toString('utf8');
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        return text;
    }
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
    REV_SCHEME, NODE_SCHEME, RevisionContentProvider, ChangeDecorationProvider,
    openDiff, workingTree, revision, nodeUri,
};
