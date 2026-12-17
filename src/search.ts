import type { CatalogFile, InputModality, ModelsFile } from "./types.ts";

export type ModelSource = "config" | "catalog" | "registry";

export interface IndexedModel {
  provider: string;
  id: string;
  ref: string;
  name?: string;
  reasoning: boolean;
  input: InputModality[];
  contextWindow?: number;
  maxTokens?: number;
  source: ModelSource;
  configured: boolean;
  idLower: string;
  refLower: string;
  nameLower: string;
  search: string;
}

export interface RegistryModelLike {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
}

export interface ModelIndex {
  entries: IndexedModel[];
  byRefLower: Map<string, IndexedModel>;
  byIdLower: Map<string, IndexedModel[]>;
  providers: Set<string>;
  size: number;
}

export interface SearchResult {
  items: IndexedModel[];
  total: number;
  truncated: boolean;
}

export interface SearchOptions {
  limit?: number;
  preferredProvider?: string;
}

function normalizeText(value: string): string {
  return value.toLowerCase();
}

function makeEntry(
  provider: string,
  id: string,
  base: {
    name?: string;
    reasoning?: boolean;
    input?: string[];
    contextWindow?: number;
    maxTokens?: number;
    source: ModelSource;
    configured: boolean;
  },
): IndexedModel {
  const name = base.name?.trim() || undefined;
  const input = (base.input ?? ["text"]).includes("image") ? ["text", "image"] as InputModality[] : ["text"] as InputModality[];
  const idLower = normalizeText(id);
  const ref = `${provider}/${id}`;
  const refLower = normalizeText(ref);
  const nameLower = name ? normalizeText(name) : "";
  const spacedId = idLower.replace(/[/._:@-]+/g, " ");
  const search = `${idLower} ${nameLower} ${refLower} ${spacedId}`.trim();
  return {
    provider,
    id,
    ref,
    ...(name ? { name } : {}),
    reasoning: Boolean(base.reasoning),
    input,
    ...(base.contextWindow ? { contextWindow: base.contextWindow } : {}),
    ...(base.maxTokens ? { maxTokens: base.maxTokens } : {}),
    source: base.source,
    configured: base.configured,
    idLower,
    refLower,
    nameLower,
    search,
  };
}

export function buildModelIndex(
  models: ModelsFile,
  catalog: CatalogFile,
  registryModels: RegistryModelLike[] = [],
): ModelIndex {
  const entries: IndexedModel[] = [];
  const seen = new Set<string>();
  const byRefLower = new Map<string, IndexedModel>();
  const byIdLower = new Map<string, IndexedModel[]>();

  const add = (entry: IndexedModel): void => {
    const key = `${entry.provider}\u0000${entry.id}`;
    const lowerKey = key.toLowerCase();
    if (seen.has(lowerKey)) return;
    seen.add(lowerKey);
    entries.push(entry);
    byRefLower.set(entry.refLower, entry);
    const list = byIdLower.get(entry.idLower);
    if (list) list.push(entry);
    else byIdLower.set(entry.idLower, [entry]);
  };

  const providers = models.providers ?? {};
  for (const [providerId, provider] of Object.entries(providers)) {
    if (!provider || typeof provider !== "object") continue;
    const providerCatalog = catalog.providers?.[providerId];
    const catalogById = new Map((providerCatalog?.models ?? []).map((item) => [item.id, item]));
    const modelsList = Array.isArray(provider.models) ? provider.models : [];
    for (const model of modelsList) {
      if (!model || typeof model !== "object" || typeof model.id !== "string" || !model.id.trim()) continue;
      const catalogModel = catalogById.get(model.id);
      add(makeEntry(providerId, model.id, {
        name: typeof model.name === "string" ? model.name : undefined,
        reasoning: model.reasoning,
        input: Array.isArray(model.input) ? model.input : undefined,
        contextWindow: model.contextWindow ?? catalogModel?.contextWindow,
        maxTokens: model.maxTokens ?? catalogModel?.maxTokens,
        source: "config",
        configured: true,
      }));
    }
  }

  for (const [providerId, providerCatalog] of Object.entries(catalog.providers ?? {})) {
    for (const model of providerCatalog.models ?? []) {
      if (!model || typeof model.id !== "string" || !model.id.trim()) continue;
      add(makeEntry(providerId, model.id, {
        name: model.name,
        reasoning: model.reasoning,
        input: model.input,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        source: "catalog",
        configured: false,
      }));
    }
  }

  for (const model of registryModels) {
    if (!model || typeof model.provider !== "string" || typeof model.id !== "string") continue;
    if (!model.provider.trim() || !model.id.trim()) continue;
    add(makeEntry(model.provider, model.id, {
      name: model.name,
      reasoning: model.reasoning,
      input: model.input,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      source: "registry",
      configured: false,
    }));
  }

  entries.sort((left, right) => (left.refLower < right.refLower ? -1 : left.refLower > right.refLower ? 1 : 0));

  const providerSet = new Set<string>();
  for (const entry of entries) providerSet.add(entry.provider);
  for (const providerId of Object.keys(providers)) providerSet.add(providerId);
  for (const providerId of Object.keys(catalog.providers ?? {})) providerSet.add(providerId);

  return {
    entries,
    byRefLower,
    byIdLower,
    providers: providerSet,
    size: entries.length,
  };
}

