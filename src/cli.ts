#!/usr/bin/env node
// Transmutable CLI — wraps DraftStore so the extension and command line
// drive the exact same store. Useful for AI agents (Claude Code, Aider,
// scripting) and for editing drafts outside VS Code.

import * as fs from 'fs/promises';
import * as path from 'path';
import { DraftStore } from './draftStore';

const HELP = `Transmutable — mutable commit stack CLI.

Inspection:
  tm status                          show overview
  tm log                             list commits + their changes
  tm show <n>                        list a commit's changes
  tm cat <n> <path>                  print file content as of commit n

Building:
  tm init <goal> [--branch X]        initialize a draft
  tm add -m <msg>                    add a new commit
  tm write <n> <path> <file|->       set file content (- = stdin)
  tm rm <n> <path>                   mark file deleted in commit n
  tm unset <n> <path>                remove a change from commit n

Editing:
  tm reword <n> <msg>                change a commit message
  tm drop <n>                        remove a commit
  tm split <n> --at <i> -m <msg>     split commit n at change index i
  tm squash <a..b> [-m <msg>]        squash range a..b into a
  tm reorder <perm>                  e.g. tm reorder 1,3,2
  tm goal [<text>]                   show or set the draft's goal
  tm style                           show the style guide
  tm style --edit                    create .transmutable/style.md (template
                                     if missing) and print its path

Branch I/O:
  tm load-branch <branch>            import a branch as draft commits
       [--base <ref>] [--goal <txt>]
  tm apply [--branch X] [--force]    apply draft to a real branch
       [--discard] [--append] [--replace]

Run-at-commit:
  tm preview <n>                     materialize files at commit n into
                                     .transmutable/preview/ (detached worktree)
  tm preview --close                 remove the preview worktree

Bulk:
  tm export                          dump draft.json to stdout
  tm import                          replace draft.json from stdin
  tm abandon --yes                   delete .transmutable/

A commit reference <n> is either a 1-based index or a short id (e.g. c1234ab).
Run from anywhere inside the git repo — the CLI walks up to find the draft.
`;

// ----------------------------------------------------------------- helpers

async function pathExists(p: string): Promise<boolean> {
    try { await fs.access(p); return true; } catch { return false; }
}

async function findRoot(start: string): Promise<string> {
    let p = path.resolve(start);
    while (true) {
        if (await pathExists(path.join(p, '.transmutable'))) return p;
        if (await pathExists(path.join(p, '.git'))) return p;
        const parent = path.dirname(p);
        if (parent === p) {
            throw new Error('Not inside a git repository or transmutable draft.');
        }
        p = parent;
    }
}

function readStdin(): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        process.stdin.on('data', c => chunks.push(c as Buffer));
        process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
        process.stdin.on('error', reject);
    });
}

function commitRef(s: string): string | number {
    return /^\d+$/.test(s) ? parseInt(s, 10) : s;
}

// ----------------------------------------------------------------- commands

async function cmdInit(store: DraftStore, args: string[]) {
    let goal = '';
    let branch: string | undefined;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--branch') branch = args[++i];
        else if (!goal) goal = args[i];
    }
    if (!goal) throw new Error('Usage: tm init <goal> [--branch X]');
    const r = await store.init(goal, branch);
    console.log(`Initialized draft (base ${r.base.slice(0, 12)}, branch ${r.branch}).`);
}

async function cmdStatus(store: DraftStore) {
    const d = await store.load();
    console.log(`Goal:    ${d.goal || '(no goal)'}`);
    console.log(`Base:    ${d.base.slice(0, 12)}`);
    console.log(`Branch:  ${d.branch}`);
    console.log(`Commits: ${d.commits.length}`);
    d.commits.forEach((c, i) => {
        const n = c.changes.length;
        console.log(`  ${i + 1}. [${c.id}] ${c.message}  (${n} change${n === 1 ? '' : 's'})`);
    });
}

async function cmdLog(store: DraftStore) {
    const d = await store.load();
    if (d.commits.length === 0) { console.log('(no commits in draft)'); return; }
    d.commits.forEach((c, i) => {
        console.log(`${i + 1}. [${c.id}] ${c.message}`);
        c.changes.forEach((ch, j) => {
            const mark = ch.op === 'write' ? '+' : '-';
            console.log(`     ${j + 1}: ${mark} ${ch.path}`);
        });
    });
}

async function cmdShow(store: DraftStore, args: string[]) {
    if (args.length === 0) throw new Error('Usage: tm show <commit>');
    const d = await store.load();
    const idx = store.resolveIndex(d, commitRef(args[0]));
    const c = d.commits[idx];
    console.log(`Commit ${idx + 1} [${c.id}]: ${c.message}`);
    console.log(`(${c.changes.length} change${c.changes.length === 1 ? '' : 's'})`);
    for (const ch of c.changes) {
        if (ch.op === 'delete') {
            console.log(`\nDELETE ${ch.path}`);
        } else if (ch.op === 'write' && ch.blob) {
            const before = await store.fileStateBefore(d, idx, ch.path);
            const after = await store.readBlob(ch.blob);
            const kind = before === null ? 'CREATE' : 'MODIFY';
            console.log(`\n${kind} ${ch.path}  (${after.length} bytes, blob ${ch.blob.slice(0, 12)})`);
        }
    }
}

