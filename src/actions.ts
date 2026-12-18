import { isDeepStrictEqual } from "node:util";
import { formatTokens, withWriteLock } from "./io.ts";
import { discoverProviderModels } from "./discovery.ts";
import { buildModelIndex, resolveModelQuery, searchModels, type ModelIndex, type RegistryModelLike } from "./search.ts";
import {
  catalogModelToEntry,
  ensureEnabledModel,
  findModelEntry,
  getFileStamp,
  getPaths,
  getProviderDefaults,
  loadCatalogFile,
  loadModelsFile,
  loadSettingsFile,
  loadState,
  providerModels,
  removeEnabledModel,
  removeEnabledModelsForProvider,
  saveCatalogFile,
  saveModelsFile,
  saveSettingsFile,
  saveState,
  setDefaultModelInSettings,
  setProviderDefaults,
  updateModelLimitsFromCatalog,
} from "./store.ts";
import type {
  CatalogModel,
  DiscoveredCatalog,
  ModelEntry,
  ModelsFile,
  ProviderCatalog,
  ProviderEntry,
  SettingsFile,
} from "./types.ts";

export interface RegistryModel extends RegistryModelLike {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
}

export interface ActionContext {
  model?: RegistryModel | null;
  scopedModels?: Array<{ model: unknown; thinkingLevel?: string }>;
  modelRegistry: {
    refresh(options?: { allowNetwork?: boolean; providers?: string[] }): Promise<{ errors?: Map<string, unknown>; aborted?: boolean } | void>;
    getError?(): string | undefined;
    getAll(): RegistryModel[];
    find(provider: string, modelId: string): RegistryModel | undefined;
    getProvider?(provider: string): unknown;
    getProviderAuth(provider: string): Promise<{ auth: { apiKey?: string; headers?: Record<string, string>; baseUrl?: string } } | undefined>;
    getProviderAuthStatus?(provider: string): { source?: string };
    hasConfiguredAuth?(model: RegistryModel): boolean;
  };
}

export interface PiModelApi {
  setModel(model: unknown): boolean | Promise<boolean>;
}

export type ReloadMode = "merge" | "preview";

export interface ReloadResult {
  missing: number;
  newIds: string[];
  plannedAdds: Array<{ id: string; contextWindow?: number; maxTokens?: number }>;
  plannedAddsTruncated: boolean;
  plannedLimitUpdates: Array<{
    id: string;
    contextWindow?: { from?: number; to?: number };
    maxTokens?: { from?: number; to?: number };
  }>;
  plannedLimitUpdatesTruncated: boolean;
  providerId: string;
  endpoint: string;
  fetchedAt: string;
  catalogCount: number;
  added: number;
  limitsUpdated: number;
  totalConfigured: number;
  configuredProvider: boolean;
}

export interface SelectModelResult {
  provider: string;
  modelId: string;
  reference: string;
  contextWindow?: number;
  maxTokens?: number;
  addedToConfig: boolean;
  enabledAdded: boolean;
  activated: boolean;
  savedAsDefault: boolean;
  warning?: string;
}

export interface SetActiveProviderResult {
  providerId: string;
  activated: boolean;
  model?: RegistryModel;
  warning?: string;
}

let cachedIndex: { stamp: string; index: ModelIndex } | undefined;

export function invalidateModelIndex(): void {
  cachedIndex = undefined;
}

function safeRegistryModels(ctx: ActionContext): RegistryModel[] {
  try {
    const models = ctx.modelRegistry?.getAll?.() ?? [];
    return Array.isArray(models) ? models : [];
  } catch {
    return [];
  }
}

export function getModelIndex(ctx: ActionContext, force = false): ModelIndex {
  const stamp = getFileStamp();
  if (!force && cachedIndex && cachedIndex.stamp === stamp) return cachedIndex.index;
  const models = loadModelsFile();
  const catalog = loadCatalogFile();
  const registryModels = safeRegistryModels(ctx);
  const index = buildModelIndex(models, catalog, registryModels);
  cachedIndex = { stamp, index };
  return index;
}

export function activeProviderFromContext(ctx: ActionContext): string | undefined {
  try {
    const state = loadState();
    if (state.activeProvider) return state.activeProvider;
  } catch {}
  try {
    if (ctx.model?.provider) return ctx.model.provider;
  } catch {}
  try {
    const settings = loadSettingsFile();
    if (settings.defaultProvider) return settings.defaultProvider;
  } catch {}
  return undefined;
}

export async function refreshRegistry(ctx: ActionContext, providerId?: string): Promise<void> {
  try {
    const result = await ctx.modelRegistry.refresh({ allowNetwork: false, ...(providerId && { providers: [providerId] }) });
    const error = ctx.modelRegistry.getError?.();
    if (error) throw new Error(error);
    if (result?.aborted || (providerId && result?.errors?.has(providerId))) {
      throw new Error(`Pi could not refresh provider ${providerId}. Check its configuration.`);
    }
  } finally {
    invalidateModelIndex();
  }
}

