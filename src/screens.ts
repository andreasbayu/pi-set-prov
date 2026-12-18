import {
  addModelManually,
  addProvider,
  deleteProvider,
  describeModelLimits,
  editProvider,
  ensureModelConfigured,
  getModelIndex,
  getModelsSnapshot,
  getModelCatalogEntries,
  activeProviderFromContext,
  providerSummary,
  reloadProviderModels,
  type ReloadMode,
  removeModel,
  selectModel,
  setActiveModelContext,
  setActiveProvider,
  setProviderContext,
  updateModelEntry,
  type ActionContext,
  type PiModelApi,
} from "./actions.ts";
import { formatTokens, formatTimestamp, parseTokenCount } from "./io.ts";
import { findModelEntry } from "./store.ts";
import { API_OPTIONS, type CatalogModel, type MenuItem, type ModelEntry } from "./types.ts";
import { showConfirm, showInput, showMenu, showModelPicker } from "./ui.ts";

export interface ScreenContext extends ActionContext {
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    setStatus?(key: string, text: string | undefined): void;
  };
}

type NotifyType = "info" | "warning" | "error";

function notify(ctx: ScreenContext, message: string, type: NotifyType = "info"): void {
  ctx.ui.notify(message, type);
}

function setBusy(ctx: ScreenContext, message: string | undefined): void {
  try {
    ctx.ui.setStatus?.("set-prov", message);
  } catch {}
}

async function promptRequiredText(ctx: ScreenContext, title: string, hint: string, initial?: string): Promise<string | undefined> {
  for (;;) {
    const answer = await showInput(ctx as any, title, { hint, value: initial });
    if (answer === undefined) return undefined;
    const trimmed = answer.trim();
    if (trimmed) return trimmed;
    notify(ctx, "A value is required.", "warning");
  }
}

async function promptOptionalText(ctx: ScreenContext, title: string, hint: string, initial?: string): Promise<string | undefined> {
  const answer = await showInput(ctx as any, title, { hint, value: initial });
  if (answer === undefined) return undefined;
  return answer.trim();
}

async function promptTokenCount(
  ctx: ScreenContext,
  title: string,
  hint: string,
  initial?: string,
): Promise<number | undefined> {
  for (;;) {
    const answer = await showInput(ctx as any, title, { hint, value: initial });
    if (answer === undefined) return undefined;
    const parsed = parseTokenCount(answer);
    if (parsed !== undefined) return parsed;
    notify(ctx, "Enter a positive number (for example 128k, 1m, or 256000).", "warning");
  }
}

async function promptOptionalTokenCount(
  ctx: ScreenContext,
  title: string,
  hint: string,
  initial?: string,
): Promise<number | null | undefined> {
  for (;;) {
    const answer = await showInput(ctx as any, title, { hint, value: initial });
    if (answer === undefined) return undefined;
    if (!answer.trim()) return null;
    const parsed = parseTokenCount(answer);
    if (parsed !== undefined) return parsed;
    notify(ctx, "Enter a positive number (for example 128k, 1m, or 256000), or leave blank.", "warning");
  }
}

function providerModelCountLabel(configured: number, catalog: number): string {
  return `${configured} configured${catalog > 0 ? ` · ${catalog} catalog` : ""}`;
}

async function runReloadProvider(ctx: ScreenContext, providerId: string, pi?: PiModelApi, mode: ReloadMode = "merge"): Promise<void> {
  setBusy(ctx, `Fetching models for ${providerId}…`);
  try {
    const result = await reloadProviderModels(ctx, pi, providerId, mode);
    if (mode === "preview") {
      const lines = [
        `Preview for ${providerId}: ${result.catalogCount} live models, ${result.added} to add, ${result.limitsUpdated} limit updates, ${result.missing} configured models absent upstream (kept).`,
      ];
      if (result.plannedAdds.length) {
        lines.push("Models to add:");
        for (const model of result.plannedAdds) {
          lines.push(`  ${model.id} · ctx ${formatTokens(model.contextWindow)} · out ${formatTokens(model.maxTokens)}`);
        }
        if (result.plannedAddsTruncated) lines.push(`  … and ${result.added - result.plannedAdds.length} more`);
      }
      if (result.plannedLimitUpdates.length) {
        lines.push("Limits to update:");
        for (const model of result.plannedLimitUpdates) {
          const changes = [
            model.contextWindow && `ctx ${formatTokens(model.contextWindow.from)} → ${formatTokens(model.contextWindow.to)}`,
            model.maxTokens && `out ${formatTokens(model.maxTokens.from)} → ${formatTokens(model.maxTokens.to)}`,
          ].filter(Boolean);
          lines.push(`  ${model.id} · ${changes.join(" · ")}`);
        }
        if (result.plannedLimitUpdatesTruncated) lines.push(`  … and ${result.limitsUpdated - result.plannedLimitUpdates.length} more`);
      }
      lines.push("Nothing saved.");
      notify(ctx, lines.join("\n"));
      return;
    }
    if (!result.configuredProvider) {
      notify(
        ctx,
        `Catalog updated for ${providerId}: ${result.catalogCount} models from ${result.endpoint}. Provider is not defined in models.json yet.`,
        "info",
      );
      return;
    }
    notify(
      ctx,
      `Reloaded ${providerId}: ${result.catalogCount} catalog models, ${result.added} added, ${result.limitsUpdated} limits updated (${result.totalConfigured} configured).`,
      "info",
    );
  } catch (error) {
    notify(ctx, `Reload failed: ${error instanceof Error ? error.message : String(error)}`, "error");
  } finally {
    setBusy(ctx, undefined);
  }
}

