import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
  type ActionContext,
  activeProviderFromContext,
  addProvider,
  deleteProvider,
  describeModelLimits,
  getModelIndex,
  getModelsSnapshot,
  invalidateModelIndex,
  refreshActiveSessionModel,
  setActiveModelContext,
  setActiveProvider,
  setProviderContext,
  selectModel,
} from "./actions.ts";
import { formatTimestamp, formatTokens, parseTokenCount } from "./io.ts";
import {
  promptAddProviderFlow,
  promptDeleteProvider,
  promptEditProvider,
  promptProviderContext,
  promptSetModelContext,
  runModelManager,
  runProviderDetail,
  runProviderManager,
  runReloadProvider,
  runSetModelPicker,
  type ScreenContext,
} from "./screens.ts";
import { resolveModelQuery, searchModels } from "./search.ts";
import { loadCatalogFile, loadModelsFile, loadState, providerDisplayName, saveState } from "./store.ts";
import { PROVIDER_SUBCOMMANDS } from "./types.ts";

let latestContext: any;

function providerIds(): string[] {
  const models = loadModelsFile();
  const catalog = loadCatalogFile();
  const ids = new Set<string>();
  for (const id of Object.keys(models.providers ?? {})) ids.add(id);
  for (const id of Object.keys(catalog.providers ?? {})) ids.add(id);
  return [...ids].sort((left, right) => left.localeCompare(right));
}

function resolveProviderId(raw: string): string | undefined {
  const ids = providerIds();
  if (ids.includes(raw)) return raw;
  const lowered = raw.toLowerCase();
  const matches = ids.filter((id) => id.toLowerCase() === lowered);
  if (matches.length === 1) return matches[0];
  return undefined;
}

function fallbackContext(): any {
  return {
    modelRegistry: {
      getAll: () => [],
      refresh: async () => undefined,
      find: () => undefined,
    },
  };
}

function completionContext(): any {
  return latestContext ?? fallbackContext();
}

function providerCompletions(prefix: string): AutocompleteItem[] | null {
  const ids = providerIds();
  const models = loadModelsFile();
  const catalog = loadCatalogFile();

  const spaceMatch = /^(\S+)(\s+)(.*)$/s.exec(prefix);
  if (!spaceMatch) {
    const token = prefix.trim().toLowerCase();
    const items: AutocompleteItem[] = [];
    for (const id of ids) {
      if (token && !id.toLowerCase().startsWith(token)) continue;
      const provider = models.providers?.[id];
      const providerCatalog = catalog.providers?.[id];
      const configured = provider?.models?.length ?? 0;
      const discovered = providerCatalog?.models.length ?? 0;
      const parts: string[] = [];
      if (configured > 0 || provider) parts.push(`${configured} configured`);
      if (discovered > 0) parts.push(`${discovered} catalog`);
      if (provider?.baseUrl) parts.push(provider.baseUrl);
      items.push({
        value: `${id} `,
        label: id,
        description: parts.join(" · ") || (provider ? "configured" : "catalog only"),
      });
    }
    if (!token || "add".startsWith(token)) {
      items.push({
        value: "add ",
        label: "add",
        description: "Configure a new provider",
      });
    }
    return items.length > 0 ? items : null;
  }

  const providerToken = spaceMatch[1];
  const rest = spaceMatch[3];
  if (providerToken.toLowerCase() === "add") return null;
  const providerId = resolveProviderId(providerToken);
  if (!providerId) return null;
  const flag = /^reload\s+(\S*)$/i.exec(rest);
  if (flag) {
    const options = ["--preview", "--catalog-only"].filter(option => option.startsWith(flag[1]));
    return options.length ? options.map(option => ({ value: `${providerId} reload ${option}`, label: option })) : null;
  }
  if (/\s/.test(rest)) return null;
  const token = rest.toLowerCase();
  const items: AutocompleteItem[] = [];
  for (const subcommand of PROVIDER_SUBCOMMANDS) {
    if (token && !subcommand.value.startsWith(token)) continue;
    items.push({
      value: `${providerId} ${subcommand.value} `,
      label: subcommand.value,
      description: subcommand.description,
    });
  }
  return items.length > 0 ? items : null;
}

