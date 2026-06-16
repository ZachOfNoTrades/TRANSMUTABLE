// Direct on-disk store: parses .transmutable/draft.json, manages blobs,
// and owns every stack mutation (split / squash / reorder / apply / etc).
// The extension calls into here for both the read+save hot path and for
// command-driven mutations — there is no external CLI dependency.

import * as fs from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileP = promisify(execFile);

interface GitResult { stdout: string; stderr: string; code: number; }

export interface Change {
    op: 'write' | 'delete';
    path: string;
    blob?: string;
}

export interface DraftCommit {
    id: string;
    message: string;
    changes: Change[];
}

export interface Draft {
    goal: string;
    base: string;
    branch: string;
    commits: DraftCommit[];
}

async function pathExists(p: string): Promise<boolean> {
    try { await fs.access(p); return true; } catch { return false; }
}

const STYLE_TEMPLATE = `# Commit style guide

Drop instructions here for AI agents driving this draft. The agent should
read this file before adding commits and follow its rules.

Example conventions:

- **Conventional Commits**: \`<type>(<scope>): <subject>\` — e.g.
  \`feat(auth): add bcrypt password hashing\`.
- **One concern per commit.** If the message uses "and", consider splitting.
- **Tests live with the change.** The same commit that adds a function adds
  its tests.
- **Diff size cap.** No commit larger than ~200 lines of diff. If a feature
  needs more, split it along a natural seam (data model → behavior → wiring).
- **No drive-by edits.** Style/lint fixes go in their own commit.

Replace this template with the conventions you want this draft to follow.
`;

/** LCS-based line-add/delete counts; matches what git --stat would show. */
function lineDiffStats(oldLines: string[], newLines: string[]): { added: number; deleted: number } {
    const m = oldLines.length, n = newLines.length;
    if (m === 0) return { added: n, deleted: 0 };
    if (n === 0) return { added: 0, deleted: m };
    const prev = new Array(n + 1).fill(0);
    const cur = new Array(n + 1).fill(0);
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            cur[j] = oldLines[i - 1] === newLines[j - 1]
                ? prev[j - 1] + 1
                : Math.max(prev[j], cur[j - 1]);
        }
        for (let k = 0; k <= n; k++) prev[k] = cur[k];
    }
    const lcs = cur[n];
    return { added: n - lcs, deleted: m - lcs };
}

function looksBinary(buf: Buffer): boolean {
    // Cheap heuristic: a NUL byte in the first ~8 KiB is a strong signal.
    const probe = buf.subarray(0, Math.min(buf.length, 8192));
    return probe.indexOf(0) !== -1;
}

/**
 * Compute 1:1 "line replace" pairs between two arrays of lines using LCS.
 * Returns only the replace hunks where #removed lines == #added lines.
 * Pure additions / pure deletions are dropped because their downstream
 * placement is ambiguous.
 */
function lcsLineReplaces(oldLines: string[], newLines: string[]): { oldLine: string; newLine: string }[] {
    const m = oldLines.length;
    const n = newLines.length;
    // Build LCS table
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            if (oldLines[i - 1] === newLines[j - 1]) {
                dp[i][j] = dp[i - 1][j - 1] + 1;
            } else {
                dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
            }
        }
    }
    // Backtrack into a sequence of ops
    type Op = { kind: 'eq' | 'del' | 'add'; line: string };
    const ops: Op[] = [];
    let i = m, j = n;
    while (i > 0 || j > 0) {
        if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
            ops.unshift({ kind: 'eq', line: oldLines[i - 1] });
            i--; j--;
        } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
            ops.unshift({ kind: 'add', line: newLines[j - 1] });
            j--;
        } else {
            ops.unshift({ kind: 'del', line: oldLines[i - 1] });
            i--;
        }
    }
    // Pair adjacent del-runs with add-runs of the same length
    const replaces: { oldLine: string; newLine: string }[] = [];
    let k = 0;
    while (k < ops.length) {
        if (ops[k].kind === 'del') {
            const dels: string[] = [];
            while (k < ops.length && ops[k].kind === 'del') { dels.push(ops[k].line); k++; }
            const adds: string[] = [];
            while (k < ops.length && ops[k].kind === 'add') { adds.push(ops[k].line); k++; }
            if (dels.length === adds.length) {
                for (let p = 0; p < dels.length; p++) {
                    if (dels[p] !== adds[p]) replaces.push({ oldLine: dels[p], newLine: adds[p] });
                }
            }
            // unequal counts → ambiguous; skip
        } else {
            k++;
        }
    }
    return replaces;
}

