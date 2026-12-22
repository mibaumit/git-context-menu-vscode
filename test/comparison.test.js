'use strict';
// Tests the tree building and "moved from" texts of the Comparison view with a stubbed vscode module.
const Module = require('module');
const load = Module._load;
Module._load = function (req, ...rest) { return req === 'vscode' ? {} : load.call(this, req, ...rest); };
const { buildTree, describe } = require('../src/comparison');

let fails = 0;
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) fails++; };
const S = process.platform === 'win32' ? '\\' : '/';

const tree = buildTree([
    { kind: 'Renamed', path: 'docs/bruno/api-collection/admin-api/Premium/folder.bru', oldPath: 'ddev-bruno-api-collection/admin-api/Premium/folder.bru' },
    { kind: 'Modified', path: 'docs/bruno/api-collection/bruno.json', oldPath: 'docs/bruno/api-collection/bruno.json' },
    { kind: 'Added', path: 'docs/README.md', oldPath: 'docs/README.md' },
    { kind: 'Modified', path: 'top.txt', oldPath: 'top.txt' },
]);
check(tree.length === 2 && tree[0].type === 'dir' && tree[0].name === 'docs' && tree[0].count === 3 && tree[1].type === 'file', 'root: docs folder (3 files) + top.txt');
const bruno = tree[0].children[0];
check(bruno.name === `bruno${S}api-collection` && bruno.count === 2, 'single-folder chain collapsed: ' + bruno.name);
check(bruno.children[0].name === `admin-api${S}Premium`, 'nested chain collapsed: ' + bruno.children[0].name);
check(tree[0].children[1].type === 'file' && tree[0].children[1].change.path === 'docs/README.md', 'files after folders');

const d = describe({ kind: 'Renamed', path: 'docs/bruno/api-collection/admin-api/Premium/folder.bru', oldPath: 'ddev-bruno-api-collection/admin-api/Premium/folder.bru' });
check(d === `moved from ..${S}..${S}..${S}..${S}..${S}ddev-bruno-api-collection${S}admin-api${S}Premium${S}`, 'moved from: ' + d);
check(describe({ kind: 'Renamed', path: 'a/new.md', oldPath: 'a/old.md' }) === 'renamed from old.md', 'renamed from');
check(describe({ kind: 'Renamed', path: 'a/new.md', oldPath: 'b/old.md' }) === `moved from ..${S}b${S}old.md`, 'moved + renamed');
check(describe({ kind: 'Modified', path: 'a.md', oldPath: 'a.md' }) === '', 'modified has no description');
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
