# 设计笔记

为什么这个插件长这样。行为看 README；这里记录接缝、取舍，以及重构时必须保住的规则。

## 1. 要解决的问题

Harness 本来就会在请求接近窗口时自动压缩（`dsh-compaction-basic`，默认 `thresholdRatio` 0.8）。这个触发知道**有多少上下文**，不知道**任务走到哪**。长会话里真正有价值的时刻是任务边界：一块活收尾、MR 提交、换话题。在那里压缩，摘要更连贯，丢掉的是一整段已经结束的区间；80% 处压缩经常落在块中间，摘要器只能猜。

Claude 侧的原版（`claude-code-self-compact`）把这个判断交给模型。这里是同一个动作，但遇上一处结构差异。

## 2. 宿主接缝

### 2.1 `compactNow()` 不接受 instructions

```ts
abstract compactNow(agent, signal, sourceCommandId?): Promise<CompactionResult | null>
```

在 0.3.0-rc.4 上重新核过：仍然没有 instructions 参数，`BasicCompactionEngine.summarize()` 自己追加固定指令。模型的话影响不了摘要，只能在摘要之后逐字交还。

| 路径 | 代价 | 换来什么 |
|---|---|---|
| **A. 逐字载体**（当前实现） | 零；引擎继续持有 `ctx.compaction` | 交接字段或备忘原样到达模型 |
| **B. 接管引擎** | disable `compaction-basic` 行、子类化 `CompactionEngine`、镜像整套配置 | 摘要正文本身听从交接 |

B 抢的是 `dsh-live-compact` 和 `dsh-smart-compact` 也在抢的那一行，还要复制一份上游仍在改的配置面。它改善的只是措辞，事实已经由 A 保住，所以不做。

`compactNow()` 选区间时 `retainTokens` 为 0：只有最后一个 surface 节点（通常是最后一条助手回答）原样保留。压力触发的压缩会留一段更长的尾巴，手动接缝不会。

### 2.2 找到引擎

preset 型宿主会关掉 root 的 `compaction-basic` 行，把每个 preset 的引擎挂进**隔离的 entry group**，从 root 和 agent ctx 都可能看不见。所以插件不 inject `compaction`（root 没有这个服务时整行会一直等待，工具悄悄消失），而是按 `ctx.agentPresets.serviceFor(agent, 'compaction')` → agent ctx → root 的顺序解析；都没有时，回执列出三个探针的结果。

### 2.3 私下提问

宿主没有 fork 或旁路提问的调用。最接近且受支持的是 `ctx.llm.stream(GenerateOptions)`，`dsh-compaction-basic` 自己的摘要就用它。`lib/judge.js` 按 agent loop 的方式构造请求：`session.requestHeader()` 给出 provider、模型、effort、输出上限和工具；`session.deriveMessages()` 和 `session.toolHistory()` 给出对话；最后追加一条用户输入。provider 看到的前缀与主请求逐字节相同（在真实宿主上和录下的主请求比对过），因此从缓存读取。

- 这个流不往会话里写任何东西。问题和回答只存在于本进程，另有结论和一句理由写进 `log.jsonl`。
- 它不在 `runMaintenance()` 里跑，否则用户的下一条消息要等它答完。
- 工具留在请求里，因为去掉会改变前缀。回答里若有工具调用，不会执行，按失败处理。
- 只有以 `stop` 结束的回答才算数；出错、中止、被截断都不压缩。

### 2.4 安静压缩之后的载体

`agent.inject()` 把消息放进持久的 next-step 收件箱，不唤醒 agent，随下一回合领取，重启后仍在。备忘在 `compactNow()` **之前**放入，失败就移除：压缩期间到达的输入会在压缩结束的瞬间开启回合，之后才放的备忘可能赶不上那一回合。

备忘由下一个回合领取，不管它由谁开启。通常是用户的消息；后台任务完成也可能开启回合，那一回合同样需要备忘。

### 2.5 历史检索

会话日志只追加，压缩不会丢掉任何东西。`session_event_search` 能查它，但所在的包默认不挂载。所以只有 `ctx.tools.get()` 为该 agent 找到这个工具时才点名它；否则给出 `<DSH_HOME>/sessions` 下的日志文件和一条用 Node 解压的命令（很多机器没有 `zstd`）；都没有就不写。

## 3. 生命周期

```
agent/pre-step ──► 取消安静计时和提问 · 开启回合 · 语言行 · 过期行 · 提醒行
tools/result ────► 给排队中的请求计过期
compact_now ─────► 门槛 → 写交接 → 入队
agent/status idle ─► 有排队请求：compactNow() → 日志 → 学习 P → 续跑
                  └► 否则，回合刚结束且大小达到安静线：启动计时
计时到 ──────────► 复查 → 私下提问 → COMPACT：放入备忘 → compactNow() → 学习 P
```

必须成立的规则：

