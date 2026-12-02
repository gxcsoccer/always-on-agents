# 指派 reviewer，以及提醒以设置人身份做限定的写操作

状态：v1 草稿，2026-12-03。评审通过后再实现。代码引用以 main 0209415 为准。

## 0. 一句话

新增一个工具 `github_request_reviewers`：以提问人本人的授权，给一个 PR 请求 review。写之前当场核对此人能写这个仓库，写完读回核对，可以撤销，不弹确认卡。

同时放开提醒（#229 的委托）做**一类限定的写操作**，第一版只有“请求 review”这一种。条件：
- 设置人在设提醒的那句话里明确要求了这个动作；
- 仓库是这句话里写出来的；
- 每次触发都当场核对；
- 做了什么、怎么撤销，由系统在原处说清楚。

## 1. 起因（只列元数据）

2026-12-03，某个内部群里，有人设了一个一次性提醒，内容是：

> 1 分钟后，看看 owner/repo 还有哪些 PR 没有关闭，如果没有 reviewer 的，请安排合适的 reviewer，并且在这里总结下每个 PR 的简介。

机器人的处理：
- 读取部分设好了。系统通知说“提醒已设：到点用设置人的 GitHub 授权读 owner/repo”，这说明 #239 在线上生效了。
- 它说了“我不能直接在 GitHub 上指派 reviewer”（#230 的“先做能做的部分”）。

做不到的原因有两层：
1. **没有工具。** 以本人名义在 GitHub 上能做的写操作只有这几种：建 issue、评论（#186）、草稿 PR 的开、改、转 ready（#235）、撤销（#187）。
2. **委托只能读和说。** #229 的委托 `actions` 固定为 `["read", "say"]`，第一版有意不做 GitHub 写操作。

用户的决定（2026-12-03）：要做这个工具；提醒可以做限定的写操作（方案 A）。

## 2. 业界做法与 GitHub 的约束

**GitHub 接口**（REST，`2022-11-28`）
- 请求：`POST /repos/{o}/{r}/pulls/{n}/requested_reviewers`，正文 `{reviewers: [login], team_reviewers: [slug]}`。成功回 201，带整个 PR，其中有当前的 `requested_reviewers` 和 `requested_teams`。
- 撤回：`DELETE` 同一路径、同样的正文，成功回 200。
- 查询：`GET .../requested_reviewers` 返回当前 `{users, teams}`。
- 限制：
  - 只能请求仓库的协作者（有读权限的人）。否则 422：“Reviews may only be requested from collaborators”。
  - 不能请求 PR 作者本人（422）。
  - 某人一旦提交了 review，就从“已请求”里移走，挪到 reviews 下。
  - 请求一个已经在请求里的人，不报错，也没有变化。
  - 草稿 PR 可以手动请求。CODEOWNERS 的自动请求要等 PR 转为 ready 才触发。
  - 已关闭、已合并的 PR，请求会失败。
- 权限：请求 review 需要对仓库有 triage 及以上的权限（`permissions.triage/push/maintain/admin` 任一为真）。用户令牌还受 App 权限限制：要有 Pull requests: write。#235 已经要了这个权限。
- 事件：每请求一个人，GitHub 发一个 `pull_request` 事件，`action = review_requested`。#232 的仓库关注会把它当作“PR review 请求”这类更新推到群里（见 §7）。
- 能不能被请求：`GET /repos/{o}/{r}/assignees/{login}` 回 204 或 404，表示此人能否被分配到这个仓库。有读权限就能查。“能被分配”和“能被请求 review”在 GitHub 上是同一组人：有读权限的协作者。这一点作为近似，写入时以 GitHub 的回答为准（§3.3）。

**别人怎么选 reviewer**
- GitHub 自己的做法：
  - CODEOWNERS：按改动的文件找负责人，同一个文件以最后一条匹配为准；
  - 团队的“自动分配”：轮流分配，或者按负载均衡；
  - Copilot 的 PR review：它自己做 review，不负责挑人。
