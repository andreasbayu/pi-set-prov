import { execSync } from "node:child_process";
import type { CatalogModel, DiscoveredCatalog, InputModality, ModelCost } from "./types.ts";

const DUMMY_KEYS = new Set(["no-key", "no-key-required", "sk-no-key-required", "dummy", "none", "local"]);
const DISCOVERY_TIMEOUT_MS = 15_000;

export interface DiscoveryAuth {
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

export function resolveConfigReference(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("$")) {
    const name = trimmed.replace(/^\$\{?|\}$/g, "");
    return name ? process.env[name] || undefined : undefined;
  }
  if (trimmed.startsWith("!")) {
    const command = trimmed.slice(1).trim();
    if (!command) return undefined;
    try {
      return execSync(command, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
        shell: "/bin/sh",
      }).trim() || undefined;
    } catch {
      return undefined;
    }
  }
  if (DUMMY_KEYS.has(trimmed.toLowerCase())) return undefined;
  return trimmed;
}

function resolveHeaderValue(value: string): string {
  return resolveConfigReference(value) ?? "";
}

export function buildEndpointCandidates(baseUrl: string | undefined, api: string | undefined): string[] {
  if (!baseUrl) return [];
  const trimmed = baseUrl.replace(/\/+$/, "");
  const candidates: string[] = [];
  const add = (value: string): void => {
    if (value && !candidates.includes(value)) candidates.push(value);
  };
  if (api === "google-generative-ai") {
    if (trimmed.includes("/v1beta")) add(`${trimmed}/models`);
    else add(`${trimmed}/v1beta/models`);
    add(`${trimmed}/v1/models`);
    add(`${trimmed}/models`);
    return candidates;
  }
  if (/\/v\d+$/.test(trimmed)) {
    add(`${trimmed}/models`);
    add(trimmed.replace(/\/v\d+$/, "/models"));
  } else {
    add(`${trimmed}/v1/models`);
    add(`${trimmed}/models`);
  }
  if (!trimmed.includes("/api")) add(`${trimmed}/api/v1/models`);
  return candidates;
}

function buildHeaders(auth: DiscoveryAuth): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  for (const [key, value] of Object.entries(auth.headers ?? {})) {
    headers[key] = resolveHeaderValue(value);
  }
  const apiKey = resolveConfigReference(auth.apiKey);
  if (!apiKey) return headers;
  if (auth.api === "anthropic-messages") {
    if (!headers["x-api-key"]) headers["x-api-key"] = apiKey;
    if (!headers["anthropic-version"]) headers["anthropic-version"] = "2023-06-01";
  } else if (auth.api === "google-generative-ai") {
    if (!headers["x-goog-api-key"]) headers["x-goog-api-key"] = apiKey;
  } else if (!headers.Authorization && !headers.authorization) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

class DiscoveryHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function fetchJson(endpoint: string, headers: Record<string, string>): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(endpoint, {
      headers,
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Request failed: ${message}`);
  }
  if (!response.ok) {
    let snippet = "";
    try {
      snippet = (await response.text()).trim().slice(0, 200);
    } catch {}
    throw new DiscoveryHttpError(
      response.status,
      `HTTP ${response.status} ${response.statusText}${snippet ? `: ${snippet}` : ""}`,
    );
  }
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON response: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function pickNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

function pickBoolean(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const lowered = value.trim().toLowerCase();
      if (["true", "yes", "1", "enabled", "supported"].includes(lowered)) return true;
      if (["false", "no", "0", "disabled", "unsupported"].includes(lowered)) return false;
    }
  }
  return undefined;
}

function parseInputModalities(raw: Record<string, unknown>): InputModality[] {
  const values: string[] = [];
  const collect = (entry: unknown): void => {
    if (typeof entry === "string") {
      for (const part of entry.split(/[,\s]+/)) {
        if (part.trim()) values.push(part.trim().toLowerCase());
      }
    } else if (Array.isArray(entry)) {
      for (const item of entry) collect(item);
    }
  };
  collect(raw.modality);
  collect(raw.modalities);
  collect(raw.input_modalities);
  collect(raw.inputTypes);
  collect(raw.input_types);
  collect(raw.input);
  const capabilities = raw.capabilities;
  if (capabilities && typeof capabilities === "object") {
    const input = (capabilities as Record<string, unknown>).input;
    collect(input);
  }
  const architecture = raw.architecture;
  if (architecture && typeof architecture === "object") {
    collect((architecture as Record<string, unknown>).input_modalities);
  }
  const hasImage = values.some((value) => value.includes("image") || value.includes("vision"));
  return hasImage ? ["text", "image"] : ["text"];
}

function parseReasoning(raw: Record<string, unknown>): { reasoning: boolean; reasoningLevels?: string[] } {
  const rawLevels = raw.reasoning_levels ?? raw.reasoningLevels;
  let reasoningLevels: string[] | undefined;
  if (Array.isArray(rawLevels)) {
    const levels = rawLevels
      .filter((level) => typeof level === "string" && level.trim())
      .map((level) => String(level).trim().toLowerCase());
    if (levels.length > 0) reasoningLevels = [...new Set(levels)];
  }
  const explicit = pickBoolean(
    raw.supports_reasoning,
    raw.supportsReasoning,
    raw.reasoning,
    raw.thinking,
    raw.capabilities && typeof raw.capabilities === "object"
      ? (raw.capabilities as Record<string, unknown>).reasoning
      : undefined,
  );
  const reasoning = Boolean(reasoningLevels && reasoningLevels.length > 0) || explicit === true;
  return { reasoning, ...(reasoningLevels ? { reasoningLevels } : {}) };
}

function parseCost(raw: Record<string, unknown>): ModelCost | undefined {
  const pricing = raw.pricing;
  if (!pricing || typeof pricing !== "object") return undefined;
  const info = pricing as Record<string, unknown>;
  const input = pickNumber(info.input, info.input_cost, info.official_in, info.min_ask_in, info.asks_in);
  const output = pickNumber(info.output, info.output_cost, info.official_out, info.min_ask_out, info.asks_out);
  if (input === undefined && output === undefined) return undefined;
  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: pickNumber(info.cache_read, info.cacheRead, info.input_cache_read) ?? 0,
    cacheWrite: pickNumber(info.cache_write, info.cacheWrite, info.input_cache_write) ?? 0,
  };
}

function parseModelRecord(raw: unknown): CatalogModel | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  let id = String(record.id ?? record.model ?? record.name ?? "").trim();
  if (id.startsWith("models/")) id = id.slice("models/".length);
  if (!id) return undefined;

  const displayNameRaw = record.upstream_label ?? record.displayName ?? record.display_name ?? record.name;
  const displayName = typeof displayNameRaw === "string" && displayNameRaw.trim() && displayNameRaw.trim() !== id
    ? displayNameRaw.trim()
    : undefined;

  const contextWindow = pickNumber(
    record.input_token_limit,
    record.contextWindow,
    record.context_window,
    record.context_length,
    record.max_input_tokens,
    record.inputTokenLimit,
    record.output_token_limit,
    (record.top_provider as Record<string, unknown> | undefined)?.context_length,
    (record.limit as Record<string, unknown> | undefined)?.context,
    (record.meta as Record<string, unknown> | undefined)?.n_ctx_train,
  );
  const maxTokens = pickNumber(
    record.max_output_tokens,
    record.maxTokens,
    record.max_tokens,
    record.output_token_limit,
    record.outputTokenLimit,
    (record.top_provider as Record<string, unknown> | undefined)?.max_completion_tokens,
    (record.limit as Record<string, unknown> | undefined)?.output,
  );
  const { reasoning, reasoningLevels } = parseReasoning(record);
  const input = parseInputModalities(record);
  const cost = parseCost(record);
  const supportsCache = pickBoolean(record.supports_cache, record.supportsCache);

  return {
    id,
    ...(displayName ? { name: displayName } : {}),
    reasoning,
    ...(reasoningLevels ? { reasoningLevels } : {}),
    input,
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    ...(cost ? { cost } : {}),
    ...(supportsCache !== undefined ? { supportsCache } : {}),
  };
}

function extractModelList(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.data)) return record.data;
    if (Array.isArray(record.models)) return record.models;
    if (Array.isArray(record.items)) return record.items;
  }
  return [];
}

export async function discoverProviderModels(auth: DiscoveryAuth): Promise<DiscoveredCatalog> {
  const candidates = buildEndpointCandidates(auth.baseUrl, auth.api);
  if (candidates.length === 0) {
    throw new Error("Provider has no baseUrl to discover models from.");
  }
  const headers = buildHeaders(auth);
  const errors: string[] = [];
  for (const endpoint of candidates) {
    try {
      const payload = await fetchJson(endpoint, headers);
      const rawModels = extractModelList(payload);
      const seen = new Set<string>();
      const models: CatalogModel[] = [];
      for (const raw of rawModels) {
        const model = parseModelRecord(raw);
        if (!model || seen.has(model.id)) continue;
        seen.add(model.id);
        models.push(model);
      }
      models.sort((left, right) => left.id.localeCompare(right.id));
      return { endpoint, models };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${endpoint}: ${message}`);
      if (error instanceof DiscoveryHttpError && (error.status === 401 || error.status === 403)) break;
      if (error instanceof DiscoveryHttpError && error.status === 400) continue;
    }
  }
  throw new Error(errors.join("; ") || "No endpoint returned a model catalog.");
}