1. **每个会话只有一个请求。** 再次调用 `compact_now` 返回已有节点；排队期间不提问、不提醒。
2. **触发靠 idle。** `agent/status` 变 `idle` 就是回合结束；debounce 定时器和轮询是兜底，最多等 `maxIdleWaitMs`。
3. **`compactNow()` 不套 `agent.runMaintenance()`。** 引擎自己会占 idle 阶段，套一层就 `busy`。
4. **每个请求只写一条终态。** 每个 COMPACT 结论也一样：`quiet-<结果>`。
5. **正在拆除的上下文算 `abandoned`，不算 `failed`**，也不重试。
6. **新活动让结论作废。** 每次安静流程是一个对象，pre-step 或 `running` 状态会丢弃它并中止请求；拿到回答后、每次尝试压缩前都再检查一次。
7. **重试不重新提问。** 两条路径共用一个重试循环（`maxRetries`、`retryDelayMs`）。期间有新回合开始而报 `busy` 不算失败：排队的请求回去等 idle，安静流程则结束。
8. **WAIT 或结论不清之后**，再涨 10k token 才重新问；出错后，下一个安静时刻就可以再问。大小回落到线以下会清掉该线的状态，宿主自动压缩和 `/compact` 也由此覆盖。
9. **安静压缩不提交任何东西。** 只有 `compact_now` 会自动续接，而且入队后若有真实用户消息就不续。
10. **不压两次。** 入队后出现 `compaction/summary` 事件，说明别的压缩先完成了：请求记为 `preempted`，仍然续接。只看上下文变小不算，因为宿主也会裁剪工具结果。
11. **过期规则。** `compact_now` 之后又调用超过 3 次其他工具，请求被丢弃，并在下一步告知模型。
12. **子代理和非交互会话。** `origin === 'subagent'` 或 `delegationDepth > 0` 会被拒绝。headless、SDK 宿主没有提问和提醒行。ACP 宿主两样都有，不论驱动它的是人还是程序：`dsh-acp` 要等 agent、它的维护任务和随后唤醒的回合都结束才答复 prompt（`AcpSession.settleAfterQuiescence`），所以压缩和续接都算在同一个 prompt 里。例外是需要重试的压缩：prompt 会在重试等待期间得到答复，续接在那之后才跑。

## 4. 三条线

```
limit = min(thresholdRatio * 窗口, 窗口 - maxTokens - headroomTokens)     宿主自己的上限，含按模型的策略
line(g) = max(P + 25k, min(P + g, 0.8 * limit))
安静线 = line(quietGainK)    提醒线 = line(steerGainK)    下限 = min(P + 35k, 提醒线)
```

输出预留占满窗口时（200k 窗口配 256k 的 `maxTokens`），宿主会拒绝该路由的压力策略，`limit` 退回到只按比例算。

**成本模型。** 价格相对于一个未命中缓存的输入 token：`r` 缓存读，`w` 缓存写，`o` 输出。`H` = 压缩后不变的提示词头部，`S` = 摘要输出，`J` = 判断输出，`C = P + g`。

```
成本 = r*C + o*S + (w - r)*(P - H)      私下提问再加 r*C + o*J
收益 = 之后每次请求 r*g
N    = 成本 / 收益
```

取 P = 80k、H = 30k、S = 5k、J = 0.5k：

| 模型 | r | w | o | 安静 70 | 安静 140 | 提醒 130 | 提醒 250 | 下限 35 |
|---|---|---|---|---|---|---|---|---|
| Claude Opus 5.6（参照） | 0.05 | 1.25 | 5 | 29.3 | 15.6 | 14.7 | 8.1 | 51.9 |
| `deepseek-flash` | 0.02 | 1 | 4 | 55.0 | 28.5 | 28.2 | 15.1 | 101.9 |
| `deepseek-v4-pro` | 0.033 | 1 | 3 | 32.1 | 17.0 | 16.2 | 8.9 | 57.6 |

参照设计在 Opus 上用 70 和 130。要同样的回本次数，`deepseek-flash` 需要 136k 和 258k，`deepseek-v4-pro` 需要 78k 和 145k；P、H、S 在 60k–100k、25k–40k、3k–8k 之间变化时，结果只动几 k。dsh 默认选 `deepseek-flash`，所以默认值按它定价。下限保持 35k：它只拦没有意义的调用，一次永远不回本的压缩在这个模型上约 $0.02。

这里没有实测的假设：provider 的缓存前缀能保留多久，以及模型回答问题前花多少推理 token。

**测量。** `used` 是**下一次请求**会带的 prompt 量，它和计量器免费给的那个数不是一回事。`tokenMeter.contextPressure()` 返回的是最后一次 provider 采样；只有请求会上报 usage，所以它看不见压缩，模型下一次回话之前一直报压缩前的体积。`tokenMeter.measure(session).totalTokens` 重放持久尾部并重算当前 surface，因此能看到被遮蔽的那段消失。门槛优先用它，采样只作兜底（计量器没有 `measure`、调用抛错、或结果为 0）。没有这一层，TUI 首次真实压缩在丢掉 235,938 token 后记成了 `30.3% -> 30.4%`，而在那个窗口里第二次 `compact_now` 会被放行，尽管上下文其实只剩 3%。

