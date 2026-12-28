import { App, Modal, PluginSettingTab, Setting, SettingDefinitionRender, SettingGroup, Notice } from 'obsidian';
import * as fs from 'fs';
import * as path from 'path';
import AgenticVaultPlugin from '../../main';
import { BrainManagerModal } from '../modals/BrainManagerModal';
import { SetupWizardModal } from '../modals/SetupWizardModal';
import { resetManagedLinks } from '../link';
import * as os from 'os';
import { getVaultPath } from '../obsidian-util';

class ConfirmUnlinkModal extends Modal {
	private onConfirm: () => void;

	constructor(app: App, onConfirm: () => void) {
		super(app);
		this.onConfirm = onConfirm;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('agentic-vault-modal');
		contentEl.createEl('h2', { text: '🔓 Unlink Machine Links' });
		contentEl.createEl('p', {
			text: 'This removes only OS symlinks/junctions managed by Agentic Vault (~/.agents/skills and ~/.agents/scripts) that point into this vault. None of your vault files will be deleted.',
		});
		new Setting(contentEl)
			.addButton(btn => btn
				.setButtonText('Unlink Now')
				.setCta()
				.onClick(() => {
					this.close();
					this.onConfirm();
				}))
			.addButton(btn => btn
				.setButtonText('Cancel')
				.onClick(() => this.close()));
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

class AgenticVaultSettingTab extends PluginSettingTab {
	plugin: AgenticVaultPlugin;
	remoteUrlInput = '';

	constructor(app: App, plugin: AgenticVaultPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	update(): void {
		this.containerEl.empty();
		this.containerEl.addClass("agentic-vault-settings");
		super.update();
	}

	getSettingDefinitions(): SettingDefinitionRender[] {
		const vaultPath = getVaultPath(this.app);
		const isGitRepo = fs.existsSync(path.join(vaultPath, '.git'));
		const defs: SettingDefinitionRender[] = [];

		defs.push({
			name: '⚙️ Git & Sync',
			desc: isGitRepo ? '✅ Vault is connected to Git.' : '⚠️ Not a Git repository yet. Add a GitHub URL and click Initialize.',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setHeading().setName('⚙️ Git & Sync');
				setting.settingEl.classList.add('av-setting-margin-top');

				const frag = createFragment((f) => {
					createEl('p', {
						text: isGitRepo ? '✅ Vault is connected to Git.' : '⚠️ Not a Git repository yet. Add a GitHub URL and click Initialize.',
						cls: `av-status-msg ${isGitRepo ? 'av-status-success' : 'av-status-error'}`,
						parent: f
					});
				});
				setting.setDesc(frag);
			}
		});

		defs.push({
			name: 'GitHub Remote URL',
			desc: isGitRepo ? 'Update your repository URL.' : 'Paste your empty GitHub repo URL to connect.',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('GitHub Remote URL')
					.setDesc(isGitRepo ? 'Update your repository URL.' : 'Paste your empty GitHub repo URL to connect.')
					.addText(t => t.setPlaceholder('https://github.com/user/repo.git').onChange(v => { this.remoteUrlInput = v; }));
			}
		});

		defs.push({
			name: isGitRepo ? 'Update Remote URL' : 'Initialize Repository',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName(isGitRepo ? 'Update Remote URL' : 'Initialize Repository')
					.addButton(btn => btn
						.setButtonText(isGitRepo ? '🔗 Update Remote' : '🚀 Initialize & Connect')
						.setCta()
						.onClick(async () => {
							try {
								if (!isGitRepo) {
									await this.plugin.git.init();
									await this.plugin.git.checkoutLocalBranch('main');
								}
								if (this.remoteUrlInput) {
									try {
										await this.plugin.git.remote(['set-url', 'origin', this.remoteUrlInput]);
									} catch {
										await this.plugin.git.addRemote('origin', this.remoteUrlInput);
									}
								}
								new Notice('✅ Git setup complete!');
								this.update();
							} catch (err: unknown) {
								new Notice('Failed to init Git. Check console.');
								console.error(err);
							}
						}));
				setting.settingEl.classList.add('av-divider-bottom');
			}
		});

		defs.push({
			name: 'AI Brain Manager',
			desc: 'Open the visual editor for your AI rules.',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('AI Brain Manager')
					.setDesc('Open the visual editor for your AI rules.')
					.addButton(btn => btn.setButtonText('🧠 Open Editor').setCta().onClick(() => {
						new BrainManagerModal(this.app, this.plugin).open();
					}));
			}
		});