- 常见的机器人（Pull Assigner、reviewer-lottery 一类）：按 CODEOWNERS 和最近改过这些文件的人挑，排除作者本人，限制人数，避开已经在请求里的人。

**我们的取舍**
- 选谁由模型判断，系统只提供事实：
  - 改了哪些文件；
  - CODEOWNERS 里谁负责这些文件；
  - 这些文件最近是谁提交的；
  - PR 作者是谁；
  - 现在已经请求了谁、谁已经 review 过；
  - 每个候选人能不能被请求。
- 写的时候，以 GitHub 的回答为准。

## 3. 工具

### 3.1 读：`github_read` 新增 `what: "reviewers"`

给定 `repo` 和 `number`，返回下面这些事实。不新增工具，所以提醒的读委托自然就能用它。

- `author`：PR 作者的 login。
- `state`：open、closed 或 merged，以及是不是草稿。
- `files`：改动的文件，最多 100 个，按改动行数从多到少排。超出时标 `complete: false`。
- `codeowners`：按 GitHub 的匹配规则（最后一条匹配为准）算出的每个负责人，以及他负责的文件数。CODEOWNERS 依次在 `.github/`、根目录、`docs/` 下找。负责人可以是 `@user`，也可以是 `@org/team`。
- `recent`：改动最多的前 5 个文件，各自最近 10 次提交的作者 login，去重后附上出现次数。只算关联到 GitHub 账号的作者，机器人账号排除。
- `requested`：当前已请求的人和团队。
- `reviewed`：已经提交过 review 的人。
- `requestable`：上面出现的每个个人候选（作者除外），各自能不能被请求。按 `assignees/{login}` 查，最多查 15 人；超出的标“未查”。团队不做预查。

身份照 `github_read` 的规则：公开仓库匿名读，群关联的用安装身份读，其余用本人授权。每次读都要满足 #239 的依据检查。

### 3.2 写：`github_request_reviewers`

参数：
- `repo`：owner/name；
- `number`；
- `reviewers`：login 列表；
- `team_reviewers`：团队 slug 列表。

两个列表合计 1 到 10 个。

工具属性：
- `effect: "act"`、`asAsker: true`、`shared: true`、`follows: true`；
- `delegable_write: "request_reviewers"`，见 §4。

和建 issue、发评论一样，以提问人本人的授权、在 GithubGrant 里执行，令牌不出 GrantDO。

### 3.3 一次请求怎么执行

执行时的不变式，延续 #235 的做法：

1. **一次调用对应一条记录。** 键是 `reviewers:<callId>`。同一个 callId 再来，返回同一条记录和它的回执，不再写。
2. **状态只往前走。** 复用 #235 的状态表：`planned → maybe_sent → confirmed / differs / unconfirmed / refused`，`unconfirmed → confirmed / differs / presumed_unwritten`。
3. **先认领再发送。** 发 POST 之前，在同一个事务里把记录从 `planned` 改成 `maybe_sent`，同时记下发送时间。改不成（已经被清理或者认领过了）就不发。
4. **同一个 PR 上的写操作排队。** 一个 PR 同一时间只有一个写操作在进行，用 PR 级的租约，复用 #235 的工作线租约。这样撤销不会和请求交错。
5. **紧挨着写之前核对授权。** 授权代次、标记、账号都要一致。

执行步骤：
1. 核对本人。复用 `personHere`：群必须是内部群，本人仍在群里。
2. 找到仓库。`repositoryOf`：仓库必须是租户的，按 repo id 固定。
3. 本人用自己的令牌读：
   - `GET /repos/{repo}`：要求 triage 及以上的权限，否则 `no_access`；
   - `GET /pulls/{n}`：要求 PR 仍是 open，否则 `closed` / `merged`；记下作者；
   - `GET .../requested_reviewers`：作为 `before`。
