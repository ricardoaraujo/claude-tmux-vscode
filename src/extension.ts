import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as util from 'util';
import * as path from 'path';
import * as fs from 'fs';

const execFile = util.promisify(cp.execFile);

let statusBarItem: vscode.StatusBarItem;
let ctx: vscode.ExtensionContext;
let isOpening = false;
let activeClaudeSession: string | undefined;

const openTerminals = new Map<string, vscode.Terminal>();

export function activate(context: vscode.ExtensionContext) {
    ctx = context;

    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    statusBarItem.command = 'claude-tmux.openSession';
    context.subscriptions.push(statusBarItem);

    // Set initial context so the editor/title button is hidden until a Claude terminal is focused
    vscode.commands.executeCommand('setContext', 'claude-tmux.isClaudeTerminal', false);

    context.subscriptions.push(
        vscode.commands.registerCommand('claude-tmux.openSession', openSession),
        vscode.commands.registerCommand('claude-tmux.newSession', newSession),
        vscode.commands.registerCommand('claude-tmux.killSession', killSession),
        vscode.commands.registerCommand('claude-tmux.killCurrentSession', killCurrentSession),
        vscode.workspace.onDidChangeWorkspaceFolders(() => { updateStatusBar().catch(logError); }),
        vscode.window.onDidCloseTerminal(t => {
            for (const [name, terminal] of openTerminals) {
                if (terminal === t) {
                    openTerminals.delete(name);
                    updateStatusBar().catch(logError);
                    break;
                }
            }
        }),
        // Track which Claude terminal (if any) is currently active so the
        // editor/title trash button knows what to kill
        vscode.window.onDidChangeActiveTerminal(terminal => {
            if (!terminal) {
                setClaudeTerminalContext(undefined);
                return;
            }
            for (const [name, t] of openTerminals) {
                if (t === terminal) {
                    setClaudeTerminalContext(name);
                    return;
                }
            }
            setClaudeTerminalContext(undefined);
        }),
    );

    updateStatusBar().catch(logError);
}

function logError(err: unknown): void {
    console.error('[claude-tmux]', err);
}

// ── Shell helpers ─────────────────────────────────────────────────────────────

function getShell(): string {
    return vscode.env.shell || process.env.SHELL || '/bin/zsh';
}

function shellLoginFlag(shell: string): string {
    return path.basename(shell) === 'fish' ? '--login' : '-l';
}

// ── Project / session naming ──────────────────────────────────────────────────

function getProjectName(): string | undefined {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.length) return undefined;
    return folders[0].name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
}

// "customer-matchmaking-3" → "#3"
function sessionLabel(projectName: string, sessionName: string): string {
    const num = parseInt(sessionName.slice(projectName.length + 1), 10);
    return isNaN(num) ? sessionName : `#${num}`;
}

// Reverse: "#3" → "customer-matchmaking-3"
function labelToSession(projectName: string, label: string, sessions: string[]): string | undefined {
    return sessions.find(s => sessionLabel(projectName, s) === label);
}

function sortedWithLastUsed(sessions: string[], lastUsed: string | undefined): string[] {
    return [...sessions].sort((a, b) => {
        if (a === lastUsed) return -1;
        if (b === lastUsed) return 1;
        return a.localeCompare(b);
    });
}

// ── Tmux helpers ──────────────────────────────────────────────────────────────

async function listSessions(projectName: string): Promise<string[]> {
    try {
        const { stdout } = await execFile('tmux', ['list-sessions', '-F', '#{session_name}']);
        const pattern = new RegExp(`^${escapeRegExp(projectName)}-\\d+$`);
        return stdout.trim().split('\n').filter(s => s && pattern.test(s)).sort();
    } catch {
        return [];
    }
}

function nextSessionName(projectName: string, sessions: string[]): string {
    const nums = sessions
        .map(s => parseInt(s.slice(projectName.length + 1), 10))
        .filter(n => !isNaN(n));
    const next = nums.length ? Math.max(...nums) + 1 : 1;
    return `${projectName}-${next}`;
}

function findVenvDir(workspaceFolder: string): string | undefined {
    return ['.venv', 'venv']
        .map(dir => path.join(workspaceFolder, dir))
        .find(dir => fs.existsSync(path.join(dir, 'bin', 'activate')));
}

