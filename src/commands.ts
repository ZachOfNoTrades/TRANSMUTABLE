// All command handlers wired to the Command Palette and tree-view menus.

import * as vscode from 'vscode';
import { ChangeNode, CommitNode, StackTreeProvider } from './treeProvider';
import { DraftStore } from './draftStore';

export function registerCommands(
    ctx: vscode.ExtensionContext,
    store: DraftStore,
    tree: StackTreeProvider,
    refresh: () => Promise<void>,
): void {
    const reg = (id: string, fn: (...args: any[]) => any) =>
        ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));

    const safe = async <T>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
        try { return await fn(); }
        catch (e: any) {
            vscode.window.showErrorMessage(`${label} failed: ${e?.message || String(e)}`);
            return undefined;
        }
    };

    // --------------------------------------------------------------- top-level

    reg('transmutable.refresh', refresh);

    reg('transmutable.init', async () => {
        if (await store.exists()) {
            vscode.window.showInformationMessage('Draft already initialized.');
            return;
        }
        const goal = await vscode.window.showInputBox({
            prompt: 'Goal of this draft',
            placeHolder: 'e.g. Add user authentication',
        });
        if (!goal) return;
        const branch = await vscode.window.showInputBox({
            prompt: 'Target branch on apply',
            value: 'transmutable-draft',
        });
        await safe('Init', async () => {
            await store.init(goal, branch || undefined);
            await refresh();
            vscode.window.showInformationMessage('Draft initialized.');
        });
    });

    reg('transmutable.addCommit', async () => {
        const message = await vscode.window.showInputBox({ prompt: 'Commit message' });
        if (!message) return;
        await safe('Add commit', async () => { await store.addCommit(message); await refresh(); });
    });

    reg('transmutable.apply', async () => {
        const draft = tree.getDraft();
        if (!draft || draft.commits.length === 0) {
            vscode.window.showWarningMessage('Draft has no commits to apply.');
            return;
        }
        const branch = await vscode.window.showInputBox({
            prompt: 'Branch to apply to',
            value: draft.branch,
        });
        if (!branch) return;

        let appendIfExists = false;
        let replaceIfExists = false;
        const exists = await store.hasBranch(branch);
        if (exists) {
            type Mode = 'append' | 'replace';
            const choice = await vscode.window.showQuickPick<vscode.QuickPickItem & { mode: Mode }>(
                [
                    {
                        label: '$(arrow-down) Append',
                        description: 'Stack draft commits on top of branch HEAD',
                        detail: 'Keeps the branch\'s existing commits; draft commits go on top.',
                        mode: 'append',
                    },
                    {
                        label: '$(refresh) Replace',
                        description: `Reset branch to base ${draft.base.slice(0, 12)} and apply draft commits`,
                        detail: 'DESTRUCTIVE. Branch\'s existing commits are dropped from the branch ref.',
                        mode: 'replace',
                    },
                ],
                {
                    title: `Branch "${branch}" already exists — how to apply?`,
                    placeHolder: 'Pick a mode',
                },
            );
            if (!choice) return;
            if (choice.mode === 'append') {
                appendIfExists = true;
            } else {
                const confirm = await vscode.window.showWarningMessage(
                    `Replace branch "${branch}"?`,
                    {
                        modal: true,
                        detail:
                            `The branch will be force-reset to base ${draft.base.slice(0, 12)} ` +
                            `and the draft's ${draft.commits.length} commit(s) applied on top. ` +
                            `Any commits currently on "${branch}" that aren't in the draft will be ` +
                            `dropped from the branch ref (still reachable via reflog for a while).\n\n` +
                            `This cannot be undone via the extension.`,
                    },
                    'Replace branch',
                );
                if (confirm !== 'Replace branch') return;
                replaceIfExists = true;
            }
        }

        const force = await vscode.window.showQuickPick(
            [{ label: 'No', value: false }, { label: 'Yes — apply even with dirty working tree', value: true }],
            { title: 'Force?', placeHolder: 'Apply even if working tree has uncommitted changes?' },
        );
        if (!force) return;
        await safe('Apply', async () => {
            const total = draft.commits.length;
            const msg = await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: replaceIfExists ? `Replacing ${branch}` : appendIfExists ? `Appending to ${branch}` : `Applying to ${branch}`,
                    cancellable: false,
                },
                async (report) => {
                    let lastN = 0;
                    return await store.apply({
                        branch, force: force.value, appendIfExists, replaceIfExists,
                        onProgress: (phase, current) => {
                            if (typeof current === 'number') {
                                const inc = Math.max(0, ((current - lastN) / total) * 100);
                                lastN = current;
                                report.report({ message: phase, increment: inc });
                            } else {
                                report.report({ message: phase });
                            }
                        },
                    });
                },
            );
            vscode.window.showInformationMessage(msg);
            await refresh();
        });
    });

    reg('transmutable.loadBranch', async () => {
        if (await store.exists()) {
            const ok = await vscode.window.showWarningMessage(
                'A draft already exists in this workspace.',
                {
                    modal: true,
                    detail: 'Loading a branch will REPLACE the current draft entirely. The existing draft.json and blobs are dropped.',
                },
                'Replace existing draft',
            );
            if (ok !== 'Replace existing draft') return;
        }

        const branches = await store.listLocalBranches();
        if (branches.length === 0) {
            vscode.window.showWarningMessage('No local branches found.');
            return;
        }
        const branchPick = await vscode.window.showQuickPick(branches, {
            title: 'Branch to load as a draft',
            placeHolder: 'Pick a branch to import as a mutable commit stack',
        });
        if (!branchPick) return;

        const suggested = await store.suggestBaseFor(branchPick);
        const baseRef = await vscode.window.showInputBox({
            prompt: 'Base ref — commits between BASE..BRANCH will be loaded',
            value: suggested,
            placeHolder: 'main, master, or a commit SHA',
        });
        if (!baseRef) return;

        const goal = await vscode.window.showInputBox({
            prompt: 'Goal of this draft (will be saved to .transmutable/goal.md)',
            value: `Refactor branch "${branchPick}"`,
        });
        if (goal === undefined) return;

        await safe('Load branch', async () => {
            const result = await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Loading ${branchPick} as draft`,
                    cancellable: false,
                },
                async (report) => {
                    let lastN = 0;
                    let knownTotal = 0;
                    return await store.loadBranchAsDraft(branchPick, baseRef, goal, (phase, current, total) => {
                        if (typeof current === 'number' && typeof total === 'number') {
                            if (knownTotal === 0) knownTotal = total;
                            const inc = Math.max(0, ((current - lastN) / knownTotal) * 100);
                            lastN = current;
                            report.report({ message: phase, increment: inc });
                        } else {
                            report.report({ message: phase });
                        }
                    });
                },
            );
            await refresh();
            const msg = `Loaded ${result.commits} commit(s) from "${branchPick}" into the draft` +
                (result.skippedMerges > 0 ? ` (skipped ${result.skippedMerges} merge commit(s)).` : '.');
            vscode.window.showInformationMessage(msg);
        });
    });

    reg('transmutable.editStyle', async () => {
        if (!(await store.exists())) {
            vscode.window.showWarningMessage('No draft loaded. Run "Initialize draft" first.');
            return;
        }
        await safe('Open style guide', async () => {
            const p = await store.ensureStyleFile();
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(p));
            await vscode.window.showTextDocument(doc);
        });
    });

    reg('transmutable.setGoal', async () => {
        const draft = tree.getDraft();
        if (!draft) {
            vscode.window.showWarningMessage('No draft loaded.');
            return;
        }
        const goal = await vscode.window.showInputBox({
            prompt: 'Goal for this draft',
            value: draft.goal,
            placeHolder: 'e.g. Add user authentication',
        });
        if (goal === undefined) return;
        await safe('Set goal', async () => { await store.setGoal(goal); await refresh(); });
    });

    reg('transmutable.abandon', async () => {
        const ok = await vscode.window.showWarningMessage(
            'Abandon the draft? This deletes .transmutable/ entirely.',
            { modal: true },
            'Abandon',
        );
        if (ok !== 'Abandon') return;
        await safe('Abandon', async () => { await store.abandon(); await refresh(); });
    });

    // --------------------------------------------------------------- per-commit

    reg('transmutable.commitPreview', async (node?: CommitNode) => {
        const c = await pickCommitIfNeeded(node, tree);
        if (!c) return;
        await safe('Preview', async () => {
            const r = await store.preview(c.commit.id);
            const action = await vscode.window.showInformationMessage(
                `Preview · commit ${r.index + 1}`,
                'Open terminal here',
                'Open in new window',
                'Reveal in explorer',
            );
            if (action === 'Open in new window') {
                await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(r.path), { forceNewWindow: true });
            } else if (action === 'Open terminal here') {
                const term = vscode.window.createTerminal({ name: `tm preview ${r.index + 1}`, cwd: r.path });
                term.show();
            } else if (action === 'Reveal in explorer') {
                await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(r.path));
            }
        });
    });

    reg('transmutable.previewClose', async () => {
        await safe('Close preview', async () => {
            const existed = await store.previewClose();
            vscode.window.showInformationMessage(existed ? 'Preview closed.' : 'No preview to close.');
        });
    });

    reg('transmutable.openDiff', async (node: ChangeNode) => {
        if (!node || node.kind !== 'change') return;
        const before = vscode.Uri.parse(`transmutable-before:/${node.commitId}/${node.change.path}`);
        const after  = vscode.Uri.parse(`transmutable:/${node.commitId}/${node.change.path}`);
        const draft = tree.getDraft();
        const idx = draft ? draft.commits.findIndex(c => c.id === node.commitId) : -1;
        const commit = draft && idx >= 0 ? draft.commits[idx] : null;
        const opLabel = node.change.op === 'delete' ? '🗑' : '✎';
        const title = commit
            ? `${node.change.path}  ${opLabel}  ${idx + 1}. ${commit.message}`
            : `${node.change.path}  ${opLabel}  commit ${idx + 1}`;
        await vscode.commands.executeCommand('vscode.diff', before, after, title, { preview: true });
    });

    reg('transmutable.commitReword', async (node?: CommitNode) => {
        const c = await pickCommitIfNeeded(node, tree);
        if (!c) return;
        const v = await vscode.window.showInputBox({ prompt: 'New message', value: c.commit.message });
        if (!v || v === c.commit.message) return;
        await safe('Reword', async () => { await store.reword(c.commit.id, v); await refresh(); });
    });

    reg('transmutable.commitDrop', async (node?: CommitNode) => {
        const c = await pickCommitIfNeeded(node, tree);
        if (!c) return;
        const ok = await vscode.window.showWarningMessage(
            `Drop commit ${c.index + 1}: "${c.commit.message}"?`,
            { modal: true },
            'Drop',
        );
        if (ok !== 'Drop') return;
        await safe('Drop', async () => { await store.drop(c.commit.id); await refresh(); });
    });

    reg('transmutable.commitMoveUp',   async (node?: CommitNode) => moveCommit(node, -1, tree, store, refresh, safe));
    reg('transmutable.commitMoveDown', async (node?: CommitNode) => moveCommit(node, +1, tree, store, refresh, safe));

    reg('transmutable.commitSquashUp', async (node?: CommitNode) => {
        const c = await pickCommitIfNeeded(node, tree);
        if (!c) return;
        if (c.index === 0) {
            vscode.window.showWarningMessage('No commit above to squash into.');
            return;
        }
        const ok = await vscode.window.showWarningMessage(
            `Squash "${c.commit.message}" into the commit above?`,
            { modal: true },
            'Squash',
        );
        if (ok !== 'Squash') return;
        // To merge commit at 0-based c.index into commit at c.index-1, the
        // 1-based range is `c.index..(c.index+1)`.
        await safe('Squash', async () => {
            await store.squash(c.index, c.index + 1);
            await refresh();
        });
    });

    reg('transmutable.commitSplit', async (node?: CommitNode) => {
        const c = await pickCommitIfNeeded(node, tree);
        if (!c) return;
        if (c.commit.changes.length < 2) {
            vscode.window.showWarningMessage('Need at least 2 changes to split.');
            return;
        }
        const items = c.commit.changes.slice(1).map((ch, i) => ({
            label: `${i + 2}: ${ch.path}`,
            description: ch.op,
            atIndex: i + 2,
        }));
        const pick = await vscode.window.showQuickPick(items, {
            title: 'Split commit — second commit starts at change',
            placeHolder: 'Pick the change that begins the new (second) commit',
        });
        if (!pick) return;
        const message = await vscode.window.showInputBox({ prompt: 'Message for the new (second) commit' });
        if (!message) return;
        await safe('Split', async () => {
            await store.split(c.commit.id, pick.atIndex, message);
            await refresh();
        });
    });

    reg('transmutable.addFile', async (node?: CommitNode) => {
        const c = await pickCommitIfNeeded(node, tree);
        if (!c) return;
        const draft = tree.getDraft();
        if (!draft) return;

        const alreadyTouched = new Set(c.commit.changes.map(ch => ch.path));
        const candidates = (await store.filesAtCommit(draft, c.index)).filter(p => !alreadyTouched.has(p));

        type Item = vscode.QuickPickItem & { action: 'new' | 'existing' | 'reopen'; path?: string };
        const items: Item[] = [
            { label: '$(new-file) New file…', description: 'create a brand-new file in this commit', action: 'new' },
        ];
        if (alreadyTouched.size > 0) {
            items.push({ label: '', kind: vscode.QuickPickItemKind.Separator, action: 'new' });
            for (const p of [...alreadyTouched].sort()) {
                const change = c.commit.changes.find(ch => ch.path === p);
                items.push({
                    label: `$(edit) ${p}`,
                    description: change?.op === 'delete' ? 'already in commit (delete)' : 'already in commit',
                    action: 'reopen',
                    path: p,
                });
            }
        }
        if (candidates.length > 0) {
            items.push({ label: '', kind: vscode.QuickPickItemKind.Separator, action: 'new' });
            for (const p of candidates) {
                items.push({
                    label: `$(file) ${p}`,
                    description: 'modify (will copy current content into commit)',
                    action: 'existing',
                    path: p,
                });
            }
        }

        const pick = await vscode.window.showQuickPick(items, {
            title: `Add file to commit ${c.index + 1}: "${c.commit.message}"`,
            placeHolder: 'Pick an existing file to modify, or create a new one',
            matchOnDescription: true,
        });
        if (!pick) return;

        let targetPath: string;
        let initial: Buffer;
        if (pick.action === 'new') {
            const typed = await vscode.window.showInputBox({
                prompt: 'New file path (relative to repo root)',
                placeHolder: 'src/foo.py',
                validateInput: v => (v && v.trim() ? null : 'Path is required'),
            });
            if (!typed) return;
            targetPath = typed.trim();
            const existingContent = await store.fileStateBefore(draft, c.index, targetPath);
            initial = existingContent ?? Buffer.from('');
        } else if (pick.action === 'existing') {
            targetPath = pick.path!;
            const existingContent = await store.fileStateBefore(draft, c.index, targetPath);
            initial = existingContent ?? Buffer.from('');
        } else {
            const uri = vscode.Uri.parse(`transmutable:/${c.commit.id}/${pick.path}`);
            await vscode.window.showTextDocument(uri);
            return;
        }

        await safe('Add file', async () => {
            await store.setWrite(draft, c.index, targetPath, initial);
            await refresh();
            const node: ChangeNode = {
                kind: 'change',
                commitId: c.commit.id,
                commitIndex: c.index,
                change: { op: 'write', path: targetPath, blob: undefined },
            };
            const mode = vscode.workspace
                .getConfiguration('transmutable')
                .get<string>('openAddedFileAs', 'editor');
            await vscode.commands.executeCommand(
                mode === 'diff' ? 'transmutable.openDiff' : 'transmutable.openFile',
                node,
            );
            const isNew = initial.length === 0;
            vscode.window.setStatusBarMessage(
                `Transmutable: ${isNew ? 'created' : 'copied current content of'} ${targetPath} into commit ${c.index + 1}.`,
                4000,
            );
        });
    });

    // --------------------------------------------------------------- per-change

    reg('transmutable.openFile', async (node: ChangeNode) => {
        if (!node || node.kind !== 'change') return;
        const isDelete = node.change.op === 'delete';
        // For a delete change, the after-state is empty — opening the
        // transmutable: URI as a plain editor would just show a blank tab.
        // Show the file's pre-deletion content (read-only) instead so the
        // user can see what's being removed.
        const uri = isDelete
            ? vscode.Uri.parse(`transmutable-before:/${node.commitId}/${node.change.path}`)
            : vscode.Uri.parse(`transmutable:/${node.commitId}/${node.change.path}`);
        await vscode.window.showTextDocument(uri, { preview: true });
        if (isDelete) {
            vscode.window.setStatusBarMessage(
                `Transmutable: showing pre-deletion content of ${node.change.path} (read-only)`,
                5000,
            );
        }
    });

    /**
     * Default click action for change nodes in the tree. Reads
     * `transmutable.openChangeAs` and dispatches to either openFile or openDiff.
     */
    reg('transmutable.openChange', async (node: ChangeNode) => {
        if (!node || node.kind !== 'change') return;
        const mode = vscode.workspace
            .getConfiguration('transmutable')
            .get<string>('openChangeAs', 'diff');
        await vscode.commands.executeCommand(
            mode === 'editor' ? 'transmutable.openFile' : 'transmutable.openDiff',
            node,
        );
    });

    reg('transmutable.removeChange', async (node: ChangeNode) => {
        if (!node || node.kind !== 'change') return;
        const ok = await vscode.window.showWarningMessage(
            `Remove ${node.change.op} of "${node.change.path}" from this commit?`,
            { modal: true },
            'Remove',
        );
        if (ok !== 'Remove') return;
        await safe('Remove change', async () => {
            await store.unset(node.commitId, node.change.path);
            await refresh();
        });
    });

    reg('transmutable.removeRename', async (node: any) => {
        if (!node || node.kind !== 'rename') return;
        const ok = await vscode.window.showWarningMessage(
            `Remove rename "${node.from}" → "${node.to}" from this commit?`,
            { modal: true, detail: 'Drops both the delete of the old path and the write of the new path.' },
            'Remove',
        );
        if (ok !== 'Remove') return;
        await safe('Remove rename', async () => {
            await store.unset(node.commitId, node.from);
            await store.unset(node.commitId, node.to);
            await refresh();
        });
    });

    const changeFilePath = (node: any): string | undefined => {
        if (!node) return undefined;
        if (node.kind === 'change') return node.change.path;
        if (node.kind === 'rename') return node.to;
        return undefined;
    };

    reg('transmutable.copyPath', async (node: any) => {
        const rel = changeFilePath(node);
        if (!rel) return;
        const ws = vscode.workspace.workspaceFolders?.[0];
        const abs = ws ? vscode.Uri.joinPath(ws.uri, rel).fsPath : rel;
        await vscode.env.clipboard.writeText(abs);
        vscode.window.setStatusBarMessage(`Transmutable: copied ${abs}`, 4000);
    });

    reg('transmutable.copyRelativePath', async (node: any) => {
        const rel = changeFilePath(node);
        if (!rel) return;
        await vscode.env.clipboard.writeText(rel);
        vscode.window.setStatusBarMessage(`Transmutable: copied ${rel}`, 4000);
    });

    reg('transmutable.copyCommitId', async (node?: CommitNode) => {
        const c = await pickCommitIfNeeded(node, tree);
        if (!c) return;
        await vscode.env.clipboard.writeText(c.commit.id);
        vscode.window.setStatusBarMessage(`Transmutable: copied commit id ${c.commit.id}`, 4000);
    });

    reg('transmutable.copyBlobPath', async (node: any) => {
        if (!node) return;
        let blob: string | undefined;
        let filePath: string | undefined;
        if (node.kind === 'change' && node.change.op === 'write' && node.change.blob) {
            blob = node.change.blob;
            filePath = node.change.path;
        } else if (node.kind === 'rename' && node.blob) {
            blob = node.blob;
            filePath = node.to;
        }
        if (!blob) {
            vscode.window.showWarningMessage('No blob for this change (deletes have no content).');
            return;
        }
        const rel = `.transmutable/blobs/${blob}`;
        await vscode.env.clipboard.writeText(rel);
        vscode.window.setStatusBarMessage(
            `Transmutable: copied blob path for ${filePath} → ${rel}`,
            4000,
        );
    });

    reg('transmutable.renameChange', async (node: any) => {
        if (!node) return;
        const draft = tree.getDraft();
        if (!draft) return;

        if (node.kind === 'change') {
            if (node.change.op !== 'write') {
                vscode.window.showWarningMessage('Only write changes can be renamed.');
                return;
            }
            const oldPath = node.change.path as string;
            const newPath = await vscode.window.showInputBox({
                prompt: 'New file path (within this commit)',
                value: oldPath,
                validateInput: v => (v && v.trim() ? null : 'Path is required'),
            });
            if (!newPath || newPath === oldPath) return;
            await safe('Rename file', async () => {
                const fresh = await store.load();
                const ci = fresh.commits.findIndex(c => c.id === node.commitId);
                if (ci < 0) return;
                const c = fresh.commits[ci];
                const wr = c.changes.find(ch => ch.op === 'write' && ch.path === oldPath);
                if (!wr || !wr.blob) return;
                const before = await store.fileStateBefore(fresh, ci, oldPath);
                c.changes = c.changes.filter(ch => ch.path !== oldPath && ch.path !== newPath);
                if (before !== null) {
                    c.changes.push({ op: 'delete', path: oldPath });
                }
                c.changes.push({ op: 'write', path: newPath, blob: wr.blob });
                await store.save(fresh);
                await refresh();
            });
        } else if (node.kind === 'rename') {
            const oldTo = node.to as string;
            const newTo = await vscode.window.showInputBox({
                prompt: 'New file path',
                value: oldTo,
                validateInput: v => (v && v.trim() ? null : 'Path is required'),
            });
            if (!newTo || newTo === oldTo) return;
            await safe('Rename file', async () => {
                const fresh = await store.load();
                const c = fresh.commits.find(cm => cm.id === node.commitId);
                if (!c) return;
                const wr = c.changes.find(ch => ch.op === 'write' && ch.path === oldTo);
                if (!wr) return;
                c.changes = c.changes.filter(ch => ch.path !== newTo || ch === wr);
                wr.path = newTo;
                await store.save(fresh);
                await refresh();
            });
        }
    });

    reg('transmutable.markDelete', async (node: ChangeNode) => {
        if (!node || node.kind !== 'change') return;
        await safe('Mark deleted', async () => {
            await store.markDelete(node.commitId, node.change.path);
            await refresh();
        });
    });
}

async function pickCommitIfNeeded(node: CommitNode | undefined, tree: StackTreeProvider): Promise<CommitNode | undefined> {
    if (node && node.kind === 'commit') return node;
    const draft = tree.getDraft();
    if (!draft) {
        vscode.window.showWarningMessage('No draft loaded.');
        return undefined;
    }
    if (draft.commits.length === 0) {
        vscode.window.showWarningMessage('Draft has no commits.');
        return undefined;
    }
    const items = draft.commits.map((c, i) => ({
        label: `${i + 1}. ${c.message}`,
        description: c.id,
        idx: i,
    }));
    const pick = await vscode.window.showQuickPick(items, { title: 'Select a commit' });
    if (!pick) return undefined;
    return { kind: 'commit', index: pick.idx, commit: draft.commits[pick.idx] };
}

async function moveCommit(
    node: CommitNode | undefined,
    delta: number,
    tree: StackTreeProvider,
    store: DraftStore,
    refresh: () => Promise<void>,
    safe: <T>(label: string, fn: () => Promise<T>) => Promise<T | undefined>,
): Promise<void> {
    const c = await pickCommitIfNeeded(node, tree);
    if (!c) return;
    const draft = tree.getDraft();
    if (!draft) return;
    const target = c.index + delta;
    if (target < 0 || target >= draft.commits.length) return;
    const order = draft.commits.map((_, i) => i + 1);
    [order[c.index], order[target]] = [order[target], order[c.index]];
    await safe('Reorder', async () => { await store.reorder(order); await refresh(); });
}