function syncSessionScope(ctx: ActionContext, model: RegistryModel): void {
  const scoped = ctx.scopedModels;
  if (!Array.isArray(scoped) || scoped.length === 0) return;
  const exists = scoped.some((entry) => {
    const candidate = entry?.model as RegistryModel | undefined;
    return candidate?.provider === model.provider && candidate?.id === model.id;
  });
  if (exists) return;
  try {
    scoped.push({ model });
  } catch {}
}

function providerRegistryInfo(ctx: ActionContext, providerId: string): Record<string, unknown> | undefined {
  try {
    const provider = ctx.modelRegistry.getProvider?.(providerId);
    return provider && typeof provider === "object" ? provider as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}


export async function reloadProviderModels(
  ctx: ActionContext,
  pi: PiModelApi | undefined,
  providerId: string,
  mode: ReloadMode = "merge",
): Promise<ReloadResult> {
  const initialModels = loadModelsFile();
  const providerConfig = initialModels.providers?.[providerId];
  const registryInfo = providerRegistryInfo(ctx, providerId);
  const baseUrl = providerConfig?.baseUrl ?? (typeof registryInfo?.baseUrl === "string" ? registryInfo.baseUrl : undefined);
  const api = providerConfig?.api
    ?? (typeof registryInfo?.api === "string" ? registryInfo.api : undefined)
    ?? providerConfig?.models?.find((model) => typeof model.api === "string")?.api;
  if (!baseUrl) {
    throw new Error(`Provider "${providerId}" has no baseUrl configured.`);
  }
  await refreshRegistry(ctx, providerId);
  const resolved = await ctx.modelRegistry.getProviderAuth(providerId);
  if (!resolved && (providerConfig?.apiKey || providerConfig?.headers)) {
    throw new Error(`Pi could not resolve the configured credentials for ${providerId}.`);
  }
  const discovered: DiscoveredCatalog = await discoverProviderModels({ baseUrl, api, ...resolved?.auth });
  const fetchedAt = new Date().toISOString();

  const result = await withWriteLock(() => {
    const catalog = loadCatalogFile();
    const catalogEntry: ProviderCatalog = {
      providerId,
      endpoint: discovered.endpoint,
      fetchedAt,
      ...(api ? { api } : {}),
      baseUrl,
      models: discovered.models,
    };
    if (mode !== "preview") {
      catalog.providers[providerId] = catalogEntry;
      saveCatalogFile(catalog);
    }

    const models = loadModelsFile();
    const state = loadState();
    const provider = models.providers?.[providerId];
    let added = 0;
    let missing = 0;
    const newIds: string[] = [];
    const plannedAdds: ReloadResult["plannedAdds"] = [];
    let plannedAddsTruncated = false;
    const plannedLimitUpdates: ReloadResult["plannedLimitUpdates"] = [];
    let plannedLimitUpdatesTruncated = false;
    let limitsUpdated = 0;
    let totalConfigured = 0;
    let modelsChanged = false;

    if (provider) {
      const defaults = getProviderDefaults(state, providerId);
      const list = providerModels(provider);
      const configuredCount = list.length;
      const byId = new Map(list.map((model) => [model.id, model]));
      const matched = new Set<string>();
      for (const catalogModel of discovered.models) {
        const existing = byId.get(catalogModel.id);
        if (existing) {
          matched.add(existing.id);
          const proposed = { ...existing };
          if (updateModelLimitsFromCatalog(proposed, catalogModel)) {
            limitsUpdated++;
            if (plannedLimitUpdates.length < 20) {
              plannedLimitUpdates.push({
                id: existing.id,
                ...(proposed.contextWindow !== existing.contextWindow
                  ? { contextWindow: { from: existing.contextWindow, to: proposed.contextWindow } }
                  : {}),
                ...(proposed.maxTokens !== existing.maxTokens
                  ? { maxTokens: { from: existing.maxTokens, to: proposed.maxTokens } }
                  : {}),
              });
            } else plannedLimitUpdatesTruncated = true;
            if (mode === "merge") {
              const contextChanged = proposed.contextWindow !== existing.contextWindow;
              const maxChanged = proposed.maxTokens !== existing.maxTokens;
              Object.assign(existing, proposed);
              const override = provider.modelOverrides?.[existing.id];
              if (override && typeof override === "object" && !Array.isArray(override)) {
                const overrides = provider.modelOverrides!;
                const preserved = override as Record<string, unknown>;
                overrides[existing.id] = {
                  ...preserved,
                  ...(contextChanged ? { contextWindow: proposed.contextWindow } : {}),
                  ...(maxChanged ? { maxTokens: proposed.maxTokens } : {}),
                };
              }
            }
          }
        } else {
          const entry = catalogModelToEntry(catalogModel, defaults);
          added++;
          if (newIds.length < 8) newIds.push(entry.id);
          if (plannedAdds.length < 20) {
            plannedAdds.push({ id: entry.id, contextWindow: entry.contextWindow, maxTokens: entry.maxTokens });
          } else plannedAddsTruncated = true;
          if (mode === "merge") {
            list.push(entry);
            byId.set(entry.id, entry);
            const override = provider.modelOverrides?.[entry.id];
            if (override && typeof override === "object" && !Array.isArray(override)) {
              const overrides = provider.modelOverrides!;
              overrides[entry.id] = {
                ...(override as Record<string, unknown>),
                contextWindow: entry.contextWindow,
                maxTokens: entry.maxTokens,
              };
            }
          }
        }
      }
      missing = configuredCount - matched.size;
      if (mode === "merge" && (added > 0 || limitsUpdated > 0)) {
        modelsChanged = true;
        saveModelsFile(models);
      }
      totalConfigured = list.length + (mode === "preview" ? added : 0);
    }

    return {
      providerId,
      endpoint: discovered.endpoint,
      fetchedAt,
      catalogCount: discovered.models.length,
      missing,
      newIds,
      plannedAdds,
      plannedAddsTruncated,
      plannedLimitUpdates,
      plannedLimitUpdatesTruncated,
      added,
      limitsUpdated,
      totalConfigured,
      configuredProvider: Boolean(provider),
      modelsChanged,
    };
  });

  if (result.modelsChanged) await refreshRegistry(ctx, providerId);
  if (result.modelsChanged) await refreshActiveSessionModel(ctx, pi, providerId);
  invalidateModelIndex();
  const { modelsChanged: _changed, ...publicResult } = result;
  return publicResult;
}

function registryModelForProvider(ctx: ActionContext, providerId: string): RegistryModel[] {
  return safeRegistryModels(ctx).filter((model) => model.provider === providerId);
}

function hasAuth(ctx: ActionContext, model: RegistryModel): boolean {
  try {
    return ctx.modelRegistry.hasConfiguredAuth?.(model) ?? true;
  } catch {
    return true;
  }
}

function pickActivationModel(
  ctx: ActionContext,
  providerId: string,
  candidates: RegistryModel[],
): RegistryModel | undefined {
  if (candidates.length === 0) return undefined;
  const current = ctx.model;
  if (current && current.provider === providerId) {
    const found = candidates.find((model) => model.id === current.id);
    if (found) return found;
  }
  const usable = candidates.filter((model) => hasAuth(ctx, model));
  const pool = usable.length > 0 ? usable : candidates;
  let enabled: Set<string> | undefined;
  try {
    const settings = loadSettingsFile();
    if (Array.isArray(settings.enabledModels) && settings.enabledModels.length > 0) {
      enabled = new Set(settings.enabledModels.map((item) => item.toLowerCase()));
    }
  } catch {}
  if (enabled) {
    const preferred = pool.find((model) => enabled!.has(`${providerId}/${model.id}`.toLowerCase()));
    if (preferred) return preferred;
  }
  const models = loadModelsFile();
  const configured = models.providers?.[providerId]?.models ?? [];
  for (const entry of configured) {
    const found = pool.find((model) => model.id === entry.id);
    if (found) return found;
  }
  return pool[0];
}

async function activateModel(ctx: ActionContext, pi: PiModelApi, model: RegistryModel): Promise<boolean> {
  try {
    const ok = await pi.setModel(model);
    return ok !== false;
  } catch {
    return false;
  }
}

export async function refreshActiveSessionModel(
  ctx: ActionContext,
  pi: PiModelApi | undefined,
  providerId?: string,
  modelId?: string,
  force = false,
): Promise<boolean> {
  if (!pi) return false;
  const current = ctx.model;
  if (!current) return false;
  if (providerId && current.provider !== providerId) return false;
  if (modelId && current.id !== modelId) return false;

  const fresh = ctx.modelRegistry.find(current.provider, current.id);
  if (!fresh) throw new Error(`Model ${current.provider}/${current.id} is no longer in the registry.`);
  if (!force && isDeepStrictEqual(current, fresh)) return false;
  if (!(await pi.setModel(fresh))) {
    throw new Error(`Session model ${current.provider}/${current.id} was not updated. Check the provider credentials.`);
  }
  return true;
}

export async function setActiveProvider(
  ctx: ActionContext,
  pi: PiModelApi,
  providerId: string,
): Promise<SetActiveProviderResult> {
  const modelsBefore = loadModelsFile();
  const catalogBefore = loadCatalogFile();
  const configExists = Boolean(modelsBefore.providers?.[providerId]);
  const catalogExists = Boolean(catalogBefore.providers?.[providerId]);
  const registryProvider = ctx.modelRegistry.getProvider?.(providerId);
  const registryHasProvider = registryModelForProvider(ctx, providerId).length > 0 || Boolean(registryProvider);
  if (!configExists && !catalogExists && !registryHasProvider) {
    throw new Error(`Provider "${providerId}" not found.`);
  }

  if (configExists) await refreshRegistry(ctx);

  let candidates = registryModelForProvider(ctx, providerId);
  if (candidates.length === 0 && configExists && catalogExists) {
    const catalogProvider = loadCatalogFile().providers?.[providerId];
    if (catalogProvider && catalogProvider.models.length > 0) {
      await withWriteLock(() => {
        const models = loadModelsFile();
        const provider = models.providers?.[providerId];
        if (!provider) return;
        const state = loadState();
        const defaults = getProviderDefaults(state, providerId);
        const list = providerModels(provider);
        if (list.length === 0) {
          list.push(catalogModelToEntry(catalogProvider.models[0], defaults));
          saveModelsFile(models);
        }
      });
      await refreshRegistry(ctx);
      candidates = registryModelForProvider(ctx, providerId);
    }
  }

  const chosen = pickActivationModel(ctx, providerId, candidates);
  if (!chosen) {
    await withWriteLock(() => {
      const state = loadState();
      state.activeProvider = providerId;
      saveState(state);
      const settings = loadSettingsFile();
      settings.defaultProvider = providerId;
      delete settings.defaultModel;
      saveSettingsFile(settings);
    });
    invalidateModelIndex();
    return {
      providerId,
      activated: false,
      warning: `Provider "${providerId}" has no models yet. Run /set-prov ${providerId} reload.`,
    };
  }

  const activated = await activateModel(ctx, pi, chosen);
  if (activated) {
    await withWriteLock(() => {
      const state = loadState();
      state.activeProvider = providerId;
      saveState(state);
      const settings = loadSettingsFile();
      setDefaultModelInSettings(settings, providerId, chosen.id);
      ensureEnabledModel(settings, providerId, chosen.id);
      saveSettingsFile(settings);
    });
    syncSessionScope(ctx, chosen);
    invalidateModelIndex();
  }
  return {
    providerId,
    activated,
    model: chosen,
    ...(activated ? {} : { warning: `Model ${providerId}/${chosen.id} could not be activated (no usable credentials).` }),
  };
}

function entryFromRegistryModel(model: RegistryModel, defaults: { contextWindow?: number; maxTokens?: number }): ModelEntry {
  const contextWindow = defaults.contextWindow ?? model.contextWindow ?? 128000;
  const rawMaxTokens = defaults.maxTokens ?? model.maxTokens ?? Math.min(16384, contextWindow);
  const maxTokens = Math.min(rawMaxTokens, contextWindow);
  return {
    id: model.id,
    ...(model.name ? { name: model.name } : {}),
    reasoning: Boolean(model.reasoning),
    input: model.input?.includes("image") ? ["text", "image"] : ["text"],
    contextWindow,
    maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    limitSource: defaults.contextWindow !== undefined || defaults.maxTokens !== undefined ? "manual" : "default",
  };
}

export async function ensureModelConfigured(
  ctx: ActionContext,
  providerId: string,
  modelId: string,
): Promise<{ entry: ModelEntry; added: boolean }> {
  const modelsBefore = loadModelsFile();
  if (!modelsBefore.providers?.[providerId]) {
    throw new Error(`Provider "${providerId}" is not defined in models.json.`);
  }
  const existing = findModelEntry(modelsBefore.providers[providerId], modelId);
  if (existing) return { entry: existing, added: false };

  const catalogModel = loadCatalogFile().providers?.[providerId]?.models.find((model) => model.id === modelId);
  let registryModel: RegistryModel | undefined;
  try {
    registryModel = ctx.modelRegistry.find(providerId, modelId);
  } catch {}

  const added = await withWriteLock(() => {
    const models = loadModelsFile();
    const provider = models.providers?.[providerId];
    if (!provider) throw new Error(`Provider "${providerId}" is not defined in models.json.`);
    const list = providerModels(provider);
    const found = findModelEntry(provider, modelId);
    if (found) return false;
    const state = loadState();
    const defaults = getProviderDefaults(state, providerId);
    const entry = catalogModel
      ? catalogModelToEntry(catalogModel, defaults)
      : registryModel
        ? entryFromRegistryModel(registryModel, defaults)
        : null;
    if (!entry) {
      throw new Error(`Model "${modelId}" was not found in the catalog or registry.`);
    }
    list.push(entry);
    saveModelsFile(models);
    return true;
  });

  if (added) await refreshRegistry(ctx);
  const models = loadModelsFile();
  const entry = models.providers?.[providerId] ? findModelEntry(models.providers[providerId], modelId) : undefined;
  if (!entry) throw new Error(`Model "${modelId}" could not be saved.`);
  return { entry, added };
}

export async function updateModelEntry(
  ctx: ActionContext,
  pi: PiModelApi | undefined,
  providerId: string,
  modelId: string,
  patch: Partial<ModelEntry>,
): Promise<ModelEntry> {
  await ensureModelConfigured(ctx, providerId, modelId);
  const updated = await withWriteLock(() => {
    const models = loadModelsFile();
    const provider = models.providers?.[providerId];
    if (!provider) throw new Error(`Provider "${providerId}" is not defined in models.json.`);
    const entry = findModelEntry(provider, modelId);
    if (!entry) throw new Error(`Model "${modelId}" is not defined in models.json.`);
    const touchesLimits = "contextWindow" in patch || "maxTokens" in patch;
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete entry[key];
      else entry[key] = value;
    }
    const contextWindow = typeof entry.contextWindow === "number" ? entry.contextWindow : 128000;
    if (contextWindow !== entry.contextWindow) entry.contextWindow = contextWindow;
    if (typeof entry.maxTokens === "number" && entry.maxTokens > contextWindow) {
      entry.maxTokens = contextWindow;
    }
    if (touchesLimits) {
      entry.limitSource = "manual";
      const overrides = provider.modelOverrides ??= {};
      const override = overrides[modelId];
      const preserved = override && typeof override === "object" && !Array.isArray(override)
        ? override as Record<string, unknown>
        : {};
      overrides[modelId] = {
        ...preserved,
        contextWindow: entry.contextWindow,
        maxTokens: entry.maxTokens,
      };
    }
    saveModelsFile(models);
    return entry;
  });
  await refreshRegistry(ctx, providerId);
  await refreshActiveSessionModel(ctx, pi, providerId, modelId);
  return updated;
}

