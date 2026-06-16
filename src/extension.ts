// Entry point: wires the tree view, FileSystemProvider, commands, and the
// .transmutable/draft.json watcher together.

import * as vscode from 'vscode';
import { DraftStore } from './draftStore';
import { StackTreeProvider } from './treeProvider';
import { TmFileSystemProvider } from './fsProvider';
import { TmRenameProvider } from './renameProvider';
import { TmDecorationProvider } from './decorationProvider';
import { registerCommands } from './commands';
import { WriteContext } from './writeContext';

export async function activate(ctx: vscode.ExtensionContext): Promise<void> {
    const ws = vscode.workspace.workspaceFolders?.[0];
    if (!ws) {
        vscode.window.showInformationMessage('Open a folder to use Transmutable.');
        return;
    }

    const repoRoot = ws.uri.fsPath;
    const store = new DraftStore(repoRoot);
    const tree = new StackTreeProvider(store);

    const treeView = vscode.window.createTreeView('transmutable.stack', {
        treeDataProvider: tree,
        showCollapseAll: false,   // we provide our own collapse/expand toggle
        dragAndDropController: tree,
    });
    ctx.subscriptions.push(treeView);

    const updateExpandContext = () => {
        vscode.commands.executeCommand('setContext', 'transmutable.allCollapsed', tree.allCollapsed());
    };

    treeView.onDidExpandElement(e => {
        if (e.element.kind === 'commit') {
            tree.setUserExpanded(e.element.commit.id, true);
            updateExpandContext();
        }
    });
    treeView.onDidCollapseElement(e => {
        if (e.element.kind === 'commit') {
            tree.setUserExpanded(e.element.commit.id, false);
            updateExpandContext();
        }
    });

    ctx.subscriptions.push(
        vscode.commands.registerCommand('transmutable.collapseAll', async () => {
            // Focus the view, then ask the workbench to collapse the focused list.
            // This is the only public way to trigger a real collapse on a TreeView
            // when showCollapseAll is off — VS Code caches per-item state, so just
            // changing collapsibleState in getTreeItem doesn't update what's shown.
            await vscode.commands.executeCommand('transmutable.stack.focus');
            await vscode.commands.executeCommand('list.collapseAll');
            tree.collapseAllCommits();
            updateExpandContext();
        }),
        vscode.commands.registerCommand('transmutable.expandAll', async () => {
            const draft = tree.getDraft();
            if (!draft) return;
            for (let i = 0; i < draft.commits.length; i++) {
                const c = draft.commits[i];
                if (c.changes.length === 0) continue;
                try {
                    await treeView.reveal(
                        { kind: 'commit', index: i, commit: c },
                        { expand: 1, focus: false, select: false },
                    );
                } catch {
                    /* node not yet visible — skip */
                }
            }
            tree.expandAllCommits();
            updateExpandContext();
        }),
    );

    const updateBadge = () => {
        const draft = tree.getDraft();
        const n = draft?.commits.length ?? 0;
        treeView.badge = n > 0
            ? { value: n, tooltip: `${n} draft commit${n === 1 ? '' : 's'}` }
            : undefined;
    };

    await tree.refresh();
    updateBadge();
    updateExpandContext();

    const writeContext = new WriteContext();
    let fsProvider!: TmFileSystemProvider;
    const decoProvider = new TmDecorationProvider(tree);
    const refreshAll = async () => {
        await tree.refresh();
        fsProvider?.syncEvents();
        decoProvider.refresh();
        updateBadge();
        updateExpandContext();
    };
    fsProvider = new TmFileSystemProvider(store, () => tree.getDraft(), refreshAll, writeContext);
    tree.setOnMutate(refreshAll);
    ctx.subscriptions.push(vscode.window.registerFileDecorationProvider(decoProvider));
    ctx.subscriptions.push(
        vscode.workspace.registerFileSystemProvider('transmutable', fsProvider, {
            isCaseSensitive: true,
        }),
        vscode.workspace.registerFileSystemProvider('transmutable-before', fsProvider, {
            isCaseSensitive: true,
            isReadonly: true,
        }),
    );

    ctx.subscriptions.push(
        vscode.languages.registerRenameProvider(
            { scheme: 'transmutable' },
            new TmRenameProvider(store, () => tree.getDraft(), writeContext),
        ),
    );

    // Prime the FileSystemProvider's snapshot so the very first mutation
    // produces correct Created/Deleted events instead of bulk-Created.
    fsProvider.syncEvents();

    registerCommands(ctx, store, tree, refreshAll);

    // Watch the draft file so external CLI edits show up immediately.
    const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(ws, '.transmutable/draft.json'),
    );
    ctx.subscriptions.push(
        watcher,
        watcher.onDidChange(refreshAll),
        watcher.onDidCreate(refreshAll),
        watcher.onDidDelete(refreshAll),
    );

    // Show a one-time hint if the draft is missing.
    if (!(await store.exists())) {
        vscode.commands.executeCommand('setContext', 'transmutable.hasDraft', false);
    } else {
        vscode.commands.executeCommand('setContext', 'transmutable.hasDraft', true);
    }
}

export function deactivate(): void { /* nothing to clean up */ }
