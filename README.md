# Transmutable — A commit drafting tool

## ABANDONMENT NOTICE

⚠️ THIS PROJECT IS ABANDONED
⚠️ THIS PROJECT CONTAINS UNREVIEWED AGENT CODE

This project has been abandoned due to the complexity of managing a branch timeline. This was built as a tool to optimize reviewing and modifying commits while still being able to see the final product, but ended up slowing the process down compared to working commit-to-commit towards the goal.

## Overview

Transmutable is a mutable commit-stack tool, enabling an entire git branch to be fluidly modified to achieve succinct commits while also being able to view the end product.

## Features

- **Activity-bar view** with the full commit stack — every commit, every
  change in every commit, expanded and clickable.
- **Live editing.** Click a file in any commit and it opens as a normal
  editor tab, backed by a custom `transmutable:` URI. Full Monaco —
  syntax highlighting, IntelliSense, formatters, multi-cursor — and
  saving writes back into the draft commit's blob.
- **Native diff viewer.** Right-click a change → _Open diff_ and you get
  VS Code's side-by-side diff between the file's state before and after
  that commit.
- **Tree menus** for split / squash / drop / reword / move up-down,
  plus the same operations from the Command Palette under
  `Transmutable: …`.
- **Auto-refresh.** A workspace watcher on `.transmutable/draft.json`
  picks up CLI edits instantly, so you can mix CLI and UI in one
  session.

## Setup

Requires Node 18+ and `git`. No Python or external CLI dependency — all
draft logic lives in this extension.

### Build the extension

From this directory:

```bash
npm install
npm run compile        # produces out/extension.js
```

### Try it from source (no install)

1. Open this folder in VS Code.
2. Press <kbd>F5</kbd> — VS Code launches an Extension Development Host.
3. In that new window, open a folder that has a `.transmutable/draft.json`
   (run `tm init` first if needed).
4. Click the Transmutable icon in the activity bar.

### Use as a CLI from anywhere

```bash
npm link
# now `tm` is on PATH
tm --help
```

### Package as a `.vsix`

```bash
npm install -g @vscode/vsce
npm run package
# produces transmutable-0.1.0.vsix
code --install-extension transmutable-0.1.0.vsix
```

## How live editing works

The extension registers two URI schemes:

- `transmutable:/<commit-id>/<path>` — read+write. Reads walk the draft
  stack to find the most recent change to `path` up to and including the
  named commit, falling back to `git show base:path` if no draft commit
  touched it. Writes hash new content into the blob store and update the
  named commit's change list.
- `transmutable-before:/<commit-id>/<path>` — same logic, but using the
  state _just before_ the commit. Read-only. Used as the left side of
  the diff viewer.

## Architecture

```
extension.ts       activate(): wire everything together
draftStore.ts      .transmutable/ I/O, every stack mutation, and apply
fsProvider.ts      transmutable://  ↔  draft commit content
treeProvider.ts    activity-bar TreeView
renameProvider.ts  F2 cross-stack rename
writeContext.ts    tracks F2-driven writes so auto-propagation skips them
commands.ts        all commands (Command Palette + tree menus)
```

## Limitations

- Single-workspace-folder only (uses the first folder).
- Binary files are readable but rendering depends on VS Code's editor.
- No drag-to-reorder yet (use ↑ / ↓ in the tree menu).
- "Apply" with `--discard` and `--branch` already-exists is surfaced as
  an error message; pick a different branch to recover.