async function cmdCat(store: DraftStore, args: string[]) {
    if (args.length < 2) throw new Error('Usage: tm cat <commit> <path>');
    const d = await store.load();
    const idx = store.resolveIndex(d, commitRef(args[0]));
    const buf = await store.fileStateAfter(d, idx, args[1]);
    if (buf === null) throw new Error(`${args[1]} does not exist after commit ${idx + 1}`);
    process.stdout.write(buf);
}

async function cmdAdd(store: DraftStore, args: string[]) {
    let message = '';
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '-m' || args[i] === '--message') message = args[++i];
    }
    if (!message) throw new Error('Usage: tm add -m <message>');
    const id = await store.addCommit(message);
    console.log(`Added commit [${id}]: ${message}`);
}

async function cmdWrite(store: DraftStore, args: string[]) {
    if (args.length < 3) throw new Error('Usage: tm write <commit> <path> <file|->');
    const d = await store.load();
    const idx = store.resolveIndex(d, commitRef(args[0]));
    const filePath = args[1];
    const source = args[2];
    const content = source === '-' ? await readStdin() : await fs.readFile(source);
    await store.setWrite(d, idx, filePath, content);
    console.log(`Wrote ${filePath} into commit ${idx + 1} (${content.length} bytes)`);
}

async function cmdRm(store: DraftStore, args: string[]) {
    if (args.length < 2) throw new Error('Usage: tm rm <commit> <path>');
    const d = await store.load();
    const idx = store.resolveIndex(d, commitRef(args[0]));
    await store.markDelete(d.commits[idx].id, args[1]);
    console.log(`Marked ${args[1]} for deletion in commit ${idx + 1}`);
}

async function cmdUnset(store: DraftStore, args: string[]) {
    if (args.length < 2) throw new Error('Usage: tm unset <commit> <path>');
    const d = await store.load();
    const idx = store.resolveIndex(d, commitRef(args[0]));
    await store.unset(d.commits[idx].id, args[1]);
    console.log(`Removed change to ${args[1]} from commit ${idx + 1}`);
}

async function cmdReword(store: DraftStore, args: string[]) {
    if (args.length < 2) throw new Error('Usage: tm reword <commit> <message>');
    await store.reword(commitRef(args[0]), args.slice(1).join(' '));
    console.log('Reworded.');
}

async function cmdDrop(store: DraftStore, args: string[]) {
    if (args.length === 0) throw new Error('Usage: tm drop <commit>');
    const removed = await store.drop(commitRef(args[0]));
    console.log(`Dropped [${removed.id}]: ${removed.message}`);
}

async function cmdSquash(store: DraftStore, args: string[]) {
    let range = '';
    let message: string | undefined;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '-m' || args[i] === '--message') message = args[++i];
        else if (!range) range = args[i];
    }
    if (!range) throw new Error('Usage: tm squash <a..b> [-m <message>]');
    const sep = range.includes('..') ? '..' : '-';
    const [aStr, bStr] = range.split(sep);
    const a = parseInt(aStr, 10), b = parseInt(bStr, 10);
    if (!a || !b) throw new Error(`Invalid range '${range}'`);
    await store.squash(a, b, message);
    console.log(`Squashed ${a}..${b} into ${a}`);
}

async function cmdSplit(store: DraftStore, args: string[]) {
    let ref = '';
    let at: number | undefined;
    let message = '';
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--at') at = parseInt(args[++i], 10);
        else if (args[i] === '-m' || args[i] === '--message') message = args[++i];
        else if (!ref) ref = args[i];
    }
    if (!ref || at === undefined || !message) {
        throw new Error('Usage: tm split <commit> --at <i> -m <message>');
    }
    const id = await store.split(commitRef(ref), at, message);
    console.log(`Split. New commit [${id}]: ${message}`);
}

async function cmdReorder(store: DraftStore, args: string[]) {
    if (args.length === 0) throw new Error('Usage: tm reorder <perm> (e.g. 1,3,2)');
    const perm = args[0].split(',').map(s => parseInt(s.trim(), 10));
    await store.reorder(perm);
    console.log(`Reordered to ${perm.join(',')}`);
}

async function cmdGoal(store: DraftStore, args: string[]) {
    if (args.length === 0) {
        const d = await store.load();
        console.log(d.goal || '(no goal)');
        return;
    }
    const text = args.join(' ');
    await store.setGoal(text);
    console.log(`Goal: ${text}`);
}

async function cmdStyle(store: DraftStore, args: string[]) {
    if (args.includes('--edit')) {
        const p = await store.ensureStyleFile();
        console.log(p);
        return;
    }
    const text = await store.readStyle();
    if (text === null) {
        console.error('(no style guide; run `tm style --edit` to create one)');
        process.exit(1);
    }
    process.stdout.write(text);
}

