// [10] 发送额度预占/结算共用（send_burst 失败不再因 st/now 作用域 ReferenceError 卡额度）
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const h = await bridgeHarness({ config: { socialV2: { send: { maxSendPerMinute: 2, maxSendPerHour: 0 } } } });
try {
  const st = h.getSocialV2State('group:456');
  const now = 1000000;
  // 预占 2 条（上限 2）→ 第三次被拒
  assert.equal(h.reserveSendQuotaV2(st, 2, now).ok, true);
  assert.equal(st.sendTimes.length, 2);
  assert.equal(h.reserveSendQuotaV2(st, 1, now).ok, false, '满额应拒绝');
  // 全部发送失败 → 退还全部，额度恢复
  h.settleSendQuotaV2(st, now, 2, 0);
  assert.equal(st.sendTimes.length, 0, '全失败应全额退还');
  // 部分成功 → 只保留成功条数的额度
  assert.equal(h.reserveSendQuotaV2(st, 2, now).ok, true);
  h.settleSendQuotaV2(st, now, 2, 1);
  assert.equal(st.sendTimes.length, 1, '部分成功只占成功条数');
  // 成功 1 条后再预占 1 条应成功（上限 2），再预占 1 条应拒绝
  assert.equal(h.reserveSendQuotaV2(st, 1, now).ok, true);
  assert.equal(h.reserveSendQuotaV2(st, 1, now).ok, false);
  console.log('全部通过：发送额度预占/结算（10）');
} finally {
  await h.close();
}
