# 在本机验收群聊和仓库操作

本机运行同一个 Worker 入口、Durable Objects 和沙箱容器。按下面的顺序接入外部服务，每一层都能独立验收。真实模型、飞书和 GitHub 仍是在线服务。

| 要验证的行为 | 所需条件 | 通过的证据 |
| --- | --- | --- |
| 私聊答复、定时器、交办给沙箱 | Console、本地存储、可调用的模型和 Docker | 收到模型答复、到期后的第二条消息，以及容器实际执行的任务结果 |
| 群里发问、话题内回答、点卡 | 单独发布的测试聊天应用、测试群和飞书出站 WebSocket | 客户端能看到答复落点，按钮触发对应操作；涉及他人身份的用例由第二个测试成员参与 |
| 用户授权后在仓库建单 | 上一行的条件，加测试 GitHub App、测试仓和浏览器可访问的 HTTPS 回调 | 在测试仓核对 issue 数量和内容，在原话题核对回执 |
| GitHub 事件进入本地 Brain | 测试 App 向公网 HTTPS 地址发送 webhook，安装登记在本地测试租户 | GitHub 有对应的 delivery，本地处理了该事件并产生预期效果 |

## 启动与停止

在干净的工作树安装锁定版本的依赖。按仓库快速开始准备 Docker 和模型，使用本次测试的管理密钥。为每批独立场景建一个新的本地状态目录；需要验证进程重启时，第二次启动沿用同一个目录。运行前选用空闲端口。[快速开始](../README.zh-CN.md#快速开始)

```sh
pnpm install --frozen-lockfile
cp .dev.vars.example .dev.vars
# 现在填写本地 .dev.vars 中的 OPENAI_API_KEY 和 ADMIN_KEY。
E2E_STATE=$(mktemp -d)
pnpm exec wrangler dev --local --ip 127.0.0.1 --port 8798 --persist-to "$E2E_STATE"
```

另开终端运行 `curl -fsS http://127.0.0.1:8798/healthz`。用 README 的 Console 示例，把 `B` 改为这个地址，通过本地管理接口创建测试租户，保存此次返回的租户密钥。给任务加唯一标记，看见受理后继续用 Console 的 `after` 游标查询直至收到最终答复。测试结束时停止本次启动的 Wrangler 与隧道。状态目录中可能含授权和测试历史，按本次测试的保留需要处置。

## 不需要外部应用的场景

`pnpm e2e feishu-group-reply github-issue github-two-issues` 用本机的替身代替飞书和 GitHub（`e2e/standins.mjs`），只需要 `.dev.vars` 里的模型 key 和 `ADMIN_KEY`，不需要测试应用、隧道或 Docker。Worker 经 `e2e/entry.ts` 启动：生产入口不变，只是把发往 `open.feishu.cn`、`github.com`、`api.github.com` 的请求转给替身；Durable Objects、存储、webhook 的解密和验签、发件箱和模型都是真的。`PUBLIC_ORIGIN` 设为 `https://agent.e2e`，脚本扮演浏览器，把 GitHub 授权的回跳和确认表单交给本机的 Worker。

| 场景 | 走过的路径 | 通过的证据 |
| --- | --- | --- |
| `feishu-group-reply` | 群里 @ 机器人，加密签名的 webhook，真实模型作答 | 答复回复在她那条消息下面，带着她给的标记 |
| `github-mention-ci` | 在模拟 PR 上 @ 助手查 CI，同时重投同一个签名事件 | 真实模型查到随机生成的失败检查名，只在原 PR 回一次，已绑定群只收到一条讨论链接 |
| `github-issue` | 私聊里要以本人名义建 issue：授权卡片、GitHub 授权页（PKCE）、确认页；授权后直接建，不再弹确认卡 | 替身 GitHub 上以她的账号建了一条，只有一条；链接回到对话里；没有发过确认卡 |
| `github-two-issues` | 群里一句话要两个 issue（#166）：两个仓库各建一条，都直接建 | 两个仓库各以她的账号建了一条，只有一条；两条链接都回到她提问的那条消息下；没有发过确认卡 |

两个 GitHub 场景核对替身 GitHub 上实际建出的 issue（仓库、作者账号、标题），每个仓库只建一条，回执只落在提问的地方，全程没有发确认卡（2026-12-01 起以本人名义的操作不再先给本人确认，见 RFC #170）。每次启动给 Wrangler 分配空闲的 HTTP 和调试端口，两份同时跑互不冲突；仍遇到端口被占时会换端口重试，最多两次。

### 用真实模型检查两条 PR 的 CI

`rystic-ci-triage` 从飞书私聊入口提问。Rystic 的 `github-pulls_open_queue` 提供三条测试 PR，脚本先让 Agent 完成 GitHub 授权，在第三条 PR 上写一条指定评论，读回作者和正文。这一步单独验证写权限。随后脚本在另外两条 PR 的当前提交上分别设置成功和失败的检查。模型只收到这两条 PR 的编号，失败位置、检查名和步骤名都在运行时生成。

在本机配置好上文的模型和管理密钥，并登录 Rystic 的容器仓库。另开终端，用自己的 `RYSTIC_TOKEN` 启动一个专供本次验收的实例，前台运行，结束时按 Ctrl-C。每次复跑都启动新实例。

```sh
docker run --rm -p 127.0.0.1:18880:8080 \
  -e RYSTIC_TOKEN -e RYSTIC_SCENARIO=github-pulls_open_queue -e RYSTIC_PACE=0 \
  registry.rystic.ai/github-pulls-twin:0.0.32
```

```sh
RYSTIC_PORT=18880 pnpm e2e rystic-ci-triage
```

同一镜像的独立新实例还能运行 `RYSTIC_PORT=18880 pnpm e2e rystic-mentions`。它创建 issue、PR、普通评论和行内评论，重投每条签名事件，并分别读回原处的答复及群里的链接。CI 在这个场景使用固定模型答复。Rystic 0.0.32 的协作者权限接口返回 501，测试适配器为已知维护者提供权限响应。写权限被拒以及群可见性变更由 Workers 测试另行验证。单独运行 `pnpm e2e github-mention-ci` 使用真实模型和本地替身验证 CI 诊断。

用 `RYSTIC_PORT=18880 E2E_SCRIPTED_MODEL=1 pnpm e2e rystic-guidance` 检查开通前后的点名。这个场景只在本地替身打开配置引导，使用 Rystic 仓库及固定模型回复，App 设置、安装权限和飞书投递由替身控制。它保留一条从未投递的旧点名，并在新订阅生效后核对旧消息的评论数和四种新点名的答复。

`RYSTIC_PORT=8080 E2E_SCRIPTED_MODEL=1 pnpm e2e rystic-setter-watch` 验证未绑定私库的个人关注。通过模拟飞书和 GitHub OAuth 为设置人授权，群收到披露提示后再在 Rystic 创建 PR。重复提交同一份签名事件，核对只发一条带标题和链接的摘要。适配器按设置人凭据限制 PR 的读取；撤权、退群、工作时间延迟及仓库 ID 被替换的验收由 Workers 测试覆盖。

通过需要同时满足三项条件。Agent 从 Actions 读到失败 job 的步骤，以授权用户身份在失败 PR 发出恰好一条含正确检查名和步骤名的评论，成功 PR 的评论保持原样。脚本等待本轮对话、委派和发送结束，直接从模拟 GitHub 读回结果；缺少证据会以非零状态退出。此场景使用真实模型、无沙箱的聊天 Worker 和本地模拟 GitHub。PR 上的 `Rystic GitHub webhook` 检查另行验证签名、路由和重复投递，全程无需模型密钥。

### 群里交给沙箱、借用本人授权（#188）

下面五个场景另起一个 Worker：替身 GitHub 换成 GitHub App 模式（`appVars()` 生成一次性的 App 私钥，安装登记到测试租户），并启用沙箱容器，所以需要 Docker（`colima start` 后设 `DOCKER_HOST=unix://$HOME/.colima/default/docker.sock`）。替身用本机 `git http-backend` 从临时裸仓库提供 git 智能 HTTP，克隆是真的；每个仓库的 README 里有一个唯一标记，答复里出现这个标记，才说明沙箱确实读到了文件。替身记录每一次到 GitHub 的请求带的是什么凭据（无、本人令牌、安装令牌及其权限、App JWT），场景据此核对。

| 场景 | 走过的路径 | 通过的证据 |
| --- | --- | --- |
| `group-sandbox-two-repos` | 已授权的人在内部群里要沙箱读两个私有仓库 | 群里没有任何卡片；两个仓库的 git 拉取都带她的令牌，没有别的凭据；她的令牌在 API 上只出现在允许的路径；安装令牌没出现在 git 上；没有推送；带两个标记的答复回在她的消息下 |
| `group-sandbox-first-auth` | 同上，但还没授权 | 授权前只有一张给本人的卡片（群里仅本人可见，或像所有 GitHub 工具那样私聊发给他；私聊时群里只有一句固定提示），没有别的消息、没有任务、没有拉取；替身走完 OAuth 后，同一件事只启动一次，答复回在原消息下 |
| `group-sandbox-revoke` | 任务运行中（两个仓库已用本人令牌克隆）撤销授权 | 任务以说明原因的 `failed` 结束；撤销之后替身没再见到她的令牌，也没有对这两个私库的匿名请求；之后发出的消息都不含两个仓库的标记（允许告诉她任务已停止） |
| `group-sandbox-linked-public` | 群绑定了公开仓库 A；对 A、B 两个公开仓库做事，再只就 A 接着做 | 没有任何能读代码的安装令牌到达替身（只读元数据的令牌另列）；克隆都是匿名的；没有推送 |
| `group-sandbox-continue-add-private` | 接着一个已结束的匿名公开任务做并加一个私有仓库；再接着一个仍在运行的任务做并加另一个私有仓库；最后排成三个：第二个排在仍在运行的第一个后面，第三个排在第二个后面并加一个本人点名的私库 | 第一种：只给本人一张授权卡，授权后从头开始（公开仓库被重新拉取），私有仓库用本人令牌拉取；第二种：任务先排队，不再发卡，前一个结束后从头开始，同样用本人令牌拉取；第三种：同时有两个在排队，第三个轮到时用本人令牌拉取那个私库，没有别的凭据 |

替身只回答 Worker 用到的接口，不验证飞书和 GitHub 自己的行为；那部分仍按下文接入真实平台。

## 接入真实平台

**飞书。** 在测试应用后台将事件和回调都配置为长连接，订阅 `im.message.receive_v1` 与 `card.action.trigger`，发布后把应用加入测试群。用本地管理接口登记到测试租户，并查询长连接状态。一个应用有多个在线客户端时，事件可能分给其中任何一个；每轮使用只连接本次测试实例的应用。只有测试个人文档授权时才需要另外登记 HTTPS 回调 `/v1/feishu/oauth/callback`。[飞书接入步骤](connectors.zh-CN.md#接入方式长连接推荐)

**GitHub。** 仅在测试仓安装测试 App，按接入文档登记安装和 webhook 密钥。以个人名义发 issue 时，另配测试 App 的 `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、本地专用的 `GRANTS_KEY` 和 `PUBLIC_ORIGIN`。当前实现要求该 origin 使用 HTTPS。网页流程需要同时到达回调页和确认表单；给 App 增加 OAuth 回调不会把它现有的 webhook 改送到本机。[GitHub 安装步骤](connectors.zh-CN.md#用-github-app推荐) · [个人授权设计](design/github-as-the-person.zh-CN.md)

| 接入场景 | 允许进入本地服务的路径 |
| --- | --- |
| 个人 GitHub OAuth | `GET /v1/github/oauth/callback`、`POST /v1/github/oauth/confirm` |
| 从群里自助绑定仓库 | 在上述路径上增加 `GET /v1/github/link/<邀请>`、`POST /v1/github/link/<邀请>/login`、`POST /v1/github/link/confirm`；测试安装后的返回流程时还需 `GET /v1/github/setup` |
| 接收 GitHub 事件 | `POST /v1/github/webhook` |
| 测试飞书个人文档 OAuth | `GET /v1/feishu/oauth/callback` |

本地管理、Console 和调试入口保留在回环地址。反复测试宜用固定的测试 HTTPS 域名，通过命名隧道按路径放行，其余路径返回 404。用临时域名时让隧道指向只转发上述路由的本地代理；域名变化后同步更新平台登记和 `PUBLIC_ORIGIN`，重新开始授权。开测前从公网地址验证所需路由能到达，且 `/v1/admin/tenants` 和 `/v1/console/users/test/messages` 都被入口挡住。[Cloudflare 隧道路由配置](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/)

## 三组验收

1. **#166，一句话两个 issue。** 在测试群的话题里，用一句话请求在两个仓库各创建一条带不同标记的 issue。两条都直接建（不再有确认卡，见 RFC #170）；查询测试仓，各只有一条，以她的账号，链接都回到原话题。记录实际写入数和结果落点。[PR #166](https://github.com/gxcsoccer/always-on-agents/pull/166)
2. **#165，群聊上下文。** 逐项执行 §0.2 的 A1、A2、B、C、E、G。撤权场景先用合成材料证明授权有效时能读到唯一标记，再撤权，用本地测试探针在模型输入边界检查该标记是否出现，只输出布尔值。测试另一名成员在两类话题里追问、非本人按卡、取消和过期，记录输入边界和写入次数。在这版 Worker 中没有名为 `run-shape` 的管理路由；本地管理接口 `/v1/admin/scopes/<scope>` 返回的 `shapes` 和 `recent_shapes` 只给出每轮输入的形状（有哪些字段、有没有引用和回复链），可以作为旁证，但证明不了模型没看到正文。缺少输入边界的证据时，该项记为待验。§0.3 的旧数据另用合成旧记录验迁移，和真实环境的存量核对分别记录。[Issue #165](https://github.com/gxcsoccer/always-on-agents/issues/165)
3. **#144，接续任务首次启动。** 在本地同一项任务上控制绑定核验结果，先暂时不可用，再恢复有效；检查任务 ID 一致且只启动一次。另测绑定确已失效时停止。记录重试次数和实际启动次数。这项属于受控故障回归，可在没有测试应用时先做。[Issue #144](https://github.com/gxcsoccer/always-on-agents/issues/144)

验收记录保留提交号、场景、哪些服务是真实的、断言和结果。公开结果使用代号；聊天应用名称、标识、成员和消息正文留在本地。等待平台配置的场景标为待验。

## 跨系统契约测试

`pnpm check` 检查 Brain 实际发给脚本模型的整张工具表，覆盖不同会话和功能开关。导出 `OPENAI_API_KEY` 后，运行 `node e2e/live-tool-contract.mjs` 可使用 `wrangler.jsonc` 配置的真实模型复验。脚本对每种工具表发送一次固定的合成请求，并确认当初触发 400 的开放对象会被拒绝。命令后可追加 Vitest 文件名或用例过滤条件。

启动使用 `github-pulls_open_queue` 场景的 Rystic GitHub 模拟器后，运行 `RYSTIC_PORT=8080 node e2e/rystic-feishu-review.mjs`。飞书引用 PR 链接的「review 下」和沙盒结果由测试构造，Brain 负责发表。测试从模拟器读回 review 和行内评论，重复投递完成事件，并核对另一条 PR 的 review 列表。