async function cmdLoadBranch(store: DraftStore, args: string[]) {
    let branch = '';
    let baseRef = '';
    let goal = '';
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--base') baseRef = args[++i];
        else if (args[i] === '--goal') goal = args[++i];
        else if (!branch) branch = args[i];
    }
    if (!branch) throw new Error('Usage: tm load-branch <branch> [--base <ref>] [--goal <text>]');
    if (!baseRef) baseRef = await store.suggestBaseFor(branch);
    if (!goal) goal = `Refactor branch "${branch}"`;
    const r = await store.loadBranchAsDraft(branch, baseRef, goal, (phase, current, total) => {
        if (typeof current === 'number' && typeof total === 'number') {
            process.stderr.write(`  [${current}/${total}] ${phase}\n`);
        } else {
            process.stderr.write(`  ${phase}\n`);
        }
    });
    const skipMsg = r.skippedMerges ? ` (skipped ${r.skippedMerges} merge commit(s))` : '';
    console.log(`Loaded ${r.commits} commit(s) from ${branch} based on ${baseRef}${skipMsg}.`);
}

async function cmdApply(store: DraftStore, args: string[]) {
    let branch: string | undefined;
    let force = false, discard = false;
    let appendIfExists = false, replaceIfExists = false;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--branch') branch = args[++i];
        else if (args[i] === '--force') force = true;
        else if (args[i] === '--discard') discard = true;
        else if (args[i] === '--append') appendIfExists = true;
        else if (args[i] === '--replace') replaceIfExists = true;
    }
    const msg = await store.apply({
        branch, force, discard, appendIfExists, replaceIfExists,
        onProgress: (phase, current, total) => {
            if (typeof current === 'number' && typeof total === 'number') {
                process.stderr.write(`  [${current}/${total}] ${phase}\n`);
            } else {
                process.stderr.write(`  ${phase}\n`);
            }
        },
    });
    console.log(msg);
}

async function cmdPreview(store: DraftStore, args: string[]) {
    if (args.includes('--close')) {
        const existed = await store.previewClose();
        console.log(existed ? 'Preview closed.' : 'No preview to close.');
        return;
    }
    if (args.length === 0) {
        throw new Error('Usage: tm preview <commit> | tm preview --close');
    }
    const r = await store.preview(commitRef(args[0]));
    console.log(`Materialized state after commit ${r.index + 1}: ${r.commit.message}`);
    console.log(`Path: ${r.path}`);
    console.log();
    console.log(`Run code there:   cd "${r.path}" && <your command>`);
    console.log(`Close when done:  tm preview --close`);
}

async function cmdAbandon(store: DraftStore, args: string[]) {
    if (!args.includes('--yes')) {
        throw new Error('Pass --yes to confirm. This permanently deletes .transmutable/.');
    }
    await store.abandon();
    console.log('Draft abandoned.');
}

async function cmdExport(store: DraftStore) {
    const d = await store.load();
    process.stdout.write(JSON.stringify(d, null, 2) + '\n');
}

async function cmdImport(store: DraftStore) {
    const raw = (await readStdin()).toString('utf-8');
    const draft = JSON.parse(raw);
    for (const k of ['goal', 'base', 'branch', 'commits']) {
        if (!(k in draft)) throw new Error(`Missing key '${k}' in imported draft`);
    }
    await store.save(draft);
    console.log(`Imported draft (${draft.commits.length} commit(s))`);
}

// ----------------------------------------------------------------- dispatch

type Handler = (store: DraftStore, args: string[]) => Promise<void>;

const COMMANDS: Record<string, Handler> = {
    'init': cmdInit,
    'status': (s) => cmdStatus(s),
    'log': (s) => cmdLog(s),
    'show': cmdShow,
    'cat': cmdCat,
    'add': cmdAdd,
    'write': cmdWrite,
    'rm': cmdRm,
    'unset': cmdUnset,
    'reword': cmdReword,
    'drop': cmdDrop,
    'squash': cmdSquash,
    'split': cmdSplit,
    'reorder': cmdReorder,
    'goal': cmdGoal,
    'style': cmdStyle,
    'load-branch': cmdLoadBranch,
    'preview': cmdPreview,
    'apply': cmdApply,
    'abandon': cmdAbandon,
    'export': (s) => cmdExport(s),
    'import': (s) => cmdImport(s),
};

async function main() {
    const argv = process.argv.slice(2);
    const cmd = argv[0];
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
        process.stdout.write(HELP);
        return;
    }
    const handler = COMMANDS[cmd];
    if (!handler) {
        process.stderr.write(`Unknown command: ${cmd}\n\n`);
        process.stdout.write(HELP);
        process.exit(1);
    }
    const root = await findRoot(process.cwd());
    const store = new DraftStore(root);
    await handler(store, argv.slice(1));
}

main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`error: ${msg}\n`);
    process.exit(1);
});