export interface SetActiveModelContextResult {
  provider: string;
  modelId: string;
  reference: string;
  contextWindow: number;
  maxTokens?: number;
  entry: ModelEntry;
}

export async function setActiveModelContext(
  ctx: ActionContext,
  pi: PiModelApi | undefined,
  contextWindow: number,
  maxTokens?: number,
): Promise<SetActiveModelContextResult> {
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
    throw new Error("Context window must be a positive integer.");
  }
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens <= 0)) {
    throw new Error("Max tokens must be a positive integer.");
  }
  if (maxTokens !== undefined && maxTokens > contextWindow) {
    throw new Error("Max output tokens cannot be greater than the context window.");
  }
  const active = ctx.model;
  if (!active || typeof active.provider !== "string" || typeof active.id !== "string") {
    throw new Error("No active model is selected.");
  }
  const patch: Partial<ModelEntry> = { contextWindow };
  if (maxTokens !== undefined) patch.maxTokens = maxTokens;
  let entry: ModelEntry;
  if (loadModelsFile().providers?.[active.provider]?.models?.some(model => model.id === active.id)) {
    entry = await updateModelEntry(ctx, pi, active.provider, active.id, patch);
  } else {
    const limit = Math.min(maxTokens ?? active.maxTokens ?? 16384, contextWindow);
    await withWriteLock(() => {
      const models = loadModelsFile();
      const providers = models.providers ??= {};
      const provider = providers[active.provider] ??= {};
      const overrides = provider.modelOverrides ??= {};
      const previous = overrides[active.id];
      const previousRecord = previous && typeof previous === "object" && !Array.isArray(previous)
        ? previous as Record<string, unknown>
        : {};
      overrides[active.id] = { ...previousRecord, contextWindow, maxTokens: limit };
      saveModelsFile(models);
    });
    await refreshRegistry(ctx, active.provider);
    await refreshActiveSessionModel(ctx, pi, active.provider, active.id);
    entry = { id: active.id, contextWindow, maxTokens: limit };
  }
  if (ctx.model?.contextWindow !== contextWindow || (maxTokens !== undefined && ctx.model.maxTokens !== maxTokens)) {
    throw new Error("Limits were saved, but the effective model has different limits. Check modelOverrides or provider extensions.");
  }
  return {
    provider: active.provider,
    modelId: active.id,
    reference: `${active.provider}/${active.id}`,
    contextWindow: entry.contextWindow ?? contextWindow,
    ...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
    entry,
  };
}

