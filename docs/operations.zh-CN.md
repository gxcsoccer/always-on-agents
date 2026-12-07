# 运维

[English](operations.md) | **简体中文**

## 部署

`PUBLIC_AUTH_CARD` 默认是 `off`。在测试应用完成[普通群和话题的公开授权卡验收](design/auth-card-placement.zh-CN.md)后，可设为 `on` 启用 GitHub 个人授权的公开入口。切回 `off` 会停止新卡片和新授权尝试，已认领的请求会结算。已关闭卡片的新回复照常进入对话。请求认领前发生重启，提问人可以重发验证码或重新授权。

打开公开卡片不占用待确认名额。同一 GitHub 账号在同一张卡上再次登录，会替换此前尚未确认的页面。网页确认最长有效 5 分钟，每张卡最多有 8 个不同账号等待确认，每位提问人跨卡最多 96 个名额。飞书姓名查询失败后，再次打开卡片会立即重试。

已有 Worker 需要逐步切换开关时，按 [GitHub 声明和团队工作流上线手册](deploy/connector-workflow-rollout.zh-CN.md)操作、验收和回退。

需要一个开通了 Workers Paid 套餐（用到 Durable Objects 和 Containers）并启用了 R2 的 Cloudflare 账号，以及部署所用机器上一个兼容 Docker 的运行时：`wrangler deploy` 会构建沙箱镜像。

```bash
pnpm install
pnpm exec wrangler login
pnpm exec wrangler r2 bucket create always-on-agent-checkpoints

pnpm exec wrangler secret put OPENAI_API_KEY
pnpm exec wrangler secret put ADMIN_KEY          # 一个足够长的随机字符串

pnpm run deploy
```

Worker 的地址是 `https://always-on-agent.<你的子域>.workers.dev`。如果还想用自己的域名，在 `wrangler.jsonc` 里加一条 route（文件里有一条注释掉的示例），或者部署时加上 `--domain agent.example.com`。

之后创建租户（见下文），再把外部系统接上来：见 [Connector](connectors.zh-CN.md)。

Cloudflare 默认允许活跃的 Durable Object 在部署后继续运行旧代码最多五分钟。进行中的 run 会依据对话记录继续，沙箱任务保留自己的容器。飞书长连接单独处理换版。[Cloudflare 代码更新机制](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)

每次部署后，用管理员密钥查询 `GET /v1/admin/registry/status`，并对每条在用的飞书长连接查询 `GET /v1/admin/feishu-links/:app_id`。把各自返回的 `version` 与 Wrangler 部署时输出的版本 ID 对照。等 Registry 和各条长连接都匹配，再验证开关变更或请人测试。`version` 为 `null` 表示该对象没有版本元数据。

正向部署后，每分钟的 cron 会把当前 Worker 的版本告知各条已注册的长连接。读取 `GET /v1/admin/feishu-links/:app_id` 或注册该应用也会告知版本。旧连接收到新版提示后安排 100 毫秒后的交接，每 500 毫秒检查一次正在处理的帧、未收齐的分片和仍在后台处理的卡片操作。十秒后仍有未完成的工作，这次主动交接就会放弃，交由 Cloudflare 按默认策略换版。连接空闲时，先持久化一个 500 毫秒后唤醒的闹钟，再关闭连接并重启。实际断线时长还取决于平台调度、飞书服务发现和握手。部署后没有其他请求时，发现新版可能要等一个 cron 周期。另外检查连接状态为 `connected: true`。

只有 ID 不同且上传时间更晚的版本才能触发交接。连接会持久化已见过的最新时间，重复通知不会反复断线。上传时间属于构建版本，灰度和回滚时实际分配哪个版本由 Cloudflare 决定。回滚到较早构建、缺少版本信息或首次从不支持交接的旧代码升级，都可能需要等平台默认的五分钟。[版本元数据](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/)

普通事件可以重投。卡片点击是同步回调，飞书要求三秒内响应，超时不会自动补推。处理超过两秒时，用户会看到正在处理的提示；如果对话里一直没有结果，可以再点一次。操作会在后台继续，主动换版会等它完成。Cloudflare 仍可能自行终止实例；如果这时打断了入库，用户可能需要再次点击。同一个审批回调被重复送达时，Brain 按原始事件 ID 去重。[飞书回调机制](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/callback-overview)

**升级到“请求会等待”的版本。** 在这之前，一个人授权读取飞书文档之后，会被要求把请求再发一次；从这个版本起，请求会被保留下来并接着处理（见 [Connector](connectors.zh-CN.md)）。部署这个版本时正好授权到一半的人，手里是旧版本发的卡片。这张卡片仍然能用，令牌也会被保存，但部署之前提的那个请求从来没有被保留过，所以不会被接着处理。他授权后看到的页面对各种情况都说得通：还在等待的请求会被接着处理；如果几分钟内没有收到结果，请把请求再发一次。旧版本发出、到部署这个版本时还没送达的邀请，不会再有任何东西去发送它：它在自己的十分钟内作废，这个人需要再问一次。不需要人工处理。部署那一刻正在重试的消息会被当作“可能已经送达”：它们不会重新获得一小时的重发时间。

## 配置

普通变量写在 `wrangler.jsonc` 里；密钥用 `wrangler secret put` 设置（本地开发写在 `.dev.vars` 里，参考 `.dev.vars.example`）。