function subsequenceScore(needle: string, haystack: string): number {
  let position = 0;
  let gaps = 0;
  let first = -1;
  for (let index = 0; index < needle.length; index++) {
    const found = haystack.indexOf(needle[index], position);
    if (found < 0) return Number.POSITIVE_INFINITY;
    if (first < 0) first = found;
    gaps += found - position;
    position = found + 1;
  }
  return first * 2 + gaps;
}

function scorePhrase(entry: IndexedModel, phrase: string): number {
  if (entry.idLower === phrase) return 0;
  if (entry.refLower === phrase) return 2;
  if (entry.idLower.startsWith(phrase)) return 10 + Math.min(200, entry.idLower.length - phrase.length);
  if (entry.refLower.startsWith(phrase)) return 30 + Math.min(200, entry.refLower.length - phrase.length);

  const idIndex = entry.idLower.indexOf(phrase);
  if (idIndex >= 0) return 100 + Math.min(400, idIndex * 2);

  const refIndex = entry.refLower.indexOf(phrase);
  if (refIndex >= 0) return 160 + Math.min(400, refIndex * 2);

  if (entry.nameLower) {
    if (entry.nameLower === phrase) return 50;
    if (entry.nameLower.startsWith(phrase)) return 60 + Math.min(200, entry.nameLower.length - phrase.length);
    const nameIndex = entry.nameLower.indexOf(phrase);
    if (nameIndex >= 0) return 220 + Math.min(300, nameIndex * 2);
  }

  const searchIndex = entry.search.indexOf(phrase);
  if (searchIndex >= 0) return 320 + Math.min(400, searchIndex);

  const idSubsequence = subsequenceScore(phrase, entry.idLower);
  if (idSubsequence !== Number.POSITIVE_INFINITY) return 600 + Math.min(300, idSubsequence * 2);

  const refSubsequence = subsequenceScore(phrase, entry.refLower);
  if (refSubsequence !== Number.POSITIVE_INFINITY) return 700 + Math.min(300, refSubsequence * 2);

  if (entry.nameLower) {
    const nameSubsequence = subsequenceScore(phrase, entry.nameLower);
    if (nameSubsequence !== Number.POSITIVE_INFINITY) return 800 + Math.min(300, nameSubsequence * 2);
  }

  return Number.POSITIVE_INFINITY;
}