export class DraftStore {
    constructor(private repoRoot: string) {}

    get tmDir(): string { return path.join(this.repoRoot, '.transmutable'); }
    get draftFile(): string { return path.join(this.tmDir, 'draft.json'); }
    get blobsDir(): string { return path.join(this.tmDir, 'blobs'); }

    async exists(): Promise<boolean> {
        try { await fs.access(this.draftFile); return true; } catch { return false; }
    }

    async load(): Promise<Draft> {
        const raw = await fs.readFile(this.draftFile, 'utf-8');
        return JSON.parse(raw) as Draft;
    }

    async save(draft: Draft): Promise<void> {
        await fs.writeFile(this.draftFile, JSON.stringify(draft, null, 2), 'utf-8');
    }

    private newId(): string {
        return 'c' + crypto.randomBytes(3).toString('hex');
    }

    // ============================================================ initialization

    async init(goal: string, branch?: string): Promise<{ base: string; branch: string }> {
        if (await this.exists()) throw new Error('Draft already initialized.');
        const head = await this.gitOk(['rev-parse', 'HEAD']);
        const baseSha = head.trim();
        const branchName = (branch && branch.trim()) || 'transmutable-draft';
        await fs.mkdir(this.tmDir, { recursive: false });
        await fs.mkdir(this.blobsDir, { recursive: false });
        const draft: Draft = { goal, base: baseSha, branch: branchName, commits: [] };
        await this.save(draft);
        await fs.writeFile(path.join(this.tmDir, 'goal.md'), goal + '\n', 'utf-8');
        return { base: baseSha, branch: branchName };
    }

    async abandon(): Promise<void> {
        await fs.rm(this.tmDir, { recursive: true, force: true });
    }

    /** Update the draft's goal text (and goal.md). */
    async setGoal(goal: string): Promise<void> {
        const draft = await this.load();
        draft.goal = goal;
        await this.save(draft);
        await fs.writeFile(path.join(this.tmDir, 'goal.md'), goal + (goal ? '\n' : ''), 'utf-8');
    }

    /**
     * Path to the optional commit-style guide. If present, AI agents driving
     * the draft should read it and follow its conventions when writing
     * commit messages and chunking changes.
     */
    styleFilePath(): string { return path.join(this.tmDir, 'style.md'); }

    async readStyle(): Promise<string | null> {
        try { return await fs.readFile(this.styleFilePath(), 'utf-8'); }
        catch { return null; }
    }

    /**
     * Create `.transmutable/style.md` with a starter template if it doesn't
     * already exist. Returns the path either way.
     */
    async ensureStyleFile(): Promise<string> {
        const p = this.styleFilePath();
        try { await fs.access(p); return p; } catch { /* missing — create */ }
        const template = STYLE_TEMPLATE;
        await fs.writeFile(p, template, 'utf-8');
        return p;
    }

    // ============================================================ stack mutations

    async addCommit(message: string, atIndex?: number): Promise<string> {
        const draft = await this.load();
        const newCommit: DraftCommit = { id: this.newId(), message, changes: [] };
        if (atIndex === undefined) {
            draft.commits.push(newCommit);
        } else {
            const pos = Math.max(1, Math.min(atIndex, draft.commits.length + 1));
            draft.commits.splice(pos - 1, 0, newCommit);
        }
        await this.save(draft);
        return newCommit.id;
    }

    async reword(commitRef: string | number, message: string): Promise<void> {
        const draft = await this.load();
        const i = this.resolveIndex(draft, commitRef);
        draft.commits[i].message = message;
        await this.save(draft);
    }

    async drop(commitRef: string | number): Promise<DraftCommit> {
        const draft = await this.load();
        const i = this.resolveIndex(draft, commitRef);
        const [removed] = draft.commits.splice(i, 1);
        await this.save(draft);
        return removed;
    }

    async squash(a: number, b: number, message?: string): Promise<void> {
        const draft = await this.load();
        const n = draft.commits.length;
        if (a < 1 || b > n || a >= b) throw new Error(`Range ${a}..${b} out of bounds (have ${n})`);
        const target = draft.commits[a - 1];
        if (message !== undefined) target.message = message;
        let combined = [...target.changes];
        for (const c of draft.commits.slice(a, b)) {
            for (const ch of c.changes) {
                combined = combined.filter(x => x.path !== ch.path);
                combined.push(ch);
            }
        }
        target.changes = combined;
        draft.commits.splice(a, b - a);
        await this.save(draft);
    }