async function promptProviderContext(ctx: ScreenContext, pi: PiModelApi | undefined, providerId: string): Promise<void> {
  const snapshot = getModelsSnapshot();
  const provider = snapshot.models.providers?.[providerId];
  if (!provider) {
    notify(ctx, `Provider "${providerId}" is not defined in models.json.`, "error");
    return;
  }
  const defaults = snapshot.state.providerDefaults?.[providerId] ?? {};
  const first = provider.models?.[0];
  const contextInitial = String(defaults.contextWindow ?? first?.contextWindow ?? 128000);
  const contextWindow = await promptTokenCount(
    ctx,
    `Context window · ${providerId}`,
    "Default for new models and all configured models; accepts 128k, 1m, or 256000",
    contextInitial,
  );
  if (contextWindow === undefined) return;

  const maxInitial = defaults.maxTokens !== undefined ? String(defaults.maxTokens) : "";
  let maxTokens: number | null | undefined;
  for (;;) {
    maxTokens = await promptOptionalTokenCount(
      ctx,
      `Max output tokens · ${providerId}`,
      "Optional; accepts 64k, 1m, or 256000; blank keeps current and clamps to context",
      maxInitial,
    );
    if (maxTokens === undefined) return;
    if (maxTokens === null) break;
    if (maxTokens <= contextWindow) break;
    notify(ctx, `Max output tokens must be <= context window (${contextWindow}).`, "warning");
  }

  try {
    const result = await setProviderContext(ctx, pi, providerId, contextWindow, maxTokens ?? undefined);
    notify(
      ctx,
      `Updated ${result.updated} model${result.updated === 1 ? "" : "s"} for ${providerId}: ctx ${formatTokens(result.contextWindow)}${maxTokens ? ` · out ${formatTokens(maxTokens)}` : ""}.`,
      "info",
    );
  } catch (error) {
    notify(ctx, `Could not update context: ${error instanceof Error ? error.message : String(error)}`, "error");
  }
}

async function promptAddProvider(ctx: ScreenContext, pi?: PiModelApi): Promise<string | undefined> {
  const snapshot = getModelsSnapshot();
  const existingIds = new Set(Object.keys(snapshot.models.providers ?? {}).map((id) => id.toLowerCase()));
  let id: string | undefined;
  for (;;) {
    id = await promptRequiredText(
      ctx,
      "Add provider · id",
      "Letters, digits, dots, dashes, underscores",
    );
    if (id === undefined) return undefined;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
      notify(ctx, "Invalid provider id.", "warning");
      continue;
    }
    if (existingIds.has(id.toLowerCase())) {
      notify(ctx, `Provider "${id}" already exists.`, "warning");
      continue;
    }
    break;
  }

  const baseUrl = await promptRequiredText(
    ctx,
    `Add provider · ${id} · base URL`,
    "For example https://api.example.com/v1",
  );
  if (baseUrl === undefined) return undefined;

  const apiItems: MenuItem<string>[] = API_OPTIONS.map((api) => ({
    label: api,
    value: api,
    description: api === "openai-completions" ? "default for OpenAI-compatible gateways" : undefined,
  }));
  const api = await showMenu(ctx as any, `API type · ${id}`, apiItems, { width: 76 });
  if (api === undefined) return undefined;

  const apiKey = await showInput(ctx as any, `API key · ${id}`, {
    hint: "Key, $ENV_VAR, or !command · blank for local no-key servers",
    mask: true,
  });
  if (apiKey === undefined) return undefined;

  const name = await promptOptionalText(ctx, `Display name · ${id}`, "Optional, blank uses the provider id");
  if (name === undefined) return undefined;

  try {
    await addProvider(ctx, {
      id,
      baseUrl,
      api,
      apiKey: apiKey.trim() || undefined,
      name: name || undefined,
    });
    notify(ctx, `Provider "${id}" saved to models.json.`, "info");
  } catch (error) {
    notify(ctx, `Could not add provider: ${error instanceof Error ? error.message : String(error)}`, "error");
    return undefined;
  }

  const discoverNow = await showConfirm(
    ctx as any,
    "Discover models",
    `Fetch models now from ${baseUrl}?`,
    { defaultNo: false },
  );
  if (discoverNow) await runReloadProvider(ctx, id, pi);
  return id;
}

