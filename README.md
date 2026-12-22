# Git Compare Context Menu for VS Code

A **Git** submenu for the right-click menu of files and folders in the Explorer, the editor and
editor tabs.

| Menu entry | What it does |
|---|---|
| **Add** | `git add` the selected files/folders |
| **.git/info/exclude** | Adds the selection to `.git/info/exclude` (a local ignore list that isn't committed) |
| **Show Diff** | File: HEAD vs Local. Folder: tree of changed files |
| **Compare with Revision...** | Pick a commit that touched the file or folder and compare it with Local |
| **Compare with Branch or Tag...** | Pick a local/remote branch or tag (or type any revision, e.g. `HEAD~3`) and compare with Local |
| **Show History** | Commits for the file or folder in the *History* view; expand a commit to see and diff its files |
| **Rollback...** | Restores the HEAD version (staged and unstaged), after a confirmation |
| **Fetch / Pull / Push** | With progress; output in *Output > Git Compare Context Menu*. Push sets the upstream if missing |

## Project root

In a single-folder workspace the root folder has no node to right-click, so the root has its own submenu,
**Git: Project Root**. Open it from the Explorer's `...` menu, from the Source Control view's `...` menu, or with
*Git Compare Context Menu (Project Root)* commands in the Command Palette. It offers Show Diff, Compare with Revision,
Compare with Branch or Tag, Show History, Fetch, Pull and Push for the whole repository. If several
repositories are open, it asks which one.

## Comparing folders

Comparing a folder fills the **Comparison** view in the *Git Compare* activity bar with
"Difference Between main and Local":

* folders with file counts; single-folder chains collapsed (`bruno\api-collection`)
* file names colored like VS Code's git colors (modified, added, deleted, untracked)
* renames shown as `moved from ..\..\old\folder\`
* click a file for a preview diff; right-click for *Show Diff*, *Open File*, *Reveal*, *Copy Path*
* view toolbar: swap sides, refresh, collapse all, close

In each diff, the left side is read-only at the chosen revision. The right side is your real file, so you can
edit it inside the diff.

## Install

```powershell
code --install-extension git-compare-context-menu-1.2.0.vsix
```

You can also use **Extensions** view > `...` > **Install from VSIX...**.

## Build / test (no Node or npm needed)

```powershell
./build.ps1
```

The tests run with VS Code's own Node:

```powershell
$env:ELECTRON_RUN_AS_NODE=1; & "$env:LOCALAPPDATA\Programs\Microsoft VS Code\Code.exe" test/git.test.js; & "$env:LOCALAPPDATA\Programs\Microsoft VS Code\Code.exe" test/comparison.test.js; Remove-Item Env:ELECTRON_RUN_AS_NODE
```
