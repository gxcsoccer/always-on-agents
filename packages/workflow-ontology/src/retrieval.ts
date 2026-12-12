/**
 * RFC §3.1 Layer 3: Two-Stage Namespace-Aware BM25 Tool Retrieval.
 *
 * Handles workspaces with hundreds or thousands of tools across heterogeneous MCP servers,
 * skills, and native connectors without blowing the prompt budget (~4k–6k tokens):
 *  - Stage 1 (Namespace routing + fair quota): scores each source namespace and reserves a
 *    minimum slot floor per active namespace so large servers (e.g. 150 tools) never starve
 *    small specialist servers (e.g. 3 tools).
 *  - Stage 2 (Okapi BM25 ranking): ranks capabilities within the budget and fills remaining
 *    slots globally up to `topK` (default 24).
 */

import type { CapabilityEffectTier, ProjectedCapability, ProjectedSource } from "./types";

export interface IndexedToolEntry {
  sourceId: string;
  sourceLabel: string;
  sourceDescription?: string;
  capability: ProjectedCapability;
  definitionDigest?: string;
}

export interface RetrievedTool {
  sourceId: string;
  sourceLabel: string;
  key: string;
  effect: CapabilityEffectTier;
  readOnlySafe: boolean;
  description: string;
  requiredParams: string[];
  definitionDigest?: string;
  score: number;
  stage: "namespace_quota" | "global_bm25";
}

export interface RetrievalOptions {
  /** Maximum tools to return (default: 24). */
  topK?: number;
  /** Maximum namespaces granted a fair floor quota in Stage 1 (default: 6). */
  maxNamespaces?: number;
  /** Minimum guaranteed slots per matched namespace in Stage 1 (default: 2). */
  minPerNamespace?: number;
  /** Restrict results to specific effect tiers (e.g. `["read"]` for discovery probes). */
  effects?: CapabilityEffectTier[];
  /** Restrict results to specific source IDs. */
  sourceIds?: string[];
}

export interface RetrievalResult {
  query: string;
  totalIndexed: number;
  matchedNamespaces: { sourceId: string; score: number; selected: number }[];
  tools: RetrievedTool[];
  estimatedTokens: number;
}

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;

/**
 * Bilingual tokenizer:
 *  - Splits ASCII words and camelCase/snake_case identifiers (`listLinearIssues` -> `list`, `linear`, `issues`).
 *  - Emits CJK bigrams and unigrams so Chinese queries match Chinese descriptions cleanly without an external segmenter.
 */
export function tokenizeForSearch(text: string): string[] {
  const tokens: string[] = [];
  // Split camelCase before lowercasing
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  const asciiMatches = spaced.match(/[a-z0-9]+/g);
  if (asciiMatches) {
    for (const word of asciiMatches) {
      if (word.length >= 2 || /^\d+$/.test(word)) tokens.push(word);
    }
  }
  // Extract contiguous CJK runs -> unigrams + bigrams
  let run = "";
  const flushRun = () => {
    if (!run) return;
    for (let i = 0; i < run.length; i++) {
      tokens.push(run[i]);
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
    }
    run = "";
  };
  for (const ch of spaced) {
    if (CJK_RE.test(ch)) run += ch;
    else flushRun();
  }
  flushRun();
  return tokens;
}

function flattenSources(
  sources: ProjectedSource[],
  digestsByTool?: ReadonlyMap<string, string>,
): IndexedToolEntry[] {
  const entries: IndexedToolEntry[] = [];
  for (const source of sources) {
    for (const capability of source.capabilities) {
      const qualified = `${source.id}::${capability.key}`;
      entries.push({
        sourceId: source.id,
        sourceLabel: source.label,
        sourceDescription: source.description,
        capability,
        definitionDigest: digestsByTool?.get(qualified) ?? digestsByTool?.get(capability.key),
      });
    }
  }
  return entries;
}

/**
 * Runs two-stage Namespace-Aware Okapi BM25 retrieval over projected workspace sources.
 */