    async split(commitRef: string | number, atOneBased: number, message: string): Promise<string> {
        const draft = await this.load();
        const i = this.resolveIndex(draft, commitRef);
        const c = draft.commits[i];
        const splitAt = atOneBased - 1;
        if (splitAt < 1 || splitAt >= c.changes.length) {
            throw new Error(
                `Cannot split at change ${atOneBased} (commit has ${c.changes.length} changes; valid: 2..${c.changes.length})`,
            );
        }
        const second = c.changes.slice(splitAt);
        c.changes = c.changes.slice(0, splitAt);
        const newCommit: DraftCommit = { id: this.newId(), message, changes: second };
        draft.commits.splice(i + 1, 0, newCommit);
        await this.save(draft);
        return newCommit.id;
    }

    async reorder(perm: number[]): Promise<void> {
        const draft = await this.load();
        const n = draft.commits.length;
        const sorted = [...perm].sort((x, y) => x - y);
        const expected = Array.from({ length: n }, (_, i) => i + 1);
        if (sorted.length !== n || sorted.some((v, i) => v !== expected[i])) {
            throw new Error(`Reorder spec must be a permutation of 1..${n}`);
        }
        draft.commits = perm.map(i => draft.commits[i - 1]);
        await this.save(draft);
    }

    async unset(commitRef: string | number, filePath: string): Promise<void> {
        const draft = await this.load();
        const i = this.resolveIndex(draft, commitRef);
        const c = draft.commits[i];
        const before = c.changes.length;
        c.changes = c.changes.filter(ch => ch.path !== filePath);
        if (c.changes.length === before) {
            throw new Error(`No change to ${filePath} in commit ${i + 1}`);
        }
        await this.save(draft);
    }

    async markDelete(commitRef: string | number, filePath: string): Promise<void> {
        const draft = await this.load();
        const i = this.resolveIndex(draft, commitRef);
        const c = draft.commits[i];
        c.changes = c.changes.filter(ch => ch.path !== filePath);
        c.changes.push({ op: 'delete', path: filePath });
        await this.save(draft);
    }

    // ============================================================ apply to git

