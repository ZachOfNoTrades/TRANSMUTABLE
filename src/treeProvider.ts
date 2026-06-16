// TreeView for the commit stack — the left rail in the activity bar.

import * as vscode from 'vscode';
import * as nodePath from 'path';
import { Change, Draft, DraftCommit, DraftStore } from './draftStore';

interface ChangeStats {
    kind: 'added' | 'modified' | 'deleted';
    added: number;
    deleted: number;
}

/** Truncate a "/"-separated path so the basename is always visible. */
function truncatePath(p: string, maxLen: number): string {
    if (p.length <= maxLen) return p;
    const parts = p.split('/');
    if (parts.length <= 1) {
        return '…' + p.slice(-(maxLen - 1));
    }
    const last = parts[parts.length - 1];
    if (last.length + 2 >= maxLen) {
        return '…' + last.slice(-(maxLen - 1));
    }
    const first = parts[0];
    if (first.length + last.length + 4 > maxLen) {
        return '…/' + last;
    }
    return first + '/…/' + last;
}

/** Truncate any text with a trailing ellipsis when it overflows. */
function truncate(s: string, maxLen: number): string {
    return s.length <= maxLen ? s : s.slice(0, maxLen - 1) + '…';
}

export type Node = HeaderNode | CommitNode | ChangeNode | RenameNode;

export interface HeaderNode {
    kind: 'header';
    text: string;
    detail?: string;
}

export interface CommitNode {
    kind: 'commit';
    index: number;            // 0-based
    commit: DraftCommit;
}

export interface ChangeNode {
    kind: 'change';
    commitId: string;
    commitIndex: number;
    change: Change;
}

/** A virtual node: detected delete+write pair within one commit where the
 *  written content matches the deleted file's pre-commit content. */
export interface RenameNode {
    kind: 'rename';
    commitId: string;
    commitIndex: number;
    from: string;
    to: string;
    blob: string;             // the post-commit blob (same content as pre-commit `from`)
}

const DRAG_MIME = 'application/vnd.code.tree.transmutable.stack';

export class StackTreeProvider implements vscode.TreeDataProvider<Node>, vscode.TreeDragAndDropController<Node> {
    private _onDidChange = new vscode.EventEmitter<Node | undefined | void>();
    readonly onDidChangeTreeData = this._onDidChange.event;
    readonly dropMimeTypes = [DRAG_MIME];
    readonly dragMimeTypes = [DRAG_MIME];
    private draft: Draft | null = null;
    /** "<commitId>:<path>" → stats; precomputed during refresh so getTreeItem stays sync. */
    private stats = new Map<string, ChangeStats>();
    /** "<commitId>" → totals across the commit's changes. */
    private commitTotals = new Map<string, { added: number; deleted: number; files: number }>();
    /** Commit ids the user has currently expanded. Empty by default → tree starts collapsed. */
    private userExpanded = new Set<string>();
    /** "<commitId>" → Map<deletedPath, writtenPath> for detected pure renames. */
    private renames = new Map<string, Map<string, string>>();
    private onMutate: (() => Promise<void>) | null = null;

    constructor(private store: DraftStore) {}

    setOnMutate(fn: () => Promise<void>): void { this.onMutate = fn; }

    setUserExpanded(commitId: string, expanded: boolean): void {
        if (expanded) this.userExpanded.add(commitId);
        else this.userExpanded.delete(commitId);
    }

    /** True when no commit is currently expanded. */
    allCollapsed(): boolean {
        return this.userExpanded.size === 0;
    }

    collapseAllCommits(): void {
        this.userExpanded.clear();
        this._onDidChange.fire();
    }

    expandAllCommits(): void {
        if (!this.draft) return;
        for (const c of this.draft.commits) {
            if (c.changes.length > 0) this.userExpanded.add(c.id);
        }
        this._onDidChange.fire();
    }