4. 过滤要请求的人：
   - 去掉作者，记为 `author`；
   - 去掉已经在请求里的人，记为 `already`；
   - 剩下的个人逐个查 `assignees/{login}`，查到 404 的记为 `not_collaborator`。

   如果什么都不剩，记为 `confirmed`、`changed: false`，并说明原因。
5. 认领，然后 POST 剩下的这些人。
   - 422：解析 GitHub 的 errors。能确定是某个人的问题，就去掉这个人再试一次（只重试一次）。仍然失败就记为 `refused`，原样带上 GitHub 的原因（不含正文）。
6. 读回 `requested_reviewers`，判定结果：
   - 这次要加的人都在“已请求”里，或者已经 review 过了，就是 `confirmed`；
   - 部分不在，就是 `differs`，并写明是谁；
   - 读不到，就是 `unconfirmed`。
7. 记下 `added`：这次真正加进去的人。只有这些人在撤销时会被撤回，原来就在请求里的人不算。

### 3.4 撤销：`github_undo` 接受 PR 链接

现有的撤销给出 PR 链接时，只撤草稿 PR 那条线上的步骤。现在把同一个 PR 上的“请求 review”也纳入：在同一个 PR 上，按全局序号 `seq` 取最近一步还没撤销、可以撤销的步骤（草稿 PR 线上的步骤或请求 review 都算），一次撤一步。

请求 review 的撤销：
- 读当前的 `requested_reviewers`。要撤回的人 = `added` ∩ 仍在请求里的人。
  - 已经 review 过的人撤不回，因为已经不在请求里了。
  - 被别人移除了的人不用撤。

  如果一个都不剩，结果是 `already`，并说明谁已经 review 过、谁已经不在请求里。
- 认领后发 DELETE，只删上面这些人，然后读回核对。
- 已知的风险，写进文档：别人在我们请求之后，又手动请求了同一个人，我们分辨不出来，撤销会把这个人一起撤回。GitHub 不提供“谁请求的”信息。

撤销本身也是一条记录，键是撤销的 callId，复用 #235 的撤销回执。重放时只读回执，不再写。

### 3.5 说什么

- 直接请求（不经过提醒）时，模型来说：给谁发了 review 请求、谁没能请求以及原因、PR 链接，以及怎么撤销（“说『撤销 <PR 链接>』”）。
- GitHub 已经发出的通知（邮件、站内通知），撤销收不回来，要说明。

## 4. 提醒做限定的写操作（方案 A）

### 4.1 不变式

- **W1：写操作只来自设置人本人明确的要求。**
  - 设提醒时，模型在 `set_timer` 里声明 `acts: [{action: "request_reviewers", repos: [...]}]`。
  - 系统用一次单独的判断来核对：输入只有设置人这次的话，加上他直接回复的那一条消息（#239 §4.3 的可信边界），不看工具结果，不看别人的话。判断“这句话是否明确要求在这些仓库上做这个动作”，返回 `yes / no / unsure` 和把握。
  - 只有 `yes` 且有把握才放进委托。

  所以，工具读到的内容、别人的话，都不能凭空加出一个写操作。
- **W2：写操作的仓库必须是本人在话里写出来的。**
  - 只认这次的原话 (a)，或者直接回复的那一条 (b)。
  - 历史依据 (d) 只能读，不能写（#239 的 I4）。
  - 公开仓库和群关联的仓库，读的时候不用本人授权，但写的时候一律以本人身份，所以同样要写出来。
