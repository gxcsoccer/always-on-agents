import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";
import {
  Button,
  Dialog,
  Disclosure,
  EmptyState,
  Input,
  Panel,
  PanelRow,
  Segment,
  StatusWord,
  Toast,
} from "./ui";

type Provenance = "official" | "org_approved" | "third_party";
type ToolEffect = "read" | "lowWrite" | "proposeHighWrite";
type AuthMode = "none" | "bearer" | "custom";
type FormMode = "preset-free" | "preset-token" | "custom" | "edit";

interface ToolTrust {
  pinnedDigest: string;
  consecutiveApprovals: number;
  waived: boolean;
  waivedDigest: string | null;
  revoked: boolean;
  relockedReason: string | null;
}

export interface ExternalMcpToolView {
  name: string;
  effect: ToolEffect;
  readOnlySafe: boolean;
  destructive: boolean;
  description: string;
  requiredParams: string[];
  definitionDigest: string;
  trust?: ToolTrust;
}

export interface ExternalMcpServerView {
  id: string;
  sourceId: string;
  label: string;
  description?: string;
  endpointUrl: string;
  provenance: Provenance;
  authHeaderName?: string;
  hasAuthSecret: boolean;
  enabled: boolean;
  manifestDigest: string;
  tools: ExternalMcpToolView[];
  createdAt: number;
  updatedAt: number;
}

interface ServerListResponse {
  canManage: boolean;
  servers: ExternalMcpServerView[];
}

interface ProbeResponse {
  ok: true;
  endpointUrl: string;
  manifestDigest: string;
  summary: {
    total: number;
    read: number;
    lowWrite: number;
    proposeHighWrite: number;
    destructive: number;
  };
  tools: ExternalMcpToolView[];
}

interface SaveResponse {
  server: ExternalMcpServerView;
  relockedTools: { toolName: string; oldDigest: string; newDigest: string }[];
}

interface Preset {
  id: string;
  label: string;
  description: string;
  endpointUrl: string;
  provenance: Provenance;
  needsAuth: boolean;
  tokenPlaceholder?: string;
}

const PRESETS: Preset[] = [
  {
    id: "cloudflare-docs",
    label: "Cloudflare Docs",
    description: "官方只读文档检索（免密钥，可直接测试接入）",
    endpointUrl: "https://docs.mcp.cloudflare.com/mcp",
    provenance: "official",
    needsAuth: false,
  },
  {
    id: "deepwiki",
    label: "DeepWiki",
    description: "公开 GitHub 仓库结构与代码问答（免密钥，只读）",
    endpointUrl: "https://mcp.deepwiki.com/mcp",
    provenance: "third_party",
    needsAuth: false,
  },
  {
    id: "context7",
    label: "Context7",
    description: "开源库与框架最新文档查询（免密钥，只读）",
    endpointUrl: "https://mcp.context7.com/mcp",
    provenance: "third_party",
    needsAuth: false,
  },
  {
    id: "linear",
    label: "Linear",
    description: "项目管理与 Issue 读写（需填写 Linear API 密钥）",
    endpointUrl: "https://mcp.linear.app/mcp",
    provenance: "official",
    needsAuth: true,
    tokenPlaceholder: "粘贴 Linear API 密钥（如 lin_api_...）",
  },
  {
    id: "sentry",
    label: "Sentry",
    description: "线上报错查询与定位（需填写 Sentry Auth Token）",
    endpointUrl: "https://mcp.sentry.dev/mcp",
    provenance: "official",
    needsAuth: true,
    tokenPlaceholder: "粘贴 Sentry Auth Token（如 sntrys_...）",
  },
  {
    id: "notion",
    label: "Notion",
    description: "知识库页面检索与同步（需填写 Notion Token）",
    endpointUrl: "https://mcp.notion.com/mcp",
    provenance: "official",
    needsAuth: true,
    tokenPlaceholder: "粘贴 Notion Token（如 ntn_...）",
  },
];