| 名称 | 类型 | 用途 |
|---|---|---|
| `OPENAI_BASE_URL` | 变量 | Brain 的模型请求发往哪里，也是沙箱代理唯一放行模型流量的地址。沙箱里的 agent 本身是用它内置的 OpenAI 配置启动的，并不知道这个地址，所以目前请保持为 OpenAI 的接口：改成别处后聊天仍然正常，但沙箱任务会失败 |
| `BRAIN_MODEL` | 变量 | Brain 使用的模型 |
| `WORKER_MODEL` | 变量 | 沙箱里的 agent 使用的模型，也是沙箱唯一能调用的模型 |
| `OPENAI_API_KEY` | 密钥，必填 | 上述服务的密钥。它不会进入容器，由出站代理加上 |
| `ADMIN_KEY` | 密钥，必填 | 保护管理接口 |
| `GITHUB_APP_ID`、`GITHUB_APP_PRIVATE_KEY` | 密钥 | agent 所使用的 GitHub App。配置后，令牌按安装和仓库签发 |
| `GITHUB_WEBHOOK_SECRET` | 密钥 | App 的 webhook secret |
| `GITHUB_FEISHU_PR_REVIEWS` | 变量 | 设为 `1`，允许飞书用户明确请求 GitHub App 向指定 PR 发表一次 `COMMENT` 审阅。默认关闭。需要 `GITHUB_BOT_HANDLE` 和仓库级 Pull requests 写权限。 |
| `GITHUB_AUTO_REVIEW` | 变量 | 设为 `on`：PR 新开或有新推送时自动评审（每次评审是一个沙箱任务，计入该 scope 的每日额度）。不设或其他值：只有人在 PR 里 @ agent 时才评审。**默认行为变了：以前总是自动评审，想恢复就设为 `on`。** 关掉后，已经在排队的 PR 通知会在下次要被处理时作废。设为 `on` 时目前已知的局限（见 #110）：GitHub 的时间只到秒，同一秒内关闭又重开、之后没有新推送的 PR，要到下一次推送才会评审；同一秒内的两次推送如果乱序到达，可能评的是较早的那次；升级到这个版本前后被重新投递的推送可能被再评一次。 |
| `GITHUB_BOT_HANDLE` | 密钥 | agent 在 GitHub 上的账号名（App 的 slug），人们用它来 @ agent |
| `GITHUB_BOT_EMAIL` | 密钥 | 沙箱里提交代码时使用的邮箱 |
| `GITHUB_TOKEN` | 密钥 | 一个用于所有仓库的令牌，只在没有配置 App 时使用。仅限本地开发 |
| `PUBLIC_ORIGIN` | 密钥或变量 | 这个部署对外的地址，比如 `https://agent.example.com`。读取飞书文档时需要：用户授权后，飞书把他送回这里 |
| `GRANTS_KEY` | 密钥 | 用来加密用户授权产生的令牌。32 个以上的随机字符。改掉它之后，已保存的授权全部无法读取，用户会被重新邀请授权 |
| `CONSOLE_TIMER_STOP` | 变量 | 可选，默认关闭。填入允许从工作台停止定时的租户 ID，以逗号或空格分隔。其他租户的定时详情返回 `can.stop: false`，停止接口返回 404。 |
| `CONNECTORS_OFF` | 变量 | 可选。要关掉的连接器名字，用逗号或空格分隔（例如 `doubao`）。关掉后：它的工具不再提供给模型，靠这些工具干活的 worker 也不再提供；每次把工具交给模型、或接下一个调用时都会按当前开关重新检查，所以开关打开时进来、关掉后才处理的消息也用不到它。已经交给它的工作、已经登记的请求照常进行到底，结果回来后仍会交给提问人；`/v1/<名字>/` 下的接口一律返回 404；它的定时维护不再运行（已经连着的长连接会断开并空转，重新打开后自己连回去）；它带进来、还在排队的事件到了要处理时直接丢弃。已经在等它的请求照常结束（超时后会告诉提问人）。不设：所有连接器都开着。要重新打开，把名字去掉再部署。 |
| `GATE_HOLD_PATTERN` | 密钥或变量 | 可选。一个正则，匹配到的沙箱内 shell 命令需要人批准。默认没有 |

`FOLLOW_UPS` 已经不再读取：就保存的答复追问的做法已经下线。以前把它设成了 secret 的部署，可以用 `wrangler secret delete FOLLOW_UPS` 删掉。

沙箱里用哪个 coding agent、哪个版本，写死在 `Dockerfile` 里。

启用飞书 PR 审阅后，一次请求可以包含多个开放、已合并或已关闭的 PR。沙箱比较 GitHub 返回的 base 和 head，每个 PR 的审阅以 `COMMENT` 发表在该 head 上。助手可以先在飞书确认已开始审阅。结束后，飞书用一条消息汇总结果，并标明哪些意见供合并或关闭后跟进。

审阅覆盖度按沙箱是否读完冻结差异中的每个文件、每段改动判断。无法运行的测试或构建写在摘要里。如果有改动未读，GitHub 审阅会在开头引用原因，并发表已经核实的意见。飞书回执会标注“部分覆盖”。

只写 `#63` 时，系统会核对当前对话里最近可见的仓库线索、请求人一天内在这里提过的仓库，以及已验证的群仓库绑定。如果仍有歧义，请求人可以回复机器人的追问，或在十分钟内紧接着发一条 `owner/repo`。发表前会同时复核原请求和这条补充消息。

## 网页工作台试点

在 Google Auth Platform 建立 Web 应用客户端，把用户访问的完整源（例如 `https://agent.example.com`）加入获授权的 JavaScript 来源。本地试用可同时登记 `http://localhost:8787`。工作台只请求 Google 身份凭据，网页弹窗模式无需客户端密钥或重定向 URI。

给 Worker 设置公开的客户端 ID（`WEB_GOOGLE_CLIENT_ID`）以及该部署的 `PUBLIC_ORIGIN`。`pnpm run deploy` 会一并构建网页。本地在 `.dev.vars` 设置同名变量，将来源设为 `http://localhost:8787`，运行 `pnpm dev --port 8787`。

