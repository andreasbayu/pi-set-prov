import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonFile, writeJsonFile, withWriteLock } from "./io.ts";
import type {
  CatalogFile,
  CatalogModel,
  ModelEntry,
  ModelsFile,
  PluginState,
  ProviderDefaults,
  ProviderEntry,
  SettingsFile,
} from "./types.ts";

export interface PluginPaths {
  agentDir: string;
  modelsPath: string;
  settingsPath: string;
  stateDir: string;
  statePath: string;
  catalogPath: string;
}

export function getPaths(): PluginPaths {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  const expanded = envDir ? envDir.replace(/^~(?=$|\/)/, homedir()) : "";
  const agentDir = expanded || join(homedir(), ".pi", "agent");
  const stateDir = join(agentDir, "set-prov");
  return {
    agentDir,
    modelsPath: join(agentDir, "models.json"),
    settingsPath: join(agentDir, "settings.json"),
    stateDir,
    statePath: join(stateDir, "state.json"),
    catalogPath: join(stateDir, "catalog.json"),
  };
}

export function ensureStateDir(): void {
  mkdirSync(getPaths().stateDir, { recursive: true, mode: 0o700 });
}

export function loadModelsFile(): ModelsFile {
  const file = readJsonFile<ModelsFile>(getPaths().modelsPath, {});
  if (!file || typeof file !== "object" || Array.isArray(file)) return {};
  if (!file.providers || typeof file.providers !== "object" || Array.isArray(file.providers)) file.providers = {};
  return file;
}

export function saveModelsFile(models: ModelsFile): void {
  writeJsonFile(getPaths().modelsPath, models, { backup: true });
}

export function loadSettingsFile(): SettingsFile {
  const file = readJsonFile<SettingsFile>(getPaths().settingsPath, {});
  if (!file || typeof file !== "object" || Array.isArray(file)) return {};
  return file;
}

export function saveSettingsFile(settings: SettingsFile): void {
  writeJsonFile(getPaths().settingsPath, settings, { backup: true });
}

export function loadCatalogFile(): CatalogFile {
  const file = readJsonFile<CatalogFile>(getPaths().catalogPath, { version: 1, providers: {} });
  if (!file || typeof file !== "object" || Array.isArray(file)) return { version: 1, providers: {} };
  if (!file.providers || typeof file.providers !== "object" || Array.isArray(file.providers)) file.providers = {};
  file.version = 1;
  return file;
}

export function saveCatalogFile(catalog: CatalogFile): void {
  ensureStateDir();
  writeJsonFile(getPaths().catalogPath, catalog, { backup: false });
}

export function loadState(): PluginState {
  const file = readJsonFile<PluginState>(getPaths().statePath, { version: 1 });
  if (!file || typeof file !== "object" || Array.isArray(file)) return { version: 1 };
  file.version = 1;
  if (!file.providerDefaults || typeof file.providerDefaults !== "object" || Array.isArray(file.providerDefaults)) {
    file.providerDefaults = {};
  }
  return file;
}

export function saveState(state: PluginState): void {
  ensureStateDir();
  writeJsonFile(getPaths().statePath, state, { backup: false });
}

export function getFileStamp(): string {
  const paths = getPaths();
  const stamp = (path: string): string => {
    if (!existsSync(path)) return "-";
    try {
      const info = statSync(path);
      return `${info.mtimeMs}:${info.size}`;
    } catch {
      return "-";
    }
  };
  return `${stamp(paths.modelsPath)}|${stamp(paths.catalogPath)}|${stamp(paths.statePath)}|${stamp(paths.settingsPath)}`;
}

export function providerModels(provider: ProviderEntry): ModelEntry[] {
  if (!Array.isArray(provider.models)) provider.models = [];
  return provider.models;
}

export function findModelEntry(provider: ProviderEntry, modelId: string): ModelEntry | undefined {
  return providerModels(provider).find((model) => model.id === modelId);
}

export function getProviderDefaults(state: PluginState, providerId: string): ProviderDefaults {
  return state.providerDefaults?.[providerId] ?? {};
}

export function setProviderDefaults(state: PluginState, providerId: string, defaults: ProviderDefaults | undefined): void {
  if (!state.providerDefaults) state.providerDefaults = {};
  if (!defaults || (defaults.contextWindow === undefined && defaults.maxTokens === undefined)) {
    delete state.providerDefaults[providerId];
  } else {
    state.providerDefaults[providerId] = defaults;
  }
}