export function retrieveRelevantTools(
  sources: ProjectedSource[],
  query: string,
  options: RetrievalOptions = {},
  digestsByTool?: ReadonlyMap<string, string>,
): RetrievalResult {
  const topK = Math.max(1, Math.min(100, options.topK ?? 24));
  const maxNamespaces = Math.max(1, options.maxNamespaces ?? 6);
  const minPerNamespace = Math.max(1, options.minPerNamespace ?? 2);
  const allowedEffects = options.effects ? new Set(options.effects) : undefined;
  const allowedSources = options.sourceIds ? new Set(options.sourceIds) : undefined;

  const allEntries = flattenSources(sources, digestsByTool).filter((entry) => {
    if (allowedEffects && !allowedEffects.has(entry.capability.effect)) return false;
    if (allowedSources && !allowedSources.has(entry.sourceId)) return false;
    return true;
  });

  if (allEntries.length === 0) {
    return { query, totalIndexed: 0, matchedNamespaces: [], tools: [], estimatedTokens: 0 };
  }

  const queryTokens = [...new Set(tokenizeForSearch(query))];
  const k1 = 1.5;
  const b = 0.75;

  // Build inverted document frequency & per-document term frequencies.
  // Name/source tokens receive a 2x weight boost over prose descriptions.
  const docs = allEntries.map((entry) => {
    const tf = new Map<string, number>();
    const addWeighted = (text: string, weight: number) => {
      for (const token of tokenizeForSearch(text)) {
        tf.set(token, (tf.get(token) ?? 0) + weight);
      }
    };
    addWeighted(entry.capability.key, 2.5);
    addWeighted(entry.sourceId, 2.0);
    addWeighted(entry.sourceLabel, 2.0);
    if (entry.sourceDescription) addWeighted(entry.sourceDescription, 1.0);
    addWeighted(entry.capability.description, 1.2);
    for (const p of entry.capability.requiredParams) addWeighted(p, 1.0);
    let length = 0;
    for (const v of tf.values()) length += v;
    return { entry, tf, length: Math.max(1, length) };
  });

  const N = docs.length;
  const avgdl = docs.reduce((sum, d) => sum + d.length, 0) / N;
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const term of doc.tf.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }

  const scored = docs.map((doc) => {
    let score = 0;
    for (const term of queryTokens) {
      const freq = doc.tf.get(term) ?? 0;
      if (freq === 0) continue;
      const nq = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
      score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (doc.length / avgdl))));
    }
    return { entry: doc.entry, score };
  });

  // Group by namespace and rank within each namespace
  const byNs = new Map<string, { entry: IndexedToolEntry; score: number }[]>();
  for (const item of scored) {
    const list = byNs.get(item.entry.sourceId) ?? [];
    list.push(item);
    byNs.set(item.entry.sourceId, list);
  }
  for (const list of byNs.values()) {
    list.sort((a, b) => b.score - a.score || a.entry.capability.key.localeCompare(b.entry.capability.key));
  }

  // Stage 1: Score namespaces by max + mean of top-3 tools (prevents large noisy namespaces from dominating via sum!)
  const nsRanks = [...byNs.entries()]
    .map(([sourceId, items]) => {
      const top3 = items.slice(0, 3);
      const maxScore = top3[0]?.score ?? 0;
      const meanTop3 = top3.reduce((sum, x) => sum + x.score, 0) / Math.max(1, top3.length);
      const nsScore = maxScore * 0.7 + meanTop3 * 0.3;
      return { sourceId, score: nsScore, items };
    })
    .filter((ns) => (queryTokens.length === 0 ? true : ns.score > 0))
    .sort((a, b) => b.score - a.score || a.sourceId.localeCompare(b.sourceId));

  const activeNamespaces = (nsRanks.length > 0 ? nsRanks : [...byNs.entries()].map(([sourceId, items]) => ({ sourceId, score: 0, items }))).slice(
    0,
    maxNamespaces,
  );

  const selected: RetrievedTool[] = [];
  const chosenKeys = new Set<string>();
  const nsSelectedCount = new Map<string, number>();

  const pushTool = (item: { entry: IndexedToolEntry; score: number }, stage: RetrievedTool["stage"]) => {
    const id = `${item.entry.sourceId}::${item.entry.capability.key}`;
    if (chosenKeys.has(id) || selected.length >= topK) return false;
    chosenKeys.add(id);
    nsSelectedCount.set(item.entry.sourceId, (nsSelectedCount.get(item.entry.sourceId) ?? 0) + 1);
    selected.push({
      sourceId: item.entry.sourceId,
      sourceLabel: item.entry.sourceLabel,
      key: item.entry.capability.key,
      effect: item.entry.capability.effect,
      readOnlySafe: item.entry.capability.readOnlySafe,
      description: item.entry.capability.description,
      requiredParams: item.entry.capability.requiredParams,
      ...(item.entry.definitionDigest ? { definitionDigest: item.entry.definitionDigest } : {}),
      score: Math.round(item.score * 1000) / 1000,
      stage,
    });
    return true;
  };

  // Stage 1 fair quota allocation (round-robin across active namespaces up to minPerNamespace)
  const quotaPerNs = Math.min(minPerNamespace, Math.max(1, Math.floor(topK / Math.max(1, activeNamespaces.length))));
  for (let round = 0; round < quotaPerNs && selected.length < topK; round++) {
    for (const ns of activeNamespaces) {
      const candidate = ns.items[round];
      if (!candidate) continue;
      if (queryTokens.length > 0 && candidate.score <= 0) continue;
      pushTool(candidate, "namespace_quota");
    }
  }

  // Stage 2: Fill remaining budget globally by BM25 score across all matching tools
  const globalOrder = [...scored].sort(
    (a, b) => b.score - a.score || a.entry.capability.key.localeCompare(b.entry.capability.key),
  );
  for (const item of globalOrder) {
    if (selected.length >= topK) break;
    if (queryTokens.length > 0 && item.score <= 0 && selected.length > 0) break;
    pushTool(item, "global_bm25");
  }

  // Rough ~4 chars/token estimate for the compact projected tool manifest
  const estimatedTokens = Math.ceil(
    selected.reduce(
      (chars, t) =>
        chars +
        t.sourceId.length +
        t.key.length +
        t.description.length +
        t.requiredParams.join(",").length +
        48,
      0,
    ) / 4,
  );

  return {
    query,
    totalIndexed: allEntries.length,
    matchedNamespaces: activeNamespaces.map((ns) => ({
      sourceId: ns.sourceId,
      score: Math.round(ns.score * 1000) / 1000,
      selected: nsSelectedCount.get(ns.sourceId) ?? 0,
    })),
    tools: selected,
    estimatedTokens,
  };
}
