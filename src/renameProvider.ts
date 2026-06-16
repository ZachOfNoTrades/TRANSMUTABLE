// RenameProvider for the `transmutable:` scheme.
//
// When the user presses F2 on a symbol in a draft-commit file, we build a
// WorkspaceEdit covering:
//   - this file (the one being edited)
//   - every file in every DOWNSTREAM commit that mentions the symbol
// VS Code applies the edits via our FileSystemProvider, which writes new
// blobs and updates the draft. Word-boundary matched, so `User` won't hit
// `UserDatabase` or `superuser`.

import * as vscode from 'vscode';
import { Draft, DraftStore } from './draftStore';
import { WriteContext } from './writeContext';

export class TmRenameProvider implements vscode.RenameProvider {
    constructor(
        private store: DraftStore,
        private getDraft: () => Draft | null,
        private writeContext: WriteContext,
    ) {}

    prepareRename(
        document: vscode.TextDocument,
        position: vscode.Position,
    ): vscode.ProviderResult<vscode.Range | { range: vscode.Range; placeholder: string }> {
        const range = document.getWordRangeAtPosition(position);
        if (!range) {
            throw new Error('No symbol under cursor.');
        }
        const word = document.getText(range);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
            throw new Error('Not a renamable identifier.');
        }
        return { range, placeholder: word };
    }

    async provideRenameEdits(
        document: vscode.TextDocument,
        position: vscode.Position,
        newName: string,
        token: vscode.CancellationToken,
    ): Promise<vscode.WorkspaceEdit | null> {
        const range = document.getWordRangeAtPosition(position);
        if (!range) return null;
        const oldName = document.getText(range);
        if (oldName === newName || !newName) return null;

        const parsed = parseTransmutableUri(document.uri);
        if (!parsed) return null;

        const draft = this.getDraft();
        if (!draft) return null;
        const startIdx = draft.commits.findIndex(c => c.id === parsed.commitId);
        if (startIdx < 0) return null;

        const escaped = oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const reSrc = `\\b${escaped}\\b`;

        const edit = new vscode.WorkspaceEdit();
        let totalReplacements = 0;

        for (let i = startIdx; i < draft.commits.length; i++) {
            if (token.isCancellationRequested) return null;
            const c = draft.commits[i];
            for (const ch of c.changes) {
                if (ch.op !== 'write' || !ch.blob) continue;

                let text: string;
                if (i === startIdx && ch.path === parsed.filePath) {
                    // Use the in-editor (possibly unsaved) text so live edits aren't lost.
                    text = document.getText();
                } else {
                    const buf = await this.store.readBlob(ch.blob);
                    if (buf.indexOf(0) !== -1) continue;   // binary blob; skip
                    text = buf.toString('utf-8');
                }

                const re = new RegExp(reSrc, 'g');
                const fileUri = vscode.Uri.parse(`transmutable:/${c.id}/${ch.path}`);
                let match: RegExpExecArray | null;
                while ((match = re.exec(text)) !== null) {
                    const start = positionAt(text, match.index);
                    const end = positionAt(text, match.index + match[0].length);
                    edit.replace(fileUri, new vscode.Range(start, end), newName);
                    totalReplacements++;
                }
            }
        }

        if (totalReplacements === 0) return null;

        // F2 already handles cross-stack renames precisely (per-position
        // edits). Tell the FileSystemProvider to skip line-propagation for
        // these writes, otherwise we'd double-rewrite blobs that VS Code is
        // about to read for the next URI in the edit.
        this.writeContext.expect(edit.entries().map(([u]) => u));

        return edit;
    }
}

function parseTransmutableUri(uri: vscode.Uri): { commitId: string; filePath: string } | null {
    if (uri.scheme !== 'transmutable') return null;
    const parts = uri.path.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    return { commitId: parts[0], filePath: parts.slice(1).join('/') };
}

function positionAt(text: string, offset: number): vscode.Position {
    let line = 0, lineStart = 0;
    for (let i = 0; i < offset && i < text.length; i++) {
        if (text.charCodeAt(i) === 10) {
            line++;
            lineStart = i + 1;
        }
    }
    return new vscode.Position(line, offset - lineStart);
}
