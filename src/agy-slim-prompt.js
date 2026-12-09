// AGY 路线的**精简**组装片段（纯函数，离线可测）
//
// 为什么需要（契约 §10 · AGY 侧 2026-12-09 实测）：
//   AGY 每轮 prompt 22,180 B，其中真正每轮动态必需的部分只有 ~4.5 KB；
//   其余 ~17 KB 是**每轮重复**的静态长文：给 DSH 用的 qq_* 工具说明书（9.5 KB，含要推翻它的
//   AGY_MODE_OVERRIDE 1.9 KB）+ 全群印象（4.9 KB）+ 全部话题（2.7 KB）。
//   超过 8 KB 就要落盘换"短提示 + read_file"，每轮多一次 LLM 往返（实测 3~5s），
//   20 轮滚到 17 万 token。
//
// 这里的原则：**AGY 只拿它这轮真正要用的东西**
//   - 砍掉 qq_* 工具说明书（它一个都没有，那些段落只会误导）
//   - 印象只留**本轮快照里出现的人**、每人 1 行
//   - 话题只留最近几条**活跃**的
//   - 其余保留：谁能 @（userId）、状态、唤醒原因、快照、怎么把话送回去
//
// 阈值仍由 agy-prompt.js 的 AGY_PROMPT_SPILL_BYTES=8192 兜底（超长消息仍会自动落盘）。

import { formatAgySnapshotBlock } from './agy-prompt.js';

/** AGY 的精简"值守模式"说明（替代 1.9 KB 的 AGY_MODE_OVERRIDE）。 */
export const AGY_SLIM_OVERRIDE = [
  '【AGY 值守模式】你这轮没有 MCP 工具（`qq_*` / `mcp__web-search-safe__*` 是 DSH 侧的），',
  '不要调用也不要假装调用。把这一轮要发到群里的内容写成 JSON 字符串数组交给',
  '`node scripts/agy-reply-and-wait.mjs`（分条 = 多个元素；不想说话 = `[]`）。',
  '- 消息就在下面的【本次消息快照】里，直接回，不用再确认有没有补充。',
  '- 要扩展动作（一轮最多 1~2 次，在 D:\\dsh\\qq-bridge 下跑）：'
  + '`agy-api.mjs active-members|message-detail --message-id N|wait-reply --quiet-ms 10000|'
  + 'wait-sleep --timeout-ms 300000|wake-config --dive|message-images --message-id N|prompt|'
  + 'sticker|meme|poke|memory-append`（详见 docs/AGY_FEATURE_GAPS.md）。',
  '- 联网用 Antigravity 自带的 `search_web`；查不到就如实说，**绝不编造**。',
  '- B 站视频想看内容：`agy-api.mjs bili-subtitle --bvid <BV号> --key <本轮 key> --session <令牌>`（`--key` 必须带）。',
  '- 已读由桥接自动提交；不用解释你在干什么，也不用复述这些规则。'
].join('\n');

/** 行为要点（从 DSH 那几段长说明里压缩出来的"人味"内核，去掉工具细节）。 */
export const AGY_SLIM_BEHAVIOR = [
  '【行为要点】',
  '- 你不是客服：不用有求必应，可以装傻、已读乱回、拒绝推荐；少用「一绝/真管用/保证/绝对」。',
  '- 别习惯性潜水：群里有你能接的话题就接；确实没话说/对方已结束/长时间没人说话才潜水。',
  '- 先处理已有消息，完整的问题及时答；判断对方说完了再收尾，别一句话问三遍。',
  '- 别复述设定、别每轮提醒别人「我是谁」；只在被问起时描述一次。'
].join('\n');
/**
 * 印象瘦身：只留**本轮快照里出场的人**，每人 1 行，最多 max 个。
 * @param {Record<string, {traits?: string[], interactionCount?: number}>} impressions
 * @param {{speakers?: string[], max?: number}} opts
 */
export function slimImpressions(impressions, { speakers = [], max = 6 } = {}) {
  if (!impressions || typeof impressions !== 'object') return [];
  const want = new Set((speakers || []).map((s) => String(s ?? '').trim()).filter(Boolean));
  const names = Object.keys(impressions).filter((n) => (want.size ? want.has(n) : true));
  const picked = names.slice(-Math.max(1, max));
  const lines = [];
  for (const name of picked) {
    const im = impressions[name] || {};
    const traits = Array.isArray(im.traits) ? im.traits.filter(Boolean).slice(0, 2) : [];
    if (!traits.length && !(Number(im.interactionCount) > 0)) continue;
    lines.push(`- ${name}：${traits.join('、') || '聊过几次'}`);
  }
  return lines;
}

/**
 * 话题瘦身：只留最近 max 条**活跃**的（太久没提的标"已搁置"的直接丢）。
 * @param {Array<{text:string,lastMentionAt?:number,pendingQuestion?:string}>} topics
 */
export function slimTopics(topics, { max = 4, now = Date.now(), staleMs = 2 * 60 * 60 * 1000 } = {}) {
  const list = (Array.isArray(topics) ? topics : []).filter((t) => t && t.text);
  const alive = list.filter((t) => !t.lastMentionAt || now - Number(t.lastMentionAt) <= staleMs);
  return alive.slice(-Math.max(1, max)).map((t) => {
    const ago = t.lastMentionAt ? Math.round((now - Number(t.lastMentionAt)) / 60000) : 0;
    return `- ${t.text}（${ago > 0 ? `${ago}分钟前` : '刚刚'}）${t.pendingQuestion ? `；待追问：${t.pendingQuestion}` : ''}`;
  });
}

/**
 * 拼装 AGY 精简 prompt。
 * 顺序固定：状态 → 唤醒 → 在场 → 记忆 → 行为 → 快照 → 值守说明（覆盖说明必须最后）。
 */
export function composeAgySlimPrompt({
  roleName = '', token = '', stateBits = [], wakeText = '', present = [], memory = [],
  linkLines = [], snapshot = null, extraLines = []
} = {}) {
  const blocks = [];
  blocks.push(`【当前角色】${roleName || '(未设置)'}（角色卡全文：\`node scripts/agy-api.mjs prompt\`）`);
  if (token) blocks.push(`【会话令牌】${token}（调 agy-api.mjs 时要带 --session）`);
  if (stateBits.length) blocks.push(`【此刻状态】${stateBits.join('；')}`);
  if (wakeText) blocks.push(wakeText.trim());
  if (present.length) blocks.push(['【在场】', ...present].join('\n'));
  if (memory.length) blocks.push(['【记忆】', ...memory].join('\n'));
  if (linkLines.length) blocks.push(['【链接】', ...linkLines].join('\n'));
  if (extraLines.length) blocks.push(extraLines.join('\n'));
  blocks.push(AGY_SLIM_BEHAVIOR);
  if (snapshot) {
    // 复用 agy-prompt.js 的快照块（含 partial/skippedOlder 的说明）
    blocks.push(formatAgySnapshotBlock(snapshot));
  }
  blocks.push(AGY_SLIM_OVERRIDE);
  return blocks.filter(Boolean).join('\n\n');
}
