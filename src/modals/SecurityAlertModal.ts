import { App, Modal, Setting, Notice } from 'obsidian';
import * as fs from 'fs';
import * as path from 'path';
import { SimpleGit } from 'simple-git';
import type { Finding } from '../secretScan';
import { uncommitUnpushedCommits } from '../sync';
import { stripBom } from '../util';

export interface SecurityAlertOptions {
	vaultPath: string;
	findings: Finding[];
	hasUnpushedSecrets?: boolean;
	onResolved?: () => void;
}

const ROTATION_URLS: Record<string, { label: string; url: string }[]> = {
	'github-token': [{ label: 'GitHub Tokens', url: 'https://github.com/settings/tokens' }],
	'google-api-key': [{ label: 'Google AI / Cloud Keys', url: 'https://console.cloud.google.com/apis/credentials' }],
	'aws-access-key-id': [{ label: 'AWS IAM Keys', url: 'https://console.aws.amazon.com/iam/' }],
	'llm-api-key': [
		{ label: 'OpenAI API Keys', url: 'https://platform.openai.com/api-keys' },
		{ label: 'Anthropic API Keys', url: 'https://console.anthropic.com/settings/keys' },
	],
	'groq-api-key': [{ label: 'Groq API Keys', url: 'https://console.groq.com/keys' }],
	'huggingface-token': [{ label: 'HuggingFace Tokens', url: 'https://huggingface.co/settings/tokens' }],
	'stripe-api-key': [{ label: 'Stripe API Keys', url: 'https://dashboard.stripe.com/apikeys' }],
	'npm-token': [{ label: 'npm Access Tokens', url: 'https://www.npmjs.com/settings/tokens' }],
	'slack-token': [{ label: 'Slack App Tokens', url: 'https://api.slack.com/apps' }],
};

function appendToGitignore(vaultPath: string, files: string[]): void {
	const gitignorePath = path.join(vaultPath, '.gitignore');
	let content = '';
	if (fs.existsSync(gitignorePath)) {
		content = stripBom(fs.readFileSync(gitignorePath, 'utf8'));
	}
	const existing = new Set(content.split(/\r?\n/).map(line => line.trim()));
	let changed = false;
	for (const file of files) {
		const norm = file.replace(/\\/g, '/').replace(/^\.\//, '');
		if (!norm || existing.has(norm)) continue;
		content += (content.endsWith('\n') || content === '' ? '' : '\n') + norm + '\n';
		existing.add(norm);
		changed = true;
	}
	if (changed) {
		fs.writeFileSync(gitignorePath, content, 'utf8');
	}
}

export class SecurityAlertModal extends Modal {
	git: SimpleGit;
	vaultPath: string;
	findings: Finding[];
	hasUnpushedSecrets: boolean;
	onResolved?: () => void;

	constructor(app: App, git: SimpleGit, opts: SecurityAlertOptions) {
		super(app);
		this.git = git;
		this.vaultPath = opts.vaultPath;
		this.findings = opts.findings;
		this.hasUnpushedSecrets = Boolean(opts.hasUnpushedSecrets);
		this.onResolved = opts.onResolved;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('agentic-vault-modal');

		const uniqueFiles = [...new Set(this.findings.map(f => f.file))];
		const uniqueRules = [...new Set(this.findings.map(f => f.rule))];

		contentEl.createEl('h2', { text: '🚨 Potential Secret Detected', cls: 'av-danger-heading' });

		const pIntro = contentEl.createEl('p');
		pIntro.createSpan({
			text: `Agentic Vault blocked sync after finding ${this.findings.length} potential secret(s) across ${uniqueFiles.length} file(s). Secret values are redacted below.`,
		});

		const ul = contentEl.createEl('ul', { cls: 'av-findings-list' });
		for (const f of this.findings) {
			const li = ul.createEl('li');
			const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
			li.createEl('strong', { text: `${loc} ` });
			li.createSpan({ text: `[${f.rule}] ` });
			if (f.preview) {
				li.createDiv({ text: f.preview, cls: 'av-finding-preview' });
			}
		}

		const pRotate = contentEl.createEl('p');
		pRotate.createEl('span', {
			text: 'If any key was already pushed, REVOKE & ROTATE it immediately.',
			cls: 'av-danger-callout',
		});

		const links = uniqueRules.flatMap(rule => ROTATION_URLS[rule] ?? []);
		if (links.length > 0) {
			const linkBox = contentEl.createDiv({ cls: 'av-rotation-links' });
			for (const entry of links) {
				linkBox.createEl('a', {
					text: `↻ ${entry.label}`,
					href: entry.url,
					cls: 'av-rotation-link',
				});
			}
		}

		if (this.hasUnpushedSecrets) {
			const pUnpushed = contentEl.createEl('p');
			pUnpushed.createEl('strong', { text: 'Unpushed commit history also contains a secret. ' });
			pUnpushed.createSpan({
				text: 'Deleting the key from the file alone will keep sync blocked until the unpushed commit is undone. Use "Uncommit Unpushed Commits" below (your files stay on disk).',
			});
		}

		const settings = new Setting(contentEl);
		settings.addButton(btn => btn
			.setButtonText('Untrack & Ignore Files (.gitignore)')
			.setTooltip('Runs git rm --cached and adds the affected files to .gitignore without deleting them from disk')
			.setCta()
			.onClick(async () => {
				btn.setDisabled(true);
				btn.setButtonText('Updating...');
				try {
					await this.git.raw(['rm', '--cached', '--ignore-unmatch', '--', ...uniqueFiles]);
					appendToGitignore(this.vaultPath, uniqueFiles);
					if (this.hasUnpushedSecrets) {
						new Notice(`Untracked & ignored ${uniqueFiles.length} file(s). Unpushed commits still contain secrets — undo them before syncing.`, 12000);
					} else {
						new Notice(`Untracked & added ${uniqueFiles.length} file(s) to .gitignore.`, 10000);
						this.onResolved?.();
					}
					this.close();
				} catch (e) {
					console.error('Failed to untrack/ignore secret files:', e);
					const msg = e instanceof Error ? e.message : String(e);
					new Notice('Failed to untrack files: ' + msg, 10000);
					btn.setDisabled(false);
					btn.setButtonText('Retry');
				}
			}));

		if (this.hasUnpushedSecrets) {
			settings.addButton(btn => btn
				.setButtonText('Uncommit Unpushed Commits (Keep Files)')
				.setTooltip('Soft-resets unpushed commits using git merge-base so you can remove secrets without losing remote work')
				.onClick(async () => {
					btn.setDisabled(true);
					btn.setButtonText('Resetting...');
					try {
						const rec = await uncommitUnpushedCommits(this.git);
						if (rec.uncommitted) {
							new Notice('Unpushed commits were undone (files kept on disk, sync stays paused). Remove the secret(s), then click Force Sync.', 12000);
						} else {
							new Notice('No unpushed commits found to undo.', 8000);
						}
						this.close();
					} catch (e) {
						console.error('Failed to uncommit unpushed commits:', e);
						const msg = e instanceof Error ? e.message : String(e);
						new Notice('Failed to undo commits: ' + msg, 10000);
						btn.setDisabled(false);
						btn.setButtonText('Retry');
					}
				}));
		}

		settings.addButton(btn => btn
			.setButtonText('Dismiss')
			.onClick(() => {
				this.close();
			}));
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