function providerLabel(providerId: string, provider?: { name?: string }): string {
  const display = providerDisplayName(providerId, provider as any);
  return display === providerId ? providerId : `${providerId} (${display})`;
}

function notifyProviderSummary(ctx: any, providerId: string): void {
  const snapshot = getModelsSnapshot();
  const provider = snapshot.models.providers?.[providerId];
  const catalog = snapshot.catalog.providers?.[providerId];
  const defaults = snapshot.state.providerDefaults?.[providerId] ?? {};
  const activeProvider = activeProviderFromContext(ctx);
  const lines = [
    `Provider: ${providerLabel(providerId, provider)}`,
    `Base URL: ${provider?.baseUrl ?? "(not in models.json)"}`,
    `API: ${provider?.api ?? "(not set)"}`,
    `API key: ${provider?.apiKey ? "set" : "not set"}`,
    `Models: ${provider?.models?.length ?? 0} configured · ${catalog?.models.length ?? 0} catalog`,
    `Catalog fetched: ${catalog?.fetchedAt ? formatTimestamp(catalog.fetchedAt) : "never"}`,
    `Default limits: ctx ${defaults.contextWindow ?? "not set"}${defaults.maxTokens ? ` · out ${defaults.maxTokens}` : ""}`,
    `Active provider: ${activeProvider ?? "none"}${ctx.model ? ` · current model ${ctx.model.provider}/${ctx.model.id}` : ""}`,
  ];
  ctx.ui.notify(lines.join("\n"), "info");
}

function notifyProviderOverview(ctx: any): void {
  const snapshot = getModelsSnapshot();
  const ids = providerIds();
  if (ids.length === 0) {
    ctx.ui.notify("No providers configured. Use /set-prov add or run /set-prov in the TUI.", "info");
    return;
  }
  const activeProvider = activeProviderFromContext(ctx);
  const lines = ids.map((id) => {
    const provider = snapshot.models.providers?.[id];
    const catalog = snapshot.catalog.providers?.[id];
    const marker = id === activeProvider ? "* " : "  ";
    return `${marker}${providerLabel(id, provider)} · ${provider?.baseUrl ?? "catalog only"} · ${provider?.models?.length ?? 0} configured · ${catalog?.models.length ?? 0} catalog`;
  });
  ctx.ui.notify(`Providers:\n${lines.join("\n")}\n\nRun /set-prov in the TUI to manage them.`, "info");
}

function notifySelectResult(ctx: any, result: Awaited<ReturnType<typeof selectModel>>): void {
  if (result.activated) {
    ctx.ui.notify(
      `Active model: ${result.reference}${result.savedAsDefault ? " (saved as default)" : ""} · ${describeModelLimits(result)}.`,
      "info",
    );
  } else {
    ctx.ui.notify(result.warning ?? `Could not activate ${result.reference}.`, "warning");
  }
}

function notifyModelList(ctx: any, providerId: string): void {
  const snapshot = getModelsSnapshot();
  const provider = snapshot.models.providers?.[providerId];
  if (!provider) {
    ctx.ui.notify(`Provider "${providerId}" is not defined in models.json.`, "warning");
    return;
  }
  const configured = provider.models ?? [];
  if (configured.length === 0) {
    ctx.ui.notify(`Provider "${providerId}" has no configured models. Run /set-prov ${providerId} reload.`, "info");
    return;
  }
  const catalogCount = snapshot.catalog.providers?.[providerId]?.models.length ?? 0;
  const shown = configured.slice(0, 30);
  const lines = shown.map((entry) => {
    const active = ctx.model?.provider === providerId && ctx.model?.id === entry.id ? " · active" : "";
    return `  ${entry.id} — ${describeModelLimits(entry)}${active}`;
  });
  if (configured.length > shown.length) lines.push(`  … and ${configured.length - shown.length} more`);
  ctx.ui.notify(
    `Models for ${providerId} (${configured.length} configured · ${catalogCount} catalog):\n${lines.join("\n")}\n\nRun /set-prov in the TUI to edit models and context windows.`,
    "info",
  );
}

function parseApiOptions(tokens: string[]): { id?: string; baseUrl?: string; api?: string; apiKey?: string; name?: string } {
  return {
    id: tokens[1],
    baseUrl: tokens[2],
    api: tokens[3],
    apiKey: tokens[4],
    name: tokens.slice(5).join(" ") || undefined,
  };
}