export async function setProviderContext(
  ctx: ActionContext,
  pi: PiModelApi | undefined,
  providerId: string,
  contextWindow: number,
  maxTokens?: number,
): Promise<{ updated: number; contextWindow: number; maxTokens?: number }> {
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
    throw new Error("Context window must be a positive integer.");
  }
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens <= 0)) {
    throw new Error("Max tokens must be a positive integer.");
  }
  if (maxTokens !== undefined && maxTokens > contextWindow) {
    throw new Error("Max tokens cannot be greater than the context window.");
  }
  const updated = await withWriteLock(() => {
    const models = loadModelsFile();
    const provider = models.providers?.[providerId];
    if (!provider) throw new Error(`Provider "${providerId}" is not defined in models.json.`);
    const state = loadState();
    const defaults = { ...getProviderDefaults(state, providerId), contextWindow };
    if (maxTokens !== undefined) defaults.maxTokens = maxTokens;
    else if (defaults.maxTokens !== undefined) defaults.maxTokens = Math.min(defaults.maxTokens, contextWindow);
    setProviderDefaults(state, providerId, defaults);
    saveState(state);

    const list = providerModels(provider);
    for (const entry of list) {
      entry.contextWindow = contextWindow;
      const targetMax = maxTokens ?? entry.maxTokens ?? defaults.maxTokens ?? Math.min(16384, contextWindow);
      entry.maxTokens = Math.min(targetMax, contextWindow);
      entry.limitSource = "manual";
      const overrides = provider.modelOverrides ??= {};
      const override = overrides[entry.id];
      const preserved = override && typeof override === "object" && !Array.isArray(override)
        ? override as Record<string, unknown>
        : {};
      overrides[entry.id] = {
        ...preserved,
        contextWindow: entry.contextWindow,
        maxTokens: entry.maxTokens,
      };
    }
    saveModelsFile(models);
    return list.length;
  });
  await refreshRegistry(ctx, providerId);
  await refreshActiveSessionModel(ctx, pi, providerId);
  return { updated, contextWindow, maxTokens };
}

