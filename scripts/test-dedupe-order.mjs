// [11] 重复投递：去重发生在副作用之前；不推进 seq/观察态；返回 duplicate 标记
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const h = await bridgeHarness({ config: { socialV2: { enabled: true } } });
try {
  const key = 'group:456';
  h.appendSocialV2Message(key, '甲', '你好', '你好', false, false, 'm-1', [], '10001', [], false);
  const st = h.getSocialV2State(key);
  const seq1 = st.lastUnreadSeq;
  const unread1 = st.unread.length;
  const at1 = st.lastIncomingAt;
  const r2 = h.appendSocialV2Message(key, '甲', '你好', '你好', false, false, 'm-1', [], '10001', [], false);
  assert.equal(r2?.duplicate, true, '重复投递应带 duplicate 标记');
  assert.equal(st.lastUnreadSeq, seq1, '重复投递不能推进 seq');
  assert.equal(st.unread.length, unread1, '重复投递不能重复入库');
  assert.equal(st.lastIncomingAt, at1, '重复投递不能刷新 lastIncomingAt');
  assert.equal(st.recentMessages.filter((m) => String(m.messageId) === 'm-1').length, 1);
  // 不同 messageId 的相同正文仍然算两条
  h.appendSocialV2Message(key, '甲', '你好', '你好', false, false, 'm-2', [], '10001', [], false);
  assert.equal(st.lastUnreadSeq, seq1 + 1, '新 messageId 应正常入库');
  console.log('全部通过：去重顺序（11）');
} finally { await h.close(); }
