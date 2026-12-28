import { SyncState } from './syncState';

export interface AgenticVaultSecrets {
	openAIApiKey?: string;
	githubToken?: string;
	geminiApiKey?: string;
	anthropicApiKey?: string;
}

export interface AIToolConfig {
	id: string;
	name: string;
	windowsPath: string;
	unixPath: string;
	enabled: boolean;
}

export interface LocalState {
	deviceName: string;
	syncState: SyncState;
	ruleTargetHashes?: Record<string, string>;
}

export interface AgenticVaultSettings {
	gitAutoPush: boolean;
	syncIntervalMinutes: number;
	commitMessageFormat: string;
	ruleFilePath: string;
	vaultBrainFolder: string;
	aiTools: AIToolConfig[];
	skillsFolder: string;
	scriptsFolder: string;
	allowPublicRemote: boolean;
	scanSecrets: boolean;
	allowedPaths: string;
	excludedSyncPaths: string;
	includedSyncPaths: string;
	dismissedWhitelistSuggestions: string[];
}