export async function addModelManually(
  ctx: ActionContext,
  providerId: string,
  input: {
    id: string;
    name?: string;
    contextWindow?: number;
    maxTokens?: number;
    reasoning?: boolean;
    imageInput?: boolean;
  },
): Promise<ModelEntry> {
  const id = input.id.trim();
  if (!id) throw new Error("Model id is required.");
  const modelsBefore = loadModelsFile();
  const provider = modelsBefore.providers?.[providerId];
  if (!provider) throw new Error(`Provider "${providerId}" is not defined in models.json.`);
  const existing = findModelEntry(provider, id);
  if (existing) throw new Error(`Model "${id}" already exists for provider "${providerId}".`);

  const added = await withWriteLock(() => {
    const models = loadModelsFile();
    const target = models.providers?.[providerId];
    if (!target) throw new Error(`Provider "${providerId}" is not defined in models.json.`);
    if (findModelEntry(target, id)) throw new Error(`Model "${id}" already exists for provider "${providerId}".`);
    const state = loadState();
    const defaults = getProviderDefaults(state, providerId);
    const catalogModel = loadCatalogFile().providers?.[providerId]?.models.find((model) => model.id === id);
    const baseEntry = catalogModel ? catalogModelToEntry(catalogModel, defaults) : undefined;
    const contextWindow = input.contextWindow ?? defaults.contextWindow ?? baseEntry?.contextWindow ?? 128000;
    const rawMax = input.maxTokens ?? defaults.maxTokens ?? baseEntry?.maxTokens ?? Math.min(16384, contextWindow);
    const maxTokens = Math.min(rawMax, contextWindow);
    const entry: ModelEntry = {
      id,
      ...(input.name?.trim() ? { name: input.name.trim() } : baseEntry?.name ? { name: baseEntry.name } : {}),
      reasoning: input.reasoning ?? baseEntry?.reasoning ?? false,
      ...(baseEntry?.thinkingLevelMap ? { thinkingLevelMap: baseEntry.thinkingLevelMap } : {}),
      input: input.imageInput === undefined ? baseEntry?.input ?? ["text"] : input.imageInput ? ["text", "image"] : ["text"],
      contextWindow,
      maxTokens,
      cost: baseEntry?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      limitSource: "manual",
    };
    providerModels(target).push(entry);
    saveModelsFile(models);
    return entry;
  });
  await refreshRegistry(ctx);
  return added;
}

