export const API_OPTIONS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "mistral-conversations",
  "bedrock-converse-stream",
] as const;

export const PROVIDER_SUBCOMMANDS = [
  { value: "active", description: "Set this provider as active" },
  { value: "reload", description: "Discover models from the endpoint" },
  { value: "models", description: "Browse and edit provider models" },
  { value: "context", description: "Set context window for all models" },
  { value: "edit", description: "Edit provider settings" },
  { value: "delete", description: "Delete provider configuration" },
] as const;

export type InputModality = "text" | "image";

export type LimitSource = "detected" | "inferred" | "default" | "manual";

export interface ThinkingLevelMap {
  off?: string | null;
  minimal?: string | null;
  low?: string | null;
  medium?: string | null;
  high?: string | null;
  xhigh?: string | null;
  max?: string | null;
}

export interface ModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  imageOutput?: number;
}

export interface ModelEntry {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  input?: InputModality[];
  cost?: ModelCost;
  contextWindow?: number;
  maxTokens?: number;
  limitSource?: LimitSource;
  [key: string]: unknown;
}

export interface ProviderEntry {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
  compat?: unknown;
  authHeader?: boolean;
  oauth?: string;
  models?: ModelEntry[];
  modelOverrides?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ModelsFile {
  $schema?: string;
  providers?: Record<string, ProviderEntry>;
  [key: string]: unknown;
}

export interface SettingsFile {
  defaultProvider?: string;
  defaultModel?: string;
  enabledModels?: string[];
  [key: string]: unknown;
}

export interface CatalogModel {
  id: string;
  name?: string;
  reasoning: boolean;
  reasoningLevels?: string[];
  input: InputModality[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: ModelCost;
  supportsCache?: boolean;
}

export interface ProviderCatalog {
  providerId: string;
  endpoint?: string;
  fetchedAt: string;
  api?: string;
  baseUrl?: string;
  models: CatalogModel[];
}

export interface CatalogFile {
  version: 1;
  providers: Record<string, ProviderCatalog>;
}

export interface ProviderDefaults {
  contextWindow?: number;
  maxTokens?: number;
}

export interface PluginState {
  version: 1;
  activeProvider?: string;
  providerDefaults?: Record<string, ProviderDefaults>;
}

export interface MenuItem<T> {
  label: string;
  description?: string;
  value: T;
}

export interface DiscoveredCatalog {
  endpoint: string;
  models: CatalogModel[];
}