function scoreEntry(entry: IndexedModel, query: string, tokens: string[], preferredProvider: string | undefined): number {
  const providerPenalty = preferredProvider && entry.provider !== preferredProvider ? 4 : 0;
  const direct = scorePhrase(entry, query);
  if (direct !== Number.POSITIVE_INFINITY) return direct + providerPenalty;
  if (tokens.length <= 1) return Number.POSITIVE_INFINITY;
  let sum = 0;
  for (const token of tokens) {
    const tokenScore = scorePhrase(entry, token);
    if (tokenScore === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
    sum += Math.min(2000, tokenScore);
  }
  return 1000 + sum + providerPenalty;
}

interface Candidate {
  entry: IndexedModel;
  score: number;
}

function isWorse(left: Candidate, right: Candidate): boolean {
  if (left.score !== right.score) return left.score > right.score;
  return left.entry.refLower > right.entry.refLower;
}

function pushCandidate(heap: Candidate[], candidate: Candidate, limit: number): void {
  if (heap.length < limit) {
    heap.push(candidate);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!isWorse(heap[index], heap[parent])) break;
      [heap[index], heap[parent]] = [heap[parent], heap[index]];
      index = parent;
    }
    return;
  }
  if (!isWorse(heap[0], candidate)) return;
  heap[0] = candidate;
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    const right = left + 1;
    let worst = index;
    if (left < heap.length && isWorse(heap[left], heap[worst])) worst = left;
    if (right < heap.length && isWorse(heap[right], heap[worst])) worst = right;
    if (worst === index) break;
    [heap[index], heap[worst]] = [heap[worst], heap[index]];
    index = worst;
  }
}

export function searchModels(index: ModelIndex, query: string, options: SearchOptions = {}): SearchResult {
  const limit = Math.max(1, options.limit ?? 1000);
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    if (limit >= index.entries.length) {
      return { items: index.entries, total: index.entries.length, truncated: false };
    }
    const preferred = options.preferredProvider;
    let items = index.entries;
    if (preferred) {
      items = [...index.entries].sort((left, right) => {
        const leftPreferred = left.provider === preferred ? 0 : 1;
        const rightPreferred = right.provider === preferred ? 0 : 1;
        if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred;
        return left.refLower < right.refLower ? -1 : left.refLower > right.refLower ? 1 : 0;
      });
    }
    return { items: items.slice(0, limit), total: index.entries.length, truncated: index.entries.length > limit };
  }

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const preferred = options.preferredProvider;
  const heap: Candidate[] = [];
  let total = 0;
  for (const entry of index.entries) {
    const score = scoreEntry(entry, normalized, tokens, preferred);
    if (score === Number.POSITIVE_INFINITY) continue;
    total++;
    pushCandidate(heap, { entry, score }, limit);
  }
  heap.sort((left, right) => {
    if (left.score !== right.score) return left.score - right.score;
    return left.entry.refLower < right.entry.refLower ? -1 : left.entry.refLower > right.entry.refLower ? 1 : 0;
  });
  return {
    items: heap.map((candidate) => candidate.entry),
    total,
    truncated: total > heap.length,
  };
}

export type ModelResolution =
  | { status: "exact"; model: IndexedModel }
  | { status: "ambiguous"; matches: IndexedModel[] }
  | { status: "none" };

export function resolveModelQuery(index: ModelIndex, query: string, activeProvider?: string): ModelResolution {
  const trimmed = query.trim();
  if (!trimmed) return { status: "none" };
  const lowered = trimmed.toLowerCase();

  const directRef = index.byRefLower.get(lowered);
  if (directRef) return { status: "exact", model: directRef };

  if (activeProvider) {
    const activeRef = index.byRefLower.get(`${activeProvider}/${lowered}`.toLowerCase());
    if (activeRef) return { status: "exact", model: activeRef };
  }

  const idMatches = index.byIdLower.get(lowered);
  if (idMatches && idMatches.length > 0) {
    if (idMatches.length === 1) return { status: "exact", model: idMatches[0] };
    if (activeProvider) {
      const preferred = idMatches.find((entry) => entry.provider === activeProvider);
      if (preferred) return { status: "exact", model: preferred };
    }
    return { status: "ambiguous", matches: idMatches.slice(0, 12) };
  }

  return { status: "none" };
}