const PROVENANCE_LABELS: Record<Provenance, string> = {
  official: "官方服务",
  org_approved: "团队已审",
  third_party: "第三方",
};

const PROVENANCE_OPTIONS = [
  { value: "official", label: "官方服务" },
  { value: "org_approved", label: "团队已审" },
  { value: "third_party", label: "第三方" },
];

const AUTH_MODE_OPTIONS = [
  { value: "none", label: "无需密钥" },
  { value: "bearer", label: "API 密钥" },
  { value: "custom", label: "自定义请求头" },
];

function slugifyServerId(input: string, fallbackUrl: string): string {
  const fromLabel = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/g, "")
    .slice(0, 64);
  if (fromLabel) return fromLabel;
  try {
    const host = new URL(fallbackUrl).hostname.replace(/^www\./, "").split(".")[0] ?? "";
    const clean = host.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    if (clean) return clean.slice(0, 64);
  } catch {
    /* ignore invalid URL while typing */
  }
  return "";
}

function normalizeSecretForAuth(mode: AuthMode, rawHeader: string, rawSecret: string): {
  headerName?: string;
  secret?: string;
} {
  const secret = rawSecret.trim();
  if (mode === "none" || !secret) return {};
  if (mode === "bearer") {
    const formatted = /^bearer\s+/i.test(secret) ? secret : `Bearer ${secret}`;
    return { headerName: "Authorization", secret: formatted };
  }
  return {
    headerName: rawHeader.trim() || "Authorization",
    secret,
  };
}

function renderRiskWord(tool: ExternalMcpToolView) {
  if (tool.destructive) {
    return <StatusWord level="fail">破坏性 · 永不免批</StatusWord>;
  }
  if (tool.effect === "read") {
    return <StatusWord>只读</StatusWord>;
  }
  if (tool.effect === "lowWrite") {
    return <StatusWord level="unsure">写入 · 需确认</StatusWord>;
  }
  return <StatusWord level="wait">高风险写入 · 需审批</StatusWord>;
}

function truncateText(text: string, maxLen = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen).trimEnd() + "…";
}

function renderToolDescription(tool: ExternalMcpToolView) {
  const metaParts: string[] = [];
  if (tool.requiredParams.length) {
    metaParts.push("必填参数：" + tool.requiredParams.join("、"));
  }
  if (tool.trust?.waived) {
    metaParts.push("已开启同指纹免批");
  } else if (tool.trust?.relockedReason) {
    metaParts.push("已重新上锁（需人工确认）");
  } else if (tool.trust && tool.trust.consecutiveApprovals > 0) {
    metaParts.push(`已连续确认 ${tool.trust.consecutiveApprovals} 次`);
  }
  metaParts.push("指纹 " + tool.definitionDigest.slice(0, 8));

  return (
    <span style={{ display: "grid", gap: "4px" }}>
      {tool.description && <span>{truncateText(tool.description)}</span>}
      <span className="access-summary">{metaParts.join(" · ")}</span>
    </span>
  );
}

