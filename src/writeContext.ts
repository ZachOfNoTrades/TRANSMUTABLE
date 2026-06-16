// Tracks URIs that are about to be written as part of a known WorkspaceEdit
// (e.g. F2 rename), so the FileSystemProvider can skip auto-propagation for
// those writes — the WorkspaceEdit is already doing the per-commit work.

import * as vscode from 'vscode';

export class WriteContext {
    private expected = new Map<string, NodeJS.Timeout>();

    /** Mark these URIs as "expected from a WorkspaceEdit" — auto-propagation will skip them. */
    expect(uris: vscode.Uri[], ttlMs: number = 30_000): void {
        for (const u of uris) {
            const key = u.toString();
            const existing = this.expected.get(key);
            if (existing) clearTimeout(existing);
            const handle = setTimeout(() => this.expected.delete(key), ttlMs);
            this.expected.set(key, handle);
        }
    }

    /** If the URI is expected, consume it and return true (caller should skip propagation). */
    consume(uri: vscode.Uri): boolean {
        const key = uri.toString();
        const handle = this.expected.get(key);
        if (!handle) return false;
        clearTimeout(handle);
        this.expected.delete(key);
        return true;
    }
}