**学习 P。** 每次压缩一结束，`measure()` 已经在重放新的尾部，所以这个样本不用等下一步。它折进按项目和全局各一份的指数加权估计（权重 0.3）；偏离估计超过 50% 的样本算离群值，只让估计动 0.1，连续三个同向离群值把估计重置为它们的均值。规划用的 P 取第一个有值的来源：本会话最近一次采样、项目估计、全局估计（各自从 3 个样本起才可信），最后是本会话第一个非零读数 + 25k（第 1 步在没有 usage 样本前通常读到 0；首个读数晚于第 3 步或超过 150k 视为恢复的会话而不是基线；什么都没量过时基线是 65k，所以 P = 90k）。

**profile 锁。** 多个 dsh 进程共用 `profile.json`，所以每次读-改-写都在锁目录下进行（`profile.json.lock`，用 `mkdir` 创建，最多试 40 次、间隔 25 ms，超过 5 秒的锁视为过期），并通过写临时文件再重命名落盘。没抢到锁的进程跳过这次更新。

## 5. 提醒行

在 `agent/pre-step` 里从回合的第 2 步起追加，新消息会先得到回答。每增长 `limit` 的 5% 重复一次。消息用插件自己的 `MessageSource` kind（`self-compact`，`form: 'snapshot'`）。监听器内部任何失败都原样返回决策。

## 6. 语言约定

压缩最先丢的是对话语言和输出约定，所以它们单独携带。按子字段取值：`compact_now` 给的 `language` 优先，其次是上一次压缩的；`chat` 最后回退到从用户最近 5 条消息检测出的语言（去掉代码、URL 和路径后，CJK 字数不少于英文单词数就判为中文）。它放在交接文件第一节、续跑提示第一行和安静压缩的备忘里，并在接下来 3 个人类回合重复；已经带着备忘的那一回合不再重复。

## 7. 存储布局

```
~/.dsh/self-compact/               （或 dataDir）
  handoff/2026-11-17T04-51-13-237Z-live-e2e.md
  log.jsonl
  log.1.jsonl                      轮转之后
  profile.json
```

交接文件名是把冒号和点换成短横的 ISO 时间，加上 `node` 的 slug（`[a-z0-9-]`，40 字符），在 Windows 上也安全。`log.jsonl` 超过 2 MB 轮转。`profile.json` 存按项目和全局的 P 估计，读不出来时按空处理。

## 8. 回执与错误码

| `compact_now` 回执 | 含义 |
|---|---|
| `scheduled at N% (M tokens)` + 交接路径 | 已接受，用一行话收尾本轮 |
| `denied: context is N% … below the floor` | 什么都没写（回执会点出 `user_requested: true`） |
| `denied: missing required field(s) …` | 补齐交接再调 |
| `denied: the handoff file could not be written …` | 文件系统故障，没有排队 |
| `denied: only the main session compacts …` | 从子代理里调用 |
| `a compaction is already scheduled (node …)` | 重复调用，原请求保留 |

`log.jsonl` 的 `result`：`queued`、`done`、`preempted`、`p-sample`、`continued`、`resumed`、`stale`、`steer`、`judge:compact|wait|unclear|failed|void`、`quiet-done`、`quiet-superseded`、`quiet-<outcome>`、`retry:<code>`、`skipped:no-range`、`denied:<reason>`、`failed:<code>`、`waiting:agent-busy`、`abandoned:context-disposed|agent-busy|no-engine`。字段见 `docs/en/LOG-FORMAT.md`。

## 9. 测试策略

`tests/loader.mjs` 把 `@deepseek-ai/dsh-tools` 和 `@deepseek-ai/dsh-llm` 指到桩，真实插件入口因此能在裸 Node 上跑。模块解析、idle 时机、收件箱和前缀一致性只有真实宿主才能暴露。`npm run test:e2e` 会启动已安装的 `dsh`：隔离的 `DSH_HOME`，profile 由 `dsh-base`、本 bundle 和一个创建 agent 的小驱动插件组成（headless profile 算非交互），模型是本地的脚本假服务。场景：根引擎、preset 引擎、安静压缩、压缩失败、重试期间用户插话。

## 10. 0.3.0 删掉了什么

| 删除 | 原因 |
|---|---|
| 节点标记、新块提示、轮末自检、按大小的提醒 | 用户看得见，而且每次自检都留在之后所有回合的上下文里；由私下提问取代 |
| 按回本次数和价格配置的键 | 两个增量加一份写明的计算（§4）说的是同一件事，旋钮更少 |
| skill 工作集、`keep_skills` / `drop_skills` | 重新加载一个 skill 只要一次调用；参照设计也删了 |
| 回读观察、`lang-drift` | 它们是为"要不要接管 `summarize()`"提供依据的，这个问题已有结论（§2.1） |

因为这个宿主需要而保留：按会话找引擎、交接文件和续跑（摘要器不接受指令）、带重试的 idle 队列、过期规则、`user_requested`、带锁的 P 学习。

## 11. 待定

- 长跑的子代理也许能从压缩受益，需要先定谁拥有续跑。
- 如果 `compactNow()` 将来接受 instructions，备忘应改走那里，放入收件箱的内容缩成一行。