async function createSession(sessionName: string): Promise<void> {
    const shell = getShell();
    const loginFlag = shellLoginFlag(shell);
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const venvDir = workspaceFolder ? findVenvDir(workspaceFolder) : undefined;

    const claudeCmd = venvDir
        ? `env VIRTUAL_ENV='${venvDir}' PATH='${venvDir}/bin':$PATH claude`
        : 'claude';
    const cmd = `${claudeCmd}; exec ${shell} ${loginFlag}`;

    const args = ['new-session', '-d', '-s', sessionName];
    if (workspaceFolder) args.push('-c', workspaceFolder);  // start in project root
    args.push('--', shell, loginFlag, '-c', cmd);

    await execFile('tmux', args);

    try {
        // Enable mouse so scroll wheel scrolls the tmux buffer instead of being
        // passed through to the running application (which navigates input history).
        await execFile('tmux', ['set-option', '-t', sessionName, 'mouse', 'on']);
        // Suppress the tmux right-click popup, which conflicts with VS Code's own
        // context menu. unbind-key is global but harmless in this context.
        await execFile('tmux', ['unbind-key', '-T', 'root', 'MouseDown3Pane']);
    } catch {
        // Best-effort — old tmux versions may not support per-session mouse option
    }
}

function findClaudeTerminalViewColumn(): vscode.ViewColumn | undefined {
    for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
            if (tab.input instanceof vscode.TabInputTerminal) {
                return group.viewColumn;
            }
        }
    }
    return undefined;
}

function attachTerminal(sessionName: string): void {
    const shell = getShell();
    const existingColumn = findClaudeTerminalViewColumn();
    const terminal = vscode.window.createTerminal({
        name: `Claude (${sessionName})`,
        shellPath: shell,
        shellArgs: [shellLoginFlag(shell)],
        location: { viewColumn: existingColumn ?? vscode.ViewColumn.Beside },
    });
    openTerminals.set(sessionName, terminal);
    terminal.show();
    terminal.sendText(`tmux attach-session -t '${sessionName}'`);
}

// ── Session persistence ───────────────────────────────────────────────────────

function getLastSession(projectName: string): string | undefined {
    const stored = ctx.globalState.get<Record<string, string>>('lastSessions') ?? {};
    return stored[projectName];
}

async function saveLastSession(projectName: string, sessionName: string): Promise<void> {
    const stored = ctx.globalState.get<Record<string, string>>('lastSessions') ?? {};
    stored[projectName] = sessionName;
    await ctx.globalState.update('lastSessions', stored);
}

// ── Shared create-and-attach ──────────────────────────────────────────────────

async function createAndAttach(projectName: string, sessions: string[]): Promise<void> {
    const sessionName = nextSessionName(projectName, sessions);

    statusBarItem.text = '$(loading~spin) Claude: starting…';

    try {
        await createSession(sessionName);
    } catch (err) {
        const isNotFound = String(err).includes('ENOENT') || String(err).includes('command not found');
        vscode.window.showErrorMessage(
            isNotFound
                ? 'Claude: tmux not found. Install it with: brew install tmux'
                : `Claude: Could not start session. Is tmux installed?`
        );
        updateStatusBar().catch(logError);
        return;
    }

    await saveLastSession(projectName, sessionName);
    updateStatusBar(sessionName).catch(logError);
    attachTerminal(sessionName);

}

// ── Commands ──────────────────────────────────────────────────────────────────

async function openSession(): Promise<void> {
    if (isOpening) return;
    isOpening = true;
    try {
        await doOpenSession();
    } finally {
        isOpening = false;
    }
}

async function doOpenSession(): Promise<void> {
    const projectName = getProjectName();
    if (!projectName) {
        vscode.window.showErrorMessage('Claude: No workspace folder open.');
        return;
    }

    const sessions = await listSessions(projectName);

    if (sessions.length === 0) {
        await createAndAttach(projectName, sessions);
        return;
    }

    const lastUsed = getLastSession(projectName);
    const sorted = sortedWithLastUsed(sessions, lastUsed);

    const items: vscode.QuickPickItem[] = sorted.map(s => ({
        label: sessionLabel(projectName, s),
        description: openTerminals.has(s)
            ? (s === lastUsed ? 'last used' : 'active')
            : 'detached',
    }));
    items.push(
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: '+ New session' }
    );

    const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select a session to open',
    });
    if (!picked) return;

    if (picked.label === '+ New session') {
        await createAndAttach(projectName, sessions);
    } else {
        const sessionName = labelToSession(projectName, picked.label, sorted);
        if (!sessionName) return;
        await saveLastSession(projectName, sessionName);
        updateStatusBar(sessionName).catch(logError);
        if (openTerminals.has(sessionName)) {
            openTerminals.get(sessionName)?.show();
        } else {
            attachTerminal(sessionName);
        }
    }
}

async function newSession(): Promise<void> {
    if (isOpening) return;
    isOpening = true;
    try {
        const projectName = getProjectName();
        if (!projectName) {
            vscode.window.showErrorMessage('Claude: No workspace folder open.');
            return;
        }
        const sessions = await listSessions(projectName);
        await createAndAttach(projectName, sessions);
    } finally {
        isOpening = false;
    }
}

