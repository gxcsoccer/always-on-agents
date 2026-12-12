import { useCallback, useEffect, useState } from "react";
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
  authHeaderName?: string;
  authHint?: string;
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
    authHeaderName: "Authorization",
    authHint: "Bearer lin_api_...",
  },
  {
    id: "sentry",
    label: "Sentry",
    description: "线上报错查询与定位（需填写 Sentry Auth Token）",
    endpointUrl: "https://mcp.sentry.dev/mcp",
    provenance: "official",
    needsAuth: true,
    authHeaderName: "Authorization",
    authHint: "Bearer sntrys_...",
  },
  {
    id: "notion",
    label: "Notion",
    description: "知识库页面检索与同步（需填写 Notion Token）",
    endpointUrl: "https://mcp.notion.com/mcp",
    provenance: "official",
    needsAuth: true,
    authHeaderName: "Authorization",
    authHint: "Bearer ntn_...",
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

function toolMetaLine(tool: ExternalMcpToolView): string {
  const parts: string[] = [];
  if (tool.description) parts.push(tool.description);
  if (tool.requiredParams.length) {
    parts.push("必填参数：" + tool.requiredParams.join("、"));
  }
  if (tool.trust?.waived) {
    parts.push("已开启同摘要免批");
  } else if (tool.trust?.relockedReason) {
    parts.push("已重新上锁（需人工确认）");
  } else if (tool.trust && tool.trust.consecutiveApprovals > 0) {
    parts.push(`已连续确认 ${tool.trust.consecutiveApprovals} 次`);
  }
  parts.push("摘要 " + tool.definitionDigest.slice(0, 10));
  return parts.join(" · ");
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
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingHasSecret, setEditingHasSecret] = useState(false);
  const [serverId, setServerId] = useState("");
  const [idTouched, setIdTouched] = useState(false);
  const [label, setLabel] = useState("");
  const [description, setDescription] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [provenance, setProvenance] = useState<Provenance>("third_party");
  const [authHeaderName, setAuthHeaderName] = useState("Authorization");
  const [authSecret, setAuthSecret] = useState("");
  const [authPlaceholder, setAuthPlaceholder] = useState("Bearer ...（仅服务端保存，保存后不再回显）");
  const [clearAuth, setClearAuth] = useState(false);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probeResult, setProbeResult] = useState<ProbeResponse | null>(null);

  const canManage = data ? data.canManage : initialCanManage;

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
    setEditingId(null);
    setEditingHasSecret(false);
    setServerId("");
    setIdTouched(false);
    setLabel("");
    setDescription("");
    setEndpointUrl("");
    setProvenance("third_party");
    setAuthHeaderName("Authorization");
    setAuthSecret("");
    setAuthPlaceholder("Bearer ...（仅服务端保存，保存后不再回显）");
    setClearAuth(false);
    setProbeResult(null);
    setActionError("");
  }

  function openNewCustom() {
    resetForm();
    setFormOpen(true);
  }

  function openEdit(server: ExternalMcpServerView) {
    setFormOpen(true);
    setEditingId(server.id);
    setEditingHasSecret(server.hasAuthSecret);
    setServerId(server.id);
    setIdTouched(true);
    setLabel(server.label);
    setDescription(server.description ?? "");
    setEndpointUrl(server.endpointUrl);
    setProvenance(server.provenance);
    setAuthHeaderName(server.authHeaderName ?? "Authorization");
    setAuthSecret("");
    setAuthPlaceholder(
      server.hasAuthSecret
        ? "已配置密钥（留空则保留现有密钥）"
        : "Bearer ...（仅服务端保存，保存后不再回显）",
    );
    setClearAuth(false);
    setProbeResult(null);
    setActionError("");
  }

  async function runProbe(override?: {
    id: string;
    label: string;
    endpointUrl: string;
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
      const secretToSend = (override?.authSecret ?? authSecret).trim();
      const headerToSend = (override?.authHeaderName ?? authHeaderName).trim();
      const res = await api<ProbeResponse>(baseUrl + "/probe", {
        id: (override?.id ?? serverId).trim() || undefined,
        label: (override?.label ?? label).trim() || undefined,
        endpointUrl: targetUrl,
        ...(secretToSend
          ? { authHeaderName: headerToSend || "Authorization", authSecret: secretToSend }
          : override?.useSavedAuth || (editingId && editingHasSecret && !clearAuth)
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
    setEditingId(null);
    setEditingHasSecret(false);
    setServerId(preset.id);
    setIdTouched(true);
    setLabel(preset.label);
    setDescription(preset.description);
    setEndpointUrl(preset.endpointUrl);
    setProvenance(preset.provenance);
    setAuthHeaderName(preset.authHeaderName ?? "Authorization");
    setAuthSecret("");
    setAuthPlaceholder(
      preset.authHint ? `${preset.authHint}（仅服务端保存，不回显）` : "免密钥，可留空",
    );
    setClearAuth(false);
    setProbeResult(null);
    setActionError("");
    if (!preset.needsAuth) {
      void runProbe({
        id: preset.id,
        label: preset.label,
        endpointUrl: preset.endpointUrl,
      });
    }
  }

  async function submitServer(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (saving || probing) return;
    const finalId = (serverId.trim() || slugifyServerId(label, endpointUrl)).toLowerCase();
    if (!finalId) {
      setActionError("请填写服务标识（仅限小写字母、数字、点、横线或下划线）。");
      return;
    }
    if (!endpointUrl.trim()) {
      setActionError("请填写外部 MCP 服务的 HTTPS 地址。");
      return;
    }
    setSaving(true);
    setActionError("");
    try {
      const secretTrimmed = authSecret.trim();
      const headerTrimmed = authHeaderName.trim();
      const res = await api<SaveResponse>(baseUrl, {
        id: finalId,
        label: label.trim() || finalId,
        description: description.trim(),
        endpointUrl: endpointUrl.trim(),
        provenance,
        introspect: true,
        ...(clearAuth
          ? { clearAuth: true }
          : secretTrimmed
            ? { authHeaderName: headerTrimmed || "Authorization", authSecret: secretTrimmed }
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
        setToast(`「${server.label}」已同步，共 ${res.server.tools.length} 个工具，定义摘要未变化。`);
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

  return (
    <>
      {actionError && <p role="alert" className="field-error">{actionError}</p>}

      {canManage && (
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
      )}

      {canManage && formOpen && (
        <Panel title={editingId ? `编辑外部工具 · ${editingId}` : "接入外部工具"}>
          <form className="member-invite" onSubmit={submitServer} noValidate>
            <div style={{ display: "grid", gap: "10px" }}>
              <Input
                type="url"
                aria-label="MCP 服务地址 (HTTPS)"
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
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                <Input
                  type="text"
                  aria-label="显示名称"
                  placeholder="显示名称（如 Cloudflare Docs）"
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
                <Input
                  type="text"
                  aria-label="服务标识 (ID)"
                  placeholder="服务标识（如 cloudflare-docs）"
                  value={serverId}
                  disabled={Boolean(editingId) || probing || saving}
                  onChange={(e) => {
                    setIdTouched(true);
                    setServerId(e.target.value);
                  }}
                />
              </div>
              <Input
                type="text"
                aria-label="用途说明（可选）"
                placeholder="一句话说明这个工具的用途（可选）"
                value={description}
                disabled={probing || saving}
                onChange={(e) => setDescription(e.target.value)}
              />
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" }}>
                <span className="access-summary">来源信任等级：</span>
                <Segment
                  label="来源信任等级"
                  options={PROVENANCE_OPTIONS}
                  value={provenance}
                  onChange={(value) => setProvenance(value as Provenance)}
                />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: "8px" }}>
                <Input
                  type="text"
                  aria-label="鉴权 Header 名称（可选）"
                  placeholder="Header 名称（默认 Authorization）"
                  value={authHeaderName}
                  disabled={clearAuth || probing || saving}
                  onChange={(e) => {
                    setAuthHeaderName(e.target.value);
                    setProbeResult(null);
                  }}
                />
                <Input
                  type="password"
                  aria-label="鉴权密钥（可选）"
                  placeholder={authPlaceholder}
                  value={authSecret}
                  disabled={clearAuth || probing || saving}
                  onChange={(e) => {
                    setAuthSecret(e.target.value);
                    setProbeResult(null);
                  }}
                />
              </div>
              {editingHasSecret && (
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <span className="access-summary">
                    {clearAuth ? "保存后将清除已保存密钥。" : "服务端已安全保存密钥（留空将继续沿用）。"}
                  </span>
                  <Button
                    variant="quiet"
                    disabled={probing || saving}
                    onClick={() => {
                      setClearAuth((prev) => !prev);
                      setAuthSecret("");
                      setProbeResult(null);
                    }}
                  >
                    {clearAuth ? "撤销清除" : "清除已保存密钥"}
                  </Button>
                </div>
              )}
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

          {probeResult && (
            <>
              <PanelRow
                title={`连接成功：发现 ${probeResult.summary.total} 个工具`}
                description={`只读 ${probeResult.summary.read} 个 · 写入需确认 ${probeResult.summary.lowWrite + probeResult.summary.proposeHighWrite} 个 · 破坏性（永不免批）${probeResult.summary.destructive} 个 · 清单摘要 ${probeResult.manifestDigest.slice(0, 10)}`}
              />
              {probeResult.tools.map((tool) => (
                <PanelRow
                  key={tool.name}
                  title={tool.name}
                  description={toolMetaLine(tool)}
                  action={renderRiskWord(tool)}
                />
              ))}
            </>
          )}
        </Panel>
      )}

      <Panel title={`已接入的外部工具（${servers.length}）`}>
        {!data && <PanelRow title="正在读取外部工具…" />}
        {data && servers.length === 0 && (
          <EmptyState
            title="还没有接入外部工具"
            reason={
              canManage
                ? `接入后，${name} 的工作流和沙箱任务就能按最小权限与摘要校验安全调用外部 MCP 工具。`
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
                  "摘要 " + server.manifestDigest.slice(0, 10),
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
                          description="移除后，工作流和沙箱任务将无法再通过网关调用该外部工具，已保存的鉴权密钥也会一并删除。"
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
                            description={toolMetaLine(tool)}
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

      {toast && <Toast message={toast} onDismiss={() => setToast("")} />}
    </>
  );
}