async function runProviderEditFlow(ctx: ScreenContext, pi: PiModelApi, providerId: string): Promise<void> {
  for (;;) {
    const snapshot = getModelsSnapshot();
    const provider = snapshot.models.providers?.[providerId];
    if (!provider) {
      notify(ctx, `Provider "${providerId}" is not defined in models.json.`, "warning");
      return;
    }
    const items: MenuItem<string>[] = [
      { label: "Display name", value: "name", description: provider.name ?? "(uses provider id)" },
      { label: "Base URL", value: "baseUrl", description: provider.baseUrl ?? "(not set)" },
      { label: "API type", value: "api", description: provider.api ?? "(not set)" },
      {
        label: "API key",
        value: "apiKey",
        description: provider.apiKey ? "(set)" : "(not set)",
      },
      {
        label: "Remove configured API key",
        value: "removeKey",
      },
      {
        label: "Auth header",
        value: "authHeader",
        description: provider.authHeader ? "enabled (Authorization: Bearer)" : "disabled",
      },
      {
        label: "Headers",
        value: "headers",
        description: provider.headers ? `${Object.keys(provider.headers).length} header(s)` : "(none)",
      },
      { label: "Back", value: "back" },
    ];
    const action = await showMenu(ctx as any, `Edit provider · ${providerId}`, items, { width: 84 });
    if (!action || action === "back") return;

    if (action === "name") {
      const value = await promptOptionalText(
        ctx,
        `Display name · ${providerId}`,
        "Blank removes the display name",
        provider.name ?? "",
      );
      if (value === undefined) continue;
      await editProvider(ctx, pi, providerId, { name: value || undefined });
      notify(ctx, value ? `Display name set to "${value}".` : "Display name removed.", "info");
    } else if (action === "baseUrl") {
      const value = await promptRequiredText(
        ctx,
        `Base URL · ${providerId}`,
        "For example https://api.example.com/v1",
        provider.baseUrl ?? "",
      );
      if (value === undefined) continue;
      await editProvider(ctx, pi, providerId, { baseUrl: value });
      notify(ctx, "Base URL updated. Reload models to refresh the catalog.", "info");
    } else if (action === "api") {
      const apiItems: MenuItem<string>[] = API_OPTIONS.map((api) => ({
        label: api,
        value: api,
        description: provider.api === api ? "current" : undefined,
      }));
      const value = await showMenu(ctx as any, `API type · ${providerId}`, apiItems, { width: 76 });
      if (value === undefined) continue;
      await editProvider(ctx, pi, providerId, { api: value });
      notify(ctx, `API type set to ${value}.`, "info");
    } else if (action === "apiKey" || action === "removeKey") {
      let next: string | undefined;
      if (action === "removeKey") {
        if (!await showConfirm(ctx as any, "Remove API key", `Remove the models.json key for ${providerId}?`, { defaultNo: true })) continue;
      } else {
        const value = await showInput(ctx as any, `Replace API key · ${providerId}`, {
          hint: "Enter a new key or $ENV_VAR; blank keeps the current key",
          mask: true,
        });
        if (!value?.trim()) continue;
        next = value.trim();
      }
      try {
        await editProvider(ctx, pi, providerId, { apiKey: next });
        const source = ctx.modelRegistry.getProviderAuthStatus?.(providerId).source;
        if (source === "stored" || source === "runtime") {
          notify(ctx, `models.json updated. Pi is using a ${source} credential for ${providerId} instead.`, "warning");
        } else {
          notify(ctx, next ? "API key updated." : "Configured API key removed.");
        }
      } catch (error) {
        notify(ctx, `API key change: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    } else if (action === "authHeader") {
      const enabled = await showConfirm(
        ctx as any,
        "Auth header",
        "Send the resolved API key as Authorization: Bearer?",
        { defaultNo: !provider.authHeader },
      );
      if (enabled === undefined) continue;
      await editProvider(ctx, pi, providerId, { authHeader: enabled ? true : undefined });
      notify(ctx, enabled ? "Auth header enabled." : "Auth header disabled.", "info");
    } else if (action === "headers") {
      const current = provider.headers ? JSON.stringify(provider.headers, null, 2) : "";
      const answer = await showInput(ctx as any, `Headers JSON · ${providerId}`, {
        hint: "JSON object of string values · blank removes headers",
        value: current.replace(/\n/g, " "),
      });
      if (answer === undefined) continue;
      if (!answer.trim()) {
        await editProvider(ctx, pi, providerId, { headers: undefined });
        notify(ctx, "Headers removed.", "info");
        continue;
      }
      try {
        const parsed = JSON.parse(answer);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a JSON object.");
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value !== "string") throw new Error(`Header "${key}" must be a string.`);
          headers[key] = value;
        }
        await editProvider(ctx, pi, providerId, { headers: Object.keys(headers).length > 0 ? headers : undefined });
        notify(ctx, "Headers updated.", "info");
      } catch (error) {
        notify(ctx, `Invalid headers JSON: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    }
  }
}

async function promptAddManualModel(ctx: ScreenContext, providerId: string): Promise<ModelEntry | undefined> {
  const snapshot = getModelsSnapshot();
  const provider = snapshot.models.providers?.[providerId];
  if (!provider) {
    notify(ctx, `Provider "${providerId}" is not defined in models.json.`, "error");
    return undefined;
  }
  let id: string | undefined;
  for (;;) {
    id = await promptRequiredText(ctx, `Add model · ${providerId} · id`, "API model id sent to the provider");
    if (id === undefined) return undefined;
    if (findModelEntry(provider, id)) {
      notify(ctx, `Model "${id}" already exists for ${providerId}.`, "warning");
      continue;
    }
    break;
  }
  const catalogModel = snapshot.catalog.providers?.[providerId]?.models.find((model) => model.id === id);
  const defaults = snapshot.state.providerDefaults?.[providerId] ?? {};
  const catalogOrDefaultsContext = defaults.contextWindow ?? catalogModel?.contextWindow;
  const contextAnswer = await promptOptionalTokenCount(
    ctx,
    `Context window · ${id}`,
    "Blank uses provider default, catalog, or 128000; accepts 128k or 1m",
    catalogOrDefaultsContext !== undefined ? String(catalogOrDefaultsContext) : "",
  );
  if (contextAnswer === undefined) return undefined;
  const contextWindow = contextAnswer ?? undefined;

  const rawMaxDefault = defaults.maxTokens ?? catalogModel?.maxTokens;
  let maxTokens: number | null | undefined;
  for (;;) {
    maxTokens = await promptOptionalTokenCount(
      ctx,
      `Max output tokens · ${id}`,
      "Blank uses provider default, catalog, or 16384; accepts 16k or 1m",
      rawMaxDefault !== undefined ? String(rawMaxDefault) : "",
    );
    if (maxTokens === undefined) return undefined;
    if (maxTokens === null) break;
    const effectiveContext = contextWindow ?? catalogOrDefaultsContext ?? 128000;
    if (maxTokens <= effectiveContext) break;
    notify(ctx, `Max output tokens must be <= context window (${effectiveContext}).`, "warning");
  }

  const reasoning = await showConfirm(
    ctx as any,
    "Reasoning",
    `Mark ${id} as supporting reasoning?`,
    { defaultNo: !(catalogModel?.reasoning ?? false) },
  );
  if (reasoning === undefined) return undefined;
  const imageInput = await showConfirm(
    ctx as any,
    "Image input",
    `Does ${id} accept image input?`,
    { defaultNo: !(catalogModel?.input.includes("image") ?? false) },
  );
  if (imageInput === undefined) return undefined;
  const name = await promptOptionalText(
    ctx,
    `Display name · ${id}`,
    "Optional, blank uses the model id",
    catalogModel?.name ?? "",
  );
  if (name === undefined) return undefined;
  try {
    const entry = await addModelManually(ctx, providerId, {
      id,
      name: name || undefined,
      contextWindow,
      maxTokens: maxTokens ?? undefined,
      reasoning,
      imageInput,
    });
    notify(ctx, `Added model ${providerId}/${entry.id}.`, "info");
    return entry;
  } catch (error) {
    notify(ctx, `Could not add model: ${error instanceof Error ? error.message : String(error)}`, "error");
    return undefined;
  }
}

async function runModelDetail(ctx: ScreenContext, pi: PiModelApi, providerId: string, modelId: string): Promise<void> {
  for (;;) {
    const snapshot = getModelsSnapshot();
    const provider = snapshot.models.providers?.[providerId];
    const entry = provider ? findModelEntry(provider, modelId) : undefined;
    if (!entry) return;
    const active = ctx.model?.provider === providerId && ctx.model?.id === modelId;
    const hasImage = Array.isArray(entry.input) && entry.input.includes("image");
    const items: MenuItem<string>[] = [
      {
        label: "Set active model",
        value: "active",
        description: active ? "currently active" : "activate, save as default, add to enabled models",
      },
      {
        label: "Set context window",
        value: "context",
        description: formatTokens(entry.contextWindow),
      },
      {
        label: "Set max output tokens",
        value: "maxTokens",
        description: formatTokens(entry.maxTokens),
      },
      {
        label: "Toggle reasoning",
        value: "reasoning",
        description: entry.reasoning ? "on" : "off",
      },
      {
        label: "Toggle image input",
        value: "image",
        description: hasImage ? "on" : "off",
      },
      {
        label: "Edit display name",
        value: "name",
        description: entry.name ?? "(uses model id)",
      },
      {
        label: "Remove from provider",
        value: "remove",
        description: "remove from models.json and enabled models",
      },
      { label: "Back", value: "back" },
    ];
    const action = await showMenu(ctx as any, `Model · ${providerId}/${modelId}`, items, {
      width: 88,
      footer: "Type to filter  |  ↑↓ navigate  |  Enter select  |  Esc back",
    });
    if (!action || action === "back") return;

    if (action === "active") {
      try {
        const result = await selectModel(ctx, pi, providerId, modelId);
        if (result.activated) {
          notify(
            ctx,
            `Active model: ${result.reference}${result.savedAsDefault ? " (saved as default)" : ""} · ${describeModelLimits(result)}.`,
            "info",
          );
        } else {
          notify(ctx, result.warning ?? `Could not activate ${result.reference}.`, "warning");
        }
      } catch (error) {
        notify(ctx, `Could not select model: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
      continue;
    }

    if (action === "context") {
      const value = await promptTokenCount(
        ctx,
        `Context window · ${modelId}`,
        "Tokens; accepts 128k, 1m, or 256000; max output is clamped if needed",
        String(entry.contextWindow ?? 128000),
      );
      if (value === undefined) continue;
      try {
        const updated = await updateModelEntry(ctx, pi, providerId, modelId, { contextWindow: value });
        notify(ctx, `${modelId}: ${describeModelLimits(updated)}.`, "info");
      } catch (error) {
        notify(ctx, `Could not update model: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
      continue;
    }

    if (action === "maxTokens") {
      const contextLimit = entry.contextWindow ?? 128000;
      let value: number | undefined;
      for (;;) {
        value = await promptTokenCount(
          ctx,
          `Max output tokens · ${modelId}`,
          `Must be <= context window (${formatTokens(contextLimit)}) · accepts 64k or 1m`,
          String(entry.maxTokens ?? Math.min(16384, contextLimit)),
        );
        if (value === undefined) break;
        if (value <= contextLimit) break;
        notify(ctx, `Max output tokens must be <= context window (${contextLimit}).`, "warning");
      }
      if (value === undefined) continue;
      try {
        const updated = await updateModelEntry(ctx, pi, providerId, modelId, { maxTokens: value });
        notify(ctx, `${modelId}: ${describeModelLimits(updated)}.`, "info");
      } catch (error) {
        notify(ctx, `Could not update model: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
      continue;
    }

    if (action === "reasoning") {
      const updated = await updateModelEntry(ctx, pi, providerId, modelId, { reasoning: !entry.reasoning });
      notify(ctx, `${modelId}: reasoning ${updated.reasoning ? "enabled" : "disabled"}.`, "info");
      continue;
    }

    if (action === "image") {
      const nextInput = hasImage ? ["text"] : ["text", "image"];
      const updated = await updateModelEntry(ctx, pi, providerId, modelId, { input: nextInput });
      notify(ctx, `${modelId}: image input ${updated.input?.includes("image") ? "enabled" : "disabled"}.`, "info");
      continue;
    }

    if (action === "name") {
      const value = await promptOptionalText(
        ctx,
        `Display name · ${modelId}`,
        "Blank removes the display name",
        entry.name ?? "",
      );
      if (value === undefined) continue;
      const updated = await updateModelEntry(ctx, pi, providerId, modelId, { name: value || undefined });
      notify(ctx, updated.name ? `Display name set to "${updated.name}".` : "Display name removed.", "info");
      continue;
    }

    if (action === "remove") {
      const confirmed = await showConfirm(
        ctx as any,
        "Remove model",
        `Remove ${providerId}/${modelId} from models.json${entry ? " and enabled models" : ""}?`,
        { defaultNo: true },
      );
      if (!confirmed) continue;
      try {
        const result = await removeModel(ctx, providerId, modelId);
        if (result.removed) notify(ctx, `Removed model ${providerId}/${modelId}.`, "info");
        else notify(ctx, `Model ${providerId}/${modelId} was not configured.`, "warning");
      } catch (error) {
        notify(ctx, `Could not remove model: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
      return;
    }
  }
}

async function runModelManager(ctx: ScreenContext, pi: PiModelApi, providerId: string): Promise<void> {
  for (;;) {
    const snapshot = getModelsSnapshot();
    const provider = snapshot.models.providers?.[providerId];
    if (!provider) {
      notify(ctx, `Provider "${providerId}" is not defined in models.json.`, "warning");
      return;
    }
    const configured = [...(provider.models ?? [])].sort((left, right) => left.id.localeCompare(right.id));
    const configuredIds = new Set(configured.map((model) => model.id));
    const catalogOnly = getModelCatalogEntries(providerId)
      .filter((model) => !configuredIds.has(model.id))
      .sort((left, right) => left.id.localeCompare(right.id));
    const items: MenuItem<string | { modelId: string }>[] = [
      { label: "Reload models", value: "reload", description: "fetch live catalog and merge limits/new models" },
      { label: "Set provider context window", value: "context", description: "apply to all configured models and future additions" },
    ];
    if (catalogOnly.length > 0) {
      items.push({
        label: `Add from catalog (${catalogOnly.length})`,
        value: "catalog",
        description: "choose a discovered model to add to models.json",
      });
    }
    items.push({ label: "Add model manually", value: "manual", description: "define a custom model id and limits" });

    for (const entry of configured) {
      const active = ctx.model?.provider === providerId && ctx.model?.id === entry.id;
      const parts = [describeModelLimits(entry)];
      if (active) parts.push("active");
      if (entry.limitSource) parts.push(entry.limitSource);
      items.push({
        label: entry.id,
        value: { modelId: entry.id },
        description: parts.join(" · "),
      });
    }
    items.push({ label: "Back", value: "back" });

    const summary = providerSummary(ctx, providerId);
    const title = `Models · ${providerId} · ${providerModelCountLabel(summary.configuredModels, summary.catalogModels)}`;
    const choice = await showMenu(ctx as any, title, items, {
      width: 100,
      maxVisible: 14,
      footer: "Type to filter  |  ↑↓ navigate  |  Enter select  |  Esc back",
    });
    if (choice === undefined || choice === "back") return;

    if (choice === "reload") {
      await runReloadProvider(ctx, providerId, pi);
      continue;
    }
    if (choice === "context") {
      await promptProviderContext(ctx, pi, providerId);
      continue;
    }
    if (choice === "catalog") {
      const catalogItems: MenuItem<CatalogModel>[] = catalogOnly.map((model) => ({
        label: model.id,
        value: model,
        description: [model.name, describeModelLimits(model), model.reasoning ? "reasoning" : "", model.input.includes("image") ? "image" : ""]
          .filter(Boolean)
          .join(" · "),
      }));
      const selected = await showMenu(ctx as any, `Catalog models · ${providerId}`, catalogItems, {
        width: 96,
        maxVisible: 14,
        footer: "Type to filter  |  ↑↓ navigate  |  Enter add  |  Esc back",
      });
      if (!selected) continue;
      try {
        const result = await ensureModelConfigured(ctx, providerId, selected.id);
        if (result.added) notify(ctx, `Added ${providerId}/${selected.id} from catalog.`, "info");
        await runModelDetail(ctx, pi, providerId, selected.id);
      } catch (error) {
        notify(ctx, `Could not add model: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
      continue;
    }
    if (choice === "manual") {
      const entry = await promptAddManualModel(ctx, providerId);
      if (entry) await runModelDetail(ctx, pi, providerId, entry.id);
      continue;
    }
    if (typeof choice === "object" && "modelId" in choice) {
      await runModelDetail(ctx, pi, providerId, choice.modelId);
    }
  }
}

async function runProviderDetail(ctx: ScreenContext, pi: PiModelApi, providerId: string): Promise<"back" | "deleted"> {
  for (;;) {
    const snapshot = getModelsSnapshot();
    const provider = snapshot.models.providers?.[providerId];
    if (!provider) return "back";
    const summary = providerSummary(ctx, providerId);
    const defaultsText = summary.defaults.contextWindow !== undefined
      ? `ctx ${formatTokens(summary.defaults.contextWindow)}${summary.defaults.maxTokens ? ` · out ${formatTokens(summary.defaults.maxTokens)}` : ""}`
      : "not set";
    const items: MenuItem<string>[] = [
      {
        label: "Set active provider",
        value: "active",
        description: summary.active ? "currently active" : "pick a model and switch to this provider",
      },
      {
        label: "Reload models",
        value: "reload",
        description: summary.catalogFetchedAt
          ? `${summary.catalogModels} in catalog · fetched ${formatTimestamp(summary.catalogFetchedAt)}`
          : "fetch live catalog from the endpoint",
      },
      { label: "Preview reload", value: "preview", description: "inspect added IDs and limit changes without saving" },
      {
        label: "Models & context",
        value: "models",
        description: providerModelCountLabel(summary.configuredModels, summary.catalogModels),
      },
      {
        label: "Set context window for all models",
        value: "context",
        description: defaultsText,
      },
      {
        label: "Edit provider",
        value: "edit",
        description: `${summary.api ?? "api?"} · ${summary.baseUrl ?? "no baseUrl"}`,
      },
      {
        label: "Add model manually",
        value: "manual",
        description: "define a custom model entry and limits",
      },
      {
        label: "Delete provider",
        value: "delete",
        description: "remove models.json entry and cached catalog",
      },
      { label: "Back", value: "back" },
    ];
    const action = await showMenu(ctx as any, `Provider · ${providerId}`, items, {
      width: 96,
      maxVisible: 12,
      footer: "Type to filter  |  ↑↓ navigate  |  Enter select  |  Esc back",
    });
    if (!action || action === "back") return "back";

    if (action === "active") {
      setBusy(ctx, `Activating provider ${providerId}…`);
      try {
        const result = await setActiveProvider(ctx, pi, providerId);
        if (result.activated && result.model) {
          notify(
            ctx,
            `Active provider: ${providerId} · model ${providerId}/${result.model.id}.`,
            "info",
          );
        } else if (result.warning) {
          notify(ctx, result.warning, "warning");
        }
      } catch (error) {
        notify(ctx, `Could not activate provider: ${error instanceof Error ? error.message : String(error)}`, "error");
      } finally {
        setBusy(ctx, undefined);
      }
      continue;
    }
    if (action === "reload" || action === "preview") {
      await runReloadProvider(ctx, providerId, pi, action === "reload" ? "merge" : "preview");
      continue;
    }
    if (action === "models") {
      await runModelManager(ctx, pi, providerId);
      continue;
    }
    if (action === "context") {
      await promptProviderContext(ctx, pi, providerId);
      continue;
    }
    if (action === "edit") {
      await runProviderEditFlow(ctx, pi, providerId);
      continue;
    }
    if (action === "manual") {
      const entry = await promptAddManualModel(ctx, providerId);
      if (entry) await runModelDetail(ctx, pi, providerId, entry.id);
      continue;
    }
    if (action === "delete") {
      const confirmed = await showConfirm(
        ctx as any,
        "Delete provider",
        `Delete provider "${providerId}" from models.json?\nIts cached catalog, enabled model entries, and default settings will also be removed.`,
        { defaultNo: true },
      );
      if (!confirmed) continue;
      try {
        await deleteProvider(ctx, providerId);
        notify(ctx, `Deleted provider "${providerId}".`, "info");
      } catch (error) {
        notify(ctx, `Could not delete provider: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
      return "deleted";
    }
  }
}

export async function runProviderManager(
  ctx: ScreenContext,
  pi: PiModelApi,
  initialProviderId?: string,
): Promise<string | undefined> {
  if (initialProviderId) {
    await runProviderDetail(ctx, pi, initialProviderId);
    return initialProviderId;
  }
  for (;;) {
    const snapshot = getModelsSnapshot();
    const providerIds = new Set<string>();
    for (const id of Object.keys(snapshot.models.providers ?? {})) providerIds.add(id);
    for (const id of Object.keys(snapshot.catalog.providers ?? {})) providerIds.add(id);
    const sorted = [...providerIds].sort((left, right) => left.localeCompare(right));

    type Choice = { kind: "provider"; providerId: string } | { kind: "add" };
    const items: MenuItem<Choice>[] = sorted.map((providerId) => {
      const summary = providerSummary(ctx, providerId);
      const defaults = summary.defaults;
      const parts = [
        summary.baseUrl ?? "no baseUrl",
        providerModelCountLabel(summary.configuredModels, summary.catalogModels),
      ];
      if (defaults.contextWindow !== undefined) {
        parts.push(`ctx ${formatTokens(defaults.contextWindow)}${defaults.maxTokens ? ` / out ${formatTokens(defaults.maxTokens)}` : ""}`);
      }
      if (summary.current) parts.push("current");
      else if (summary.active) parts.push("active");
      const configured = Boolean(snapshot.models.providers?.[providerId]);
      return {
        label: `${providerId}${configured ? "" : " (catalog only)"}`,
        value: { kind: "provider", providerId },
        description: parts.join(" · "),
      };
    });
    items.push({
      label: "+ Add provider",
      value: { kind: "add" },
      description: "configure base URL, API type, key, then discover models",
    });

    const currentProvider = activeProviderFromContext(ctx);
    const initialIndex = Math.max(
      0,
      currentProvider ? sorted.indexOf(currentProvider) : 0,
    );
    const title = `Providers · ${sorted.length} total · active ${currentProvider ?? "none"}`;
    const choice = await showMenu(ctx as any, title, items, {
      width: 104,
      maxVisible: 12,
      initialIndex,
      footer: "Type to filter  |  ↑↓ navigate  |  Enter open  |  Esc close",
    });
    if (!choice) return undefined;
    if (choice.kind === "add") {
      const id = await promptAddProvider(ctx, pi);
      if (id) await runProviderDetail(ctx, pi, id);
      continue;
    }
    await runProviderDetail(ctx, pi, choice.providerId);
  }
}

export async function runSetModelPicker(
  ctx: ScreenContext,
  pi: PiModelApi,
  initialQuery?: string,
): Promise<void> {
  const index = getModelIndex(ctx);
  const activeProvider = activeProviderFromContext(ctx);
  const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  const chosen = await showModelPicker(ctx as any, index, {
    title: "Select model",
    initialQuery: initialQuery ?? "",
    preferredProvider: activeProvider,
    currentReference: current,
  });
  if (!chosen) return;
  try {
    const result = await selectModel(ctx, pi, chosen.provider, chosen.id);
    if (result.activated) {
      notify(
        ctx,
        `Active model: ${result.reference}${result.savedAsDefault ? " (saved as default)" : ""} · ${describeModelLimits(result)}.`,
        "info",
      );
    } else {
      notify(ctx, result.warning ?? `Could not activate ${result.reference}.`, "warning");
    }
  } catch (error) {
    notify(ctx, `Could not select model: ${error instanceof Error ? error.message : String(error)}`, "error");
  }
}

export async function promptSetModelContext(ctx: ScreenContext, pi: PiModelApi): Promise<void> {
  const active = ctx.model;
  if (!active || !active.provider || !active.id) {
    notify(ctx, "No active model is selected.", "warning");
    return;
  }
  const snapshot = getModelsSnapshot();
  const provider = snapshot.models.providers?.[active.provider];
  const entry = provider ? findModelEntry(provider, active.id) : undefined;
  const contextInitial = String(entry?.contextWindow ?? active.contextWindow ?? 128000);
  const contextWindow = await promptTokenCount(
    ctx,
    `Context window · ${active.provider}/${active.id}`,
    "Tokens for the active model; accepts 128k, 1m, or 256000",
    contextInitial,
  );
  if (contextWindow === undefined) return;

  const maxInitialRaw = entry?.maxTokens ?? active.maxTokens;
  const maxInitial = maxInitialRaw !== undefined ? String(Math.min(maxInitialRaw, contextWindow)) : "";
  let maxTokens: number | null | undefined;
  for (;;) {
    maxTokens = await promptOptionalTokenCount(
      ctx,
      `Max output tokens · ${active.provider}/${active.id}`,
      "Optional; accepts 64k or 1m; blank keeps current and clamps to context",
      maxInitial,
    );
    if (maxTokens === undefined) return;
    if (maxTokens === null) break;
    if (maxTokens <= contextWindow) break;
    notify(ctx, `Max output tokens must be <= context window (${formatTokens(contextWindow)}).`, "warning");
  }

  try {
    const result = await setActiveModelContext(ctx, pi, contextWindow, maxTokens ?? undefined);
    const output = result.maxTokens !== undefined ? ` · out ${formatTokens(result.maxTokens)}` : "";
    notify(ctx, `Context updated for ${result.reference}: ctx ${formatTokens(result.contextWindow)}${output}.`, "info");
  } catch (error) {
    notify(ctx, `Could not update context: ${error instanceof Error ? error.message : String(error)}`, "error");
  }
}

export async function promptDeleteProvider(ctx: ScreenContext, providerId: string): Promise<void> {
  const confirmed = await showConfirm(
    ctx as any,
    "Delete provider",
    `Delete provider "${providerId}"?`,
    { defaultNo: true },
  );
  if (!confirmed) return;
  await deleteProvider(ctx, providerId);
  notify(ctx, `Deleted provider "${providerId}".`, "info");
}

export async function promptEditProvider(ctx: ScreenContext, pi: PiModelApi, providerId: string): Promise<void> {
  await runProviderEditFlow(ctx, pi, providerId);
}

export async function promptAddProviderFlow(ctx: ScreenContext, pi?: PiModelApi): Promise<string | undefined> {
  return promptAddProvider(ctx, pi);
}

export { runProviderDetail, runModelManager, runModelDetail, promptProviderContext, runReloadProvider };