async function killSession(): Promise<void> {
    const projectName = getProjectName();
    if (!projectName) {
        vscode.window.showErrorMessage('Claude: No workspace folder open.');
        return;
    }

    const sessions = await listSessions(projectName);
    if (sessions.length === 0) {
        vscode.window.showInformationMessage('Claude: No active sessions.');
        return;
    }

    let toKill: string[];

    if (sessions.length === 1) {
        // Single session: skip picker, go straight to confirmation
        const label = sessionLabel(projectName, sessions[0]);
        const confirmed = await vscode.window.showWarningMessage(
            `Kill Claude session ${label}?`,
            { modal: true },
            'Kill'
        );
        if (confirmed !== 'Kill') return;
        toKill = sessions;
    } else {
        // Multiple sessions: picker with active/detached indicators
        const lastUsed = getLastSession(projectName);
        const sorted = sortedWithLastUsed(sessions, lastUsed);

        const items: vscode.QuickPickItem[] = sorted.map(s => ({
            label: sessionLabel(projectName, s),
            description: openTerminals.has(s) ? 'active' : 'detached',
        }));
        items.push(
            { label: '', kind: vscode.QuickPickItemKind.Separator },
            { label: `Kill all ${sessions.length} sessions` }
        );

        const picked = await vscode.window.showQuickPick(items, {
            placeHolder: 'Select a session to kill',
        });
        if (!picked) return;

        if (picked.label === `Kill all ${sessions.length} sessions`) {
            const confirmed = await vscode.window.showWarningMessage(
                `Kill all ${sessions.length} Claude sessions for this project?`,
                { modal: true },
                'Kill All'
            );
            if (confirmed !== 'Kill All') return;
            toKill = sessions;
        } else {
            const sessionName = labelToSession(projectName, picked.label, sorted);
            if (!sessionName) return;
            toKill = [sessionName];
        }
    }

    for (const s of toKill) {
        try {
            await execFile('tmux', ['kill-session', '-t', s]);
            openTerminals.get(s)?.dispose();
            openTerminals.delete(s);
        } catch (err) {
            vscode.window.showErrorMessage(`Claude: Failed to kill session — ${err}`);
        }
    }

    updateStatusBar().catch(logError);

}

async function killCurrentSession(): Promise<void> {
    if (!activeClaudeSession) return;
    const projectName = getProjectName();
    const label = projectName ? sessionLabel(projectName, activeClaudeSession) : activeClaudeSession;

    const confirmed = await vscode.window.showWarningMessage(
        `Kill Claude session ${label}?`,
        { modal: true },
        'Kill'
    );
    if (confirmed !== 'Kill') return;

    const sessionName = activeClaudeSession;
    try {
        await execFile('tmux', ['kill-session', '-t', sessionName]);
        openTerminals.get(sessionName)?.dispose();
        openTerminals.delete(sessionName);
    } catch (err) {
        vscode.window.showErrorMessage(`Claude: Failed to kill session — ${err}`);
    }

    updateStatusBar().catch(logError);
}

function setClaudeTerminalContext(sessionName: string | undefined): void {
    activeClaudeSession = sessionName;
    vscode.commands.executeCommand('setContext', 'claude-tmux.isClaudeTerminal', sessionName !== undefined);
}

// ── Status bar ────────────────────────────────────────────────────────────────

async function updateStatusBar(knownSession?: string): Promise<void> {
    const projectName = getProjectName();
    if (!projectName) {
        statusBarItem.hide();
        return;
    }

    const sessions = await listSessions(projectName);

    if (sessions.length === 0) {
        statusBarItem.text = '$(terminal) Claude';
        statusBarItem.tooltip = 'Open Claude in a new tmux session';
    } else {
        const lastUsed = knownSession ?? getLastSession(projectName);
        const current = lastUsed && sessions.includes(lastUsed) ? lastUsed : sessions[0];

        const detachedCount = sessions.filter(s => !openTerminals.has(s)).length;
        const activeCount = sessions.length - detachedCount;

        const countBadge = sessions.length > 1 ? ` $(circle-filled) ${sessions.length}` : '';
        statusBarItem.text = `$(terminal) Claude ${sessionLabel(projectName, current)}${countBadge}`;

        const parts: string[] = [];
        if (activeCount > 0) parts.push(`${activeCount} active`);
        if (detachedCount > 0) parts.push(`${detachedCount} detached`);
        statusBarItem.tooltip = `${parts.join(', ')} — click to switch`;
    }

    statusBarItem.show();
}

// ── Utils ─────────────────────────────────────────────────────────────────────

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function deactivate() {}
