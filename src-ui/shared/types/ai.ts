export type AiMcpProfile = 'reference' | 'workspace' | 'extension';

/**
 * Снимок настроек, приходящий из расширения в webview. Секреты заменены
 * признаком «задано/не задано»: сырые значения ключей/токена/пароля наружу
 * не уходят, чтобы их не мог прочитать внедрённый в webview код.
 */
export interface AiMcpRedactedSettings {
  readonly extensionAutoStart: boolean;
  readonly extensionHost: string;
  readonly extensionPort: number;
  readonly bslAnalyzerAutoStart: boolean;
  readonly bslAnalyzerReferenceEnabled: boolean;
  readonly bslAnalyzerWorkspaceEnabled: boolean;
  readonly bslAnalyzerWorkspaceSourceDir: string;
  readonly bslAnalyzerEmbeddingUrl: string;
  readonly bslAnalyzerEmbeddingApiKeySet: boolean;
  readonly bslAnalyzerEmbeddingModel: string;
  readonly bslAnalyzerNaparnikTokenSet: boolean;
  readonly bslAnalyzerOnecUrl: string;
  readonly bslAnalyzerOnecUser: string;
  readonly bslAnalyzerOnecPasswordSet: boolean;
}

/**
 * Полезная нагрузка сохранения из webview в расширение. Секреты — опциональны
 * и отправляются только если пользователь реально ввёл новое значение; пустой
 * секрет = «не менять» и не затирает сохранённое значение.
 */
export interface AiMcpSaveSettings {
  readonly extensionAutoStart: boolean;
  readonly extensionHost: string;
  readonly extensionPort: number;
  readonly bslAnalyzerAutoStart: boolean;
  readonly bslAnalyzerReferenceEnabled: boolean;
  readonly bslAnalyzerWorkspaceEnabled: boolean;
  readonly bslAnalyzerWorkspaceSourceDir: string;
  readonly bslAnalyzerEmbeddingUrl: string;
  readonly bslAnalyzerEmbeddingApiKey?: string;
  readonly bslAnalyzerEmbeddingModel: string;
  readonly bslAnalyzerNaparnikToken?: string;
  readonly bslAnalyzerOnecUrl: string;
  readonly bslAnalyzerOnecUser: string;
  readonly bslAnalyzerOnecPassword?: string;
}

export interface AiMcpToolInfo {
  readonly profile: AiMcpProfile;
  readonly name: string;
  readonly description: string;
  readonly requirement: string;
}

export interface ExtensionMcpConflictStatus {
  readonly kind: 'conflict-foreign' | 'conflict-unknown';
  readonly port: number;
  readonly occupant?: {
    readonly product: string;
    readonly protocol: number;
    readonly pid: number;
    readonly projectRoot: string;
    readonly version: string;
    readonly endpoint: string;
  };
  readonly message: string;
  readonly instruction: string;
  readonly suggestedAction: 'change-port';
}

export interface ExtensionMcpStatus {
  readonly running: boolean;
  readonly endpoint?: string;
  readonly conflict?: ExtensionMcpConflictStatus;
}

export interface BslAnalyzerMcpProfileStatus {
  readonly profile: 'reference' | 'workspace';
  readonly enabled: boolean;
  readonly running: boolean;
  readonly pid: number | null;
  readonly commandLine: string;
  readonly lastError: string | null;
}

export interface BslAnalyzerMcpStatus {
  readonly profiles: readonly BslAnalyzerMcpProfileStatus[];
}

export interface AiMcpSnapshot {
  readonly settings: AiMcpRedactedSettings;
  readonly extensionStatus: ExtensionMcpStatus;
  readonly extensionProjectPath: string;
  readonly extensionProjectAvailable: boolean;
  readonly extensionProjectUnavailableReason?: string;
  readonly bslAnalyzerStatus: BslAnalyzerMcpStatus;
  readonly extensionTools: readonly AiMcpToolInfo[];
  readonly bslAnalyzerTools: readonly AiMcpToolInfo[];
  readonly docs: {
    readonly readmeUrl: string;
    readonly toolsUrl: string;
  };
}

/** `ready` шлёт `main.ts` после монтирования; хост его не обрабатывает как действие панели (issue #182). */
export type AiMcpUiMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'refresh' }
  | { readonly type: 'save'; readonly settings: AiMcpSaveSettings }
  | { readonly type: 'startExtensionMcp' }
  | { readonly type: 'stopExtensionMcp' }
  | { readonly type: 'startBslAnalyzerMcp' }
  | { readonly type: 'stopBslAnalyzerMcp' }
  | { readonly type: 'installAiSkills' };