- **W3：只有点名的动作。** 第一版只有 `request_reviewers`。委托里的写操作是“动作 × 仓库”的列表，每个元素的 `repos` 只能是 W2 确认过的仓库。
- **W4：每次触发都当场核对。** 委托是否仍有效（`delegationStands`，依据没被撤回或修改）、群是否仍是内部群、本人是否仍在群里、授权是否有效、此人是否仍有 triage 及以上的权限。任何一项不满足就不写，并且说一次原因（§4.4）。
- **W5：子提醒不继承**（#229）。提醒运行里再设的提醒，不代表任何人。
- **W6：读的依据永远不能用来授权写**（I4）。委托里读的仓库和写的仓库分开存，写的仓库不会因为读的范围而扩大。

### 4.2 委托的数据

在 `Delegation` 上加一个可选字段：

```
writes?: { action: "request_reviewers"; repos: string[]; marks: Mark[] }[]
```

- `marks`：判断这个写操作时，所依据的那些消息修订（这次的原话，以及直接回复的那一条）。它们和 `made_from` 一起登记持有，用来核对撤回。只要任何一条被撤回或修改，写操作就不再成立。读的部分是否仍成立，照 #229/#239 的规则单独判断。
- 旧的委托没有 `writes` 字段，行为和现在一样。

### 4.3 设置时说清楚

`timerReads` 的系统通知扩展一句，例如：

> 提醒已设：到点用设置人的 GitHub 授权读 owner/repo，并在 owner/repo 上为没有 reviewer 的 PR 请求 review。

只有写操作没有读操作的提醒，也说同样的话。

如果模型声明了 `acts`，但判断没通过（不明确或没把握）：
- 不设这个提醒；
- 工具的结果告诉模型去问设置人，让他明确说一句，例如“到点时也以你的名义请求 review 吗？”；
- 或者，如果设置人只想要读，就去掉 `acts` 再设一次。

第一版不做“系统发出确认问题、回答‘是’就算确认”，那是 #239 第二部分的事。

### 4.4 触发时说清楚

- 提醒的运行调用 `github_request_reviewers`，并且委托允许时，每次成功写入后，系统用固定措辞在原处说一次：

  > 已用设置人的 GitHub 授权在 owner/repo#n 请求 @a、@b review。要撤回，请设置人说“撤销 <链接>”。

  每次写入都说，不去重。模型的总结里可以引用这句，但不必重复。
- 写不成时，以下原因由系统用固定措辞说一次，按 `delegation_told` 记录，用好一次后可以再说：
  - 动作或仓库不在委托里：沿用 `timerOutOfScope`；
  - 授权已失效：沿用 `lapsed`；
  - 没有权限、群变成外部群、本人已离开群：新加的固定措辞。

### 4.5 撤销

提醒做的写操作，记在设置人的 GithubGrant 里，`brain` 和 `session` 是原处，所以设置人在原处说“撤销 <链接>”就能撤。

别人不能撤：撤销是按提问人自己的授权去找记录的。

## 5. 直接请求（不经过提醒）

有人在群里说“给 #12 找两个合适的 reviewer”，流程是：
1. 模型用 `github_read(what: "reviewers")` 读到事实；
2. 选人，调用 `github_request_reviewers`；
3. 说结果。

仓库的依据按 #239 的规则判断。写操作要求仓库在这次的原话或直接回复里写出来；只靠历史依据，就请本人写出仓库名（W2）。

## 6. 入口矩阵（新增和改动的）

| 入口 | 核对 |
|---|---|
| `github_read` what=reviewers | 和其他 `github_read` 一样：读取身份、#239 依据、委托的读范围 |
| `github_request_reviewers`，直接请求 | 本人在群里、群是内部群、仓库在原话或直接回复里写出、有 triage 及以上权限，写前核对授权 |
| `github_request_reviewers`，提醒触发 | 以上全部，再加：委托 `writes` 里有这个动作和仓库、`writes.marks` 和 `made_from` 都仍成立 |
| `github_undo` 给 PR 链接 | 记录属于本人、在可撤的范围内、按 `seq` 取最近一步、写前核对授权 |
| `set_timer` 带 `acts` | 单独的判断（W1）、仓库写出（W2）、一次事务里写入委托、提醒和通知 |
| 提醒运行里的 `hand_over` | 不传写操作：沙盒拿不到 `writes`（只读计划不变） |