export async function selectModel(
  ctx: ActionContext,
  pi: PiModelApi,
  providerId: string,
  modelId: string,
): Promise<SelectModelResult> {
  const modelsBefore = loadModelsFile();
  const catalogBefore = loadCatalogFile();
  const providerBefore = modelsBefore.providers?.[providerId];
  const catalogModel = catalogBefore.providers?.[providerId]?.models.find((model) => model.id === modelId);
  let registryModel: RegistryModel | undefined;
  try {
    registryModel = ctx.modelRegistry.find(providerId, modelId);
  } catch {}

  let addedToConfig = false;
  if (providerBefore) {
    const existsInConfig = Boolean(findModelEntry(providerBefore, modelId));
    if (!existsInConfig && !registryModel) {
      if (!catalogModel) {
        throw new Error(`Model "${modelId}" was not found in provider "${providerId}" catalog or registry.`);
      }
      await withWriteLock(() => {
        const models = loadModelsFile();
        const provider = models.providers?.[providerId];
        if (!provider) throw new Error(`Provider "${providerId}" is not defined in models.json.`);
        if (findModelEntry(provider, modelId)) return;
        const state = loadState();
        const defaults = getProviderDefaults(state, providerId);
        providerModels(provider).push(catalogModelToEntry(catalogModel, defaults));
        saveModelsFile(models);
      });
      addedToConfig = true;
      await refreshRegistry(ctx);
    } else if (existsInConfig && !registryModel) {
      await refreshRegistry(ctx);
    }
  } else if (!registryModel) {
    throw new Error(
      `Provider "${providerId}" is not configured in models.json. Run /set-prov add ${providerId} first.`,
    );
  }

  if (!registryModel) {
    try {
      registryModel = ctx.modelRegistry.find(providerId, modelId);
    } catch {}
  }
  if (!registryModel) {
    throw new Error(`Model "${providerId}/${modelId}" was not found in the Pi registry after saving.`);
  }

  const settings = loadSettingsFile();
  const enabledAdded = Array.isArray(settings.enabledModels) && settings.enabledModels.length > 0
    ? ensureEnabledModel(settings, providerId, modelId)
    : false;
  if (enabledAdded) saveSettingsFile(settings);

  const activated = await activateModel(ctx, pi, registryModel);
  let savedAsDefault = false;
  if (activated) {
    await withWriteLock(() => {
      const state = loadState();
      state.activeProvider = providerId;
      saveState(state);
      const currentSettings = loadSettingsFile();
      setDefaultModelInSettings(currentSettings, providerId, modelId);
      if (Array.isArray(currentSettings.enabledModels) && currentSettings.enabledModels.length > 0) {
        ensureEnabledModel(currentSettings, providerId, modelId);
      }
      saveSettingsFile(currentSettings);
    });
    syncSessionScope(ctx, registryModel);
    savedAsDefault = true;
  }
  invalidateModelIndex();

  return {
    provider: providerId,
    modelId,
    reference: `${providerId}/${modelId}`,
    contextWindow: registryModel.contextWindow,
    maxTokens: registryModel.maxTokens,
    addedToConfig,
    enabledAdded,
    activated,
    savedAsDefault,
    ...(activated
      ? {}
      : { warning: `Model ${providerId}/${modelId} was added, but could not be activated (no usable credentials).` }),
  };
}