    async refresh(): Promise<void> {
        try {
            this.draft = (await this.store.exists()) ? await this.store.load() : null;
        } catch {
            this.draft = null;
        }
        this.stats.clear();
        this.commitTotals.clear();
        this.renames.clear();
        if (this.draft) {
            for (let i = 0; i < this.draft.commits.length; i++) {
                const c = this.draft.commits[i];
                // Detect pure renames: a delete + write pair within this commit
                // where the written content equals the deleted file's pre-commit
                // bytes. Inexact (rename + modify) cases are left as separate
                // entries because we can't be sure they're really renames.
                const pairs = await this.detectRenames(this.draft, i);
                if (pairs.size > 0) this.renames.set(c.id, pairs);
                const renamedDeletes = new Set(pairs.keys());
                const renamedWrites = new Set(pairs.values());

                let added = 0, deleted = 0;
                for (const ch of c.changes) {
                    // Skip stat accounting for files that are part of a rename
                    // pair — pure rename is 0/0 anyway, and we don't want to
                    // double-count.
                    if (ch.op === 'delete' && renamedDeletes.has(ch.path)) continue;
                    if (ch.op === 'write' && renamedWrites.has(ch.path)) continue;
                    const s = await this.store.lineStatsForChange(this.draft, i, ch);
                    if (s) {
                        this.stats.set(`${c.id}:${ch.path}`, s);
                        added += s.added;
                        deleted += s.deleted;
                    }
                }
                const visibleFiles = c.changes.length - renamedDeletes.size; // each pair counts once
                this.commitTotals.set(c.id, { added, deleted, files: visibleFiles });
            }
        }
        this._onDidChange.fire();
    }

    private async detectRenames(draft: Draft, commitIndex: number): Promise<Map<string, string>> {
        const pairs = new Map<string, string>();
        const c = draft.commits[commitIndex];
        const deletes = c.changes.filter(ch => ch.op === 'delete');
        const writes = c.changes.filter(ch => ch.op === 'write' && ch.blob);
        if (deletes.length === 0 || writes.length === 0) return pairs;

        // Cache write blobs we've already loaded.
        const writeBufs = new Map<string, Buffer>();
        const usedWrites = new Set<string>();

        for (const del of deletes) {
            const oldBuf = await this.store.fileStateBefore(draft, commitIndex, del.path);
            if (oldBuf === null) continue;
            for (const wr of writes) {
                if (usedWrites.has(wr.path)) continue;
                if (wr.path === del.path) continue;
                let newBuf = writeBufs.get(wr.path);
                if (!newBuf) {
                    newBuf = await this.store.readBlob(wr.blob!);
                    writeBufs.set(wr.path, newBuf);
                }
                if (Buffer.compare(oldBuf, newBuf) === 0) {
                    pairs.set(del.path, wr.path);
                    usedWrites.add(wr.path);
                    break;
                }
            }
        }
        return pairs;
    }

    getDraft(): Draft | null { return this.draft; }

    /** Required by TreeView.reveal — for top-level commits this returns null
     *  (they're roots), for change/rename nodes it returns their commit. */
    getParent(node: Node): Node | null {
        if (node.kind === 'header' || node.kind === 'commit') return null;
        if (!this.draft) return null;
        const idx = this.draft.commits.findIndex(c => c.id === node.commitId);
        if (idx < 0) return null;
        return { kind: 'commit', index: idx, commit: this.draft.commits[idx] };
    }

    /** What kind of change a (commit, path) pair represents — used by the
     *  FileDecorationProvider to color the entry git-extension-style. */
    getChangeKind(commitId: string, filePath: string): 'added' | 'modified' | 'deleted' | 'renamed' | undefined {
        const renames = this.renames.get(commitId);
        if (renames) {
            for (const toPath of renames.values()) {
                if (toPath === filePath) return 'renamed';
            }
        }
        const s = this.stats.get(`${commitId}:${filePath}`);
        return s?.kind;
    }

    /** File-count for a commit (after rename-pair collapse), used by the
     *  FileDecorationProvider for the right-side numeric badge. */
    getCommitFileCount(commitId: string): number {
        return this.commitTotals.get(commitId)?.files ?? 0;
    }