export function ExternalTools({
  agent,
  name,
  canManage: initialCanManage,
  onExpired,
}: {
  agent: string;
  name: string;
  canManage: boolean;
  onExpired: () => void;
}) {
  const baseUrl = "agents/" + encodeURIComponent(agent) + "/mcp-servers";
  const [data, setData] = useState<ServerListResponse>();
  const [unavailable, setUnavailable] = useState(false);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [toast, setToast] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  // Add / edit form state
  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState<FormMode>("custom");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingHasSecret, setEditingHasSecret] = useState(false);
  const [serverId, setServerId] = useState("");
  const [idTouched, setIdTouched] = useState(false);
  const [label, setLabel] = useState("");
  const [description, setDescription] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [provenance, setProvenance] = useState<Provenance>("third_party");
  const [authMode, setAuthMode] = useState<AuthMode>("none");
  const [authHeaderName, setAuthHeaderName] = useState("X-API-Key");
  const [authSecret, setAuthSecret] = useState("");
  const [tokenPlaceholder, setTokenPlaceholder] = useState("粘贴 API 密钥（自动以 Bearer 方式发送）");
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probeResult, setProbeResult] = useState<ProbeResponse | null>(null);
  const setupAnchorRef = useRef<HTMLDivElement>(null);

  const canManage = data ? data.canManage : initialCanManage;

  const scrollToSetup = () => {
    requestAnimationFrame(() => {
      setupAnchorRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    });
  };

  const handleFailure = useCallback(
    (err: unknown, mode: "read" | "write") => {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      if (mode === "read" && err instanceof ApiError && err.status === 404) {
        setUnavailable(true);
        setReadError("");
        return;
      }
      const message = err instanceof Error ? err.message : "暂时无法访问外部工具配置，请重试。";
      if (mode === "read") setReadError(message);
      else setActionError(message);
    },
    [onExpired],
  );

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await api<ServerListResponse>(baseUrl, undefined, signal);
        if (!signal?.aborted) {
          setUnavailable(false);
          setReadError("");
          setData(res);
        }
      } catch (err) {
        if (!signal?.aborted) handleFailure(err, "read");
      }
    },
    [baseUrl, handleFailure],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  function resetForm() {
    setFormOpen(false);
    setFormMode("custom");
    setEditingId(null);
    setEditingHasSecret(false);
    setServerId("");
    setIdTouched(false);
    setLabel("");
    setDescription("");
    setEndpointUrl("");
    setProvenance("third_party");
    setAuthMode("none");
    setAuthHeaderName("X-API-Key");
    setAuthSecret("");
    setTokenPlaceholder("粘贴 API 密钥（自动以 Bearer 方式发送）");
    setProbeResult(null);
    setActionError("");
  }

  function openNewCustom() {
    resetForm();
    setFormMode("custom");
    setFormOpen(true);
    scrollToSetup();
  }

  function openEdit(server: ExternalMcpServerView) {
    setFormOpen(true);
    setFormMode("edit");
    setEditingId(server.id);
    setEditingHasSecret(server.hasAuthSecret);
    setServerId(server.id);
    setIdTouched(true);
    setLabel(server.label);
    setDescription(server.description ?? "");
    setEndpointUrl(server.endpointUrl);
    setProvenance(server.provenance);
    if (!server.hasAuthSecret) {
      setAuthMode("none");
      setAuthHeaderName("X-API-Key");
    } else if (!server.authHeaderName || server.authHeaderName.toLowerCase() === "authorization") {
      setAuthMode("bearer");
      setAuthHeaderName("Authorization");
    } else {
      setAuthMode("custom");
      setAuthHeaderName(server.authHeaderName);
    }
    setAuthSecret("");
    setTokenPlaceholder(
      server.hasAuthSecret ? "已安全保存密钥（留空则继续沿用）" : "粘贴 API 密钥（自动以 Bearer 方式发送）",
    );
    setProbeResult(null);
    setActionError("");
    scrollToSetup();
  }

  async function runProbe(override?: {
    id: string;
    label: string;
    endpointUrl: string;
    authMode?: AuthMode;
    authHeaderName?: string;
    authSecret?: string;
    useSavedAuth?: boolean;
    serverId?: string;
  }) {
    const targetUrl = (override?.endpointUrl ?? endpointUrl).trim();
    if (!targetUrl) {
      setActionError("请先填写外部 MCP 服务的 HTTPS 地址。");
      return;
    }
    setProbing(true);
    setActionError("");
    setProbeResult(null);
    try {
      const effectiveMode = override?.authMode ?? authMode;
      const effectiveAuth = normalizeSecretForAuth(
        effectiveMode,
        override?.authHeaderName ?? authHeaderName,
        override?.authSecret ?? authSecret,
      );
      const shouldReuseSaved =
        !effectiveAuth.secret &&
        effectiveMode !== "none" &&
        Boolean(override?.useSavedAuth || (editingId && editingHasSecret));
      const res = await api<ProbeResponse>(baseUrl + "/probe", {
        id: (override?.id ?? serverId).trim() || undefined,
        label: (override?.label ?? label).trim() || undefined,
        endpointUrl: targetUrl,
        ...(effectiveAuth.secret
          ? { authHeaderName: effectiveAuth.headerName, authSecret: effectiveAuth.secret }
          : shouldReuseSaved
            ? { serverId: override?.serverId ?? editingId, useSavedAuth: true }
            : {}),
      });
      setProbeResult(res);
    } catch (err) {
      handleFailure(err, "write");
    } finally {
      setProbing(false);
    }
  }

  function selectPreset(preset: Preset) {
    setFormOpen(true);
    setFormMode(preset.needsAuth ? "preset-token" : "preset-free");
    setEditingId(null);
    setEditingHasSecret(false);
    setServerId(preset.id);
    setIdTouched(true);
    setLabel(preset.label);
    setDescription(preset.description);
    setEndpointUrl(preset.endpointUrl);
    setProvenance(preset.provenance);
    setAuthMode(preset.needsAuth ? "bearer" : "none");
    setAuthHeaderName("Authorization");
    setAuthSecret("");
    setTokenPlaceholder(preset.tokenPlaceholder ?? "粘贴 API 密钥（自动以 Bearer 方式发送）");
    setProbeResult(null);
    setActionError("");
    scrollToSetup();
    if (!preset.needsAuth) {
      void runProbe({
        id: preset.id,
        label: preset.label,
        endpointUrl: preset.endpointUrl,
        authMode: "none",
      });
    }
  }

  async function submitServer(e?: React.FormEvent<HTMLFormElement>) {
    e?.preventDefault();
    if (saving || probing) return;
    const finalId = (serverId.trim() || slugifyServerId(label, endpointUrl)).toLowerCase();
    if (!finalId) {
      setActionError("请先填写服务地址或显示名称，或在高级设置中填写服务标识。");
      return;
    }
    if (!endpointUrl.trim()) {
      setActionError("请填写外部 MCP 服务的 HTTPS 地址。");
      return;
    }
    setSaving(true);
    setActionError("");
    try {
      const effectiveAuth = normalizeSecretForAuth(authMode, authHeaderName, authSecret);
      const shouldClearAuth = authMode === "none" && editingHasSecret;
      const res = await api<SaveResponse>(baseUrl, {
        id: finalId,
        label: label.trim() || finalId,
        description: description.trim(),
        endpointUrl: endpointUrl.trim(),
        provenance,
        introspect: true,
        ...(shouldClearAuth
          ? { clearAuth: true }
          : effectiveAuth.secret
            ? { authHeaderName: effectiveAuth.headerName, authSecret: effectiveAuth.secret }
            : {}),
      });
      await load();
      resetForm();
      if (res.relockedTools.length > 0) {
        setToast(
          `已保存「${res.server.label}」，检测到 ${res.relockedTools.length} 个工具定义变化，已自动撤销免批并重新上锁。`,
        );
      } else {
        setToast(`已接入「${res.server.label}」（发现 ${res.server.tools.length} 个工具）。`);
      }
    } catch (err) {
      handleFailure(err, "write");
    } finally {
      setSaving(false);
    }
  }

  async function refreshServer(server: ExternalMcpServerView) {
    setBusyId(server.id);
    setActionError("");
    try {
      const res = await api<SaveResponse>(
        baseUrl + "/" + encodeURIComponent(server.id) + "/refresh",
        {},
      );
      await load();
      if (res.relockedTools.length > 0) {
        setToast(
          `「${server.label}」同步完成：检测到 ${res.relockedTools.length} 个工具定义变更，已自动撤销免批并重新上锁。`,
        );
      } else {
        setToast(`「${server.label}」已同步，共 ${res.server.tools.length} 个工具，定义未变化。`);
      }
    } catch (err) {
      handleFailure(err, "write");
    } finally {
      setBusyId(null);
    }
  }

  async function toggleEnabled(server: ExternalMcpServerView) {
    setBusyId(server.id);
    setActionError("");
    try {
      await api<SaveResponse>(
        baseUrl + "/" + encodeURIComponent(server.id) + "/state",
        { enabled: !server.enabled },
      );
      await load();
      setToast(server.enabled ? `已停用「${server.label}」。` : `已启用「${server.label}」。`);
    } catch (err) {
      handleFailure(err, "write");
    } finally {
      setBusyId(null);
    }
  }

  async function relockTool(server: ExternalMcpServerView, toolName: string) {
    setBusyId(server.id + ":" + toolName);
    setActionError("");
    try {
      await api<{ ok: true }>(
        baseUrl + "/" + encodeURIComponent(server.id) + "/relock",
        { toolName },
      );
      await load();
      setToast(`已撤销「${toolName}」的免批状态，下次调用将重新要求确认。`);
    } catch (err) {
      handleFailure(err, "write");
    } finally {
      setBusyId(null);
    }
  }

  async function deleteServer(server: ExternalMcpServerView) {
    setBusyId(server.id);
    setActionError("");
    try {
      await api<{ ok: true }>(
        baseUrl + "/" + encodeURIComponent(server.id),
        undefined,
        undefined,
        { method: "DELETE", headers: {} },
      );
      await load();
      if (editingId === server.id) resetForm();
      setToast(`已移除外部工具「${server.label}」。`);
    } catch (err) {
      handleFailure(err, "write");
    } finally {
      setBusyId(null);
    }
  }

  if (unavailable) {
    return (
      <Panel title="外部工具">
        <PanelRow
          title="此工作台尚未启用外部工具功能"
          description="请联系部署管理员开启工作流本体与外部工具能力（WORKFLOW_ONTOLOGY=active）。"
        />
      </Panel>
    );
  }

  if (readError && !data) {
    return (
      <Panel title="外部工具">
        <PanelRow
          title="暂时无法读取外部工具列表"
          description={<span role="alert">{readError}</span>}
          action={<Button onClick={() => void load()}>再查一次</Button>}
        />
      </Panel>
    );
  }

  const servers = data?.servers ?? [];
  const connectedIds = new Set(servers.map((s) => s.id));

  const advancedSettingsBlock = (
    <Disclosure label="高级设置（可选）">
      <div style={{ display: "grid", gap: "12px", marginTop: "10px" }}>
        {formMode !== "custom" && formMode !== "edit" && (
          <div style={{ display: "grid", gap: "4px" }}>
            <span className="access-summary">显示名称</span>
            <Input
              type="text"
              aria-label="显示名称"
              placeholder="如 Cloudflare Docs"
              value={label}
              disabled={probing || saving}
              onChange={(e) => setLabel(e.target.value)}
            />
          </div>
        )}
        <div style={{ display: "grid", gap: "4px" }}>
          <span className="access-summary">服务标识 (ID) · 用于在对话与工作流中引用该服务，留空自动生成</span>
          <Input
            type="text"
            aria-label="服务标识 (ID)"
            placeholder="例如 cloudflare-docs"
            value={serverId}
            disabled={Boolean(editingId) || probing || saving}
            onChange={(e) => {
              setIdTouched(true);
              setServerId(e.target.value);
            }}
          />
        </div>
        <div style={{ display: "grid", gap: "4px" }}>
          <span className="access-summary">用途备注（可选）</span>
          <Input
            type="text"
            aria-label="用途备注（可选）"
            placeholder="一句话说明这个服务的用途"
            value={description}
            disabled={probing || saving}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <div style={{ display: "grid", gap: "6px" }}>
          <span className="access-summary">来源信任等级</span>
          <div>
            <Segment
              label="来源信任等级"
              options={PROVENANCE_OPTIONS}
              value={provenance}
              onChange={(value) => setProvenance(value as Provenance)}
            />
          </div>
          <span className="access-summary">
            仅影响写入类工具的审批策略；只读工具无需审批。默认按第三方严格确认，破坏性操作永不免批。
          </span>
        </div>
      </div>
    </Disclosure>
  );

  const setupPanel = canManage && formOpen && (
    <div ref={setupAnchorRef}>
      <Panel
        title={
          formMode === "edit"
            ? `编辑外部工具 · ${label || editingId}`
            : formMode === "preset-free"
              ? `确认接入 · ${label}`
              : formMode === "preset-token"
                ? `填写密钥并接入 · ${label}`
                : "添加自定义外部工具"
        }
      >
        {formMode === "preset-free" ? (
          <>
            <PanelRow
              title={label}
              description={`${endpointUrl} · 免密钥 · ${PROVENANCE_LABELS[provenance]}`}
              action={
                <div className="detail-actions">
                  <Button
                    variant="primary"
                    disabled={probing || saving}
                    onClick={() => void submitServer()}
                  >
                    {saving ? "正在接入…" : "确认接入"}
                  </Button>
                  <Button disabled={probing || saving} onClick={() => void runProbe()}>
                    {probing ? "正在测试…" : "重新测试"}
                  </Button>
                  <Button disabled={probing || saving} onClick={resetForm}>
                    取消
                  </Button>
                </div>
              }
            />
            <div className="aoa-panel__row">
              <div className="aoa-panel__main">{advancedSettingsBlock}</div>
            </div>
          </>
        ) : (
          <form className="member-invite" onSubmit={submitServer} noValidate>
            <div style={{ display: "grid", gap: "12px" }}>
              {formMode === "preset-token" ? (
                <>
                  <div style={{ display: "grid", gap: "2px" }}>
                    <strong>{label}</strong>
                    <span className="access-summary">{endpointUrl}</span>
                  </div>
                  <div style={{ display: "grid", gap: "4px" }}>
                    <span className="access-summary">API 密钥</span>
                    <Input
                      type="password"
                      aria-label="API 密钥"
                      placeholder={tokenPlaceholder}
                      value={authSecret}
                      disabled={probing || saving}
                      onChange={(e) => {
                        setAuthSecret(e.target.value);
                        setProbeResult(null);
                      }}
                    />
                    <span className="access-summary">
                      直接粘贴 Token 即可，系统自动以 Bearer 方式发往服务端，保存后不再明文显示。
                    </span>
                  </div>
                </>
              ) : (
                <>
                  <div style={{ display: "grid", gap: "4px" }}>
                    <span className="access-summary">服务地址（HTTPS）</span>
                    <Input
                      type="url"
                      aria-label="服务地址（HTTPS）"
                      placeholder="https://docs.mcp.cloudflare.com/mcp"
                      value={endpointUrl}
                      disabled={probing || saving}
                      onChange={(e) => {
                        const nextUrl = e.target.value;
                        setEndpointUrl(nextUrl);
                        setProbeResult(null);
                        if (!idTouched && !editingId) {
                          setServerId(slugifyServerId(label, nextUrl));
                        }
                      }}
                    />
                  </div>
                  <div style={{ display: "grid", gap: "4px" }}>
                    <span className="access-summary">显示名称（选填，留空自动按域名生成）</span>
                    <Input
                      type="text"
                      aria-label="显示名称"
                      placeholder="例如：公司知识库 / Cloudflare Docs"
                      value={label}
                      disabled={probing || saving}
                      onChange={(e) => {
                        const nextLabel = e.target.value;
                        setLabel(nextLabel);
                        if (!idTouched && !editingId) {
                          setServerId(slugifyServerId(nextLabel, endpointUrl));
                        }
                      }}
                    />
                  </div>
                  <div style={{ display: "grid", gap: "6px" }}>
                    <span className="access-summary">鉴权方式</span>
                    <div>
                      <Segment
                        label="鉴权方式"
                        options={AUTH_MODE_OPTIONS}
                        value={authMode}
                        onChange={(value) => {
                          setAuthMode(value as AuthMode);
                          setProbeResult(null);
                        }}
                      />
                    </div>
                    {authMode === "none" && editingHasSecret && (
                      <span className="access-summary">保存后将清除此前已保存的密钥。</span>
                    )}
                    {authMode === "bearer" && (
                      <div style={{ display: "grid", gap: "4px" }}>
                        <span className="access-summary">API 密钥</span>
                        <Input
                          type="password"
                          aria-label="API 密钥"
                          placeholder={tokenPlaceholder}
                          value={authSecret}
                          disabled={probing || saving}
                          onChange={(e) => {
                            setAuthSecret(e.target.value);
                            setProbeResult(null);
                          }}
                        />
                        <span className="access-summary">
                          {editingHasSecret
                            ? "服务端已保存密钥；留空则沿用现有密钥，输入新值则会替换。"
                            : "直接粘贴 Token 即可，系统自动以 Bearer 方式发送，保存后不再明文显示。"}
                        </span>
                      </div>
                    )}
                    {authMode === "custom" && (
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: "8px" }}>
                        <div style={{ display: "grid", gap: "4px" }}>
                          <span className="access-summary">请求头名称</span>
                          <Input
                            type="text"
                            aria-label="请求头名称"
                            placeholder="例如 X-API-Key"
                            value={authHeaderName}
                            disabled={probing || saving}
                            onChange={(e) => {
                              setAuthHeaderName(e.target.value);
                              setProbeResult(null);
                            }}
                          />
                        </div>
                        <div style={{ display: "grid", gap: "4px" }}>
                          <span className="access-summary">请求头值</span>
                          <Input
                            type="password"
                            aria-label="请求头值"
                            placeholder={editingHasSecret ? "留空则保留现有密钥" : "输入对应的请求头值"}
                            value={authSecret}
                            disabled={probing || saving}
                            onChange={(e) => {
                              setAuthSecret(e.target.value);
                              setProbeResult(null);
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}

              {advancedSettingsBlock}

              <div className="detail-actions">
                <Button
                  variant={probeResult ? "secondary" : "primary"}
                  disabled={probing || saving}
                  onClick={() => void runProbe()}
                >
                  {probing ? "正在测试连接…" : "测试连接并预览工具"}
                </Button>
                <Button
                  type="submit"
                  variant={probeResult ? "primary" : "secondary"}
                  disabled={probing || saving}
                >
                  {saving ? "正在保存…" : editingId ? "保存修改" : "确认接入"}
                </Button>
                <Button disabled={probing || saving} onClick={resetForm}>
                  取消
                </Button>
              </div>
            </div>
          </form>
        )}

        {probing && <PanelRow title="正在连接远端 MCP 服务并检测工具清单…" />}
        {probeResult && (
          <>
            <PanelRow
              title={`连接成功：发现 ${probeResult.summary.total} 个工具`}
              description={`只读 ${probeResult.summary.read} 个 · 写入需确认 ${probeResult.summary.lowWrite + probeResult.summary.proposeHighWrite} 个 · 破坏性（永不免批）${probeResult.summary.destructive} 个 · 版本指纹 ${probeResult.manifestDigest.slice(0, 8)}`}
            />
            {probeResult.tools.map((tool) => (
              <PanelRow
                key={tool.name}
                title={tool.name}
                description={renderToolDescription(tool)}
                action={renderRiskWord(tool)}
              />
            ))}
          </>
        )}
      </Panel>
    </div>
  );

  const connectedPanel = (
    <Panel title={`已接入的外部工具（${servers.length}）`}>
      {!data && <PanelRow title="正在读取外部工具…" />}
      {data && servers.length === 0 && (
        <EmptyState
          title="还没有接入外部工具"
          reason={
            canManage
              ? `接入后，${name} 在对话、工作流和沙箱任务中都能按最小权限与摘要校验安全调用这些工具。`
              : `工作台管理员尚未为 ${name} 接入外部 MCP 工具。`
          }
        />
      )}
      {servers.map((server) => {
        const busy = busyId === server.id;
        const readCount = server.tools.filter((t) => t.effect === "read" && !t.destructive).length;
        const writeCount = server.tools.length - readCount;
        return (
          <div key={server.id}>
            <PanelRow
              title={server.label}
              description={[
                server.endpointUrl,
                PROVENANCE_LABELS[server.provenance] ?? server.provenance,
                `${server.tools.length} 个工具（${readCount} 只读 / ${writeCount} 写入）`,
                server.hasAuthSecret ? "已配置密钥" : "免密钥",
                "指纹 " + server.manifestDigest.slice(0, 8),
              ].join(" · ")}
              action={
                <div className="detail-actions">
                  <StatusWord level={server.enabled ? undefined : "unsure"}>
                    {server.enabled ? "已启用" : "已停用"}
                  </StatusWord>
                  {canManage && (
                    <>
                      <Button disabled={busy} onClick={() => void refreshServer(server)}>
                        {busy ? "处理中…" : "重新同步"}
                      </Button>
                      <Button disabled={busy} onClick={() => void toggleEnabled(server)}>
                        {server.enabled ? "停用" : "启用"}
                      </Button>
                      <Button disabled={busy} onClick={() => openEdit(server)}>
                        编辑
                      </Button>
                      <Dialog
                        irreversible
                        title={`移除「${server.label}」？`}
                        description="移除后，对话、工作流和沙箱任务都将无法再调用该外部工具，已保存的鉴权密钥也会一并删除。"
                        confirm="确认移除"
                        onConfirm={() => void deleteServer(server)}
                        trigger={
                          <Button variant="danger" disabled={busy}>
                            移除
                          </Button>
                        }
                      />
                    </>
                  )}
                </div>
              }
            />
            {server.tools.length > 0 && (
              <div className="aoa-panel__row">
                <div className="aoa-panel__main">
                  <Disclosure label={`查看 ${server.tools.length} 个工具与风险分级`}>
                    <div>
                      {server.tools.map((tool) => (
                        <PanelRow
                          key={tool.name}
                          title={tool.name}
                          description={renderToolDescription(tool)}
                          action={
                            <div className="access-row-meta">
                              {renderRiskWord(tool)}
                              {canManage && tool.trust?.waived && (
                                <Button
                                  variant="quiet"
                                  disabled={busyId === server.id + ":" + tool.name}
                                  onClick={() => void relockTool(server, tool.name)}
                                >
                                  撤销免批
                                </Button>
                              )}
                            </div>
                          }
                        />
                      ))}
                    </div>
                  </Disclosure>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </Panel>
  );

  const presetsPanel = canManage && (
    <Panel title="快速接入常用工具">
      {PRESETS.map((preset) => {
        const added = connectedIds.has(preset.id);
        return (
          <PanelRow
            key={preset.id}
            title={preset.label}
            description={preset.description}
            action={
              <Button
                variant={added ? "quiet" : "secondary"}
                disabled={probing || saving}
                onClick={() => selectPreset(preset)}
              >
                {added ? "重新检测" : preset.needsAuth ? "填写密钥接入" : "一键测试接入"}
              </Button>
            }
          />
        );
      })}
      <PanelRow
        title="自定义外部 MCP 服务"
        description="支持任意公开可访问的 HTTPS Streamable HTTP MCP 地址（自动按风险分级并锁定摘要）。"
        action={
          <Button variant="primary" disabled={probing || saving} onClick={openNewCustom}>
            添加自定义工具
          </Button>
        }
      />
    </Panel>
  );

  return (
    <>
      {actionError && <p role="alert" className="field-error">{actionError}</p>}
      {servers.length > 0 ? (
        <>
          {connectedPanel}
          {setupPanel}
          {presetsPanel}
        </>
      ) : (
        <>
          {presetsPanel}
          {setupPanel}
          {connectedPanel}
        </>
      )}
      {toast && <Toast message={toast} onDismiss={() => setToast("")} />}
    </>
  );
}