export async function resolveAndSelectModel(
  ctx: ActionContext,
  pi: PiModelApi,
  query: string,
): Promise<SelectModelResult> {
  const index = getModelIndex(ctx);
  const activeProvider = activeProviderFromContext(ctx);
  const resolution = resolveModelQuery(index, query, activeProvider);
  if (resolution.status === "exact") {
    return selectModel(ctx, pi, resolution.model.provider, resolution.model.id);
  }
  if (resolution.status === "ambiguous") {
    const names = resolution.matches.map((model) => model.ref).join(", ");
    throw new Error(`Model "${query}" is ambiguous: ${names}. Use provider/model.`);
  }
  const result = searchModels(index, query, { limit: 5, preferredProvider: activeProvider });
  if (result.total === 1 && result.items[0]) {
    return selectModel(ctx, pi, result.items[0].provider, result.items[0].id);
  }
  if (result.total > 1) {
    const names = result.items.slice(0, 5).map((model) => model.ref).join(", ");
    throw new Error(`Model "${query}" did not match exactly. Matches: ${names}`);
  }
  throw new Error(`No model matches "${query}".`);
}

function validateProviderId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) throw new Error("Provider id is required.");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)) {
    throw new Error("Provider id may contain letters, digits, dots, dashes, and underscores.");
  }
  if (trimmed.toLowerCase() === "add" || trimmed in Object.prototype) throw new Error("This provider id is reserved.");
  return trimmed;
}

function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return ["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"].includes(parsed.hostname);
  } catch {
    return /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(baseUrl);
  }
}

export async function addProvider(
  ctx: ActionContext,
  input: {
    id: string;
    name?: string;
    baseUrl: string;
    api: string;
    apiKey?: string;
    authHeader?: boolean;
    headers?: Record<string, string>;
  },
): Promise<ProviderEntry> {
  const id = validateProviderId(input.id);
  const baseUrl = input.baseUrl.trim();
  if (!baseUrl) throw new Error("Base URL is required.");
  const api = input.api.trim() || "openai-completions";
  const apiKey = input.apiKey?.trim() || (isLocalBaseUrl(baseUrl) ? "no-key" : undefined);
  const provider: ProviderEntry = {
    ...(input.name?.trim() ? { name: input.name.trim() } : {}),
    baseUrl,
    api,
    ...(apiKey ? { apiKey } : {}),
    ...(input.authHeader ? { authHeader: true } : {}),
    ...(input.headers && Object.keys(input.headers).length > 0 ? { headers: input.headers } : {}),
    models: [],
  };
  await withWriteLock(() => {
    const models = loadModelsFile();
    if (Object.keys(models.providers ?? {}).some(key => key.toLowerCase() === id.toLowerCase())) {
      throw new Error(`Provider "${id}" already exists.`);
    }
    if (!models.providers) models.providers = {};
    models.providers[id] = provider;
    saveModelsFile(models);
  });
  await refreshRegistry(ctx);
  return provider;
}

export async function editProvider(
  ctx: ActionContext,
  pi: PiModelApi | undefined,
  providerId: string,
  patch: Partial<ProviderEntry>,
): Promise<ProviderEntry> {
  const updated = await withWriteLock(() => {
    const models = loadModelsFile();
    if (!models.providers?.[providerId]) throw new Error(`Provider "${providerId}" is not defined in models.json.`);
    const provider = models.providers[providerId];
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete provider[key];
      else provider[key] = value;
    }
    if (provider.models === undefined) provider.models = [];
    models.providers[providerId] = provider;
    saveModelsFile(models);
    return provider;
  });
  await refreshRegistry(ctx, providerId);
  await refreshActiveSessionModel(ctx, pi, providerId, undefined, true);
  return updated;
}

