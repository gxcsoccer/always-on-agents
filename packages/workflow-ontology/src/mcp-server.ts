/**
 * Runtime-agnostic JSON-RPC 2.0 Model Context Protocol (MCP) server for Workflow Ontology.
 *
 * Zero external dependencies and zero Node-only imports:
 *  - Transport-decoupled (`handleMessage` takes parsed JSON-RPC and returns JSON-RPC response or null).
 *  - Speaks MCP `2024-11-05`, `2025-03-26`, `2025-06-18` (initialize handshake) AND Pi's stateless
 *    `2026-07-28` (`server/discover`), making it portable across Pi, Claude Code, Codex, AGY,
 *    Doubao Work, and custom harnesses.
 */

import { compileWorkflowFromSnapshot } from "./projector";
import { retrieveRelevantTools } from "./retrieval";
import { PortableOntologyStore } from "./store";
import {
  OPERATIONAL_RELATIONS,
  type AssetSourceInput,
  type CapabilityEffectTier,
  type LinkStatus,
  type OnlineFeedbackEvent,
  type OntologyObjectInput,
  type OperationalRelation,
  type ProposedLinkInput,
  type WorkflowCompileInput,
} from "./types";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

const SERVER_INFO = {
  name: "workflow-ontology",
  version: "0.2.0",
};