使用管理凭证，为已有且尚无所有者的租户签发首位所有者邀请。把返回的链接私下交给指定的 Gmail 收件人。邀请七天有效，重新签发会使该租户之前未使用的邀请失效。收件人登录 Google、接受邀请后，可在网页私聊，引用回复，并通过 `/a/<租户 ID>` 重新打开对话。

```bash
curl --fail-with-body -X POST "$PUBLIC_ORIGIN/v1/admin/tenants/$TENANT_ID/web-owner-invitation" \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  --data "$(jq -n --arg email "$OWNER_GMAIL" '{email: $email}')"
```

### 添加体验成员

所有者或管理员从侧栏底部进入「设置」→「成员」（`/a/<租户 ID>/settings/members`），点「邀请…」，在名单上方填写对方用于 Google 登录的 Gmail，默认角色为一般成员。点「保存邀请」，再复制工作台链接发给对方，也可以直接分享首页。对方用受邀账号登录时，Worker 会核对 Google 验证过的邮箱，自动加入该 agent，并把成员身份绑定到 Google 账号 ID。待加入邀请七天有效，可以撤回，同一个邮箱可分别获邀加入多个 agent。邮箱按大小写不敏感的完整地址匹配，点号和加号别名分别处理。系统不自动发送邮件。

成员管理页可以调整角色、撤回待加入邀请和移除已加入成员。管理员可管理一般成员、邀请管理员；只有所有者能降级或移除管理员。此页保留所有者。移除后，已打开的会话下次读取或发送即失去该 agent 的权限。每位成员的网页私聊分别保存。首次认领所有者仍需专属邀请链接。未获邀的 Google 账号登录时得到拒绝。当前只申请基础 Google 登录资料，邀请资格由工作台管理。[Google 受众规则](https://support.google.com/cloud/answer/15549945)

运维可用管理凭证访问 `GET /v1/admin/tenants/:id/web-members` 查看已加入和待加入名单，或向同一路径 POST JSON。例如 `{"action":"invite","email":"tester@gmail.com","role":"member"}`。撤回、移除和调整角色分别使用 `cancel`、`remove`、`role`，并传入列表中该行的 `id`；调整角色还需 `role`（`member` 或 `admin`）。状态已变化时先重读名单。

### 查看网页交办的工作

在对话中把任务交给云端沙盒，再点消息下方的「查看」。关窗后，可从侧栏或「全部工作」回到同一件工作。展开连续进展可以查看单个步骤；窄屏可在页首切换「过程」「工作台」和「链路」。工作进行时，可在过程底部补充要求。沙盒需要确认时，先核对所显示的操作，按 A 或 B 选中，再按 Enter 确认，也可以用鼠标操作。「决定已提交」表示网页已接收选择，随后出现的「确认回执」给出处理结果。每位成员只能打开自己在网页交办的工作。

### 浏览器会话访问 agent 接口

控制台向同源的 `/v1/web/agents/{agent}` 发请求，浏览器自动携带已有的 HttpOnly Cookie `__Host-aoa-session`。服务端核验会话及当前成员关系后，使用 `{issuer: "web", realm: agent, subject: web_accounts.person}` 作为访问身份。这里的 `web/<uuid>` 与网页私聊使用的身份相同。租户的 `connector_admins` 名单可以包含这个完整身份，赋予其连接器管理员视图。网页成员目录里的管理员角色仅管理该目录。

| 相对于 agent 的资源 | 方法 |
| --- | --- |
| `connectors/github/readiness` | GET，可带 `?repository=owner/repo` |
| `connectors/github/authorizations`、`connectors/github/authorizations/{id}` | GET 列表或详情，DELETE 撤销当前身份持有的授权 |
| `workflows`、`workflows/{id}`、`workflows/{id}/stop` | GET 列表或详情，POST 停止 |
| `runs/{id}?scope=…`、`runs/{id}/stop?scope=…` | GET 已记录的运行，POST 停止时提供正整数 `expected_revision` |

目前网页和飞书是两个独立身份。未关联飞书身份的普通网页成员看到的 GitHub 授权列表为空，访问需要飞书成员资格的资源会收到 404。列入名单的网页管理员可以查看租户授权的持有人和 GitHub 登录名。撤销授权仍要求当前身份是持有人。

GitHub 授权详情的 `recentUses` 含使用时间 `at` 和运行引用 `run: {scope, turn_id}`。个人凭据实际用于业务读取或经批准的写入、且 GitHub 确认请求后，每轮运行记录一次。当前授权最多保留最近 20 轮，最长 30 天。打开详情时逐项核对运行的当前可见范围。过去未记录、已经清除或无权查看的运行不会出现。

定时器详情 `workflows/{detailRef}` 的 `recentRuns` 按触发时间从新到旧排列，范围是该定时器在原会话中最近 20 次有记录的触发。多次触发合并到同一轮时只显示一次。每项含 `at`、`outcome` 和 `run`。有权打开运行面板时，`run` 含 `scope`、`turn_id`。普通提醒可以只有结果，`run` 为 `null`。和其他受众共享的运行会省略，没有留存记录时返回空数组。列表仍只展示 `lastRun`。

在工作流列表点开定时任务后，详情面板显示仓库的读取状态和最近几次运行。可用的仓库操作取决于服务端为当前成员返回的下一步。有运行引用的记录可以展开查看。原会话可见时，页脚提供返回链接，设定人可以在原会话中请求停止定时。

GitHub 授权详情通过 `affects.workflows[]` 返回可见工作流的 `id` 和 `name`。可见的 `affects.timers[]` 还含 `detailRef`，用于打开 `workflows/{detailRef}`。无权查看的依赖统一用 `hasHiddenDependents: true` 表示。旧数据仍在建立索引时，`affects.incomplete: true` 表示之后再读可能看到更多条目。

定时任务详情包含 `can.stop`。已登录且身份关联到设置者的成员，或当前可查看该任务的智能体管理员，可以向 `/v1/web/agents/{agent}/timers/{detailRef}/stop` 提交空 JSON 对象，并在 `If-Match` 中传入带引号的详情版本，在 `Idempotency-Key` 中传入请求键。未停止的任务发生变化时返回 412。首次停止后不再触发，原会话会收到一次通知，用同一键重复提交返回首次回执。

定时任务列表先校验查看者能否访问原会话，再查询仓库可见性。暂停的仓库若改用其他读取方式或账号，设置者须在原会话中重新确认。旧定时缺少该仓库的授权记录时，也须由设置者在原会话中确认。

POST 和 DELETE 都要发送 `X-AOA-Web: 1` 和 `Content-Type: application/json`，浏览器提供与 `PUBLIC_ORIGIN` 一致的 `Origin`。继续按接口要求发送并发控制头，例如撤销授权和停止工作流所需的 `If-Match` 和 `Idempotency-Key`。会话缺失或过期返回 401，CSRF 校验失败返回 403，无权访问的 agent 或资源返回 404，当前来源未配置网页登录返回 503。可信后端继续在 `/v1/agents/{agent}` 使用 Bearer 和 `X-Aoa-Viewer`。使用网页会话时，服务端忽略客户端声明的访问身份和角色。

## 管理接口

每个请求都带 `authorization: Bearer $ADMIN_KEY`。管理密钥只有一个，下面的事它都能做，请按这个分量保管。

### 租户和登记

在系统能够用登记的仓库数字 ID 核验传入事件之前，禁止为使用单仓库 webhook 密钥的仓库启用订阅（#450）。

| 请求 | 请求体 | 作用 |
|---|---|---|
| `POST /v1/admin/tenants` | `{"id","name"}` | 创建租户并返回一个 API key，只显示一次。对同一个租户再次调用会再签发一个 key，之前的 key 仍然有效。服务端只保存 key 的哈希 |
| `GET /v1/admin/tenants/:id/github-installations` | | 这个租户名下有哪些 GitHub App 安装（`{"installations":[...]}`）：只读，登记前先查（登记会把属于别的租户的安装直接迁过来）。 |
| `POST /v1/admin/tenants/:id/github-installations` | `{"installation_id"}` | 声明某次 GitHub App 安装属于这个租户（已属于别的租户的会被改过来）。个人账号上的安装不必由运维登记：账号本人在群里的仓库绑定确认页上确认时，会被告知并在同一步接入该群所属的租户，只限还没有归属的安装。组织的安装仍在这里登记。要让人在 GitHub 上装好应用或补选仓库之后自动回到确认页：在 GitHub App 的设置里把 Setup URL 填成 `<部署的公开地址>/v1/github/setup` 并勾选 Redirect on update（应用开启了"安装时请求用户授权"时这一项填不了：GitHub 只保证首次安装后回到已有的回调地址，那里同样会接着走；给已有安装补选仓库之后是否回来，GitHub 没有承诺）。没有配置也能用，只是要人自己重新打开链接。 |
| `POST /v1/admin/tenants/:id/github-repos` | `{"repo":"owner/name"}` | 为单仓库 webhook 登记一个仓库。返回 `webhook_secret`，只显示一次。对同一个仓库再次调用会立刻更换 secret，用旧 secret 配置的 webhook 在更新之前将不再被接受 |
| `POST /v1/admin/tenants/:id/identities` | `{"provider","external_id","user_id"}` | 声明某个外部账号（GitHub 用数字 id）是这个租户的用户 |
| `POST /v1/admin/tenants/:id/feishu-apps` | `{"app_id","app_secret","bot_open_id","transport", ...}` | 登记或更新一个飞书应用。`transport` 取 `long_connection` 或 `webhook`（后者还需要 `encrypt_key`） |
| `POST /v1/admin/tenants/:id/chat-repos` | `{"chat","repo"}` | 允许某个群里派出的任务使用某个仓库：每调用一次多绑一个，一个群最多十个（以前一个群只能绑一个，再调用是替换）。`{"chat","repo","unlink":true}` 解除这一个；`"repo": null` 全部解除。返回这个群现在绑定的仓库。群里之后进了组织外的人，就不再借出凭据：每次都会问租户接入的聊天应用，没有一个应用确认这个群是内部群（包括查询失败）就先不借，直到确认为止。确认结果在 30 秒内视为仍然有效，所以群里进了外部成员后，最迟 30 秒停止借出。租户没有接入任何聊天应用时无处可问，绑定以运维所建为准。回滚到"一个群只能绑一个仓库"之前的版本时：之后新建的绑定旧版本不认识（需在旧版本上重建），之后解除的绑定保持解除。再次升级时，旧版本运行期间的改动会被带过来：那时新建的绑定在这里生效，那时解除或替换掉的绑定在这里失效。例外：那时新建的绑定如果所在的群在这里已满十个，会被丢弃，腾出名额后需手工重建。普通用户不需要这个接口：在组织内部的群里让 agent 处理一个这个群还没绑定的私有仓库时，agent 会在群里发一个链接，由这个仓库在 GitHub 上的管理员登录后确认（登录只用来核对身份，不保留）；确认后群里会收到公告，原来的请求自动继续。在群里要求解除绑定走同样的流程。通过本接口手工建的绑定不能在群里自助解除（它没有记录仓库编号），由运维解除 |

### 查看内部状态

| 请求 | 返回 |
|---|---|
| `GET /v1/admin/scopes/:scope` | 一个作用域的状态：收件箱计数、最近的事件、run、记忆文件、定时器、任务、发件箱、今日 token、健康数字、最近的审计记录，以及 `waits`（见下文）。发件箱条目里，run 读过外部文本之后写的消息、以及等待过的请求的答复，都不显示正文。run、任务、定时器和发件箱条目各带一个 `place`：它在哪一类位置说话或发往哪一类位置，只有连接器名和它给出的一个类别词（`feishu:chat` 群本身、`feishu:reply` 回复某条消息、`feishu:thread` 话题内、`feishu:private_chat` 私聊、`feishu:private_interaction` 仅某人可见；连接器说不出时是 `unknown`），不含是哪个群、哪条消息、哪个人；`nowhere` 表示没有位置、不会发到别处，定时器的 `to be set anew` 表示它设于记录位置之前且位置无法还原，需要取消后重设。作用域名需要做 URL 编码 |
| `GET /v1/admin/scopes/:scope/memory?path=...` | 一个记忆文件的内容 |
| `GET /v1/admin/tasks/:id` | 一个沙箱任务的状态，密钥已隐藏 |
| `GET /v1/admin/tasks/:id/files/{events,hooks,stderr}` | 该任务某个日志的末尾部分 |
| `POST /v1/admin/tasks/:id/probe` | 在任务的容器里做一组检查（它能访问什么、持有什么） |
| `POST /v1/admin/tasks/:id/kill-container` | 销毁容器，用来演练恢复 |
| `GET /v1/admin/registry/status` | Registry 对象当前运行的版本 ID；缺少版本元数据时为 `null`。 |
| `GET /v1/admin/feishu-links/:app_id` | 一条飞书长连接的状态 |
| `POST /v1/admin/feishu-apps/:app_id/oauth` | 该应用的授权如何取得：`{"token_endpoint":"v2"}` 或 `"v3"`（默认）决定用飞书的哪个接口换令牌；`{"offline_access":true}` 表示请用户允许续期，让授权长期有效。可以只给其中一项。见 [Connector](connectors.zh-CN.md) |
| `POST /v1/admin/feishu-apps/:app_id/ambient` | `{"announce":true}`（可单独给，也可和 `allowed` 一起、一次保存）让打开群聊记录时在群里发一张说明卡片（没有关闭按钮，关闭只在后台）；默认不发，群里什么都看不到。只影响之后打开的群；正在打开的群按它打开时的设置走完。单独给时不能带别的参数（`default_on`、`backfill`、`cursor` 要和 `allowed` 一起给，否则返回 400）。`{"allowed":true}` 允许这个应用的群打开群聊记录；加 `"default_on":true` 设为默认打开（机器人进内部群就打开，并把它已在、没人决定过的内部群一并打开，按页处理机器人所在的群，一次一页（最多 50 个），返回打开了几个、跳过了几个和 `next_cursor`，带上 `"cursor"` 再调一次接着做下一页，直到 `next_cursor` 为 `null`（列不出群时返回 503，带同一个游标再调即可）；再加 `"backfill":false` 就只对以后新进的群生效，不碰已在的群）；`false` 立即关掉它所有群的记录（各群“有没有人决定过”保持不变：没人决定过的，重新允许并默认打开后会再打开；手动打开过的要再手动打开）。见 [Connector](connectors.zh-CN.md) |
| `POST /v1/admin/feishu-apps/:app_id/ambient`（主动回复） | `{"speak_default":false}` 让这个应用没单独设置过的群不主动回复（默认 `true`，打开时从那一刻算起）；`{"goal":"……"}` 设应用的主动回复范围（最多 500 字），`null` 恢复内置范围。这两项可以一起给，但不能和 `allowed`、`announce` 等放在同一次请求里。主动回复要到 #165 第 2 步的后续版本才会真正开口。 |
| `GET`、`POST /v1/admin/feishu-apps/:app_id/chats/:chat_id/ambient` | 一个群的群聊记录：`GET` 返回是否开着、是否已完成打开（`ready`：这一代要发卡片的已发出，且 Brain 已确认；`announce` 表示这一代发不发卡片，按打开时应用的设置定下）、各步骤的代际号（`announced_gen`、`ready_gen`、`cleared_gen`）、代际号、谁在什么时候开的（默认打开的记为 `(default)`）、保留多久；`POST {"on":true,"retention_hours":24}` 打开（已经开着时不算变化，不再发卡片，只更新给出的保留时长；先核实内部群、机器人在群里、能列出全部成员，应用设了 `announce` 时还要在群里发出说明卡片；任何一步不成就返回 409 和原因，不打开），`{"on":false}` 关闭并清除已存内容。`{"speak":false}` 只关掉这个群的主动回复，`true` 打开（从那一刻算起），`null` 回到跟随应用默认，群聊记录本身不变。`GET` 还返回实际生效的 `speak`、`speak_since`、`goal`（`goal` 为 `null` 表示用内置范围）。 |
| `GET`、`DELETE /v1/admin/feishu-grants/:app_id/:tenant_key/:open_id` | 某个人读取文档的授权是否还在；`DELETE` 收回它。不会返回令牌 |

### 其他接口

| 请求 | 用途 |
|---|---|
| `GET /healthz` | 存活检查 |
| `POST /v1/github/webhook` | 接收 GitHub 的投递 |
| `POST /v1/feishu/events/:app_id` | 接收飞书的投递（webhook 方式） |
| `GET /v1/feishu/oauth/callback` | 用户授权读取文档后，飞书把他的浏览器送回这里 |
| `/v1/console/...` | 控制台 connector，用租户的 API key 鉴权。见 [Connector](connectors.zh-CN.md) |

## 观测

Worker 输出结构化日志（每行一个 JSON 对象），`wrangler.jsonc` 里已开启 observability。没有内置告警。

`GET /v1/admin/scopes/:scope` 返回的 `health` 值得关注：

| 字段 | 含义 |
|---|---|
| `oldest_pending_age_ms` | 最早一条未处理事件已经等了多久。应当接近 0 |
| `dead_events` | 被放弃的事件数 |
| `undeliverable_messages` | 重试用尽仍投递不出去的消息数 |
| `unverified_messages` | 可能已送达但无法核实的消息数；这些消息不会再发 |
| `lost_tasks` | 容器丢失且无法恢复的沙箱任务数 |
| `abandoned_runs` | 进入五次仍未完成的 run 数 |

`undeliverable_messages` 只统计以 `dead` 结束的消息；以 `unverified` 结束的计入 `unverified_messages`。

### 这个作用域在等什么

`waits` 用同一种形式列出最近 20 个等待条件的请求（比如等某个人授权）和最近 20 个审批提问。每一条有 `kind`（`request` 或 `approval`）、`id`、`state`、`shown`（邀请或提问是否已送达）和 `since`（从什么时候开始）。它是只读的；审批仍然保存在原来的地方。

| `state` | 对请求来说 | 对审批来说 |
|---|---|---|
| `waiting` | 条件还没成立 | 还没有答复 |
| `continuing` | 已被接手，有一次 run 正在把调用再做一遍 | |
| `answer to be sent` | run 已结束，答复在发件箱里 | |
| `reconciling` | | 答复已发给 worker，尚未确认 |
| `done` | 已答复 | 已批准 |
| `refused` | | 已拒绝 |
| `failed` | 答复没能投递出去 | |
| `withdrawn` | 被这个人取消、超时，或者它等的东西被收回了 | 已撤回 |
| `cannot be verified` | 答复可能已经送达，但无法核实 | 无法查明答复是否生效 |

请求为什么结束，记在审计记录 `request.ended` 里。

### 消息的状态

`outbox` 里的每一条处于下面某个状态。

| 状态 | 含义 |
|---|---|
| `pending` | 待发送，或正在重试 |
| `draft` | 正在被接着处理的请求的答复，它所属的 run 还没结束。草稿不会被任何东西发送 |
| `sent` | 已交出，并且外部系统确认了 |
| `void` | 从未交出：它所属的请求被取消了或已经不成立；写它的那次 run 读到的内容已经不能再往外传（授权结束了）；或者它要展示的邀请已经不能用了。正文已清除 |
| `dead` | 已放弃，并且可以确定什么都没发出去：每次尝试都被外部系统拒绝。connector 没有声明去重时间窗时，任何失败的消息也以它结束 |
| `unverified` | 不（再）发送，但某次尝试可能已经送达，而且无法核实。重试次数用完而其中有一次尝试没有得到明确答复时，或者第一次尝试距今已超过外部系统丢弃重复消息的时间窗（飞书是一小时）时，消息会变成这个状态。正文已清除。它不会被再次发送 |
| `withdrawn`、`reconciling` | 只用于审批提问。见[审批](approvals.zh-CN.md) |

有两列把一条待发送的消息和它所属的 run 读过的东西联系起来，管理接口都不会返回它们。`guard` 记的是这条消息以什么为前提才能发出：connector，以及读取时所依据的条件和 generation。它不含任何文档正文。`source` 已经不再写入；它只用于就保存的答复追问，而这种做法已经下线。迁移 22 在升级时清空了所有行的 `source`，包括还在队列里的。消息一旦不再是 `pending` 或 `draft`，不管怎样收场，`guard` 都会被清空。

读过东西的 run 只在运行期间记下读了什么、依据什么读的：读取它的那个调用（里面有文档链接）、文档编号，以及 connector、条件和 generation。这是为了让每次调用模型之前、每次发送之前的核对能够进行。run 结束时这份记录会删除。不记消息编号，不记哈希，不记正文片段。

任务审批和取消请求的消歧追问属于私有消息。部署后，每个 Brain 首次启动时执行迁移 71，将本对象内 `ask:` 和 `which:` 开头的发件记录标为私有，脱敏错误并清除已结束投递的正文。等待发送或核对投递的消息保留正文至处理结束。该迁移随部署生效。回滚程序无法恢复已清除的正文。回滚时应保留或重新部署从有效问题重建提示的读取逻辑，用户才能继续通过拉取式渠道回答。

### 系统发出的固定消息

这里列的是和“会等待的请求”以及读取有关的那几条。它们由代码写出，不是模型写的，会带着正文出现在 `outbox` 里。这个人在该对话里最近一条消息含有中文字符时用中文发送，否则用英文（下表列的是英文措辞）。

| 什么时候发 | 正文开头 |
|---|---|
| 一次读过东西的 run 在调用模型之前被停下，因为读取所依据的条件已经不成立。它已经写好而没发出的内容记为 `void` | “I stopped before finishing: the authorisation for what I was reading has ended. Please ask again.” |
| 读取之后写的一条消息没有发出，因为读取所依据的条件已经不成立，或者时间已过；它记为 `void`。试了八次都问不到这个条件的所有者时也不发出，提示换成“没能确认授权是否仍然有效”那一句；这八次单独计数，不占用正常投递的重试次数。这个人自己取消了请求时、对邀请、以及消息以 `unverified` 结束时，不发这条提示 | “I did not send what I had written for you…” |
| 接着处理请求的那次 run 结束时没有写出答复 | “I could not finish what you asked for earlier. Please ask again.” |
| 一次取消可能指的请求不止一个。开头那句话是模型用这个人的语言写的，没有时用一句固定的话（语言按同样的办法选）；编号列表是这个人自己的原话 | “More than one of your requests could be meant. Which one?” |

前两条共用一个键 `withheld:<run 编号>`，所以对同一次 run，这个人最多只会收到其中一条——先发生的那一条，不管这次 run 有多少条消息被扣下。

### 日志行和审计记录

| 日志行 | 含义 |
|---|---|
| `received_shown` | 已经显示出“消息已收到”的标记（在飞书上是一个表情）；`ms` 是从消息存下来算起的时间。只有外部系统确认标记已经加上时才会写这一行。飞书消息看不到这一行时，检查应用的表情权限；消息已经被处理、或者已经过了 15 秒而跳过标记时，按设计也不会有这一行 |
| `request_answered` | 一个被接着处理的请求的答复已送达；`claim_to_receipt_ms` 是从请求被接手到渠道确认答复的时间 |
| `message_unverified` | 一条消息在再次尝试之前被记为 `unverified`（它所属的请求已经不成立，或者去重时间窗已过）；`outbox_id` 指明是哪一条 |
| `message_undeliverable` | 一条消息在重试用尽后被放弃，记为 `dead` 或 `unverified` |

| 审计动作 | 含义 |
|---|---|
| `request.waiting` | 一个请求被保留下来；`on` 说明它在等什么 |
| `request.resumed` | 一个请求被接手；`run` 是接着处理它的那次 run |
| `request.ended` | 一个请求结束；`as` 是 `done`、`failed`、`cancelled`、`expired`、`void` 或 `unverified`，`why` 说明是什么让它结束的 |

## 各项上限

标了“可改”的几项按租户可改，下表是没改过时的默认值；其余是代码里的常量。

```bash
# 查看某个租户现在的限额和默认值
curl -H "authorization: Bearer $ADMIN_KEY" https://<你的域名>/v1/admin/tenants/<租户>/limits
# 改其中几项：没写到的保持不变，写 null 的回到默认值
curl -X PUT -H "authorization: Bearer $ADMIN_KEY" -H "content-type: application/json" \
  -d '{"scope_daily_tokens": 5000000, "scope_active_tasks": null}' \
  https://<你的域名>/v1/admin/tenants/<租户>/limits
```

可改的项：`scope_daily_tokens`（每个作用域每天的 token）、`scope_control_daily_tokens`（每个作用域每天用于控制请求的 token）、`tenant_daily_tokens`（租户每天的 token）、`scope_active_tasks`（每个作用域同时进行的任务）、`tenant_sandboxes`（租户同时运行的沙箱）、`run_steps`（agent 一次运行最多调用模型几次，1–100）、`task_minutes`（一个沙箱任务最长运行多少分钟，5–480）、`task_model_calls`（一个沙箱任务最多调用模型几次，1–5000）。前五项是不小于 0 的整数；后三项有各自的范围，不能为 0（想不让任务运行，把同时进行的任务数设为 0）。`task_minutes` 和 `task_model_calls` 在任务交办时定下，已经在跑的任务按它开始时的值；`tenant_daily_tokens` 要么是 0，要么不小于 20000（每次调用模型前会先预留这么多，比它小就一次也调不了）。返回里的 `overrides` 是这个租户显式设过的项，`least` 和 `most` 是每项允许的最小值和最大值。租户不存在返回 404，写法不对返回 400。

普通作用域或租户的每日 token 上限设为零时，对应层级停止接纳普通模型调用。已运行的沙箱任务会收尾并上报用量。并发上限设为零时停止接纳新任务。

`scope_control_daily_tokens` 是普通额度耗尽后给直接发给助手的控制请求使用的独立额度。每个作用域每个 UTC 日默认十万 token，设为零会关闭控制轮的模型调用。控制轮最多调用一次模型，可以停止有权操作的定时器、任务或仓库订阅。其他请求继续排队。作用域检查接口通过 `control_tokens_today` 返回当天的控制用量。

管理员提高每日额度时会唤醒正在等待的作用域，进入新 UTC 日时也会重新检查额度。

| 项目 | 上限 |
|---|---|
| 每个作用域每天的 token | 2,000,000（可改） |
| 每个作用域每天的控制 token | 100,000（可改） |
| 每个租户每天的 token | 20,000,000（可改） |
| 每次 run 的模型步数 | 16（可改） |
| 一次 run 认领的事件数 | 40 |
| 同时运行的沙箱任务 | 每个作用域 3 个，每个租户 5 个（都可改） |
| 沙箱任务：启动 / 空闲 / 总时长 | 5 分钟 / 15 分钟 / 2 小时（总时长可改） |
| 沙箱任务：模型调用次数 | 400（可改） |
| 沙箱任务：容器丢失后的恢复次数 | 2 |
| 一次推送等待批准 | 50 分钟 |
| 一个被接着处理的请求，从被接手到答复交给渠道 | 1 小时。过了这个时间，不再读取任何东西，没发出去的答复也不再发送 |
| 因为问不到条件的所有者而无法核对的消息 | 推后 8 次，每次大约一分钟，之后放弃：记为 `void`；如果某次尝试可能已经送达，则记为 `unverified`。这个人会收到提示 |
| 飞书上的一张授权邀请 | 10 分钟。请求等待的时间不会超过展示给它的那张邀请 |
| 每次 run 加载的 `index.md` | 前 4,000 个字符 |
| 每次 run 加载的 `instructions.md` | 前 8,000 个字符 |

超过上限的记忆文件仍然完整保存；run 会被告知后面的部分没有加载，并被要求把它缩短。
| 沙箱发出的模型请求 | 4 MB |
| 沙箱发出的推送 | 64 MB |

## 数据保留

| 数据 | 保留时间 |
|---|---|
| 已结束任务的容器、检查点和记录 | 24 小时 |
| 已处理事件的正文 | 30 天（去掉正文的记录本身保留 365 天，这样迟到的重复投递仍能被认出来） |
| 已投递的消息、已结束的定时器和任务 | 30 天 |
| 已结束的请求（一次等待的记录） | 30 天 |
| 对话记录 | 对话在使用期间完整保留。一个对话沉寂满 30 天后，会被裁剪到大约最近 200 条（裁剪点落在一条用户发言上，所以实际留下的可能略少）。仍在使用的对话，其文本没有保留时长的上限 |
| agent 在私聊里说过的话（`said`） | 随所在对话的对话记录一起删除：某次 run 的对话条目被裁掉时，这次 run 的 `said` 也一起删掉。和发件箱那一行无关，发件箱的行按自己的规则在 30 天后删除 |
| 审计记录 | 365 天 |

## 关于成本

- Brain 只在处理事件时处于唤醒状态。还存有事件记录的作用域每天会短暂唤醒一次以清理旧记录，直到清完为止；除此之外，空闲的作用域只占存储。
- 沙箱任务在运行期间一直占用一个容器。
- 使用长连接的飞书应用，会让一个 Durable Object 一直保持唤醒。
- 模型用量受上面的每日额度限制。所有租户共用同一个模型密钥。

## 试用网页与飞书身份关联

将参与试用的智能体 ID 填入 `PERSON_IDENTITY_LINKING`，以逗号或空格分隔，必须完全匹配。未设置或留空时全部关闭。移除某个 ID 后，该智能体暂停配对、关联身份查询与通知投递。重新加入后，待办操作仍须满足有效期和关联版本要求。网页登录、已有聊天会话和各入口原有权限照常工作。若要永久结束试用，请在关闭前解除现有关联。

智能体需要已配置的网页工作台和飞书应用。飞书应用须能读取试用成员当前的姓名并确认其仍为有效成员。如果飞书无法提供这些信息，网页无法完成关联，查询也不会授予跨入口访问权。启用前请核对试用成员是否在通讯录可见范围内。[飞书获取单个用户信息](https://open.feishu.cn/document/server-docs/contact-v3/user/get)

1. 用自己的账号登录该智能体的工作台，申请五分钟有效的口令，保留其中两个连字符，在飞书里一对一发给同一个智能体。重新发码或将口令贴进群聊、引用回复或话题后，旧码立即失效。若私聊发送了去掉连字符的有效口令，该口令也会作废，请回网页重新申请。
2. 在飞书私聊里核对遮盖后的网页账号，阅读共享范围，回复“确认”或“拒绝”。若同时有其他待办，或智能体在关联提示之后又发了消息，普通回复会继续当前对话。要回应关联提示，请回复“确认关联”或“拒绝关联”。今后若单独同意开启历史共享，另一入口可能读到你以前和今后与助手的私聊。请只关联你独占的账号。
3. 回到最初发码的浏览器会话，核对飞书姓名，确认或取消。完成后两边都会收到私密通知。可在网页「设置 › 账号」中解除关联，也可使用飞书私聊通知里的解除命令。旧命令无法解除后续新建的关联。
4. 已登记的智能体管理员可以列出本智能体的关联，并使用列表返回的标识和版本解除指定关联。每次变更写入审计并通知双方。网页 API 路径、响应、轮询间隔和错误见[浏览器接口定义](../src/person-links/web-contract.ts)。

每位网页成员十分钟最多发码三次。发送者连续猜错五次后锁定十分钟，智能体也有总量限制。网页遇到 429 时使用返回的毫秒时间戳决定何时重试。本次试用提供配对和实时身份查询。各项资源读取和历史共享另行校验权限。

### 身份关联 OAuth 加密密钥

1. 在部署用的密钥管理器生成新的 32 字节随机 AES 密钥，用标准 base64 编码并分配唯一版本号。将完整 JSON 对象 `{"active":"v1","keys":{"v1":"<base64 密钥>"}}` 存为 Worker secret `PERSON_LINK_TOKEN_KEYS`。针对目标部署，通过标准输入将 JSON 交给 `pnpm exec wrangler secret put PERSON_LINK_TOKEN_KEYS`。在密钥管理器保留可恢复的副本，命令行参数、日志、Wrangler vars 和 Registry 数据库均不得包含密钥原文。
2. 轮换时先同时发布新旧两把密钥，写入仍使用旧版。等所有 Worker 实例都能读取两个版本，再将同一份配置的 active 切为新版。此后新写入和成功续期都使用新版。回滚期间保留对两个版本的读取能力。
3. 检查待确认和生效中的身份凭据，只有引用旧版的凭据都已续期、重新加密或清除后，才移除旧密钥。尚未核实时保留旧版。若密钥遗失导致凭据不可读，暂停关联带来的访问，请成员重新关联。

已批准的 GitHub 写入遇到限流时会释放目标锁。执行器等到 GitHub 指定的重试时间后，重新核验原来的批准和目标，再领取新票据。原确认人在上一张票据仍被占用时按下拒绝，或发来任何新的文字答复，只要随后确认写入未执行，就会取消自动重试。即使尚未判断这段话的含义，也需要重新确认。明确在发出前过期的票据可以释放。发送结果不明或旧票据缺少发送记录时，仍须回读 GitHub 核实。

每次写入重试至少间隔 30 秒。若连续五次尝试均遭限流，或 GitHub 的等待期限超出批准有效期，智能体会停止并通知请求人。权限不足的 403 即使带配额头也会结束操作，只有明确说明限流的 403 才会重试。GraphQL 在 HTTP 200 中返回限流错误时仍走回读，发送前的核验读取遇到限流时仍可能拒绝本次操作。
