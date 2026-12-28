import {
	Notice, Plugin, addIcon
} from 'obsidian';
import { simpleGit, SimpleGit, StatusResult } from 'simple-git';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { syncVault } from './src/sync';
import { initialSyncState, shouldRun, nextSyncState } from './src/syncState';
import { filterConflictCopies } from './src/conflict';
import { syncMasterRules, SyncMasterRulesResult } from './src/link';
import { migrateLegacyRulePath } from './src/ruleMigration';
import { SetupWizardModal } from './src/modals/SetupWizardModal';
import { BrainManagerModal } from './src/modals/BrainManagerModal';
import { CreateIssueModal } from './src/modals/CreateIssueModal';
import { SecurityAlertModal } from './src/modals/SecurityAlertModal';

import { AgenticVaultSettingTab } from './src/settings/AgenticVaultSettingTab';
import { stripBom } from './src/util';



// ─────────────────────────────────────────────
// Types & Interfaces
// ─────────────────────────────────────────────

import { AIToolConfig, AgenticVaultSettings, AgenticVaultSecrets } from './src/types';

const DEFAULT_AI_TOOLS: AIToolConfig[] = [
	{ id: 'gemini',    name: 'Antigravity / Gemini', windowsPath: '.gemini/config',             unixPath: '.gemini/config',                 enabled: true  },
	{ id: 'claude',    name: 'Claude Code',           windowsPath: '.claude',                    unixPath: '.claude',                        enabled: true  },
	{ id: 'cursor',    name: 'Cursor',                windowsPath: 'AppData/Roaming/Cursor/User', unixPath: '.cursor',                        enabled: false },
	{ id: 'windsurf',  name: 'Windsurf',              windowsPath: 'AppData/Roaming/Windsurf/User', unixPath: '.windsurf',                   enabled: false },
	{ id: 'vscode',    name: 'VS Code / Copilot',     windowsPath: 'AppData/Roaming/Code/User',  unixPath: '.config/Code/User',              enabled: false },
];

const DEFAULT_SETTINGS: AgenticVaultSettings = {
	gitAutoPush: true,
	syncIntervalMinutes: 1,
	commitMessageFormat: 'docs: update AI memory & rules (auto)',
	ruleFilePath: 'AI-Brain/Rules.md',
	vaultBrainFolder: 'AI-Brain',
	aiTools: DEFAULT_AI_TOOLS,
	skillsFolder: 'AI-Agent-System/skills',
	scriptsFolder: 'AI-Agent-System/scripts',
	allowPublicRemote: false,
	scanSecrets: true,
	allowedPaths: '',
	excludedSyncPaths: '',
	includedSyncPaths: '',
	dismissedWhitelistSuggestions: [],
};

const DEFAULT_SECRETS: AgenticVaultSecrets = {
	openAIApiKey: '',
	githubToken: '',
	geminiApiKey: '',
	anthropicApiKey: '',
};

// ─────────────────────────────────────────────
// Helper: resolve ~ paths & get vault path
// ─────────────────────────────────────────────

import { getVaultPath } from './src/obsidian-util';

// ─────────────────────────────────────────────
// Main Plugin
// ─────────────────────────────────────────────

export default class AgenticVaultPlugin extends Plugin {
	declare settings: AgenticVaultSettings;
	localState: import('./src/types').LocalState = { deviceName: os.hostname(), syncState: initialSyncState };
	declare secrets: AgenticVaultSecrets;
	git: SimpleGit;
	initPromise: Promise<void> | null = null;
	syncIntervalId: number | null = null;
	ruleSyncTimer: number | null = null;
	statusBarEl: HTMLElement;

	onload(): void {
		this.initPromise = this.initialize().catch(err => {
			const msg = err instanceof Error ? err.message : String(err);
			console.error("Agentic Vault Init Error:", err);
			new Notice("Agentic Vault failed to load: " + msg, 10000);
		});
	}

