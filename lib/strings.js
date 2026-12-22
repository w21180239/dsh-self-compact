/**
 * Every model-facing line, keyed by UI language. User-supplied handoff
 * content is never translated.
 *
 * @module dsh-self-compact/strings
 */

export const STRINGS = {
  en: {
    judge: [
      'The session is quiet and its context is large. Decide whether this is a good point to compact it. Answer in text and call no tools; the user does not see this exchange.',
      'Ask one thing: would the next step be done worse with only a good summary plus the files on disk than with the full context?',
      'COMPACT when a piece of work is closed, the task is finished, or the next step can start from a summary. These are not reasons to wait: a question or draft waits for the user (your last message stays verbatim); a background job runs and its result can be read on its own; nothing or little is left to do (the next message still pays for the whole context).',
      'WAIT when the next step needs detail that exists only in this context and a summary would lose: a debugging loop with a live hypothesis, a change applied halfway, a result about to be compared with many values just measured, a long text being revised turn by turn and not saved in a file.',
      'First line: exactly COMPACT or WAIT, then ": " and the reason in one short sentence. After COMPACT, add up to 15 lines of notes to yourself, handed back to you verbatim after the compaction: where the work stands, the next step, and the exact paths, numbers, IDs, error strings and user rules a summary could blur.',
    ].join('\n'),
    quiet: '[self-compact] The context was compacted while the session was quiet.',
    quietHandoff: (file) => `Last handoff: ${file}.`,
    quietNotes: 'Your notes from just before it, verbatim:',
    historySearch: 'For an exact path, value or error string from before it, search this session with session_event_search; do not guess.',
    historyFile: (file) => `For an exact path, value or error string from before it, search the full history in ${file}${file.endsWith('.zstd') ? ` (Zstandard; print it with: ${unzstd(file)})` : ''}; do not guess.`,
    steer: (pct) => `[self-compact] Context ${pct}%. Call compact_now at the next safe step, once the current edit or command is complete; work resumes at next_step by itself. You judge the moment: first finish a step whose details a summary would lose (a debugging loop, a comparison with values just measured). Open questions, running background jobs and unsent drafts are not reasons to wait: write them verbatim in pending.`,
    failedResume: (reason, next) => `[self-compact] compact_now did not run (${reason}). Nothing was compacted and the full context is still here. Do not call compact_now again until the next reminder; continue the task now.\nNext step: ${next}`,
    stale: '[self-compact] The queued compact_now expired (several tool calls followed, so the handoff no longer reflects the current state) and was dropped. To still compact, call compact_now again with the latest state.',
    scheduled: (pct, used, file) => `compact_now: scheduled at ${pct}% (${used} tokens).\nhandoff: ${file}\nEnd this turn now with one short line and call no more tools. The compaction runs as soon as the agent is idle and work resumes from your next_step automatically.`,
    duplicate: (node) => `compact_now: a compaction is already scheduled (node "${node}"); nothing new was queued.`,
    denySub: 'compact_now denied: only the main session compacts; subagents stay short instead.',
    denyMissing: (fields) => `compact_now denied: missing required field(s) ${fields}. Call it again with the complete handoff.`,
    denyWrite: (msg) => `compact_now denied: the handoff file could not be written (${msg}). Nothing was scheduled.`,
    denyEngine: (probes) => `compact_now denied: this session has no compaction engine (${probes}). The standard, ptc and cordis presets carry one; the minimal preset does not.`,
    description: [
      'Compact your own context in the middle of a long task. The call queues: the host compacts after this turn ends, then you resume at next_step automatically.',
      'Use it at the end of a finished step when a long stretch of work remains, when a [self-compact] line asks for it, or when the user asks. You judge the moment: not inside a debugging loop, a half-done edit, or work on numbers or text that exist only in this conversation. A finished task needs no call: a quiet session is compacted without you.',
      'It is refused while the context is too close to its post-compaction size. user_requested: set true only when the user\'s latest message explicitly asked to compact now (any wording); it bypasses that floor. Never set it on your own judgment.',
      'standing_orders: the user\'s rules, permissions and preferences in their words. pending: each running task, draft, open question or awaited reply, verbatim, and how it reports. language: the rules this session actually uses (chat language, one rule per output channel).',
      'After "scheduled", end the turn with one line and call no more tools.',
    ].join('\n'),
    params: {
      node: 'Where the work stands, in one sentence, e.g. "plan written -> start implementation".',
      next_step: 'The first concrete action after compaction, as an instruction to yourself.',
      user_requested: 'Set true only when the user\'s latest message explicitly asked to compact now; bypasses the floor.',
      objective: 'Goal of the whole task, one or two sentences.',
      standing_orders: 'The user\'s "don\'t/must" rules, permissions and preferences, verbatim.',
      decisions: 'Decisions taken, each with its reason.',
      artifacts: 'Files, branches, URLs and IDs produced, with paths.',
      pending: 'Every open item (running agents, drafts awaiting approval, awaited replies) and how it reports back.',
      done: 'Finished work worth naming.',
      drop: 'Threads explicitly dropped.',
      lessons: 'What failed and why, one line each, so it is not retried.',
      language: 'Language rules this session uses: {"chat": "<conversation language as the user set it>", "outputs": ["<one rule per channel: code, commit, PR, spec, outgoing text>"]}.',
    },
  },
  zh: {
    judge: [
      '会话现在安静，上下文已经很大。请判断现在是不是压缩的合适节点。用文字回答，不要调用任何工具；用户看不到这次问答。',
      '只问一件事：下一步如果只靠一份好的摘要加磁盘上的文件来做，会不会比带着完整上下文做得差？',
      '一块工作已收尾、任务已完成，或下一步能从摘要开始时，回答 COMPACT。以下都不是等待的理由：有问题或草稿在等用户（你的最后一条消息会原样保留）；后台任务在跑，而它的结果可以单独看懂；没有或只剩一点工作（下一条消息仍要为整个上下文付费）。',
      '下一步要用到只存在于当前上下文、摘要会丢的细节时，回答 WAIT：调试循环进行中、假设还没验证；改动只做到一半；马上要拿结果和刚量出的一批数值逐项对照；一份长文本正逐轮修改，又没有存成文件。',
      '第一行只写 COMPACT 或 WAIT，接 ": " 和一句话理由。回答 COMPACT 时，再给自己写最多 15 行备忘，压缩后会原样交还给你：做到哪了、下一步是什么，以及摘要可能写糊的路径、数值、ID、报错原文和用户规则。',
    ].join('\n'),
    quiet: '[self-compact] 会话安静时压缩过上下文。',
    quietHandoff: (file) => `上一份交接单：${file}。`,
    quietNotes: '你在压缩前写给自己的备忘，原文：',
    historySearch: '需要压缩前的路径、数值或报错原文时，用 session_event_search 查本会话，不要猜。',
    historyFile: (file) => `需要压缩前的路径、数值或报错原文时，在完整历史 ${file} 里查${file.endsWith('.zstd') ? `（Zstandard 压缩，输出命令：${unzstd(file)}）` : ''}，不要猜。`,
    steer: (pct) => `[self-compact] 上下文 ${pct}%。当前这处编辑或这条命令一完成，就在下一个安全步骤调用 compact_now；压完会自动按 next_step 接着做。时机由你判断：如果这一步要用到摘要会丢的细节（调试循环、和刚量出的数值对照），先把它做完。没答的问题、在跑的后台任务、没发的草稿都不是等待的理由：逐字写进 pending。`,
    failedResume: (reason, next) => `[self-compact] compact_now 未执行（${reason}）。上下文没有压缩，内容都还在。下次提醒之前不要再调用 compact_now，现在继续任务。\n下一步：${next}`,
    stale: '[self-compact] 排队的 compact_now 已过期（之后又调用了多个工具，交接单不再反映当前状态），已丢弃。若仍要压缩，请用最新状态重新调用 compact_now。',
    scheduled: (pct, used, file) => `compact_now：已排队（上下文 ${pct}%，${used} tokens）。\n交接单：${file}\n现在用一行话收尾本轮，不要再调用任何工具。agent 空闲后立即压缩，并自动按 next_step 续接。`,
    duplicate: (node) => `compact_now：已有一个排队中的压缩（节点「${node}」），没有新排队。`,
    denySub: 'compact_now 未执行：只有主会话压缩；子代理应保持短小。',
    denyMissing: (fields) => `compact_now 未执行：缺少必填字段 ${fields}。补全交接后重新调用。`,
    denyWrite: (msg) => `compact_now 未执行：交接单写入失败（${msg}），没有排队。`,
    denyEngine: (probes) => `compact_now 未执行：本会话没有压缩引擎（${probes}）。standard、ptc、cordis 预设带引擎，minimal 不带。`,
    description: [
      '在长任务中途压缩你自己的上下文。调用只排队：本轮结束后宿主压缩，随后自动按 next_step 续接。',
      '什么时候用：一个步骤做完、后面还有一大段工作时；[self-compact] 提示要求时；用户要求时。时机由你判断：调试循环中途、改动做到一半、或正在处理只存在于对话里的数值或文本时不要压。任务做完了不用调用：会话安静下来会自动压缩。',
      '上下文离压缩后的大小太近时会被拒绝。user_requested：只有用户最新的消息明确要求现在压缩（任何说法）时才填 true，可越过这个下限；不要凭自己的判断填。',
      'standing_orders 填用户的规则、授权、偏好原话；pending 逐字列每个在跑任务、草稿、没答的问题、等外部回复的事及回报方式；language 填本会话实际在用的语言约定（对话语言，各输出渠道一条）。',
      '收到「已排队」后用一行话收尾本轮，不要再调用任何工具。',
    ].join('\n'),
    params: {
      node: '做到哪了，一句话，如"plan 已落盘 → 开始实现"。',
      next_step: '压缩后的第一步具体动作，写成给自己的指令。',
      user_requested: '仅当用户最新消息明确要求现在压缩时填 true，可越过下限。',
      objective: '整个任务的目标，一两句。',
      standing_orders: '用户的"不要/必须"、授权、偏好，原话。',
      decisions: '已定决定，每条带理由。',
      artifacts: '产物：文件、分支、URL、ID，带路径。',
      pending: '每个未完成项（在跑的 agent、待批准草稿、等外部回复）及回报方式。',
      done: '值得一提的已完成工作。',
      drop: '明确丢弃的支线。',
      lessons: '试过不行的做法及原因，每条一行，免得重试。',
      language: '本会话在用的语言约定：{"chat": "<用户设定的对话语言>", "outputs": ["<每个渠道一条：代码、commit、PR、spec、对外文字>"]}。',
    },
  },
};

/** A command that works wherever dsh does; `zstd` itself is often missing. */
function unzstd(file) {
  return `node -e "process.stdout.write(require('zlib').zstdDecompressSync(require('fs').readFileSync(process.argv[1])))" "${file}"`;
}

/**
 * Strings for one UI language.
 * @param {string} language - 'en' or 'zh'.
 * @returns {object} string table.
 */
export function strings(language) {
  return STRINGS[language === 'zh' ? 'zh' : 'en'];
}