export async function deleteProvider(ctx: ActionContext, providerId: string): Promise<{ removedConfig: boolean; removedCatalog: boolean }> {
  if (ctx.model?.provider === providerId) throw new Error("Switch to another provider before deleting the active provider.");
  const result = await withWriteLock(() => {
    const models = loadModelsFile();
    const catalog = loadCatalogFile();
    const state = loadState();
    const settings = loadSettingsFile();
    let removedConfig = false;
    let removedCatalog = false;
    let settingsChanged = false;
    let stateChanged = false;

    if (models.providers?.[providerId]) {
      delete models.providers[providerId];
      removedConfig = true;
      saveModelsFile(models);
    }
    if (catalog.providers?.[providerId]) {
      delete catalog.providers[providerId];
      removedCatalog = true;
      saveCatalogFile(catalog);
    }
    if (state.providerDefaults?.[providerId]) {
      delete state.providerDefaults[providerId];
      stateChanged = true;
    }
    if (state.activeProvider === providerId) {
      delete state.activeProvider;
      stateChanged = true;
    }
    if (stateChanged) saveState(state);

    if (settings.defaultProvider === providerId) {
      delete settings.defaultProvider;
      delete settings.defaultModel;
      settingsChanged = true;
    }
    if (removeEnabledModelsForProvider(settings, providerId)) settingsChanged = true;
    if (settingsChanged) saveSettingsFile(settings);
    return { removedConfig, removedCatalog };
  });
  await refreshRegistry(ctx);
  return result;
}

export async function removeModel(
  ctx: ActionContext,
  providerId: string,
  modelId: string,
): Promise<{ removed: boolean }> {
  if (ctx.model?.provider === providerId && ctx.model.id === modelId) {
    throw new Error("Switch models before removing the active model.");
  }
  const removed = await withWriteLock(() => {
    const models = loadModelsFile();
    const provider = models.providers?.[providerId];
    if (!provider) return false;
    const list = providerModels(provider);
    const index = list.findIndex((model) => model.id === modelId);
    if (index < 0) return false;
    list.splice(index, 1);
    saveModelsFile(models);
    const settings = loadSettingsFile();
    let settingsChanged = removeEnabledModel(settings, providerId, modelId);
    if (settings.defaultProvider === providerId && settings.defaultModel === modelId) {
      delete settings.defaultProvider;
      delete settings.defaultModel;
      settingsChanged = true;
    }
    if (settingsChanged) saveSettingsFile(settings);
    return true;
  });
  await refreshRegistry(ctx);
  return { removed };
}

export async function activeModelAsRegistry(ctx: ActionContext): Promise<RegistryModel | undefined> {
  if (!ctx.model) return undefined;
  try {
    return ctx.modelRegistry.find(ctx.model.provider, ctx.model.id) ?? ctx.model;
  } catch {
    return ctx.model;
  }
}

export function describeModelLimits(model: { contextWindow?: number; maxTokens?: number; reasoning?: boolean; input?: string[] }): string {
  const parts = [`ctx ${formatTokens(model.contextWindow)}`, `out ${formatTokens(model.maxTokens)}`];
  if (model.reasoning) parts.push("reasoning");
  if (model.input?.includes("image")) parts.push("image");
  return parts.join(" · ");
}

export function providerSummary(ctx: ActionContext, providerId: string): {
  providerId: string;
  baseUrl?: string;
  api?: string;
  configuredModels: number;
  catalogModels: number;
  catalogFetchedAt?: string;
  defaults: { contextWindow?: number; maxTokens?: number };
  active: boolean;
  current: boolean;
} {
  const models = loadModelsFile();
  const catalog = loadCatalogFile();
  const state = loadState();
  const provider = models.providers?.[providerId];
  return {
    providerId,
    baseUrl: provider?.baseUrl,
    api: provider?.api,
    configuredModels: provider?.models?.length ?? 0,
    catalogModels: catalog.providers?.[providerId]?.models.length ?? 0,
    catalogFetchedAt: catalog.providers?.[providerId]?.fetchedAt,
    defaults: getProviderDefaults(state, providerId),
    active: state.activeProvider === providerId || ctx.model?.provider === providerId,
    current: ctx.model?.provider === providerId,
  };
}

export function getModelCatalogEntries(providerId: string): CatalogModel[] {
  return loadCatalogFile().providers?.[providerId]?.models ?? [];
}

export function getModelsSnapshot(): { models: ModelsFile; settings: SettingsFile; catalog: ReturnType<typeof loadCatalogFile>; state: ReturnType<typeof loadState> } {
  return {
    models: loadModelsFile(),
    settings: loadSettingsFile(),
    catalog: loadCatalogFile(),
    state: loadState(),
  };
}

export function modelInfoLine(model: { contextWindow?: number; maxTokens?: number; reasoning?: boolean; input?: string[]; name?: string }): string {
  const name = model.name ? `${model.name} · ` : "";
  return `${name}${describeModelLimits(model)}`;
}