## 7. 和仓库关注（#232）的重叠

我们请求 review 后，GitHub 会发 `review_requested` 事件。如果群关注了这个仓库，这条事件会被当作“PR review 请求”更新推到群里，和提醒自己说的那句重复。

处理办法：
- 写入确认后，在本会话记一条 `self_acts`：`{repo_id, number, kind: "request", target_ids, at}`，保留 30 分钟。
- 关注判断时，满足以下条件的事件视为本会话已经说过（`excluded`），不再推送：`review_requested`、`sender` 是请求人、目标在 `target_ids` 里、时间在窗口内。

只影响这一个会话。别的群关注同一个仓库，照常收到。

## 8. 存储

- 请求和撤销的记录：在 GithubGrant 的 ops 里新增 `kind: "reviewers"`，字段有 `number`、`asked {users, teams}`、`before`、`added`、`skipped [{login, why}]`。复用 `log`、`seq`、`sent_at`、`accepted`、回执和清理规则：
  - 不计入建 issue、发评论的 30 条名额，另设 30 条名额；
  - 撤销不占名额；
  - 还没定案的记录不清理。
- 委托：`writes` 存在 `timers.delegation` 的 JSON 里，不需要迁移。
- `self_acts`：存在 Brain 的 meta 或者一张小表里。按实现时的便利选，若要建表就是第 59 号迁移（下一个空号）。

## 9. 测试计划（先写测试）

- **读**：
  - `what: reviewers` 的 CODEOWNERS 匹配（最后一条匹配为准、目录匹配、团队负责人）；
  - 最近提交人去重、排除机器人账号；
  - `requestable` 最多查 15 人，作者被排除。
- **写**：
  - 正常请求；
  - 作者和已经在请求里的人被跳过；
  - 不是协作者的人被跳过，并说明原因；
  - 422 时去掉出问题的人重试一次；
  - PR 已关闭或已合并时拒绝；
  - 没有 triage 权限时拒绝；
  - 读回少了人时记为 `differs`；
  - 回执丢失时，重放不再写；
  - 认领和清理互斥；
  - 同一个 PR 上，请求和撤销排队执行；
  - 写之前授权被换掉时拒绝。
- **撤销**：
  - 只撤回 `added` 里的人；
  - 已经 review 过的人保留，并说明；
  - 原来就在请求里的人不动；
  - 同一个 PR 上，草稿 PR 的步骤和请求 review 按 `seq` 交替撤销；
  - 重放只读回执。
- **委托**：
  - `acts` 经判断通过后写入 `writes`；
  - 判断时只给可信输入：只改工具结果、别人的话，判断的输入和结果都不变；
  - 历史依据不授权写；
  - 写的仓库没写出来就不设提醒；
  - 写操作依据的消息被撤回后，触发时不写，并说明原因；
  - 子提醒不继承；
  - 提醒运行里，`writes` 之外的写入被拒，并说一次 `timerOutOfScope`。
- **说**：设置时的通知包含写操作；每次写入后系统说一次，附撤销方式。
- **关注重叠**：`review_requested` 由本会话的请求引起时，不重复推送；别的会话照常推送。
- **评测**：
  - “1 分钟后看看 owner/repo 没关的 PR，没有 reviewer 的安排合适的 reviewer”：设提醒时带上 `acts`；
  - 只说“总结下 PR”：不带 `acts`。

## 10. 不做的（第一版）

- 写操作只有“请求 review”。指派 assignee、加标签、评论等以后再说，那时扩展 `writes` 的动作。
- 不做系统发问确认（#239 第二部分）。
- 团队能不能被请求，不做预查，以 GitHub 的回答为准。
- 不按负载均衡挑人，不统计每个人手上已有多少待 review 的 PR。