    getTreeItem(node: Node): vscode.TreeItem {
        if (node.kind === 'header') {
            const it = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
            if (node.detail) it.description = node.detail;
            it.contextValue = 'header';
            it.iconPath = new vscode.ThemeIcon('target');
            it.tooltip = 'Click to edit the goal';
            it.command = { command: 'transmutable.setGoal', title: 'Edit goal' };
            return it;
        }
        if (node.kind === 'commit') {
            const c = node.commit;
            const collapsible = c.changes.length === 0
                ? vscode.TreeItemCollapsibleState.None
                : this.userExpanded.has(c.id)
                    ? vscode.TreeItemCollapsibleState.Expanded
                    : vscode.TreeItemCollapsibleState.Collapsed;
            const subject = c.message.split('\n')[0];
            const it = new vscode.TreeItem(
                `${node.index + 1}. ${truncate(subject, 60)}`,
                collapsible,
            );
            it.id = `commit:${c.id}`;
            const totals = this.commitTotals.get(c.id);
            const fileCount = totals?.files ?? c.changes.length;
            // resourceUri triggers the FileDecorationProvider to render the
            // file count as a styled right-side badge (closest VS Code's
            // TreeView API gets to the SCM panel's rounded-pill widget).
            it.resourceUri = vscode.Uri.parse(`transmutable-commit:/${c.id}`);
            it.description = '';
            it.contextValue = 'commit';
            it.iconPath = new vscode.ThemeIcon('git-commit');
            it.tooltip = new vscode.MarkdownString(
                `**${subject}**\n\n` +
                (c.message.includes('\n') ? `${c.message}\n\n---\n\n` : '') +
                `id \`${c.id}\` · ${fileCount} file${fileCount === 1 ? '' : 's'}` +
                (totals && (totals.added || totals.deleted)
                    ? ` · **+${totals.added} −${totals.deleted}**`
                    : ''),
            );
            return it;
        }
        if (node.kind === 'rename') {
            const fromBase = nodePath.basename(node.from);
            const toBase = nodePath.basename(node.to);
            const it = new vscode.TreeItem(
                `${truncate(fromBase, 18)} → ${truncate(toBase, 18)}`,
                vscode.TreeItemCollapsibleState.None,
            );
            it.id = `rename:${node.commitId}:${node.from}:${node.to}`;
            it.contextValue = 'change-rename';
            // No iconPath — VS Code derives a file icon from resourceUri's
            // extension, and the FileDecorationProvider colors it.
            const fromDir = nodePath.dirname(node.from).replace(/\\/g, '/');
            const toDir = nodePath.dirname(node.to).replace(/\\/g, '/');
            it.description = fromDir === toDir && fromDir !== '.'
                ? truncatePath(fromDir, 28) + '/'
                : '';
            it.tooltip = new vscode.MarkdownString(
                `**Rename**\n\n\`${node.from}\` → \`${node.to}\`\n\n_content unchanged_`,
            );
            it.command = {
                command: 'transmutable.openFile',
                title: 'Open file',
                arguments: [{
                    kind: 'change',
                    commitId: node.commitId,
                    commitIndex: node.commitIndex,
                    change: { op: 'write', path: node.to, blob: node.blob },
                }],
            };
            it.resourceUri = vscode.Uri.parse(`transmutable:/${node.commitId}/${node.to}`);
            return it;
        }

        const ch = node.change;
        const stats = this.stats.get(`${node.commitId}:${ch.path}`);
        const basename = nodePath.basename(ch.path);
        const dir = nodePath.dirname(ch.path).replace(/\\/g, '/');
        const dirLabel = dir === '.' ? '' : truncatePath(dir, 28) + '/';

        // Stats portion (no M/A/D sigil — that comes from the
        // FileDecorationProvider as a colored badge, like the git extension).
        let statBadge = '';
        if (stats) {
            if (stats.kind === 'deleted' && stats.deleted > 0)      statBadge = `−${stats.deleted}`;
            else if (stats.kind === 'added' && stats.added > 0)     statBadge = `+${stats.added}`;
            else if (stats.added || stats.deleted)                  statBadge = `+${stats.added} −${stats.deleted}`;
        }

        const it = new vscode.TreeItem(truncate(basename, 40), vscode.TreeItemCollapsibleState.None);
        it.id = `change:${node.commitId}:${ch.path}`;
        it.contextValue = ch.op === 'write' ? 'change-write' : 'change-delete';
        // iconPath unset — file-type icon comes from resourceUri.
        it.description = [dirLabel, statBadge].filter(Boolean).join('  ');
        it.tooltip = new vscode.MarkdownString(
            `**${ch.path}**\n\n` +
            (ch.op === 'delete'
                ? '_deleted in this commit_'
                : stats?.kind === 'added' ? '_created in this commit_'
                : '_modified in this commit_') +
            (stats && (stats.added || stats.deleted)
                ? `\n\n**+${stats.added} −${stats.deleted}** lines`
                : ''),
        );
        it.command = {
            command: 'transmutable.openChange',
            title: 'Open',
            arguments: [node],
        };
        it.resourceUri = vscode.Uri.parse(`transmutable:/${node.commitId}/${ch.path}`);
        return it;
    }

