> [!IMPORTANT]
> **本仓库已停止维护。** 它已并入 [CompactWise](https://github.com/w21180239/compact-wise)，一个插件支持 Claude Code、DeepSeek Harness 和 Pi。迁移步骤见[迁移指南](https://github.com/w21180239/compact-wise/blob/main/docs/zh-cn/MIGRATION.md)。

# dsh-self-compact

**在合适的时机压缩长会话的 DeepSeek Harness 插件。会话安静时私下问模型，同意就直接压，不插入任何提示；长回合里由模型调用 `compact_now`，压完自动接着做。**

[English](README.md) · 简体中文 · [设计](docs/zh-cn/DESIGN.md) · [更新日志](docs/en/CHANGELOG.md) · [日志格式](docs/en/LOG-FORMAT.md)

MIT OR Apache-2.0

## 为什么

阈值压缩在任意时刻触发，经常落在任务中间；在那之前，每次请求都要为整个上下文付费。手写 `/compact` 效果更好，但要你在场挑时机。

这个插件去问模型，只有它知道任务进行到哪。它**不替换压缩引擎**：`@deepseek-ai/dsh-compaction-basic` 继续持有 `ctx.compaction`，自动压缩照常兜底、不会被推迟，插件只决定什么时候调它公开的 `compactNow()`。

它移植自 [`claude-code-self-compact`](https://github.com/w21180239/claude-code-self-compact)。结构上有一处不同：dsh 的 `compactNow()` 不接受给摘要器的指令，所以不能依赖摘要措辞的内容，在压缩后逐字交给模型。

## 怎么工作

```
回合结束，上下文达到安静线
        │  3 分钟内没有新回合
        ▼
私下提问："现在是不是压缩的合适节点？"        （不进对话记录）
        ├─ WAIT ─────────► 不压；再涨 10k token 才重新问
        ├─ 没有结论、出错 ► 不压
        ├─ 期间有新回合 ──► 结论作废
        └─ COMPACT ──────► compactNow()；不提交任何提示
                           模型写给自己的备忘等到下一回合再交还

回合还在跑，上下文达到提醒线
        │  一行提示：在下一个安全步骤调用 compact_now
        ▼
compact_now(handoff) ► 写交接文件 ► 回合结束 ► compactNow() ► 按 next_step 续接
```

**私下提问。** 它就是主对话自己的请求，末尾多一条消息：provider、模型、effort、工具和消息全部相同，经 `ctx.llm.stream()` 发出，和宿主摘要器用的是同一个调用，所以前缀由 provider 从缓存读取。会话里什么都不写，你和之后的回合都看不到这次问答。判断标准是：下一步只靠一份好的摘要加磁盘上的文件来做，会不会更差？在等你、后台任务在跑、剩下的活不多，都不是等待的理由；调试循环、改到一半的代码、只存在于对话里的数值或文本才是。

**安静压缩之后**什么都不会运行。下一回合（通常就是你的下一条消息）带上一行上下文：完整历史在哪里查、语言约定，后面是模型在压缩前写的备忘（最多 2,500 字符）。装了 `session_event_search` 时指向这个工具，否则指向会话日志文件。

**长回合里**，上下文每再涨 5%（以宿主自己的压缩上限为基数）就重复一次提醒，时机由模型判断。低于 P + 35k 时 `compact_now` 会被拒绝，你自己要求压缩时除外。

子代理会被拒绝，也没有任何提示行。headless、SDK 会话有 `compact_now`，但没有私下提问和提醒行：在那里结束回合可能就结束了整次运行。ACP 会话（`dsh-acp-app`：Orca、编辑器、自动化客户端）两样都有。ACP 桥要等压缩和续接的工作都做完才答复 prompt，所以收到答复就断开的客户端也不会丢工作。例外是压缩第一次就失败：这时会先答复，重试和续接在答复之后进行。

`compact_now` 最终失败时，上下文不变，模型会收到通知，按下一步继续任务。

## 要求

- DeepSeek Harness `>=0.2.2-rc.1`（0.3.0 在 `0.2.2-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.4` 上实测；0.3.1 在 `0.3.0-rc.4` 上实测）。
- 路由模型必须报告 `contextWindow`，否则门槛没有可度量的分母。
- 离线测试需要 Node 22+。

## 安装

```sh
dsh plugin --profile <名字> add dsh-self-compact
```

开发期从本地 checkout 装：

```sh
dsh plugin --profile <名字> add link:/绝对路径/dsh-self-compact
```

**装完重启 dsh。** loader 按 URL 缓存模块，运行中的宿主不会重组已装的 bundle。

确认 `self-compact` 行组合进树：

```sh
dsh --profile <名字> --dump-config
```

然后问模型"你有哪些压缩工具"，应该能看到 `compact_now`。

## 交接里留什么

| 字段 | 必填 | 含义 |
|---|---|---|
| `node` | 是 | 节点标签，如"MR up"、"tests green" |
| `next_step` | 是 | 压缩后第一件事，写成给自己的指令 |
| `objective` | 否 | 这次会话要达成什么 |
| `standing_orders` | 否 | 你的规则、约束、许可，用你的原话 |
| `decisions` | 否 | 已做的决定及理由 |
| `artifacts` | 否 | 产出的文件、分支、URL、ID |
| `pending` | 否 | 每个未完成项及回报方式 |
| `done` | 否 | 完成的工作 |
| `drop` | 否 | 可以丢掉的材料 |
| `lessons` | 否 | 什么失败过、为什么 |
| `language` | 否 | `{chat, outputs[]}`：对话语言，以及每个输出渠道一条约定 |

缺必填字段会被拒绝，并点名缺哪个。

**用户要求的压缩。** `user_requested: true` 不属于交接内容：只有你最新的消息明确要求压缩时模型才填，填了这个调用就跳过下限（`enabled` 仍然会拒），所以手动要求在多大的上下文都能压。ACP 宿主对低于下限的请求没有确认弹窗，调用直接通过。`queued` 记录带 `userRequested: true`。

交接渲染成 Markdown 落盘，是模型可回读的持久记录。插件还会补上两样：会话的原始需求（第一条真实用户消息，1,500 字符，从只追加的日志里读，所以压缩多少次都在）和你最近 5 条消息。续跑提示逐字重复 `next` / `standing_orders` / `pending` / `decisions` / `artifacts`（单条 400 字截断，分别 24 / 12 / 16 条封顶，超出写"… 还有 N 条在交接文件里"），不依赖摘要器怎么转述。`done` / `drop` / `lessons` 只落文件——把旧结论当现状复述，比丢掉更糟。续跑提示还会说明完整历史在哪里查。

**语言约定。** 对话语言和输出约定（代码、commit、对外文字）是压缩最容易丢的东西。取值顺序：`language` 字段，其次上一次压缩的值，最后是从你最近 5 条消息检测出的语言。它放在交接文件的第一节、续跑提示的第一行，并在压缩后的前 3 条真实用户输入上重复一次。

## 阈值

每条线都是相对 P 的增量，P 是压缩刚结束时的上下文大小，按项目学习。

| 线 | 规则 | 1M 窗口、P = 80k 时 |
|---|---|---|
| 下限 | P + 35k | 115k：低于它拒绝 `compact_now` |
| 安静线 | P + `quietGainK`（140k） | 220k |
| 提醒线 | P + `steerGainK`（250k） | 330k |

安静线和提醒线封顶在宿主自动压缩大小的 0.8 倍，且不低于 P + 25k。宿主上限是 `min(thresholdRatio × 窗口, 窗口 − maxTokens − headroomTokens)`，DeepSeek 默认配置下为 727k。小窗口由封顶决定，和增量取多少无关：

| 窗口、输出预留 | 宿主上限 | P = 40k 时的安静线和提醒线 |
|---|---|---|
| 200k、32k | 102k | 82k |
| 128k、8k | 54k | 65k（P + 25k），宿主会先触发 |

**140 和 250 怎么来的。** 一次压缩要付：缓存读一遍上下文、写摘要、把不变的提示词头部之后的内容重新缓存。它让之后每次请求少付一份增量的缓存读。按 P = 80k、头部 30k、摘要 5k、判断回答 0.5k 计算，回本需要的请求数：

| 每 1M 价格（输入 / 缓存读 / 输出） | 安静 70 | 安静 140 | 提醒 130 | 提醒 250 |
|---|---|---|---|---|
| `deepseek-flash` $0.30 / $0.006 / $1.20 | 55 | **28** | 28 | **15** |
| `deepseek-v4-pro` $1.32 / $0.044 / $3.96 | **32** | 17 | **16** | 9 |
| Claude Opus 5.6，70/130 的来源 | 29 | 16 | 15 | 8 |

宿主默认模型 `deepseek-flash` 的缓存读价是输入价的 0.02，而不是 0.05，所以同样的回本次数需要约两倍的增量。**用 `deepseek-v4-pro` 时请设 `quietGainK: 70`、`steerGainK: 130`。** 价格取自 dsh 0.3.0-rc.2 自带的数据，请对照你的路由核对。起作用的只是比例：OpenCode Go 上的 `deepseek-v4.1-flash`（$0.15 / $0.003 / $0.60，models.dev，2026-12-22）与 `deepseek-flash` 比例相同，默认值适用。

在 220k 时私下问一次，`deepseek-flash` 约 $0.002，`deepseek-v4-pro` 约 $0.012，另加模型回答前的推理。如果 provider 的缓存已过期，则要付一次完整读取：$0.07 和 $0.29。

**P 是学出来的。** 每次压缩后立即测量，折进按项目和全局各一份的滑动平均，存在 `~/.dsh/self-compact/profile.json`，离群值会被削弱。取值顺序：本会话最近一次采样、项目估计、全局估计（各需 3 个样本）、本会话首个读数 + 25k，最后是 90k。

## 配置

在 profile 的 `cordis.patch.yml` 里按 `- id: self-compact` 覆盖。未知键会被忽略。

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | `false`：拒绝所有 `compact_now`，也不提问、不提醒 |
| `quietCompact` | `true` | 安静时私下提问，模型同意就压 |
| `quietGainK` | `140` | 安静线，P 之上多少 k token |
| `steerGainK` | `250` | 提醒线，P 之上多少 k token |
| `quietAfterMin` | `3` | 多少分钟没有新回合后提问 |
| `continuation` | `true` | `compact_now` 压缩后提交续跑提示 |
| `dataDir` | `''` | 状态目录，空值为 `~/.dsh/self-compact` |
| `language` | `en` | `zh`：面向模型的文案用中文 |

很少需要改的时间键：`debounceMs`（1500，回合结束到排队压缩之间的缓冲）、`retryDelayMs`（2000）、`maxRetries`（5）、`idlePollMs`（250）、`maxIdleWaitMs`（180000，排队的压缩等 agent 空闲多久）、`maxIdlePolls`（30，轮询多少次后记一条等待日志）。

**0.3.0 删除**、现在会被忽略的键：`floorCalls`、`nodeCalls`、`workCalls`、`floorPct`、`urgentK`、`summaryK`、`cacheReadRatio`、`outputRatio`、`nudgeStepPct`、`autoNodes`、`turnEndCheck`、`hotWindow`、`refInlineK`、`skillBudgetK`、`rereadWindowMs`。

## 可观测

`log.jsonl` 每步一行。先看这几种：

- `judge:compact`、`judge:wait`：模型的结论和理由，带从缓存读取的 token 数。`cacheRead` 偏低说明提问没有复用对话的缓存。
- `judge:unclear`、`judge:failed`、`judge:void`：没有压缩，以及原因。
- `quiet-done`、`done`：压缩前后的大小。
- 有 `steer` 而没有随后的 `queued`：模型看到提醒后继续干活。

全部记录见 [docs/en/LOG-FORMAT.md](docs/en/LOG-FORMAT.md)。

## 与别的插件怎么分工

| | self-compact | [dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) | [dsh-smart-compact](https://github.com/hoyyang/dsh-smart-compact) | [dsh-block-ptc](https://github.com/mengwEX/dsh-block-ptc) |
|---|---|---|---|---|
| 谁挑时机 | 模型：会话安静时私下问它，长回合里由它自己调用 | 每轮结束机械执行 | 阈值分带，或模型用 `new_context` | 模型，按块 |
| 跑什么 | 宿主自己的摘要器 | 本地改写，0 次模型调用 | 零模型调用的换窗 | 模型写替换内容 |
| 交接怎么活 | 结构化文件 + 逐字续跑，或模型备忘原文 | 原地卡片 | 笔记 + 机械锚点 | 摘要携带 id |
| 替换引擎 | 不替换 | 替换 | 替换 | 不替换，但需要 Block PTC preset |
| 默认 preset 可用 | 是 | 是 | 是 | 否 |

它们解决的是不同层面，可以叠加：`live-compact` 收短的是块**内部**堆积的工具输出，本插件决定块在哪里结束、什么必须活下去。

另外两个足够接近，值得点名，都不是随手排除的：

| 插件 | 它做什么 | 本插件的差别 |
|---|---|---|
| [dsh-clear-mind](https://github.com/john-walks-slow/dsh-clear-mind) ★10 | `mind_map` + `clear_mind(start, end, notes)`：模型先看清自己的上下文表面，选一段区间，用它自己写的检查点替换，走宿主原生的压缩事务词汇；带阈值提醒 | 区间和**摘要都由模型自己写**，发生在回合内，所以没有摘要器调用、也不需要续跑。它的宿主 peer 范围锁在 `0.1.2-rc` 线，比本插件要求的 `0.2.2` 老 |
| [dsh-agent-compact](https://github.com/MimicHunterZ/dsh-agent-compact) ★5 | `context_compact(startAnchor, endAnchor, summary)`，带锚点匹配、溢出归档，并用 `summarize()` 补丁让某一次调用直接返回模型写的文本 | 同样是"模型自己写摘要"，实现方式是打引擎补丁，而不是照原样用引擎 |

差别是设计取舍，不是水平高低。它们的路线把输出 token 花在一次由模型自己写的大幅浓缩上，省掉额外摘要请求、也没有 idle 空档。本插件保留单一压缩代码路径，只在量出的上下文足够大时才动作，也不依赖模型在一次工具调用里把 20 万 token 正确浓缩掉。

## 数据与隐私

全部在 `~/.dsh/self-compact/`（或 `dataDir`），不进仓库：

- `handoff/<时间>-<节点>.md` — 交接正文、会话 id、原始需求和你最近 5 条消息。
- `log.jsonl` — 每步一条（完整列表见 [docs/en/LOG-FORMAT.md](docs/en/LOG-FORMAT.md)）；超过 2 MB 轮转为 `log.1.jsonl`。
- `profile.json` — 学到的压缩后大小 P（按项目，以工作目录为键，另有全局一份）。

插件不连接任何自己的服务。私下提问会把对话再发一次给会话正在用的模型，走同一条路由、同一个账号，和压缩摘要一样。交接文件里是你自己在对话里说过的话，随时可以整个目录删掉。

## 已知边界

- 摘要正文由宿主摘要器写，不接受任何指令：引擎的 `summarize()` 在对话之后自己追加固定的压缩指令。必须逐字保留的内容由续跑提示，或安静压缩后的备忘来带。要改摘要就得 disable `compaction-basic` 行、子类化 `CompactionEngine`、并镜像它整套配置——取舍理由见[设计文档](docs/zh-cn/DESIGN.md)。
- 只管主会话：子代理的上下文随它自己结束，压了也不赚。子代理会被拒绝；headless、SDK 会话没有私下提问和提醒行。
- 引擎按会话解析：preset 型宿主会关掉 root 的 `compaction-basic` 行，把每个 preset 的引擎挂在**隔离的 entry group** 里，所以插件经 `ctx.agentPresets.serviceFor(agent, 'compaction')` 取，再退到 agent ctx、最后 root。`minimal` preset 的会话没有引擎，此时 `compact_now` 明确拒绝，并在回执里说明三个探针哪个是空的。
- headless 单次任务：回合结束后宿主很快拆上下文，压缩可能落成 `abandoned:context-disposed`；TUI / web 长驻会话不受影响。
- 一次压缩 5–15 秒（取决于窗口与路由），期间 agent 是 idle 的。
- 看不到键盘：插件只在 agent idle 时执行，但仍可能刚好在你开始打字时落刀。期间发出的消息会等压缩结束，并让续跑作废。
- 安静计时器在进程里：在安静期内关掉的会话，要等下一个回合结束后才会被问到。

## 卸载

```sh
dsh plugin --profile <名字> remove dsh-self-compact
```

然后重启。其它配置不受影响；删 `~/.dsh/self-compact/` 即可清数据。

## 开发

```sh
npm test     # node --import ./tests/register.mjs --test tests/logic.test.mjs
npm run test:e2e     # 在已安装的 dsh 里跑五个场景，假模型，约一分钟
```

47 项离线测试用假宿主驱动真实的插件入口（`tests/loader.mjs` 把两个宿主包换成桩）。

0.3.0 还在真实宿主（`0.2.2-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.4`）上跑过，用隔离的 `DSH_HOME` 和本地假模型服务：COMPACT 会压缩且不提交提示，WAIT 不压缩，提问复用主请求的完整前缀，问题和回答都不在会话日志里。0.3.1 用同样的方法经 ACP 应用在 `0.3.0-rc.4` 上跑过：提醒行会引出 `compact_now`，prompt 在续接的工作做完后才得到答复。

见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [AGENTS.md](AGENTS.md)；设计笔记在 [docs/zh-cn/DESIGN.md](docs/zh-cn/DESIGN.md)。

## 许可

[MIT](LICENSE-MIT) 或 [Apache-2.0](LICENSE-APACHE)，任选其一。