		defs.push({
			name: 'Auto Sync (Pull & Push)',
			desc: 'Automatically pull, commit, and push changes to GitHub.',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Auto Sync (Pull & Push)')
					.setDesc('Automatically pull, commit, and push changes to GitHub.')
					.addToggle(t => t.setValue(this.plugin.settings.gitAutoPush).onChange(async v => {
						this.plugin.settings.gitAutoPush = v;
						await this.plugin.saveSettings();
						this.plugin.startAutoSync();
					}));
			}
		});

		defs.push({
			name: 'Allow Public Remote',
			desc: 'DANGER: Allow syncing even if the GitHub repository is public. This may expose your AI secrets.',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Allow Public Remote')
					.setDesc('DANGER: Allow syncing even if the GitHub repository is public. This may expose your AI secrets.')
					.addToggle(t => t.setValue(this.plugin.settings.allowPublicRemote).onChange(async v => {
						this.plugin.settings.allowPublicRemote = v;
						await this.plugin.saveSettings();
						this.update();
					}));
			}
		});

		defs.push({
			name: 'Enable Secret Scanner',
			desc: 'Block commits if secrets (API keys, .env) are detected. Can be disabled independently of other settings — if you disable this, ensure you have an alternative safeguard (e.g. GitHub push protection).',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Enable Secret Scanner')
					.setDesc('Block commits if secrets (API keys, .env) are detected. Can be disabled independently of other settings — if you disable this, ensure you have an alternative safeguard (e.g. GitHub push protection).')
					.addToggle(t => {
						t.setValue(this.plugin.settings.scanSecrets).onChange(async v => {
							this.plugin.settings.scanSecrets = v;
							await this.plugin.saveSettings();
							if (!v) {
								new Notice(
									'⚠️ Secret scanner disabled. Pre-commit scanning is now OFF. ' +
									'Ensure you have an alternative safeguard (e.g. GitHub push protection) before syncing.',
									8000
								);
							}
						});
					});
			}
		});

		defs.push({
			name: 'Allowed Secret Paths (Allowlist)',
			desc: 'Files matching these relative paths will bypass the secret scanner even if they trigger a rule (e.g., config/.npmrc). Enter one path per line.',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Allowed Secret Paths (Allowlist)')
					.setDesc('Files matching these relative paths will bypass the secret scanner even if they trigger a rule (e.g., config/.npmrc). Enter one path per line.')
					.addTextArea(text => text
						.setPlaceholder('config/.npmrc\ntest.env')
						.setValue(this.plugin.settings.allowedPaths)
						.onChange(async (value) => {
							this.plugin.settings.allowedPaths = value;
							await this.plugin.saveSettings();
						}));
			}
		});

		defs.push({
			name: 'Auto-Sync Interval (minutes)',
			desc: 'How often to sync. Set to 0 to disable.',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Auto-Sync Interval (minutes)')
					.setDesc('How often to sync. Set to 0 to disable.')
					.addText(t => t.setPlaceholder('1').setValue(String(this.plugin.settings.syncIntervalMinutes)).onChange(async v => {
						const n = parseInt(v);
						if (!isNaN(n) && n >= 0) {
							this.plugin.settings.syncIntervalMinutes = n;
							await this.plugin.saveSettings();
							this.plugin.startAutoSync();
						}
					}));
			}
		});

		defs.push({
			name: 'Excluded Sync Paths',
			desc: 'List of folders/files to exclude from git add (one per line, e.g. Private/).',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Excluded Sync Paths')
					.setDesc('List of folders/files to exclude from git add (one per line, e.g. Private/).')
					.addTextArea(t => {
						t.setPlaceholder('Private/\nSecrets/');
						t.setValue(this.plugin.settings.excludedSyncPaths);
						t.onChange(async v => {
							this.plugin.settings.excludedSyncPaths = v;
							await this.plugin.saveSettings();
						});
					});
			}
		});

		defs.push({
			name: 'Included Sync Paths (Whitelist Mode)',
			desc: 'If you excluded an entire folder above (e.g. AI-Brain/), list specific files/folders inside it to whitelist (one per line, e.g. AI-Brain/Rules.md). These will be enforced via .gitignore.',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Included Sync Paths (Whitelist)')
					.setDesc('Whitelist specific paths that were ignored by an excluded folder (one per line, e.g. AI-Brain/Rules.md).')
					.addTextArea(t => {
						t.setPlaceholder('AI-Brain/Rules.md\nAI-Brain/plugins/');
						t.setValue(this.plugin.settings.includedSyncPaths);
						t.onChange(async v => {
							this.plugin.settings.includedSyncPaths = v;
							await this.plugin.saveSettings();
						});
					})
					.addButton(btn => btn.setButtonText('🔄 Reset Dismissed').setTooltip('Reset the list of skipped whitelist suggestions so they appear in the Setup Wizard again.').onClick(async () => {
						this.plugin.settings.dismissedWhitelistSuggestions = [];
						await this.plugin.saveSettings();
						new Notice('Dismissed suggestions reset. Run the Setup Wizard again to see them.');
					}));
			}
		});

		defs.push({
			name: 'Default Commit Message',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Default Commit Message')
					.addText(t => t.setValue(this.plugin.settings.commitMessageFormat).onChange(async v => {
						this.plugin.settings.commitMessageFormat = v;
						await this.plugin.saveSettings();
					}));
			}
		});

		defs.push({
			name: 'Device Name',
			desc: 'Used to identify this device in conflict resolution copies (e.g. .conflict-local-[deviceName]-2024...).',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Device Name')
					.setDesc('Used to identify this device in conflict resolution copies (e.g. .conflict-local-[deviceName]-2024...).')
					.addText(t => t.setPlaceholder(os.hostname()).setValue(this.plugin.localState.deviceName).onChange(async v => {
						this.plugin.localState.deviceName = v || os.hostname();
						await this.plugin.saveSettings();
					}));
			}
		});

		defs.push({
			name: 'Brain File Path',
			desc: 'Markdown file where AI rules are stored (e.g. AI-Brain/GEMINI.md or AI-Brain/CLAUDE.md)',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Brain File Path')
					.setDesc('Markdown file where AI rules are stored (e.g. AI-Brain/gemini/GEMINI.md)')
					.addText(t => t.setPlaceholder('AI-Brain/Rules.md').setValue(this.plugin.settings.ruleFilePath).onChange(async v => {
						this.plugin.settings.ruleFilePath = v;
						await this.plugin.saveSettings();
					}));
			}
		});

		defs.push({
			name: '🖥️ New Machine Setup',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setHeading().setName('🖥️ New Machine Setup');
			}
		});

		defs.push({
			name: 'Run Setup Wizard',
			desc: 'Create all symlinks for skills, scripts, and AI tools on this machine.',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Run Setup Wizard')
					.setDesc('Create all symlinks for skills, scripts, and AI tools on this machine.')
					.addButton(btn => btn.setButtonText('🚀 Open Wizard').setCta().onClick(() => {
						new SetupWizardModal(this.app, this.plugin).open();
					}));
			}
		});

		defs.push({
			name: 'Reset / Unlink Machine Links',
			desc: 'Safely remove ~/.agents/skills and ~/.agents/scripts links pointing into this vault without deleting vault files.',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Reset / Unlink Machine Links')
					.setDesc('Safely remove ~/.agents/skills and ~/.agents/scripts links pointing into this vault without deleting vault files.')
					.addButton(btn => btn.setButtonText('🔓 Unlink Links').onClick(() => {
						new ConfirmUnlinkModal(this.app, () => {
							try {
								const res = resetManagedLinks(vaultPath, {
									skillsFolder: this.plugin.settings.skillsFolder,
									scriptsFolder: this.plugin.settings.scriptsFolder,
								});
								new Notice(`Unlinked ${res.removedCount} link(s) (${res.skippedCount} skipped). Your vault files were not touched.`, 8000);
							} catch (err: unknown) {
								const msg = err instanceof Error ? err.message : String(err);
								console.error('Failed to unlink managed links:', err);
								new Notice('Failed to unlink links: ' + msg, 10000);
							}
						}).open();
					}));
			}
		});

		defs.push({
			name: 'Skills Folder (in Vault)',
			desc: 'Will be linked to ~/.agents/skills',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Skills Folder (in Vault)')
					.setDesc('Will be linked to ~/.agents/skills')
					.addText(t => t.setPlaceholder('AI-Agent-System/skills').setValue(this.plugin.settings.skillsFolder).onChange(async v => {
						this.plugin.settings.skillsFolder = v;
						await this.plugin.saveSettings();
					}));
			}
		});

		defs.push({
			name: 'Scripts Folder (in Vault)',
			desc: 'Will be linked to ~/.agents/scripts',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setName('Scripts Folder (in Vault)')
					.setDesc('Will be linked to ~/.agents/scripts')
					.addText(t => t.setPlaceholder('AI-Agent-System/scripts').setValue(this.plugin.settings.scriptsFolder).onChange(async v => {
						this.plugin.settings.scriptsFolder = v;
						await this.plugin.saveSettings();
					}));
			}
		});

		defs.push({
			name: '🤖 AI Tools to Sync',
			desc: 'Select which AI tools should be linked to your vault. Each tool\'s config folder becomes a symlink pointing to your vault.',
			render: (setting: Setting, _group: SettingGroup) => {
				setting.setHeading()
					.setName('🤖 AI Tools to Sync')
					.setDesc('Select which AI tools should be linked to your vault. Each tool\'s config folder becomes a symlink pointing to your vault.');
			}
		});

		for (const tool of this.plugin.settings.aiTools) {
			const isWin = os.platform() === 'win32';
			const dstPath = path.join('~', isWin ? tool.windowsPath : tool.unixPath);

			defs.push({
				name: tool.name,
				desc: `Current Link: ${dstPath}`,
				render: (setting: Setting, _group: SettingGroup) => {
					setting.setName(tool.name)
						.setDesc(`Current Link: ${dstPath}`)
						.addToggle(t => t.setValue(tool.enabled).onChange(async v => {
							tool.enabled = v;
							await this.plugin.saveSettings();
							this.update();
						}));
				}
			});

			if (tool.enabled) {
				defs.push({
					name: `${tool.name} Windows Path`,
					desc: 'Relative to User Home (~/)',
					render: (setting: Setting) => {
						setting.settingEl.classList.add('av-nested-setting');
						setting.setName('↳ Windows Path')
							.setDesc('Relative to User Home (~/)')
							.addText(t => t.setValue(tool.windowsPath).onChange(async v => {
								tool.windowsPath = v;
								await this.plugin.saveSettings();
							}));
					}
				});

				defs.push({
					name: `${tool.name} Mac/Linux Path`,
					desc: 'Relative to User Home (~/)',
					render: (setting: Setting) => {
						setting.settingEl.classList.add('av-nested-setting');
						setting.setName('↳ Mac/Linux Path')
							.setDesc('Relative to User Home (~/)')
							.addText(t => t.setValue(tool.unixPath).onChange(async v => {
								tool.unixPath = v;
								await this.plugin.saveSettings();
							}));
					}
				});
			}
		}

		return defs;
	}
}

export { AgenticVaultSettingTab };
