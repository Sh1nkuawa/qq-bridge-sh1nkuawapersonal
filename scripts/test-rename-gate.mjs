// [02] 冒名改名片守卫：身份未知不写、非普通群员不写、受 enabled/群范围/干跑约束、并发只写一次
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let pass = 0;
const ok = (name, fn) => { fn(); pass += 1; console.log('  ok -', name); };

async function makeHarness(admin, botImpl) {
  const h = await bridgeHarness({ config: { socialV2: { admin } } });
  const calls = [];
  h.bot.request = async (action, params) => {
    calls.push({ action, params });
    return botImpl(action, params);
  };
  return { h, calls };
}

const NAME = '哦鲸小助手';
const msg = { sender: NAME, userId: '999', isOwner: false };
const allowed = { enabled: true, dryRun: false };

// 1. memberInfo 超时 / 抛错 → 不写
{
  const { h, calls } = await makeHarness(allowed, async (action) => {
    if (action === 'get_group_member_info') throw new Error('timeout');
    return { status: 'ok', data: {} };
  });
  try {
    await h.guardImpersonatorRename('group:456', msg);
    const writes = calls.filter((c) => c.action === 'set_group_card');
    assert.equal(writes.length, 0, '查询超时必须零写');
  } finally { await h.close(); }
}
// 2. 空响应 / 非 ok → 不写
for (const resp of [{ status: 'failed', data: {} }, { status: 'ok', data: {} }, { status: 'ok', data: { role: '' } }]) {
  const { h, calls } = await makeHarness(allowed, async () => resp);
  try {
    await h.guardImpersonatorRename('group:456', msg);
    assert.equal(calls.filter((c) => c.action === 'set_group_card').length, 0, '空响应/无 role 必须零写');
  } finally { await h.close(); }
}
// 3. 管理员 / 群主 → 不写（也不能调用写接口）
for (const role of ['admin', 'owner']) {
  const { h, calls } = await makeHarness(allowed, async (action) => {
    if (action === 'get_group_member_info') return { status: 'ok', data: { role } };
    return { status: 'ok', data: {} };
  });
  try {
    await h.guardImpersonatorRename('group:456', msg);
    assert.equal(calls.filter((c) => c.action === 'set_group_card').length, 0, `${role} 必须零写`);
  } finally { await h.close(); }
}
// 4. 群管理关闭 → 不写（且不查身份）
{
  const { h, calls } = await makeHarness({ enabled: false, dryRun: false }, async (action) => {
    if (action === 'get_group_member_info') return { status: 'ok', data: { role: 'member' } };
    return { status: 'ok', data: {} };
  });
  try {
    await h.guardImpersonatorRename('group:456', msg);
    assert.equal(calls.length, 0, '关闭群管理后应完全不调用');
  } finally { await h.close(); }
}
// 5. 群不在 admin 范围 → 不写
{
  const { h, calls } = await makeHarness({ enabled: true, dryRun: false, groupIds: ['999'] }, async (action) => {
    if (action === 'get_group_member_info') return { status: 'ok', data: { role: 'member' } };
    return { status: 'ok', data: {} };
  });
  try {
    await h.guardImpersonatorRename('group:456', msg);
    assert.equal(calls.length, 0, '不在群管理范围应不调用');
  } finally { await h.close(); }
}
// 6. 干跑 → 查身份但不写
{
  const { h, calls } = await makeHarness({ enabled: true, dryRun: true }, async (action) => {
    if (action === 'get_group_member_info') return { status: 'ok', data: { role: 'member' } };
    return { status: 'ok', data: {} };
  });
  try {
    await h.guardImpersonatorRename('group:456', msg);
    assert.equal(calls.filter((c) => c.action === 'set_group_card').length, 0, '干跑不能写');
  } finally { await h.close(); }
}
// 7. 普通成员 → 写一次；重复事件 → 不再写
{
  const { h, calls } = await makeHarness(allowed, async (action) => {
    if (action === 'get_group_member_info') return { status: 'ok', data: { role: 'member' } };
    return { status: 'ok', data: {} };
  });
  try {
    await h.guardImpersonatorRename('group:456', msg);
    const writes1 = calls.filter((c) => c.action === 'set_group_card');
    assert.equal(writes1.length, 1, '普通成员应写一次');
    assert.equal(writes1[0].params.card, '冒名·鲸小助手');
    await h.guardImpersonatorRename('group:456', msg);
    assert.equal(calls.filter((c) => c.action === 'set_group_card').length, 1, '重复事件不得再写');
  } finally { await h.close(); }
}
// 8. 并发重复事件 → 最多一次写
{
  let resolveInfo;
  const gate = new Promise((r) => { resolveInfo = r; });
  const { h, calls } = await makeHarness(allowed, async (action) => {
    if (action === 'get_group_member_info') { await gate; return { status: 'ok', data: { role: 'member' } }; }
    return { status: 'ok', data: {} };
  });
  try {
    const p1 = h.guardImpersonatorRename('group:456', msg);
    const p2 = h.guardImpersonatorRename('group:456', msg);
    resolveInfo();
    await Promise.all([p1, p2]);
    assert.equal(calls.filter((c) => c.action === 'set_group_card').length, 1, '并发重复事件最多写一次');
  } finally { await h.close(); }
}

ok('改名片守卫的全部闸门场景通过', () => {});
console.log(`\n全部通过：${pass} 项`);