export default function setProvExtension(pi: ExtensionAPI): void {
  pi.on("session_start" as any, (_event: any, ctx: any) => {
    latestContext = ctx;
    invalidateModelIndex();
  });
  pi.on("session_shutdown" as any, () => {
    latestContext = undefined;
  });
  pi.on("model_select", async (event, ctx) => {
    const provider = event?.model?.provider;
    if (typeof provider !== "string" || !provider) return;
    if (ctx.scopedModels.length && event.model !== ctx.modelRegistry.find(provider, event.model.id)) {
      try {
        await refreshActiveSessionModel(ctx as ActionContext, pi, provider, event.model.id);
      } catch (error) {
        ctx.ui.notify(String(error), "warning");
      }
    }
    try {
      const state = loadState();
      if (state.activeProvider !== provider) {
        state.activeProvider = provider;
        saveState(state);
      }
    } catch {}
    invalidateModelIndex();
  });

  pi.registerCommand("set-prov" as any, {
    description: "Manage providers: /set-prov [provider] [active|reload|models|context|edit|delete]",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      try {
        return providerCompletions(prefix);
      } catch {
        return null;
      }
    },
    handler: async (args: string, ctx: any) => {
      const screen = ctx as ScreenContext;
      const isTui = ctx.mode === "tui";
      const tokens = args.trim().split(/\s+/).filter(Boolean);

      if (tokens.length === 0) {
        if (isTui) await runProviderManager(screen, pi);
        else notifyProviderOverview(ctx);
        return;
      }

      if (tokens[0].toLowerCase() === "add") {
        if (isTui) {
          const id = await promptAddProviderFlow(screen, pi);
          if (id) notifyProviderSummary(ctx, id);
          return;
        }
        const parsed = parseApiOptions(tokens);
        if (!parsed.id || !parsed.baseUrl) {
          ctx.ui.notify("Usage: /set-prov add <id> <baseUrl> [api] [apiKey] [name]", "warning");
          return;
        }
        try {
          await addProvider(ctx, {
            id: parsed.id,
            baseUrl: parsed.baseUrl,
            api: parsed.api ?? "openai-completions",
            apiKey: parsed.apiKey,
            name: parsed.name,
          });
          ctx.ui.notify(`Added provider "${parsed.id}". Run /set-prov ${parsed.id} reload to discover models.`, "info");
        } catch (error) {
          ctx.ui.notify(`Could not add provider: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }

      const providerId = resolveProviderId(tokens[0]);
      if (!providerId) {
        const available = providerIds();
        ctx.ui.notify(
          `Unknown provider "${tokens[0]}".${available.length ? ` Available: ${available.join(", ")}` : ""}`,
          "error",
        );
        return;
      }

      const action = (tokens[1] ?? "").toLowerCase();
      if (!action) {
        if (isTui) await runProviderDetail(screen, pi, providerId);
        else notifyProviderSummary(ctx, providerId);
        return;
      }

      if (action === "active") {
        try {
          const result = await setActiveProvider(ctx, pi, providerId);
          if (result.activated && result.model) {
            ctx.ui.notify(
              `Active provider: ${providerId} · model ${providerId}/${result.model.id}.`,
              "info",
            );
          } else if (result.warning) {
            ctx.ui.notify(result.warning, "warning");
          }
        } catch (error) {
          ctx.ui.notify(`Could not activate provider: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }

      if (action === "reload") {
        const flag = tokens[2];
        if (tokens.length > 3 || (flag && flag !== "--preview" && flag !== "--catalog-only")) {
          ctx.ui.notify(`Usage: /set-prov ${providerId} reload [--preview | --catalog-only]`, "warning");
          return;
        }
        const mode = flag === "--preview" ? "preview" : flag === "--catalog-only" ? "catalog" : "merge";
        await runReloadProvider(screen, providerId, pi, mode);
        return;
      }

      if (action === "models") {
        if (isTui) await runModelManager(screen, pi, providerId);
        else notifyModelList(ctx, providerId);
        return;
      }

      if (action === "context") {
        if (tokens.length >= 3) {
          const contextWindow = parseTokenCount(tokens[2]);
          if (contextWindow === undefined) {
            ctx.ui.notify("Context window must be a positive number (for example 128k, 1m, or 256000).", "error");
            return;
          }
          let maxTokens: number | undefined;
          if (tokens.length >= 4) {
            maxTokens = parseTokenCount(tokens[3]);
            if (maxTokens === undefined) {
              ctx.ui.notify("Max output tokens must be a positive number (for example 32k, 1m, or 32768).", "error");
              return;
            }
            if (maxTokens > contextWindow) {
              ctx.ui.notify(
                `Max output tokens (${formatTokens(maxTokens)}) cannot be greater than the context window (${formatTokens(contextWindow)}).`,
                "error",
              );
              return;
            }
          }
          try {
            const result = await setProviderContext(ctx, pi, providerId, contextWindow, maxTokens);
            ctx.ui.notify(
              `Updated ${result.updated} models for ${providerId}: ctx ${formatTokens(result.contextWindow)}${maxTokens ? ` · out ${formatTokens(maxTokens)}` : ""}.`,
              "info",
            );
          } catch (error) {
            ctx.ui.notify(`Could not update context: ${error instanceof Error ? error.message : String(error)}`, "error");
          }
          return;
        }
        if (isTui) await promptProviderContext(screen, pi, providerId);
        else ctx.ui.notify(`Usage: /set-prov ${providerId} context <contextWindow> [maxTokens]`, "warning");
        return;
      }

      if (action === "edit") {
        if (isTui) await promptEditProvider(screen, pi, providerId);
        else ctx.ui.notify("Editing a provider interactively requires the TUI. Run /set-prov in the TUI.", "warning");
        return;
      }

      if (action === "delete") {
        if (isTui) {
          await promptDeleteProvider(screen, providerId);
          return;
        }
        if (tokens.includes("--yes")) {
          try {
            await deleteProvider(ctx, providerId);
            ctx.ui.notify(`Deleted provider "${providerId}".`, "info");
          } catch (error) {
            ctx.ui.notify(`Could not delete provider: ${error instanceof Error ? error.message : String(error)}`, "error");
          }
        } else {
          ctx.ui.notify(`Run /set-prov ${providerId} delete --yes or use the TUI.`, "warning");
        }
        return;
      }

      ctx.ui.notify(
        `Unknown action "${action}". Use active, reload, models, context, edit, or delete.`,
        "error",
      );
    },
  } as any);

  pi.registerCommand("set-model" as any, {
    description: "Find and activate a model quickly, or set the active model's context window",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      try {
        const leading = prefix.trimStart();
        if (/^context\s+/i.test(leading)) {
          const arg = leading.replace(/^context\s+/i, "").toLowerCase();
          return "show".startsWith(arg)
            ? [{ value: "context show", label: "show", description: "Inspect the current session limits and usage" }]
            : null;
        }
        const trimmed = prefix.trim();
        const lowered = trimmed.toLowerCase();
        const items: AutocompleteItem[] = [];
        if ("context".startsWith(lowered)) {
          items.push({
            value: "context ",
            label: "context",
            description: "Set context window for the active model",
          });
        }
        if (lowered !== "context") {
          const ctx = completionContext();
          const index = getModelIndex(ctx);
          const activeProvider = activeProviderFromContext(ctx);
          const limit = items.length > 0 ? 24 : 25;
          const results = searchModels(index, trimmed, {
            limit,
            preferredProvider: activeProvider,
          });
          for (const model of results.items) {
            const parts = [model.provider];
            if (model.name) parts.push(model.name);
            parts.push(describeModelLimits(model));
            if (model.source === "catalog") parts.push("catalog");
            else if (!model.configured && model.source !== "config") parts.push("registry");
            items.push({
              value: `${model.ref} `,
              label: model.id,
              description: parts.join(" · "),
            });
          }
        }
        return items.length > 0 ? items : null;
      } catch {
        return null;
      }
    },
    handler: async (args: string, ctx: any) => {
      const screen = ctx as ScreenContext;
      const isTui = ctx.mode === "tui";
      const query = args.trim();
      const tokens = query ? query.split(/\s+/).filter(Boolean) : [];

      if (tokens[0]?.toLowerCase() === "context") {
        if (tokens[1]?.toLowerCase() === "show") {
          if (tokens.length !== 2) {
            ctx.ui.notify("Usage: /set-model context show", "warning");
            return;
          }
          const model = ctx.model;
          if (!model) {
            ctx.ui.notify("No active model is selected.", "warning");
            return;
          }
          const usage = ctx.getContextUsage();
          const window = usage?.contextWindow ?? model.contextWindow;
          const used = usage?.tokens;
          const lines = [
            `Active model: ${model.provider}/${model.id}`,
            `Session context window: ${window ?? "unknown"} tokens`,
            `Max output: ${model.maxTokens ?? "unknown"} tokens`,
            used == null ? "Estimated usage: unavailable" : `Estimated usage: ${used} tokens`,
          ];
          if (used != null && window != null) lines.push(`Estimated remaining: ${Math.max(0, window - used)} tokens`);
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }
        if (tokens.length === 1) {
          if (isTui) await promptSetModelContext(screen, pi);
          else ctx.ui.notify("Usage: /set-model context <contextWindow> [maxTokens]", "warning");
          return;
        }
        if (tokens.length > 3) {
          ctx.ui.notify("Usage: /set-model context <contextWindow> [maxTokens]", "warning");
          return;
        }
        const contextWindow = parseTokenCount(tokens[1]);
        if (contextWindow === undefined) {
          ctx.ui.notify("Context window must be a positive number (for example 128k, 1m, or 256000).", "error");
          return;
        }
        let maxTokens: number | undefined;
        if (tokens.length === 3) {
          maxTokens = parseTokenCount(tokens[2]);
          if (maxTokens === undefined) {
            ctx.ui.notify("Max output tokens must be a positive number (for example 32k, 1m, or 32768).", "error");
            return;
          }
          if (maxTokens > contextWindow) {
            ctx.ui.notify(
              `Max output tokens (${formatTokens(maxTokens)}) cannot be greater than the context window (${formatTokens(contextWindow)}).`,
              "error",
            );
            return;
          }
        }
        try {
          const result = await setActiveModelContext(ctx, pi, contextWindow, maxTokens);
          const output = result.maxTokens !== undefined ? ` · out ${formatTokens(result.maxTokens)}` : "";
          ctx.ui.notify(`Context updated for ${result.reference}: ctx ${formatTokens(result.contextWindow)}${output}.`, "info");
        } catch (error) {
          ctx.ui.notify(`Could not update context: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }

      if (!query) {
        if (isTui) await runSetModelPicker(screen, pi);
        else ctx.ui.notify("Usage: /set-model <model name or provider/model>", "warning");
        return;
      }

      let index;
      try {
        index = getModelIndex(ctx);
      } catch (error) {
        ctx.ui.notify(`Could not load model index: ${error instanceof Error ? error.message : String(error)}`, "error");
        return;
      }
      const activeProvider = activeProviderFromContext(ctx);
      const resolution = resolveModelQuery(index, query, activeProvider);

      if (resolution.status === "exact") {
        try {
          const result = await selectModel(ctx, pi, resolution.model.provider, resolution.model.id);
          notifySelectResult(ctx, result);
        } catch (error) {
          ctx.ui.notify(`Could not select model: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }

      if (resolution.status === "ambiguous") {
        if (isTui) {
          await runSetModelPicker(screen, pi, query);
          return;
        }
        const names = resolution.matches.map((model) => model.ref).join(", ");
        ctx.ui.notify(`Model "${query}" is ambiguous: ${names}. Use provider/model.`, "warning");
        return;
      }

      const search = searchModels(index, query, { limit: 10, preferredProvider: activeProvider });
      if (search.total === 1 && search.items[0]) {
        try {
          const model = search.items[0];
          const result = await selectModel(ctx, pi, model.provider, model.id);
          notifySelectResult(ctx, result);
        } catch (error) {
          ctx.ui.notify(`Could not select model: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }

      if (isTui) {
        await runSetModelPicker(screen, pi, query);
        return;
      }

      if (search.total === 0) {
        ctx.ui.notify(`No model matches "${query}".`, "warning");
        return;
      }
      const names = search.items.slice(0, 5).map((model) => model.ref).join(", ");
      ctx.ui.notify(`Model "${query}" is ambiguous. Matches: ${names}. Use provider/model.`, "warning");
    },
  } as any);
}
