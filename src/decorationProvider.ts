// FileDecorationProvider for `transmutable:` URIs.
//
// Reuses the git extension's theme color slots so the badges and tints
// match whatever the user's theme defines for added/modified/deleted/renamed
// — same look as VS Code's built-in Source Control panel.

import * as vscode from 'vscode';
import { StackTreeProvider } from './treeProvider';

export class TmDecorationProvider implements vscode.FileDecorationProvider {
    private _emit = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
    readonly onDidChangeFileDecorations = this._emit.event;

    constructor(private tree: StackTreeProvider) {}

    /** Force VS Code to re-query decorations for every transmutable: URI. */
    refresh(): void {
        this._emit.fire(undefined);
    }

    provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
        // Right-side numeric badge for commit rows.
        if (uri.scheme === 'transmutable-commit') {
            const commitId = uri.path.replace(/^\//, '');
            const count = this.tree.getCommitFileCount(commitId);
            if (count === 0) return undefined;
            const badge = count > 99 ? '99' : String(count);
            return {
                badge,
                tooltip: `${count} file${count === 1 ? '' : 's'} changed`,
                // Use the description-foreground tone so the badge feels
                // like a count-pill rather than a status indicator.
                color: new vscode.ThemeColor('descriptionForeground'),
            };
        }
        if (uri.scheme !== 'transmutable') return undefined;
        const parts = uri.path.split('/').filter(Boolean);
        if (parts.length < 2) return undefined;
        const commitId = parts[0];
        const filePath = parts.slice(1).join('/');
        const kind = this.tree.getChangeKind(commitId, filePath);
        if (!kind) return undefined;

        switch (kind) {
            case 'added':
                return {
                    badge: 'A',
                    color: new vscode.ThemeColor('gitDecoration.addedResourceForeground'),
                    tooltip: 'Added in this commit',
                };
            case 'modified':
                return {
                    badge: 'M',
                    color: new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'),
                    tooltip: 'Modified in this commit',
                };
            case 'deleted':
                return {
                    badge: 'D',
                    color: new vscode.ThemeColor('gitDecoration.deletedResourceForeground'),
                    tooltip: 'Deleted in this commit',
                };
            case 'renamed':
                return {
                    badge: 'R',
                    color: new vscode.ThemeColor('gitDecoration.renamedResourceForeground'),
                    tooltip: 'Renamed in this commit',
                };
        }
    }
}
