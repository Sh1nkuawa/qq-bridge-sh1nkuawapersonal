// AGY 精简 prompt 的离线回归（契约 §10 · AGY 侧 2026-12-09 请求）
//
// 失败方式很"静"：拼漏了不会报错，只会在群里表现为"答非所问 / 回 0 条 / 不回人"。
// 三个必须钉住的点：
//   1. 典型一轮 < 8192 字节（否则又要落盘，白做）
//   2. 快照 + 值守说明必须在（模型靠这两个知道"该回谁""怎么回"）
//   3. 印象只留本轮在场者、话题只留活跃几条（否则又膨胀回去）

import assert from 'node:assert/strict';
import {
  AGY_SLIM_BEHAVIOR,
  AGY_SLIM_OVERRIDE,
  composeAgySlimPrompt,
  slimImpressions,
  slimTopics
} from '../src/agy-slim-prompt.js';
import { AGY_PROMPT_SPILL_BYTES } from '../src/agy-prompt.js';

let n = 0;
const ok = (name, fn) => { fn(); n += 1; console.log(`  ✅ ${name}`); };

const SNAP = {
  messages: Array.from({ length: 12 }, (_, i) => ({ seq: i + 1, from: '梅川', text: '今天吃什么好呢'.repeat(6), time: '12:0' + i })),
  recent: [],
  unreadCount: 18,
  includedUnreadCount: 12,
  readThroughSeq: 12,
  partial: true,
  skippedOlder: 6
};

const bigInput = {
  roleName: '猫娘侍从',
  token: 'a'.repeat(32),
  stateBits: ['群 541026885', '在场 8 人'],
  wakeText: '【当前唤醒】atMention；未读 18 条；下次唤醒条件：潜水',
  present: Array.from({ length: 8 }, (_, i) => `- 群友${i}（userId 1000${i}）`),
  memory: [
    ...Array.from({ length: 4 }, (_, i) => `- 话题${i}：昨天聊到的那件事（${i * 10}分钟前）`),
    ...Array.from({ length: 6 }, (_, i) => `- 群友${i}：爱发图、嘴硬`)
  ],
  snapshot: SNAP
};

console.log('体积与必备内容：');

ok('★★ 最坏情况（12 条长消息 + 8 人在场 + 4 话题 + 6 印象）仍 < 8192 字节', () => {
  const out = composeAgySlimPrompt(bigInput);
  const bytes = Buffer.byteLength(out, 'utf8');
  assert.ok(bytes < AGY_PROMPT_SPILL_BYTES, `实际 ${bytes} 字节，超过落盘阈值`);
  console.log(`     （实测 ${bytes} 字节，阈值 ${AGY_PROMPT_SPILL_BYTES}）`);
});

ok('★★ 快照与值守说明都在（模型靠它们知道回谁、怎么回）', () => {
  const out = composeAgySlimPrompt(bigInput);
  assert.ok(out.includes('【本次消息快照】'), '缺快照');
  assert.ok(out.includes('agy-reply-and-wait.mjs'), '缺"怎么把话送回去"');
  assert.ok(out.includes('没有 MCP 工具'), '缺"不要调 qq_*"的说明');
});

ok('★ 会话令牌在里面（没有它调不了 agy-api）', () => {
  assert.ok(composeAgySlimPrompt(bigInput).includes(bigInput.token));
});

ok('★ 顺序：值守说明在最后（覆盖前面的工具说明）', () => {
  const out = composeAgySlimPrompt(bigInput);
  assert.ok(out.trimEnd().endsWith(AGY_SLIM_OVERRIDE.trimEnd()), '覆盖说明必须是最后一段');
});

console.log('\n瘦身规则：');

ok('★★ 印象只留本轮在场的人', () => {
  const imps = { 梅川: { traits: ['爱发图', '嘴硬', '第三个不该出现'], interactionCount: 9 }, 路人甲: { traits: ['没在场'] } };
  const lines = slimImpressions(imps, { speakers: ['梅川'], max: 6 });
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes('梅川'));
  assert.ok(!lines[0].includes('第三个不该出现'), '每人最多 2 个标签');
  assert.ok(!lines.join('').includes('路人甲'));
});

ok('★ 没给 speakers 时退回"最近 N 个"（不能把印象整段丢掉）', () => {
  const imps = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`群友${i}`, { traits: ['x'] }]));
  assert.equal(slimImpressions(imps, { max: 6 }).length, 6);
});

ok('★★ 话题只留最近几条活跃的，搁置的丢掉', () => {
  const now = 10_000_000;
  const topics = [
    { text: '很久以前的话题', lastMentionAt: now - 5 * 3600_000 },
    { text: '刚聊的 A', lastMentionAt: now - 60_000 },
    { text: '刚聊的 B', lastMentionAt: now - 120_000, pendingQuestion: '要问吗' },
    { text: 'C', lastMentionAt: now - 180_000 },
    { text: 'D', lastMentionAt: now - 240_000 },
    { text: 'E', lastMentionAt: now - 300_000 }
  ];
  const lines = slimTopics(topics, { max: 4, now });
  assert.equal(lines.length, 4, '取最近 4 条活跃的');
  assert.ok(!lines.join('').includes('很久以前'));
  assert.ok(lines.some((l) => l.includes('要问吗')), 'pendingQuestion 要保留');
});

console.log(`\n全部通过：${n} 项断言组`);