export function defaultThinkingLevelMap(reasoningLevels: string[] | undefined): Record<string, string | null> | undefined {
  if (!reasoningLevels || reasoningLevels.length === 0) return undefined;
  const normalized = new Set(reasoningLevels.map((level) => String(level).trim().toLowerCase()));
  const map: Record<string, string | null> = {};
  if (normalized.has("none")) map.off = "none";
  else if (normalized.has("off")) map.off = "off";
  for (const level of ["minimal", "low", "medium", "high"]) {
    map[level] = normalized.has(level) ? level : null;
  }
  if (normalized.has("xhigh")) map.xhigh = "xhigh";
  else if (normalized.has("max")) map.xhigh = "max";
  return Object.keys(map).length > 0 ? map : undefined;
}

export function catalogModelToEntry(
  model: CatalogModel,
  defaults: ProviderDefaults = {},
): ModelEntry {
  const contextWindow = defaults.contextWindow ?? model.contextWindow ?? 128000;
  const rawMaxTokens = defaults.maxTokens ?? model.maxTokens ?? Math.min(16384, contextWindow);
  const maxTokens = Math.min(rawMaxTokens, contextWindow);
  const thinkingLevelMap = model.reasoning ? defaultThinkingLevelMap(model.reasoningLevels) : undefined;
  const entry: ModelEntry = {
    id: model.id,
    ...(model.name ? { name: model.name } : {}),
    reasoning: Boolean(model.reasoning),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: model.input.length > 0 ? model.input : ["text"],
    contextWindow,
    maxTokens,
    cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    limitSource: defaults.contextWindow !== undefined || defaults.maxTokens !== undefined
      ? "manual"
      : model.contextWindow !== undefined || model.maxTokens !== undefined
        ? "detected"
        : "default",
  };
  return entry;
}

export function updateModelLimitsFromCatalog(
  entry: ModelEntry,
  catalogModel: CatalogModel,
): boolean {
  const source = entry.limitSource ?? "manual";
  if (source === "manual") return false;
  let changed = false;
  if (catalogModel.contextWindow !== undefined && entry.contextWindow !== catalogModel.contextWindow) {
    entry.contextWindow = catalogModel.contextWindow;
    changed = true;
  }
  if (catalogModel.maxTokens !== undefined) {
    const nextMax = entry.contextWindow !== undefined
      ? Math.min(catalogModel.maxTokens, entry.contextWindow)
      : catalogModel.maxTokens;
    if (entry.maxTokens !== nextMax) {
      entry.maxTokens = nextMax;
      changed = true;
    }
  }
  if (changed) entry.limitSource = "detected";
  return changed;
}

export function removeEnabledModelsForProvider(settings: SettingsFile, providerId: string): boolean {
  if (!Array.isArray(settings.enabledModels)) return false;
  const prefix = `${providerId}/`.toLowerCase();
  const filtered = settings.enabledModels.filter((pattern) => !pattern.toLowerCase().startsWith(prefix));
  if (filtered.length === settings.enabledModels.length) return false;
  settings.enabledModels = filtered;
  return true;
}

export function ensureEnabledModel(settings: SettingsFile, providerId: string, modelId: string): boolean {
  if (!Array.isArray(settings.enabledModels) || settings.enabledModels.length === 0) return false;
  const reference = `${providerId}/${modelId}`;
  if (settings.enabledModels.some((pattern) => pattern.toLowerCase() === reference.toLowerCase())) return false;
  settings.enabledModels = [...settings.enabledModels, reference];
  return true;
}

export function removeEnabledModel(settings: SettingsFile, providerId: string, modelId: string): boolean {
  if (!Array.isArray(settings.enabledModels)) return false;
  const reference = `${providerId}/${modelId}`.toLowerCase();
  const filtered = settings.enabledModels.filter((pattern) => pattern.toLowerCase() !== reference);
  if (filtered.length === settings.enabledModels.length) return false;
  settings.enabledModels = filtered;
  return true;
}

export function setDefaultModelInSettings(settings: SettingsFile, providerId: string, modelId?: string): void {
  settings.defaultProvider = providerId;
  if (modelId) settings.defaultModel = modelId;
  else delete settings.defaultModel;
}

export async function updateModelsFile(mutator: (models: ModelsFile) => void): Promise<ModelsFile> {
  return withWriteLock(() => {
    const models = loadModelsFile();
    mutator(models);
    saveModelsFile(models);
    return models;
  });
}

export async function updateSettingsFile(mutator: (settings: SettingsFile) => void): Promise<SettingsFile> {
  return withWriteLock(() => {
    const settings = loadSettingsFile();
    mutator(settings);
    saveSettingsFile(settings);
    return settings;
  });
}

export function providerDisplayName(providerId: string, provider?: ProviderEntry): string {
  return provider?.name?.trim() || providerId;
}

export function listProviderIds(models: ModelsFile, catalog: CatalogFile): string[] {
  const ids = new Set<string>();
  for (const id of Object.keys(models.providers ?? {})) ids.add(id);
  for (const id of Object.keys(catalog.providers ?? {})) ids.add(id);
  return [...ids].sort((left, right) => left.localeCompare(right));
}