    /**
     * Apply the draft to a real git branch.
     *
     * Three modes (chosen by the caller via options):
     *   - branch does NOT exist: fresh branch created from `draft.base`.
     *   - branch exists, `appendIfExists: true`: stack draft commits on top
     *     of the branch's current HEAD. `draft.base` is ignored.
     *   - branch exists, `replaceIfExists: true`: branch is force-reset to
     *     `draft.base` and the draft commits are applied — destructive.
     *
     * After a successful apply the working tree is checked out to the target
     * branch and the draft's commit list is cleared (with `draft.base`
     * advanced to the new HEAD) so the user can immediately start the next
     * iteration. Pass `discard: true` to delete `.transmutable/` instead.
     */
    async apply(options: {
        branch?: string;
        force?: boolean;
        discard?: boolean;
        appendIfExists?: boolean;
        replaceIfExists?: boolean;
        onProgress?: (phase: string, current?: number, total?: number) => void;
    } = {}): Promise<string> {
        const progress = options.onProgress ?? (() => { /* noop */ });
        const draft = await this.load();
        if (draft.commits.length === 0) throw new Error('Draft has no commits to apply.');
        const target = (options.branch && options.branch.trim()) || draft.branch;

        if (!options.force) {
            const clean = await this.isClean(['.transmutable/']);
            if (!clean) {
                throw new Error('Working tree has uncommitted changes; commit/stash them or pass force.');
            }
        }

        const branchAlreadyExists = await this.branchExists(target);
        if (branchAlreadyExists && !options.appendIfExists && !options.replaceIfExists) {
            throw new Error(
                `Branch '${target}' already exists. Pass appendIfExists to add commits on top, ` +
                `or replaceIfExists to reset the branch to base.`,
            );
        }

        // For replace, we work on a temp branch so a failed apply leaves the
        // existing target untouched — atomic from the user's perspective.
        const useTempBranch = branchAlreadyExists && options.replaceIfExists;
        const tempBranch = useTempBranch ? `transmutable-tmp-${Date.now()}` : null;
        const workingBranch = tempBranch ?? target;

        progress('Preparing worktree');
        const wt = path.join(this.tmDir, 'worktree');
        await this.removeWorktree(wt);

        const addArgs = (!branchAlreadyExists || useTempBranch)
            ? ['worktree', 'add', '-b', workingBranch, wt, draft.base]
            : ['worktree', 'add', wt, target];        // append: check out existing
        const r = await this.git(addArgs);
        if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`);

        try {
            const total = draft.commits.length;
            let n = 0;
            for (const c of draft.commits) {
                n++;
                progress(`${n}/${total}: ${c.message}`, n, total);
                for (const ch of c.changes) {
                    const rel = ch.path;
                    const abs = path.join(wt, rel);
                    if (ch.op === 'write' && ch.blob) {
                        await fs.mkdir(path.dirname(abs), { recursive: true });
                        await fs.writeFile(abs, await this.readBlob(ch.blob));
                        const r2 = await this.gitIn(wt, ['add', '--', rel]);
                        if (r2.code !== 0) throw new Error(`git add failed: ${r2.stderr.trim()}`);
                    } else if (ch.op === 'delete') {
                        const ls = await this.gitIn(wt, ['ls-files', '--', rel]);
                        if (ls.stdout.trim()) {
                            const rm = await this.gitIn(wt, ['rm', '-f', '--', rel]);
                            if (rm.code !== 0) throw new Error(`git rm failed: ${rm.stderr.trim()}`);
                        }
                    }
                }
                const cm = await this.gitIn(wt, ['commit', '--allow-empty', '-m', c.message]);
                if (cm.code !== 0) throw new Error(`git commit failed: ${cm.stderr.trim()}`);
            }
        } catch (e) {
            await this.removeWorktree(wt);
            if (!branchAlreadyExists || useTempBranch) {
                await this.git(['branch', '-D', workingBranch]);
            }
            throw e;
        }

        // If we used a temp branch (replace mode), force the real target to
        // point at the temp branch's tip, then drop the temp branch.
        if (useTempBranch && tempBranch) {
            progress('Updating branch ref');
            const tempHead = (await this.gitOk(['rev-parse', tempBranch])).trim();
            // If the user is currently checked out on `target`, detach so we
            // can move the ref out from under them.
            const currentBranch = (await this.gitOk(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
            if (currentBranch === target) {
                await this.git(['checkout', '--detach', 'HEAD']);
            }
            const ur = await this.git(['update-ref', `refs/heads/${target}`, tempHead]);
            if (ur.code !== 0) {
                await this.removeWorktree(wt);
                throw new Error(`git update-ref failed: ${ur.stderr.trim()}`);
            }
            await this.removeWorktree(wt);
            await this.git(['branch', '-D', tempBranch]);
        } else {
            await this.removeWorktree(wt);
        }

        // Switch the main checkout to the newly-applied branch.
        progress(`Checking out ${target}`);
        const verb = !branchAlreadyExists ? 'Applied' : useTempBranch ? 'Replaced' : 'Appended';
        const commitCount = draft.commits.length;
        const co = await this.git(['checkout', target]);
        const checkedOutOk = co.code === 0;

        // Reset the draft to a "clean slate" so the tree header doesn't keep
        // showing the previous goal over an empty stack. We preserve the
        // target branch and advance `base` to its new HEAD so the next batch
        // of commits stacks cleanly. Pass `discard: true` to wipe the entire
        // `.transmutable/` directory instead.
        if (options.discard) {
            await fs.rm(this.tmDir, { recursive: true, force: true });
        } else {
            const newHead = (await this.gitOk(['rev-parse', target])).trim();
            const reset: Draft = {
                goal: '',
                base: newHead,
                branch: target,
                commits: [],
            };
            await this.save(reset);
            await fs.writeFile(path.join(this.tmDir, 'goal.md'), '', 'utf-8');
        }

        if (!checkedOutOk) {
            return (
                `${verb} ${commitCount} commit(s) to branch '${target}', ` +
                `but auto-checkout failed: ${co.stderr.trim()} ` +
                `Run \`git checkout ${target}\` manually.`
            );
        }
        return `${verb} ${commitCount} commit(s) to branch '${target}' (now checked out, draft cleared).`;
    }

    // ============================================================ load a branch into a draft

    /** Local branches in this repo, sorted alphabetically. */
    async listLocalBranches(): Promise<string[]> {
        const r = await this.git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
        if (r.code !== 0) return [];
        return r.stdout.split(/\r?\n/).filter(Boolean).sort();
    }

    /** Best-guess base ref for `branch` (prefers main/master, falls back to HEAD). */
    async suggestBaseFor(branch: string): Promise<string> {
        for (const candidate of ['main', 'master']) {
            if (candidate === branch) continue;
            if (await this.branchExists(candidate)) return candidate;
        }
        const r = await this.git(['rev-parse', 'HEAD']);
        return r.stdout.trim();
    }

    /**
     * Import the commits between `baseRef` and `branch` (exclusive..inclusive,
     * chronological order) into `.transmutable/draft.json`. Each git commit
     * becomes a draft commit; each file the commit touched becomes a write or
     * delete change. Merge commits are skipped — the linear stack assumption
     * doesn't accommodate them.
     *
     * If a draft already exists, the caller is responsible for confirming
     * before invoking this — the existing `.transmutable/` is replaced.
     */
    async loadBranchAsDraft(
        branch: string,
        baseRef: string,
        goal: string,
        onProgress?: (phase: string, current?: number, total?: number) => void,
    ): Promise<{ commits: number; skippedMerges: number }> {
        const progress = onProgress ?? (() => { /* noop */ });
        const baseSha = (await this.gitOk(['rev-parse', baseRef])).trim();
        if (!(await this.branchExists(branch))) {
            throw new Error(`Branch '${branch}' does not exist.`);
        }
        const branchSha = (await this.gitOk(['rev-parse', branch])).trim();
        if (baseSha === branchSha) {
            throw new Error(`Branch '${branch}' is already at base — nothing to import.`);
        }

        // Linear commits between base and branch (oldest first), no merges.
        // We enable rename detection (`-M`) below, so a rename in source git
        // history comes through as a delete+write pair whose content matches —
        // the tree view picks those pairs up and shows them as `from → to`.
        const log = await this.gitOk(['rev-list', '--reverse', '--no-merges', `${baseSha}..${branchSha}`]);
        const linearShas = log.split(/\r?\n/).filter(Boolean);
        if (linearShas.length === 0) {
            throw new Error(`No non-merge commits between ${baseRef} and ${branch}.`);
        }

        // Count how many merges we skipped, for the return message.
        const allLog = await this.gitOk(['rev-list', '--reverse', `${baseSha}..${branchSha}`]);
        const allShas = allLog.split(/\r?\n/).filter(Boolean);
        const skippedMerges = allShas.length - linearShas.length;

        // Replace any existing draft.
        await fs.rm(this.tmDir, { recursive: true, force: true });
        await fs.mkdir(this.tmDir, { recursive: false });
        await fs.mkdir(this.blobsDir, { recursive: false });
        await fs.writeFile(path.join(this.tmDir, 'goal.md'), goal + '\n', 'utf-8');

        const draft: Draft = { goal, base: baseSha, branch, commits: [] };

        const total = linearShas.length;
        let n = 0;
        for (const sha of linearShas) {
            n++;
            const messageRaw = await this.gitOk(['log', '-1', '--format=%B', sha]);
            const message = messageRaw.replace(/\s+$/, '');
            progress(`${n}/${total}: ${message.split('\n')[0]}`, n, total);

            const status = await this.gitOk(['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', sha]);
            const changes: Change[] = [];
            for (const line of status.split(/\r?\n/).filter(Boolean)) {
                const parts = line.split('\t');
                const code = parts[0][0];
                if (code === 'D') {
                    changes.push({ op: 'delete', path: parts[1] });
                } else if (code === 'A' || code === 'M') {
                    const filePath = parts[1];
                    const buf = await this.gitShow(sha, filePath);
                    if (buf !== null) {
                        const blob = await this.writeBlob(buf);
                        changes.push({ op: 'write', path: filePath, blob });
                    }
                } else if (code === 'R' || code === 'C') {
                    // Rename or copy: drop the old path, write the new one.
                    const oldPath = parts[1];
                    const newPath = parts[2];
                    if (code === 'R') changes.push({ op: 'delete', path: oldPath });
                    const buf = await this.gitShow(sha, newPath);
                    if (buf !== null) {
                        const blob = await this.writeBlob(buf);
                        changes.push({ op: 'write', path: newPath, blob });
                    }
                }
                // T (type change), U (unmerged), X (unknown) — skipped.
            }

            draft.commits.push({ id: this.newId(), message, changes });
        }

        await this.save(draft);
        return { commits: linearShas.length, skippedMerges };
    }

    /** True if the named branch already exists in this repo. */
    async hasBranch(name: string): Promise<boolean> {
        return this.branchExists(name);
    }

    /**
     * Compute add/delete line counts and the change kind (added/modified/deleted)
     * for a single change. Returns null for unsupported cases (e.g. binary).
     */
    async lineStatsForChange(
        draft: Draft,
        commitIndex: number,
        change: Change,
    ): Promise<{ kind: 'added' | 'modified' | 'deleted'; added: number; deleted: number } | null> {
        if (change.op === 'delete') {
            const before = await this.fileStateBefore(draft, commitIndex, change.path);
            if (before === null) return { kind: 'deleted', added: 0, deleted: 0 };
            if (looksBinary(before)) return { kind: 'deleted', added: 0, deleted: 0 };
            const lines = before.toString('utf-8').split('\n');
            // Drop a trailing empty produced by a file that ended with \n.
            const count = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
            return { kind: 'deleted', added: 0, deleted: count };
        }
        if (change.op === 'write' && change.blob) {
            const after = await this.readBlob(change.blob);
            const before = await this.fileStateBefore(draft, commitIndex, change.path);
            const afterBin = looksBinary(after);
            if (before === null) {
                if (afterBin) return { kind: 'added', added: 0, deleted: 0 };
                const lines = after.toString('utf-8').split('\n');
                const count = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
                return { kind: 'added', added: count, deleted: 0 };
            }
            if (afterBin || looksBinary(before)) {
                return { kind: 'modified', added: 0, deleted: 0 };
            }
            const oldLines = before.toString('utf-8').split('\n');
            const newLines = after.toString('utf-8').split('\n');
            const { added, deleted } = lineDiffStats(oldLines, newLines);
            return { kind: 'modified', added, deleted };
        }
        return null;
    }

    // ============================================================ preview

    /**
     * Materialize the file state as-of `commitRef` into a detached-HEAD git
     * worktree at `.transmutable/preview/`. The user can `cd` there and run
     * arbitrary commands (tests, scripts, build steps) — it's a real git
     * worktree, just with detached HEAD and the draft's changes layered on top
     * of `draft.base` as uncommitted modifications.
     *
     * Re-running `preview` against a different commit recreates the worktree.
     * Use `previewClose()` to drop it when done.
     */
    async preview(commitRef: string | number): Promise<{
        path: string;
        commit: DraftCommit;
        index: number;
    }> {
        const draft = await this.load();
        const idx = this.resolveIndex(draft, commitRef);
        const c = draft.commits[idx];
        const dir = path.join(this.tmDir, 'preview');

        await this.removeWorktree(dir);

        const r = await this.git(['worktree', 'add', '--detach', dir, draft.base]);
        if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`);

        try {
            for (let i = 0; i <= idx; i++) {
                for (const ch of draft.commits[i].changes) {
                    const abs = path.join(dir, ch.path);
                    if (ch.op === 'write' && ch.blob) {
                        await fs.mkdir(path.dirname(abs), { recursive: true });
                        await fs.writeFile(abs, await this.readBlob(ch.blob));
                    } else if (ch.op === 'delete') {
                        await fs.rm(abs, { force: true });
                    }
                }
            }
        } catch (e) {
            await this.removeWorktree(dir);
            throw e;
        }

        return { path: dir, commit: c, index: idx };
    }

    async previewClose(): Promise<boolean> {
        const dir = path.join(this.tmDir, 'preview');
        const existed = await pathExists(dir);
        await this.removeWorktree(dir);
        return existed;
    }

    async previewActive(): Promise<boolean> {
        return pathExists(path.join(this.tmDir, 'preview'));
    }

    /**
     * Remove a worktree at `wt` and ensure the directory itself is gone.
     *
     * `git worktree remove --force` cleans up worktree metadata and (per its
     * docs) the directory contents, but on Windows it sometimes leaves the
     * empty parent directory behind — likely a brief lock from the shell,
     * Defender, or the editor. Always follow up with an `fs.rm`.
     */
    private async removeWorktree(wt: string): Promise<void> {
        await this.git(['worktree', 'remove', '--force', wt]);
        await fs.rm(wt, { recursive: true, force: true });
    }

    // ============================================================ git helpers

    private gitIn(cwd: string, args: string[]): Promise<GitResult> {
        return new Promise((resolve) => {
            const proc = execFile(
                'git', args,
                { cwd, encoding: 'utf-8', maxBuffer: 50 * 1024 * 1024 },
                (err, stdout, stderr) => {
                    const code = err ? ((err as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : (err as any).code ?? 1) : 0;
                    resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), code });
                },
            );
            proc.on('error', () => { /* handled by callback */ });
        });
    }

    private git(args: string[]): Promise<GitResult> {
        return this.gitIn(this.repoRoot, args);
    }

    private async gitOk(args: string[]): Promise<string> {
        const r = await this.git(args);
        if (r.code !== 0) {
            throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
        }
        return r.stdout;
    }

    private async isClean(ignorePrefixes: string[] = []): Promise<boolean> {
        const r = await this.git(['status', '--porcelain']);
        if (r.code !== 0) return false;
        for (const line of r.stdout.split(/\r?\n/)) {
            if (line.length < 4) continue;
            let p = line.slice(3);
            const arrow = p.indexOf(' -> ');
            if (arrow >= 0) p = p.slice(arrow + 4);
            if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
            const skipped = ignorePrefixes.some(prefix => {
                const norm = prefix.replace(/[\\/]+$/, '');
                return p === norm || p.startsWith(norm + '/') || p.startsWith(norm + path.sep);
            });
            if (!skipped) return false;
        }
        return true;
    }

    private async branchExists(name: string): Promise<boolean> {
        const r = await this.git(['branch', '--list', name]);
        return r.stdout.trim() !== '';
    }

    async readBlob(sha: string): Promise<Buffer> {
        return fs.readFile(path.join(this.blobsDir, sha));
    }

    async writeBlob(content: Buffer): Promise<string> {
        const sha = crypto.createHash('sha256').update(content).digest('hex');
        const p = path.join(this.blobsDir, sha);
        try { await fs.access(p); }
        catch { await fs.writeFile(p, content); }
        return sha;
    }

    /** Resolve a commit reference (1-based number string or short id) to a 0-based index. */
    resolveIndex(draft: Draft, ref: string | number): number {
        if (typeof ref === 'number') {
            if (ref < 1 || ref > draft.commits.length) {
                throw new Error(`No commit at index ${ref} (have ${draft.commits.length})`);
            }
            return ref - 1;
        }
        const asNum = parseInt(ref, 10);
        if (!Number.isNaN(asNum) && String(asNum) === ref) {
            return this.resolveIndex(draft, asNum);
        }
        const i = draft.commits.findIndex(c => c.id === ref);
        if (i < 0) throw new Error(`No commit with id ${ref}`);
        return i;
    }

    /** Bytes of `filePath` after the commit at `commitIndex` is applied. */
    async fileStateAfter(draft: Draft, commitIndex: number, filePath: string): Promise<Buffer | null> {
        for (let i = commitIndex; i >= 0; i--) {
            for (const ch of draft.commits[i].changes) {
                if (ch.path === filePath) {
                    if (ch.op === 'write' && ch.blob) return await this.readBlob(ch.blob);
                    if (ch.op === 'delete') return null;
                }
            }
        }
        return await this.gitShow(draft.base, filePath);
    }

    /** Bytes of `filePath` just before the commit at `commitIndex` is applied. */
    async fileStateBefore(draft: Draft, commitIndex: number, filePath: string): Promise<Buffer | null> {
        return this.fileStateAfter(draft, commitIndex - 1, filePath);
    }

    /** Set a write change directly (creates blob, updates manifest). */
    async setWrite(draft: Draft, commitIndex: number, filePath: string, content: Buffer): Promise<void> {
        const blob = await this.writeBlob(content);
        const c = draft.commits[commitIndex];
        c.changes = c.changes.filter(ch => ch.path !== filePath);
        c.changes.push({ op: 'write', path: filePath, blob });
        await this.save(draft);
    }

    /**
     * Find/replace `from` → `to` across every write change at or after
     * `options.startIndex`. Skips binary blobs. Skips files where the
     * pattern doesn't match (no rewrite).
     *
     * Pass `dryRun: true` to count without touching disk.
     */
    async renameAcrossStack(
        draft: Draft,
        from: string,
        to: string,
        options: { startIndex: number; wholeWord: boolean; caseSensitive: boolean; dryRun?: boolean },
    ): Promise<{ replacements: number; files: number; commits: number; commitsAffected: string[] }> {
        if (!from) {
            return { replacements: 0, files: 0, commits: 0, commitsAffected: [] };
        }
        const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = options.wholeWord ? `\\b${escaped}\\b` : escaped;
        const flags = options.caseSensitive ? 'g' : 'gi';
        const re = new RegExp(pattern, flags);

        let replacements = 0;
        let files = 0;
        const commitsAffected = new Set<string>();

        for (let i = Math.max(0, options.startIndex); i < draft.commits.length; i++) {
            const c = draft.commits[i];
            for (const change of c.changes) {
                if (change.op !== 'write' || !change.blob) continue;
                const buf = await this.readBlob(change.blob);
                if (looksBinary(buf)) continue;
                const text = buf.toString('utf-8');
                const matches = text.match(re);
                if (!matches || matches.length === 0) continue;
                const replaced = text.replace(re, to);
                if (replaced === text) continue;
                replacements += matches.length;
                files += 1;
                commitsAffected.add(c.id);
                if (!options.dryRun) {
                    const newBlob = await this.writeBlob(Buffer.from(replaced, 'utf-8'));
                    change.blob = newBlob;
                }
            }
        }
        if (!options.dryRun && commitsAffected.size > 0) {
            await this.save(draft);
        }
        return {
            replacements,
            files,
            commits: commitsAffected.size,
            commitsAffected: [...commitsAffected],
        };
    }

    /**
     * Propagate single-line edits from one commit to downstream commits that
     * touch the same file. Operates on **same-length** line-by-line replaces
     * detected via LCS — i.e., lines that were edited (not added/removed).
     *
     * For each detected `(oldLine, newLine)` replace, we walk downstream
     * commits' write-blobs of `filePath`, find a UNIQUE occurrence of
     * `oldLine`, and substitute `newLine`. Non-unique matches are skipped
     * (ambiguous), as are downstream commits whose blob is binary.
     *
     * Returns counts. Does not read or modify the source commit.
     */
    async propagateLineEdits(
        draft: Draft,
        sourceIndex: number,
        filePath: string,
        oldContent: Buffer | null,
        newContent: Buffer,
    ): Promise<{ replacements: number; commitsAffected: string[] }> {
        if (!oldContent) return { replacements: 0, commitsAffected: [] };
        if (oldContent.indexOf(0) !== -1 || newContent.indexOf(0) !== -1) {
            return { replacements: 0, commitsAffected: [] };
        }
        const oldText = oldContent.toString('utf-8');
        const newText = newContent.toString('utf-8');
        if (oldText === newText) return { replacements: 0, commitsAffected: [] };

        const replaces = lcsLineReplaces(oldText.split('\n'), newText.split('\n'));
        if (replaces.length === 0) return { replacements: 0, commitsAffected: [] };

        let replacements = 0;
        const commitsAffected = new Set<string>();

        for (let i = sourceIndex + 1; i < draft.commits.length; i++) {
            const c = draft.commits[i];
            const change = c.changes.find(ch => ch.path === filePath);
            if (!change || change.op !== 'write' || !change.blob) continue;

            const buf = await this.readBlob(change.blob);
            if (buf.indexOf(0) !== -1) continue;
            let text = buf.toString('utf-8');
            const lines = text.split('\n');
            let touched = false;

            for (const r of replaces) {
                let foundAt = -1, count = 0;
                for (let li = 0; li < lines.length; li++) {
                    if (lines[li] === r.oldLine) {
                        foundAt = li;
                        count++;
                        if (count > 1) break;
                    }
                }
                if (count === 1) {
                    lines[foundAt] = r.newLine;
                    touched = true;
                    replacements++;
                }
            }

            if (touched) {
                const updated = lines.join('\n');
                const blob = await this.writeBlob(Buffer.from(updated, 'utf-8'));
                change.blob = blob;
                commitsAffected.add(c.id);
            }
        }

        if (commitsAffected.size > 0) {
            await this.save(draft);
        }
        return { replacements, commitsAffected: [...commitsAffected] };
    }

    /** All file paths in `draft.base`, recursively. */
    async listBaseFiles(draft: Draft): Promise<string[]> {
        try {
            const { stdout } = await execFileP('git', ['ls-tree', '-r', '--name-only', draft.base], {
                cwd: this.repoRoot,
                encoding: 'utf-8',
                maxBuffer: 50 * 1024 * 1024,
            });
            return (stdout as string).split(/\r?\n/).filter(Boolean);
        } catch {
            return [];
        }
    }

    /** Paths that exist just before the commit at `commitIndex` is applied. */
    async filesAtCommit(draft: Draft, commitIndex: number): Promise<string[]> {
        const set = new Set<string>(await this.listBaseFiles(draft));
        for (let i = 0; i < commitIndex; i++) {
            for (const ch of draft.commits[i].changes) {
                if (ch.op === 'write') set.add(ch.path);
                else if (ch.op === 'delete') set.delete(ch.path);
            }
        }
        return [...set].sort();
    }

    /** `git show <ref>:<path>` — returns null if the file doesn't exist at that ref. */
    private async gitShow(ref: string, filePath: string): Promise<Buffer | null> {
        try {
            const { stdout } = await execFileP('git', ['show', `${ref}:${filePath}`], {
                cwd: this.repoRoot,
                encoding: 'buffer',
                maxBuffer: 50 * 1024 * 1024,
            });
            return stdout as Buffer;
        } catch {
            return null;
        }
    }
}