const SERVER_INSTRUCTIONS =
  "Portable workflow ontology engine: introspect arbitrary MCP/Skill/CLI/Connector tool manifests into risk-tiered capabilities and read-only probe plans, validate discovered workspace objects and cross-channel operational links (rejecting inferred same_person identity links and untrusted-only evidence; note that in standalone MCP mode where the caller supplies trustLevel and rawSourceByCallId, grounding checks are advisory unless a host harness populates them out-of-band), compile plain-language workflows with 0-token routing filters, and track drift feedback.";

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2026-07-28"]);

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "ontology_register_assets",
    description:
      "Register arbitrary MCP server, Agent Skill, CLI, or Connector manifests. Classifies every tool into fail-closed risk tiers (read / lowWrite / proposeHighWrite) and returns an ordered safe read-only discovery probe plan.",
    inputSchema: {
      type: "object",
      required: ["sources"],
      properties: {
        sources: {
          type: "array",
          description: "Asset source manifests (tools, optional resources and triggers).",
          items: {
            type: "object",
            required: ["id", "kind", "tools"],
            properties: {
              id: { type: "string", description: "Stable source ID, e.g. 'mcp:linear', 'skill:lark-doc', 'connector:github'." },
              kind: { type: "string", enum: ["mcp", "skill", "connector", "cli"] },
              label: { type: "string" },
              description: { type: "string" },
              tools: {
                type: "array",
                items: {
                  type: "object",
                  required: ["name"],
                  properties: {
                    name: { type: "string" },
                    description: { type: "string" },
                    inputSchema: { type: "object" },
                    effect: { type: "string", enum: ["read", "lowWrite", "proposeHighWrite"] },
                    annotations: {
                      type: "object",
                      properties: {
                        readOnlyHint: { type: "boolean" },
                        destructiveHint: { type: "boolean" },
                        idempotentHint: { type: "boolean" },
                        openWorldHint: { type: "boolean" },
                      },
                    },
                  },
                },
              },
              resources: {
                type: "array",
                items: {
                  type: "object",
                  required: ["uri"],
                  properties: {
                    uri: { type: "string" },
                    name: { type: "string" },
                    description: { type: "string" },
                    mimeType: { type: "string" },
                  },
                },
              },
              triggers: {
                type: "array",
                items: {
                  type: "object",
                  required: ["key"],
                  properties: {
                    key: { type: "string" },
                    description: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "ontology_project_objects",
    description:
      "Validate and persist real workspace objects discovered from read-only probes (e.g. GitHub repos, Feishu chats/docs/bitables, Linear teams, Sentry projects). Checks trusted_internal evidence and optional verbatim quotes against rawSourceByCallId (advisory when caller-supplied over standalone MCP; enforced security boundary only when supplied out-of-band by a host harness).",
    inputSchema: {
      type: "object",
      required: ["objects"],
      properties: {
        objects: {
          type: "array",
          items: {
            type: "object",
            required: ["source", "objectType", "key", "label", "audience", "evidence"],
            properties: {
              id: { type: "string" },
              source: { type: "string" },
              objectType: { type: "string" },
              key: { type: "string" },
              label: { type: "string" },
              audience: { type: "string", enum: ["private", "team", "public"] },
              meta: { type: "object" },
              evidence: {
                type: "array",
                items: {
                  type: "object",
                  required: ["toolCallId", "toolName", "trustLevel", "quote"],
                  properties: {
                    toolCallId: { type: "string" },
                    toolName: { type: "string" },
                    trustLevel: { type: "string", enum: ["trusted_internal", "untrusted_external"] },
                    quote: { type: "string" },
                  },
                },
              },
            },
          },
        },
        rawSourceByCallId: {
          type: "object",
          description: "Optional map of toolCallId -> raw tool output text for deterministic verbatim quote grounding.",
          additionalProperties: { type: "string" },
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "ontology_propose_links",
    description:
      "Validate and persist cross-channel operational links. Rejects `same_person` identity guesses, untrusted_external-only evidence, and ungrounded quotes. Allowed relations: owns, reports_to_channel, tracks_issues_in, monitors_service, documented_in, member_of. Note: when called directly by a model over standalone MCP, trustLevel and rawSourceByCallId are self-attested (advisory); enforcement against prompt injection requires a host harness to stamp trust levels and capture raw tool outputs out-of-band.",
    inputSchema: {
      type: "object",
      required: ["links"],
      properties: {
        links: {
          type: "array",
          items: {
            type: "object",
            required: ["from", "relation", "to", "confidence", "evidence", "discoveredBy"],
            properties: {
              from: { type: "string" },
              relation: { type: "string", enum: [...OPERATIONAL_RELATIONS] },
              to: { type: "string" },
              scopeNote: { type: "string" },
              confidence: { type: "number", minimum: 0, maximum: 1 },
              discoveredBy: {
                type: "string",
                enum: ["deterministic_host", "discovery_agent", "runtime_observation", "human"],
              },
              evidence: {
                type: "array",
                items: {
                  type: "object",
                  required: ["toolCallId", "toolName", "trustLevel", "quote"],
                  properties: {
                    toolCallId: { type: "string" },
                    toolName: { type: "string" },
                    trustLevel: { type: "string", enum: ["trusted_internal", "untrusted_external"] },
                    quote: { type: "string" },
                  },
                },
              },
            },
          },
        },
        rawSourceByCallId: {
          type: "object",
          description: "Optional map of toolCallId -> raw tool output text for deterministic verbatim quote grounding.",
          additionalProperties: { type: "string" },
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "ontology_query",
    description:
      "Read-only query over the current workspace ontology. Defaults to compact 'summary' (source counts, objects, links, health) to stay token-efficient on 100+ tool workspaces; pass view='snapshot' for full capability lists and probePlan.",
    inputSchema: {
      type: "object",
      properties: {
        view: {
          type: "string",
          enum: ["summary", "snapshot", "objects", "links", "health"],
          default: "summary",
        },
        source: { type: "string" },
        objectType: { type: "string" },
        relation: { type: "string", enum: [...OPERATIONAL_RELATIONS] },
        from: { type: "string" },
        to: { type: "string" },
        statuses: {
          type: "array",
          items: { type: "string", enum: ["verified", "proposed", "rejected", "stale"] },
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "ontology_compile_workflow",
    description:
      "Validate 0-token routing filters and requested tool capabilities against registered assets, flag proposeHighWrite actions needing per-action approval, bind non-stale ontology links, compute semantic IR digest, and generate a plain-language human preview.",
    inputSchema: {
      type: "object",
      required: ["name", "targetObjectId", "triggers", "tools", "instructions", "stopWhen"],
      properties: {
        name: { type: "string" },
        targetObjectId: { type: "string" },
        destinationObjectId: { type: "string" },
        triggers: { type: "array", items: { type: "string" } },
        schedule: { type: ["string", "null"] },
        timeZone: { type: ["string", "null"] },
        filters: {
          type: "array",
          items: {
            type: "object",
            required: ["field", "op", "value"],
            properties: {
              field: { type: "string", enum: ["draft", "baseRef", "action", "conclusion"] },
              op: { type: "string", enum: ["eq", "neq", "in"] },
              value: {},
            },
          },
        },
        tools: { type: "array", items: { type: "string" } },
        instructions: { type: "string" },
        stopWhen: { type: "string" },
        language: { type: "string", enum: ["en", "zh-CN"] },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "ontology_record_feedback",
    description:
      "Record online human confirmation, override, or delivery failure on operational links. Promotes accepted links to verified and automatically marks links stale after 2 human overrides or a delivery/assign failure for self-healing.",
    inputSchema: {
      type: "object",
      required: ["events"],
      properties: {
        events: {
          type: "array",
          items: {
            type: "object",
            required: ["linkId", "kind", "actor"],
            properties: {
              at: { type: "number" },
              linkId: { type: "string" },
              kind: { type: "string", enum: ["accepted_as_is", "human_override", "delivery_or_assign_failed"] },
              actor: { type: "string" },
              overrideTo: { type: "string" },
              note: { type: "string" },
            },
          },
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "ontology_search_tools",
    description:
      "Two-stage namespace-aware BM25 search across registered workspace capabilities. Reserves fair per-namespace quotas so large MCP servers never starve smaller specialist servers, returning a token-budgeted Top-K set.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Natural-language task or capability query (English or Chinese)." },
        topK: { type: "number", minimum: 1, maximum: 100, description: "Max tools to return (default 24)." },
        maxNamespaces: { type: "number", minimum: 1, maximum: 20, description: "Max namespaces granted fair floor quota (default 6)." },
        minPerNamespace: { type: "number", minimum: 1, maximum: 10, description: "Guaranteed floor slots per matched namespace (default 2)." },
        effects: {
          type: "array",
          items: { type: "string", enum: ["read", "lowWrite", "proposeHighWrite"] },
          description: "Optional filter by risk tier.",
        },
        sourceIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional filter by source IDs.",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

function toRawSourceMap(raw: unknown): ReadonlyMap<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") map.set(k, v);
  }
  return map;
}

export class WorkflowOntologyMcpServer {
  constructor(readonly store: PortableOntologyStore) {}

  async handleMessage(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      };
    }

    // Notifications (no id) must not receive a JSON-RPC response.
    const isNotification = msg.id === undefined;
    const id = msg.id ?? null;

    if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
      return null;
    }

    try {
      let result: unknown;
      switch (msg.method) {
        case "initialize": {
          const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-03-26";
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : "2025-03-26";
          result = {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: SERVER_INFO,
            instructions: SERVER_INSTRUCTIONS,
          };
          break;
        }
        case "server/discover": {
          result = {
            supportedVersions: ["2026-07-28", "2025-06-18", "2025-03-26", "2024-11-05"],
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            instructions: SERVER_INSTRUCTIONS,
            _meta: {
              "io.modelcontextprotocol/serverInfo": SERVER_INFO,
            },
          };
          break;
        }
        case "ping": {
          result = {};
          break;
        }
        case "tools/list": {
          result = { tools: MCP_TOOLS };
          break;
        }
        case "tools/call": {
          const name = typeof msg.params?.name === "string" ? msg.params.name : "";
          const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
          result = await this.callTool(name, args);
          break;
        }
        case "resources/list": {
          result = {
            resources: [
              {
                uri: "ontology://workspace/snapshot",
                name: `Workspace Ontology Snapshot (${this.store.workspaceId})`,
                description: "Current projected sources, grounded workspace objects, operational links, and probe plan.",
                mimeType: "application/json",
              },
              {
                uri: "ontology://workspace/health",
                name: `Workspace Ontology Health (${this.store.workspaceId})`,
                description: "Coverage, unlinked objects, stale drift links, and online accept rate.",
                mimeType: "application/json",
              },
            ],
          };
          break;
        }
        case "resources/read": {
          const uri = typeof msg.params?.uri === "string" ? msg.params.uri : "";
          const snap = await this.store.snapshot();
          if (uri === "ontology://workspace/snapshot") {
            result = {
              contents: [{ uri, mimeType: "application/json", text: JSON.stringify(snap, null, 2) }],
            };
          } else if (uri === "ontology://workspace/health") {
            result = {
              contents: [{ uri, mimeType: "application/json", text: JSON.stringify(snap.health, null, 2) }],
            };
          } else {
            return isNotification
              ? null
              : { jsonrpc: "2.0", id, error: { code: -32002, message: `Unknown resource URI: ${uri}` } };
          }
          break;
        }
        default:
          return isNotification
            ? null
            : { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
      }

      return isNotification ? null : { jsonrpc: "2.0", id, result };
    } catch (err) {
      return isNotification
        ? null
        : {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          };
    }
  }

  private async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: { type: "text"; text: string }[]; structuredContent: unknown; isError?: boolean }> {
    const ok = (payload: unknown, isError = false) => ({
      content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
      ...(isError ? { isError: true } : {}),
    });

    switch (name) {
      case "ontology_register_assets": {
        const sources = Array.isArray(args.sources) ? (args.sources as AssetSourceInput[]) : [];
        if (sources.length === 0) {
          return ok({ error: "sources must be a non-empty array of AssetSourceInput" }, true);
        }
        const registered = this.store.registerSources(sources);
        const snap = await this.store.snapshot();
        return ok({
          workspaceId: this.store.workspaceId,
          snapshotDigest: snap.digest,
          projectedSources: registered.projected,
          probePlan: registered.probePlan,
        });
      }
      case "ontology_project_objects": {
        const objects = Array.isArray(args.objects) ? (args.objects as OntologyObjectInput[]) : [];
        const rawMap = toRawSourceMap(args.rawSourceByCallId);
        const res = this.store.upsertObjects(objects, Date.now(), rawMap);
        const snap = await this.store.snapshot();
        return ok({
          workspaceId: this.store.workspaceId,
          snapshotDigest: snap.digest,
          acceptedCount: res.accepted.length,
          rejectedCount: res.rejected.length,
          accepted: res.accepted,
          rejected: res.rejected,
        });
      }
      case "ontology_propose_links": {
        const links = Array.isArray(args.links) ? (args.links as ProposedLinkInput[]) : [];
        const rawMap = toRawSourceMap(args.rawSourceByCallId);
        const res = this.store.upsertProposedLinks(links, Date.now(), rawMap);
        const snap = await this.store.snapshot();
        return ok({
          workspaceId: this.store.workspaceId,
          snapshotDigest: snap.digest,
          acceptedCount: res.accepted.length,
          rejectedCount: res.rejected.length,
          accepted: res.accepted,
          rejected: res.rejected,
        });
      }
      case "ontology_query": {
        const view = typeof args.view === "string" ? args.view : "summary";
        if (view === "objects") {
          return ok({
            workspaceId: this.store.workspaceId,
            objects: this.store.listObjects({
              source: typeof args.source === "string" ? args.source : undefined,
              objectType: typeof args.objectType === "string" ? args.objectType : undefined,
            }),
          });
        }
        if (view === "links") {
          return ok({
            workspaceId: this.store.workspaceId,
            links: this.store.listLinks({
              relation: typeof args.relation === "string" ? (args.relation as OperationalRelation) : undefined,
              from: typeof args.from === "string" ? args.from : undefined,
              to: typeof args.to === "string" ? args.to : undefined,
              statuses: Array.isArray(args.statuses) ? (args.statuses as LinkStatus[]) : undefined,
            }),
          });
        }
        const snap = await this.store.snapshot();
        if (view === "health") {
          return ok({ workspaceId: this.store.workspaceId, snapshotDigest: snap.digest, health: snap.health });
        }
        if (view === "summary") {
          return ok({
            schemaVersion: snap.schemaVersion,
            workspaceId: snap.workspaceId,
            digest: snap.digest,
            sources: snap.sources.map((s) => ({
              id: s.id,
              kind: s.kind,
              label: s.label,
              capabilityCounts: {
                read: s.capabilities.filter((c) => c.effect === "read").length,
                lowWrite: s.capabilities.filter((c) => c.effect === "lowWrite").length,
                proposeHighWrite: s.capabilities.filter((c) => c.effect === "proposeHighWrite").length,
              },
              triggers: s.triggers.map((t) => t.key),
            })),
            objects: snap.objects,
            links: snap.links,
            health: snap.health,
          });
        }
        return ok(snap);
      }
      case "ontology_compile_workflow": {
        const snap = await this.store.snapshot();
        const compiled = await compileWorkflowFromSnapshot(snap, args as unknown as WorkflowCompileInput);
        return ok(compiled, !compiled.ok);
      }
      case "ontology_search_tools": {
        const query = typeof args.query === "string" ? args.query : "";
        const snap = await this.store.snapshot();
        const result = retrieveRelevantTools(snap.sources, query, {
          ...(typeof args.topK === "number" ? { topK: args.topK } : {}),
          ...(typeof args.maxNamespaces === "number" ? { maxNamespaces: args.maxNamespaces } : {}),
          ...(typeof args.minPerNamespace === "number" ? { minPerNamespace: args.minPerNamespace } : {}),
          ...(Array.isArray(args.effects) ? { effects: args.effects as CapabilityEffectTier[] } : {}),
          ...(Array.isArray(args.sourceIds) ? { sourceIds: args.sourceIds.filter((s): s is string => typeof s === "string") } : {}),
        });
        return ok({ workspaceId: this.store.workspaceId, snapshotDigest: snap.digest, ...result });
      }
      case "ontology_record_feedback": {
        const rawEvents = Array.isArray(args.events) ? (args.events as Partial<OnlineFeedbackEvent>[]) : [];
        const now = Date.now();
        const events: OnlineFeedbackEvent[] = rawEvents
          .filter((e): e is Partial<OnlineFeedbackEvent> & { linkId: string; kind: OnlineFeedbackEvent["kind"]; actor: string } =>
            Boolean(e && typeof e.linkId === "string" && typeof e.kind === "string" && typeof e.actor === "string"),
          )
          .map((e) => ({
            at: typeof e.at === "number" && Number.isFinite(e.at) ? e.at : now,
            linkId: e.linkId,
            kind: e.kind,
            actor: e.actor,
            ...(typeof e.overrideTo === "string" ? { overrideTo: e.overrideTo } : {}),
            ...(typeof e.note === "string" ? { note: e.note } : {}),
          }));
        const health = this.store.recordFeedback(events);
        const snap = await this.store.snapshot();
        return ok({
          workspaceId: this.store.workspaceId,
          snapshotDigest: snap.digest,
          health,
          staleLinks: this.store.listLinks({ statuses: ["stale"] }),
        });
      }
      default:
        return ok({ error: `Unknown tool: ${name}` }, true);
    }
  }
}
