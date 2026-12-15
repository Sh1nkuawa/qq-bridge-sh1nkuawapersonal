// [13] 沉睡前观察时长的单一来源：缺省/0/180000/300000/关闭 行为一致
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const now = Date.now();
const fresh = { lastIncomingAt: now, preSleepWaitSatisfiedAt: 0, preSleepWaitObservedAt: 0, recentMessages: [] };
const quiet3m = { ...fresh, lastIncomingAt: now - 200000 };

// 缺省 → 180000（刚说过话时仍要观察）
{
  const h = await bridgeHarness({ config: { socialV2: { wake: { preSleepWaitEnabled: true } } } });
  try {
    assert.equal(h.preSleepWaitMsCfg(), 180000, '缺省应为 180000');
    assert.equal(h.preSleepWaitBlockedV2(fresh), true, '刚说过话应阻止收尾');
    assert.equal(h.preSleepWaitBlockedV2(quiet3m), false, '已安静 200s 应放行');
  } finally { await h.close(); }
}
// 0 → 明确不做观察，不再被 300000 顶回去
{
  const h = await bridgeHarness({ config: { socialV2: { wake: { preSleepWaitEnabled: true, preSleepWaitMs: 0 } } } });
  try {
    assert.equal(h.preSleepWaitMsCfg(), 0, '0 必须保留（不能被 || 默认吃掉）');
    assert.equal(h.preSleepWaitBlockedV2(fresh), false, '0=不做观察，刚说话也可收尾');
  } finally { await h.close(); }
}
// 180000 → 3 分钟
{
  const h = await bridgeHarness({ config: { socialV2: { wake: { preSleepWaitEnabled: true, preSleepWaitMs: 180000 } } } });
  try {
    assert.equal(h.preSleepWaitBlockedV2(fresh), true);
    assert.equal(h.preSleepWaitBlockedV2(quiet3m), false);
  } finally { await h.close(); }
}
// 300000 → 5 分钟（3.3 分钟还不放行）
{
  const h = await bridgeHarness({ config: { socialV2: { wake: { preSleepWaitEnabled: true, preSleepWaitMs: 300000 } } } });
  try {
    assert.equal(h.preSleepWaitBlockedV2(quiet3m), true, '3.3 分钟 < 5 分钟应仍阻止');
  } finally { await h.close(); }
}
// 关闭观察
{
  const h = await bridgeHarness({ config: { socialV2: { wake: { preSleepWaitEnabled: false, preSleepWaitMs: 300000 } } } });
  try {
    assert.equal(h.preSleepWaitBlockedV2(fresh), false, '关闭观察时应放行');
  } finally { await h.close(); }
}
console.log('全部通过：preSleep 时长五种配置一致（13）');