    // ============================================================ drag & drop

    handleDrag(source: readonly Node[], dataTransfer: vscode.DataTransfer): void {
        const items = source.filter(n => n.kind === 'commit' || n.kind === 'change' || n.kind === 'rename');
        if (items.length === 0) return;
        dataTransfer.set(DRAG_MIME, new vscode.DataTransferItem(items));
    }

    async handleDrop(target: Node | undefined, dataTransfer: vscode.DataTransfer): Promise<void> {
        const item = dataTransfer.get(DRAG_MIME);
        if (!item) return;
        const sources = item.value as Node[];
        if (!Array.isArray(sources) || sources.length === 0 || !this.draft) return;

        const allCommits = sources.every(s => s.kind === 'commit');
        const allChanges = sources.every(s => s.kind === 'change' || s.kind === 'rename');

        if (allCommits) {
            // Drop on a commit → place sources before it. Drop on nothing/header → end.
            const targetIdx = target?.kind === 'commit'
                ? target.index
                : (target?.kind === 'change' || target?.kind === 'rename')
                    ? this.draft.commits.findIndex(c => c.id === target.commitId)
                    : this.draft.commits.length;
            await this.reorderCommits(sources as CommitNode[], targetIdx);
        } else if (allChanges) {
            const targetCommitId = target?.kind === 'commit'
                ? target.commit.id
                : (target?.kind === 'change' || target?.kind === 'rename')
                    ? target.commitId
                    : undefined;
            if (!targetCommitId) return;
            await this.moveChangesToCommit(sources as (ChangeNode | RenameNode)[], targetCommitId);
        }
    }

    private async reorderCommits(sources: CommitNode[], targetIndex: number): Promise<void> {
        if (!this.draft) return;
        const n = this.draft.commits.length;
        const sourceSet = new Set(sources.map(s => s.index));
        if (sourceSet.size === 0) return;
        const newOrder: number[] = [];
        let inserted = false;
        for (let i = 0; i < n; i++) {
            if (i === targetIndex) {
                for (const s of sources) newOrder.push(s.index + 1);
                inserted = true;
            }
            if (!sourceSet.has(i)) newOrder.push(i + 1);
        }
        if (!inserted) {
            for (const s of sources) newOrder.push(s.index + 1);
        }
        if (newOrder.length !== n) return;
        const isIdentity = newOrder.every((v, i) => v === i + 1);
        if (isIdentity) return;
        try {
            await this.store.reorder(newOrder);
            await this.onMutate?.();
        } catch (e: any) {
            vscode.window.showErrorMessage(`Reorder failed: ${e?.message || String(e)}`);
        }
    }