	private async initialize(): Promise<void> {
		await this.loadSettings();

		const vaultPath = getVaultPath(this.app);
		this.git = simpleGit(vaultPath);
		
		await this.ensureGitignore(vaultPath);
		this.syncRulesToTools(vaultPath);

		const scheduleRuleSync = (file: { path: string }): void => {
			if (file.path !== this.settings.ruleFilePath.replace(/\\/g, '/')) return;
			if (this.ruleSyncTimer !== null) window.clearTimeout(this.ruleSyncTimer);
			this.ruleSyncTimer = window.setTimeout(() => {
				this.ruleSyncTimer = null;
				this.syncRulesToTools(vaultPath);
			}, 300);
		};
		this.registerEvent(this.app.vault.on('modify', scheduleRuleSync));
		this.registerEvent(this.app.vault.on('create', scheduleRuleSync));

		// Status bar
		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.setText('⟳ Agentic Vault');

		// Ribbon — force sync
		this.addRibbonIcon('git-commit-vertical', 'Force Git Sync', () => {
			void this.performDynamicCommit(false, true);
		});

		// Ribbon — setup wizard
		addIcon('laptop-2', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>');
		this.addRibbonIcon('laptop-2', 'New Machine Setup', () => {
			new SetupWizardModal(this.app, this).open();
		});

		// Commands
		this.addCommand({ id: 'force-sync',         name: 'Force Git Sync (Commit & Push)',  callback: () => { void this.performDynamicCommit(false, true); } });
		this.addCommand({ id: 'open-brain-manager', name: 'Open AI Brain Manager',            callback: () => { new BrainManagerModal(this.app, this).open(); } });
		this.addCommand({ id: 'create-github-issue',name: 'Create GitHub Issue (IDD)',        callback: () => { new CreateIssueModal(this.app, this).open(); } });
		this.addCommand({ id: 'setup-wizard',        name: 'New Machine Setup Wizard',        callback: () => { new SetupWizardModal(this.app, this).open(); } });

		this.addSettingTab(new AgenticVaultSettingTab(this.app, this));
		this.startAutoSync();
		new Notice("✅ Agentic Vault Loaded Successfully!", 5000);

		await this.verifyPauseState(vaultPath);
		void this.updateStatusBar();
	}

	private async verifyPauseState(vaultPath: string): Promise<void> {
		if (!this.localState.syncState.paused) return;
		const r = this.localState.syncState.pauseReason;
		if (r === 'not-a-repo') {
			if (await this.git.checkIsRepo()) this.clearPause();
		} else if (r === 'no-remote') {
			if ((await this.git.getRemotes()).length > 0) this.clearPause();
		} else if (r === 'rebase-in-progress') {
			if (!fs.existsSync(path.join(vaultPath, '.git', 'rebase-merge')) && !fs.existsSync(path.join(vaultPath, '.git', 'rebase-apply'))) this.clearPause();
		} else if (r === 'conflict') {
			if ((await this.git.status()).conflicted.length === 0) this.clearPause();
		}
	}

	private clearPause(): void {
		this.localState.syncState.paused = false;
		this.localState.syncState.pauseReason = undefined;
		this.localState.syncState.lastNoticeKey = undefined;
		void this.saveSettings();
	}


	private async ensureGitignore(vaultPath: string): Promise<void> {
		const gitignorePath = path.join(vaultPath, '.gitignore');
		const brain = this.settings.vaultBrainFolder || 'AI-Brain';
		const rules = [
			`${this.app.vault.configDir}/*`,
			'/workspace.json',
			'/workspace-mobile.json',
			'node_modules/',
			'.DS_Store',
			`${this.app.vault.configDir}/plugins/agentic-vault/secrets.json`,
			`${this.app.vault.configDir}/plugins/agentic-vault/local-state.json`,
			// ZERO-TRUST ARCHITECTURE FOR AI-BRAIN
			`${brain}/**/*`,
			`!${brain}/**/`,
			// ZERO-TRUST ARCHITECTURE FOR SKILLS FOLDER
			`${this.settings.skillsFolder}/**/*`,
			`!${this.settings.skillsFolder}/**/`,
			`!${this.settings.skillsFolder}/**/*.md`,
			// AUTOMATIC WHITELIST (Pure text, safe instructions)
			`!/${this.settings.ruleFilePath}`,
			`!${brain}/**/skills/**`,
			`!${brain}/**/.agents/skills/**`,
			`!${brain}/**/CLAUDE.md`,
			`!${brain}/**/GEMINI.md`,
			`!${brain}/**/.cursorrules`,
			`!${brain}/**/.cursor/rules/**`,
			`!${brain}/**/copilot-instructions.md`,
			`!${brain}/**/CONVENTIONS.md`,
			`!${brain}/**/.windsurfrules`,
			// HARD BLACKLIST (Always blocked even if someone whitelists them by mistake)
			`${brain}/**/*[oO][aA][uU][tT][hH]*`,
			`${brain}/**/*[tT][oO][kK][eE][nN]*`,
			`${brain}/**/*[sS][eE][cC][rR][eE][tT]*`,
			`${brain}/**/credentials`,
			`${brain}/**/.env*`,
			`${brain}/**/*.key`,
			`${brain}/**/*.pem`,
			`${brain}/**/*.p12`,
			`${brain}/**/*.pfx`,
			`${brain}/**/id_rsa*`
		];
		try {
			let content = '';
			let changed = false;
			if (fs.existsSync(gitignorePath)) {
				const raw = fs.readFileSync(gitignorePath, 'utf8');
				content = stripBom(raw);
				changed = content !== raw;
			}
			
        const includedPaths = this.settings.includedSyncPaths.split('\n').map(p => p.trim()).filter(Boolean);
        for (const p of includedPaths) {
            rules.push(`!${p}`);
        }

			const existingLines = new Set(content.split(/\r?\n/).map(l => l.trim()));
			for (const rule of rules) {
				if (!existingLines.has(rule)) {
					content += (content.endsWith('\n') || content === '' ? '' : '\n') + rule + '\n';
					changed = true;
				}
			}
			if (changed) {
				fs.writeFileSync(gitignorePath, content, 'utf8');
				new Notice('Agentic Vault Security Update: Zero-Trust mode activated for AI-Brain. Unapproved files will no longer sync.', 10000);
			}
			
		} catch (e) {
			console.error("Failed to update .gitignore", e);
			new Notice("Failed to update .gitignore. Check console.");
		}
	}

	onunload(): void {
		if (this.syncIntervalId !== null) {
			window.clearInterval(this.syncIntervalId);
		}
		if (this.ruleSyncTimer !== null) {
			window.clearTimeout(this.ruleSyncTimer);
			this.ruleSyncTimer = null;
		}
	}

	syncRulesToTools(vaultPath: string): SyncMasterRulesResult {
		try {
			if (!this.localState.ruleTargetHashes) this.localState.ruleTargetHashes = {};
			const res = syncMasterRules(
				vaultPath,
				this.settings.ruleFilePath,
				this.settings.aiTools,
				this.settings.vaultBrainFolder,
				undefined,
				{ lastWrittenHashes: this.localState.ruleTargetHashes },
			);
			if (res.hashesChanged) {
				void this.saveLocalState();
			}
			if (res.backedUpPaths && res.backedUpPaths.length > 0) {
				const names = res.backedUpPaths.map(p => path.basename(p)).join(', ');
				new Notice(`ℹ️ Agentic Vault: Backed up local rule edits before syncing Rules.md (${names}).`, 10000);
			}
			if (res.failedCount && res.failedCount > 0) {
				new Notice(`⚠️ Agentic Vault: Failed to sync master rules to ${res.failedCount} AI tool target(s). Check console for details.`, 8000);
			}
			return res;
		} catch (err) {
			console.error('Failed to sync master rules to AI tools:', err);
			return { linkedCount: 0, error: err instanceof Error ? err.message : String(err) };
		}
	}

	startAutoSync(): void {
		if (this.syncIntervalId !== null) {
			window.clearInterval(this.syncIntervalId);
			this.syncIntervalId = null;
		}
		if (this.settings.gitAutoPush && this.settings.syncIntervalMinutes > 0) {
			// Perform an initial sync 5 seconds after startup to fetch remote changes immediately
			window.setTimeout(() => {
				void this.performDynamicCommit(true);
			}, 5000);

			this.syncIntervalId = window.setInterval(() => {
				void this.performDynamicCommit(true);
			}, this.settings.syncIntervalMinutes * 60 * 1000);
			this.registerInterval(this.syncIntervalId);
		}
	}

	async updateStatusBar(transitionStatus?: string): Promise<void> {
		try {
			const status: StatusResult = await this.git.status();
			const branch = status.current ?? 'unknown';
			const ahead  = status.ahead;
			const behind = status.behind;
			const dirty  = status.files.length;
			
			const copies = filterConflictCopies(status.files.map(f => f.path));

			let text = `☁ ${branch}`;
			
			if (transitionStatus) {
				text += ` ${transitionStatus}`;
			} else if (this.localState.syncState.paused) {
				text += ` ⏸ paused`;
			} else if (this.lastErrorMsg) {
				text += ` ⚠️ Error`;
			} else if (copies.length > 0) {
				text += ` · ${copies.length} conflict cop${copies.length === 1 ? 'y' : 'ies'}`;
			} else {
				if (ahead)  text += ` ↑${ahead}`;
				if (behind) text += ` ↓${behind}`;
				if (dirty)  text += ` ✎${dirty}`;
			}
			this.statusBarEl.setText(text);
		} catch {
			this.statusBarEl.setText('☁ git?');
		}
	}

	async loadSettings(): Promise<void> {
		const saved = await this.loadData() as Partial<AgenticVaultSettings & AgenticVaultSecrets> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
		const savedTools = saved?.aiTools ?? [];
		this.settings.aiTools = DEFAULT_AI_TOOLS.map(def => {
			const found = savedTools.find(t => t.id === def.id);
			return found ? { ...def, ...found } : { ...def };
		});

		// Migrate the legacy per-tool master rule to the single canonical vault rule.
		let settingsMigrated = false;
		try {
			settingsMigrated = migrateLegacyRulePath(this.settings, getVaultPath(this.app));
		} catch {
			// A lightweight test adapter may not expose a filesystem base path.
		}

		try {
			const secretsPath = this.manifest.dir + '/secrets.json';
			if (await this.app.vault.adapter.exists(secretsPath)) {
				const data = await this.app.vault.adapter.read(secretsPath);
				this.secrets = Object.assign({}, DEFAULT_SECRETS, JSON.parse(data) as Partial<AgenticVaultSecrets>);
			} else {
				this.secrets = Object.assign({}, DEFAULT_SECRETS);
			}
		} catch {
			this.secrets = Object.assign({}, DEFAULT_SECRETS);
		}

		try {
			const localStatePath = this.manifest.dir + '/local-state.json';
			if (await this.app.vault.adapter.exists(localStatePath)) {
				const data = await this.app.vault.adapter.read(localStatePath);
				const parsed = JSON.parse(data) as Record<string, unknown>;
				if (typeof parsed.deviceName === 'string') this.localState.deviceName = parsed.deviceName;
				if (parsed.syncState && typeof parsed.syncState === 'object') this.localState.syncState = parsed.syncState as import('./src/syncState').SyncState;
				if (parsed.ruleTargetHashes && typeof parsed.ruleTargetHashes === 'object') {
					const clean: Record<string, string> = {};
					for (const [k, v] of Object.entries(parsed.ruleTargetHashes as Record<string, unknown>)) {
						if (typeof v === 'string') clean[k] = v;
					}
					this.localState.ruleTargetHashes = clean;
				}
			}
		} catch {
			// ignore
		}

		let migratedState = false;
		if (saved) {
			const savedRecord = saved as Record<string, unknown>;
			if (savedRecord.deviceName !== undefined) {
				this.localState.deviceName = savedRecord.deviceName as string;
				delete savedRecord.deviceName;
				migratedState = true;
			}
			if (savedRecord.syncState !== undefined) {
				this.localState.syncState = savedRecord.syncState as import('./src/syncState').SyncState;
				delete savedRecord.syncState;
				migratedState = true;
			}
		}
		
		// Migration: Move any legacy secrets from data.json to secrets.json
		let migrated = false;
		if (saved) {
			for (const key of Object.keys(DEFAULT_SECRETS) as Array<keyof AgenticVaultSecrets>) {
				if (saved[key] !== undefined) {
					this.secrets[key] = saved[key];
					delete (this.settings as unknown as Record<string, unknown>)[key as string];
					migrated = true;
				}
			}
		}
		if (migrated || migratedState || settingsMigrated) {
			await this.saveSettings();
		}
	}

	async saveLocalState(): Promise<void> {
		try {
			const localStatePath = this.manifest.dir + '/local-state.json';
			await this.app.vault.adapter.write(localStatePath, JSON.stringify(this.localState, null, 2));
		} catch (e) {
			console.error('Failed to save local state', e);
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		try {
			const secretsPath = this.manifest.dir + '/secrets.json';
			await this.app.vault.adapter.write(secretsPath, JSON.stringify(this.secrets, null, 2));

			const localStatePath = this.manifest.dir + '/local-state.json';
			await this.app.vault.adapter.write(localStatePath, JSON.stringify(this.localState, null, 2));
		} catch (e) {
			console.error('Failed to save secrets', e);
		}
	}

	isSyncing = false;
	lastErrorMsg: string | null = null;

	async performDynamicCommit(silent: boolean = false, manual: boolean = false): Promise<void> {
		try {
			// Wait for initialization to finish before doing anything.
			if (this.initPromise) { await this.initPromise; }
			if (!shouldRun(this.localState.syncState, { manual, isSyncing: this.isSyncing })) return;
			this.isSyncing = true;
			const vaultPath = getVaultPath(this.app);
			const result = await syncVault(this.git, {
				vaultPath,
				commitMessage: this.settings.commitMessageFormat,
				autoPush: this.settings.gitAutoPush,
				allowPublicRemote: this.settings.allowPublicRemote,
				scanSecrets: this.settings.scanSecrets,
				allowedPaths: this.settings.allowedPaths.split('\n').map(p => p.trim()).filter(Boolean),
				excludedPaths: this.settings.excludedSyncPaths.split('\n').map(p => p.trim()).filter(Boolean),
				includedPaths: this.settings.includedSyncPaths.split('\n').map(p => p.trim()).filter(Boolean),
				device: this.localState.deviceName,
			});

			const transition = nextSyncState(this.localState.syncState, result, { manual });
			this.localState.syncState = transition.state;
			
			// Sync master rule copies after git pull (skip during unresolved conflicts/rebase)
			if (result.status !== 'conflict' && result.status !== 'rebase-in-progress') {
				this.syncRulesToTools(vaultPath);
			}
			await this.saveSettings();

			if (result.status === 'secrets-found' && 'findings' in result && result.findings && result.findings.length > 0) {
				console.error('Agentic Vault - Secrets blocked from commit:\n', result.findings);
				if (manual || transition.notice !== null) {
					new SecurityAlertModal(this.app, this.git, {
						vaultPath,
						findings: result.findings,
						hasUnpushedSecrets: result.hasUnpushedSecrets,
						onResolved: () => {
							this.clearPause();
							void this.updateStatusBar();
						},
					}).open();
				}
			}

			if (transition.notice && (!silent || manual)) {
				new Notice(transition.notice, 15000);
			} 
			if (result.skippedByAllowlist && result.skippedByAllowlist.length > 0) {
				new Notice('⚠️ Secret Scanner: ' + result.skippedByAllowlist.length + ' file(s) bypassed via allowlist.', 10000);
			}

			if (result.status === 'ok' && !silent) {
				if (result.pushed) new Notice('🚀 Pushed to GitHub!');
				else if (result.committed) new Notice('✓ Changes committed.');
				else new Notice('Agentic Vault: Nothing to commit.');
			}
			
			void this.updateStatusBar(transition.statusText);
		} catch (e) {
			console.error(e);
			const msg = e instanceof Error ? e.message : String(e);
			new Notice('Agentic Vault Sync Error: ' + msg, 10000);
		} finally {
			this.isSyncing = false;
		}
	}
}