    private async moveChangesToCommit(sources: (ChangeNode | RenameNode)[], targetCommitId: string): Promise<void> {
        try {
            const fresh = await this.store.load();
            const target = fresh.commits.find(c => c.id === targetCommitId);
            if (!target) return;
            let touched = false;

            for (const src of sources) {
                if (src.commitId === targetCommitId) continue;
                const from = fresh.commits.find(c => c.id === src.commitId);
                if (!from) continue;

                const moves: Change[] = [];
                if (src.kind === 'rename') {
                    const delIdx = from.changes.findIndex(ch => ch.op === 'delete' && ch.path === src.from);
                    const wrIdx  = from.changes.findIndex(ch => ch.op === 'write'  && ch.path === src.to);
                    if (delIdx >= 0) moves.push(from.changes[delIdx]);
                    if (wrIdx  >= 0) moves.push(from.changes[wrIdx]);
                    from.changes = from.changes.filter((_, i) => i !== delIdx && i !== wrIdx);
                } else {
                    const idx = from.changes.findIndex(c => c.path === src.change.path && c.op === src.change.op);
                    if (idx < 0) continue;
                    moves.push(from.changes[idx]);
                    from.changes.splice(idx, 1);
                }
                for (const m of moves) {
                    target.changes = target.changes.filter(ch => ch.path !== m.path);
                    target.changes.push(m);
                    touched = true;
                }
            }

            if (touched) {
                await this.store.save(fresh);
                await this.onMutate?.();
            }
        } catch (e: any) {
            vscode.window.showErrorMessage(`Move change failed: ${e?.message || String(e)}`);
        }
    }

    getChildren(node?: Node): Node[] {
        if (!node) {
            if (!this.draft) {
                return [{
                    kind: 'header',
                    text: 'No draft in this workspace.',
                    detail: 'Run "Transmutable: Initialize draft"',
                }];
            }
            const header: HeaderNode = {
                kind: 'header',
                text: this.draft.goal || 'No goal — click to set one',
                detail: `${this.draft.commits.length} commit${this.draft.commits.length === 1 ? '' : 's'} → ${this.draft.branch}`,
            };
            return [
                header,
                ...this.draft.commits.map<CommitNode>((c, i) => ({ kind: 'commit', index: i, commit: c })),
            ];
        }
        if (node.kind === 'commit') {
            const pairs = this.renames.get(node.commit.id) ?? new Map<string, string>();
            const renamedDeletes = new Set(pairs.keys());
            const renamedWrites = new Set(pairs.values());
            const children: Node[] = [];
            const consumed = new Set<number>();
            // Walk in original order; when we hit a delete that's part of a
            // rename, emit a RenameNode and skip the matching write.
            for (let i = 0; i < node.commit.changes.length; i++) {
                if (consumed.has(i)) continue;
                const ch = node.commit.changes[i];
                if (ch.op === 'delete' && renamedDeletes.has(ch.path)) {
                    const toPath = pairs.get(ch.path)!;
                    const writeIdx = node.commit.changes.findIndex(
                        (x, j) => j !== i && !consumed.has(j) && x.op === 'write' && x.path === toPath,
                    );
                    if (writeIdx >= 0) {
                        consumed.add(writeIdx);
                        const wr = node.commit.changes[writeIdx];
                        children.push({
                            kind: 'rename',
                            commitId: node.commit.id,
                            commitIndex: node.index,
                            from: ch.path,
                            to: toPath,
                            blob: wr.blob!,
                        });
                        continue;
                    }
                }
                if (ch.op === 'write' && renamedWrites.has(ch.path)) {
                    // Already emitted as part of a rename; skip.
                    continue;
                }
                children.push({
                    kind: 'change',
                    commitId: node.commit.id,
                    commitIndex: node.index,
                    change: ch,
                });
            }
            children.sort((a, b) => sortKey(a).localeCompare(sortKey(b), undefined, { sensitivity: 'base' }));
            return children;
        }
        return [];
    }
}

function sortKey(n: Node): string {
    if (n.kind === 'change') return n.change.path;
    if (n.kind === 'rename') return n.to;
    return '';
}
