// AGY 传输层的离线回归：队列、长轮询、租约、重排上限、persona 分区、丢弃
import assert from 'node:assert/strict';
import { AGY_ERRORS, createAgyTransport } from '../src/agy-transport.js';

let n = 0;
const ok = (name, fn) => { fn(); n += 1; console.log(`  ✅ ${name}`); };
const acount = async (name, fn) => { await fn(); n += 1; console.log(`  ✅ ${name}`); };

const mk = (over = {}) => createAgyTransport({ leaseMs: 1000, maxAttempts: 2, ...over });

console.log('入队与取活：');

await acount('★ 入队后能被 wait 立刻取到（返回队首）', async () => {
  const t = mk();
  const turn = t.enqueue({ persona: '小鲸鱼', key: 'group:1', prompt: 'P1' });
  assert.equal(turn.persona, '小鲸鱼');
  assert.equal(turn.prompt, 'P1');
  assert.equal(turn.attempts, 0);
  const got = await t.wait({ persona: '小鲸鱼', timeoutMs: 1000 });
  assert.equal(got.turnId, turn.turnId);
});

await acount('★ 空队列的 wait 会挂起到超时并返回 null（不是错误）', async () => {
  const t = mk();
  const t0 = Date.now();
  const got = await t.wait({ persona: '小鲸鱼', timeoutMs: 60 });
  assert.equal(got, null);
  assert.ok(Date.now() - t0 >= 40, '应该真的等了一下');
});

await acount('★★ 非值班者的 wait 立刻返回 idle（不占队列、不阻塞）', async () => {
  const t = mk();
  t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'x' });
  const got = await t.wait({ persona: '猫娘侍从', onDuty: '小鲸鱼', timeoutMs: 5000 });
  assert.equal(got.idle, true);
  assert.equal(got.reason, AGY_ERRORS.NOT_ON_DUTY);
});

await acount('新入队会唤醒正在挂起的 worker（长轮询语义）', async () => {
  const t = mk();
  const p = t.wait({ persona: '小鲸鱼', timeoutMs: 5000 });
  setTimeout(() => t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'late' }), 30);
  const got = await p;
  assert.ok(got && got.prompt === 'late');
});

console.log('\n认领与租约：');

ok('★ claim 后从队列移除并给租约', () => {
  const t = mk();
  const turn = t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'x' });
  const r = t.claim({ turnId: turn.turnId, persona: '小鲸鱼', workerId: 'w1' });
  assert.equal(r.ok, true);
  assert.ok(r.leaseUntil > Date.now());
  assert.equal(t.pending('小鲸鱼'), 0);
});

ok('★ 重复 claim → already-claimed（幂等保护）', () => {
  const t = mk();
  const turn = t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'x' });
  t.claim({ turnId: turn.turnId, workerId: 'w1' });
  const r2 = t.claim({ turnId: turn.turnId, workerId: 'w2' });
  assert.equal(r2.ok, false);
  assert.equal(r2.error, AGY_ERRORS.ALREADY_CLAIMED);
  assert.equal(r2.http, 409);
});

ok('★ 不存在的 turnId → turn-not-found（404）', () => {
  const t = mk();
  const r = t.claim({ turnId: 't-nope', workerId: 'w1' });
  assert.equal(r.http, 404);
  assert.equal(r.error, AGY_ERRORS.TURN_NOT_FOUND);
});

ok('★ 非值班者 claim → 403 not-on-duty', () => {
  const t = mk();
  const turn = t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'x' });
  const r = t.claim({ turnId: turn.turnId, persona: '猫娘侍从', onDuty: '小鲸鱼' });
  assert.equal(r.http, 403);
  assert.equal(r.error, AGY_ERRORS.NOT_ON_DUTY);
});

ok('★ touch 能续租；没认领就 touch → turn-not-claimed', () => {
  let clock = 1000;
  const t = createAgyTransport({ leaseMs: 500, now: () => clock });
  const turn = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  const bad = t.touch({ turnId: turn.turnId });
  assert.equal(bad.error, AGY_ERRORS.TURN_NOT_CLAIMED);
  t.claim({ turnId: turn.turnId, workerId: 'w1' });
  clock += 400;
  const r = t.touch({ turnId: turn.turnId, workerId: 'w1' });
  assert.equal(r.ok, true);
  assert.equal(r.leaseUntil, clock + 500);
});

console.log('\n完成、重排、回收：');

ok('★ complete 出队', () => {
  const t = mk();
  const turn = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  t.claim({ turnId: turn.turnId, workerId: 'w1' });
  const r = t.complete({ turnId: turn.turnId, workerId: 'w1' });
  assert.equal(r.ok, true);
  assert.equal(t.pending('p'), 0);
});

ok('★ 没认领就 complete → turn-not-claimed', () => {
  const t = mk();
  const turn = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  const r = t.complete({ turnId: turn.turnId });
  assert.equal(r.error, AGY_ERRORS.TURN_NOT_CLAIMED);
});

ok('★ requeue 回队首，attempts+1', () => {
  const t = mk();
  const turn = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  t.claim({ turnId: turn.turnId, workerId: 'w1' });
  const r = t.requeue({ turnId: turn.turnId, reason: 'refusal' });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1);
  assert.equal(t.pending('p'), 1);
});

ok('★★ 超过 maxAttempts 就丢弃（绝不无限重试）', () => {
  const t = mk();
  const turn = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  for (let i = 0; i < 2; i += 1) {
    t.claim({ turnId: turn.turnId, workerId: 'w1' });
    t.requeue({ turnId: turn.turnId, reason: 'refusal' });
  }
  t.claim({ turnId: turn.turnId, workerId: 'w1' });
  const r = t.requeue({ turnId: turn.turnId, reason: 'refusal' });
  assert.equal(r.ok, false);
  assert.equal(r.error, AGY_ERRORS.REQUEUED_TOO_MANY);
  assert.equal(t.pending('p'), 0, '丢弃后不该还在队列里');
});

ok('★★ 租约超时 → sweep 自动重排（且 attempts 递增）', () => {
  let clock = 10_000;
  const t = createAgyTransport({ leaseMs: 1000, now: () => clock });
  const turn = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  t.claim({ turnId: turn.turnId, workerId: 'w1' });
  clock += 1500;                     // 越过租约
  const swept = t.sweep();
  assert.equal(swept.length, 1);
  assert.equal(swept[0].requeued, true);
  assert.equal(t.pending('p'), 1, '应该回到队列等下一个 worker');
  const again = t.claim({ turnId: turn.turnId, workerId: 'w2' });
  assert.equal(again.ok, true);
  assert.equal(again.turn.attempts, 1);
});

console.log('\n边界：');

ok('队列超长丢最旧（maxQueue）', () => {
  const t = createAgyTransport({ maxQueue: 3 });
  const ids = [];
  for (let i = 0; i < 5; i += 1) ids.push(t.enqueue({ persona: 'p', key: 'g', prompt: `p${i}` }).turnId);
  assert.equal(t.pending('p'), 3);
  const st = t.status();
  assert.equal(st.stats.dropped, 2);
});

ok('status 给出队列/租约/统计', () => {
  const t = mk();
  t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'x' });
  t.enqueue({ persona: '猫娘侍从', key: 'g', prompt: 'y' });
  const st = t.status({ onDuty: '小鲸鱼' });
  assert.equal(st.transport, 'agy');
  assert.equal(st.onDuty, '小鲸鱼');
  assert.equal(st.queue['小鲸鱼'], 1);
  assert.equal(st.queue['猫娘侍从'], 1);
  assert.equal(st.leaseSec, 1);
  assert.equal(st.version, 1);
});

await acount('persona 分区互不串（小鲸鱼的活不会被猫娘取走）', async () => {
  const t = mk();
  t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'A' });
  const got = await t.wait({ persona: '猫娘侍从', timeoutMs: 50 });
  assert.equal(got, null, '猫娘不该拿到小鲸鱼的活');
  assert.equal(t.pending('小鲸鱼'), 1);
});

console.log('\n长 prompt 落盘与换班清理（2026-11-25 新增）：');

await acount('★ setPrompt 能改未认领回合的 prompt（落盘后用）', async () => {
  const t = mk();
  const turn = t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: '长'.repeat(20000) });
  const r = t.setPrompt({ turnId: turn.turnId, prompt: '短提示 + 文件路径' });
  assert.equal(r.ok, true);
  assert.equal(r.turn.prompt, '短提示 + 文件路径');
  // worker 取到的必须是改过的版本（否则落盘等于白做）
  const got = await t.wait({ persona: '小鲸鱼', timeoutMs: 100 });
  assert.equal(got.prompt, '短提示 + 文件路径');
});

ok('★★ setPrompt 不能改已认领的回合（worker 手里已经是旧 prompt）', () => {
  const t = mk();
  const turn = t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'x' });
  t.claim({ turnId: turn.turnId, workerId: 'w1' });
  const r = t.setPrompt({ turnId: turn.turnId, prompt: 'y' });
  assert.equal(r.ok, false);
  assert.equal(r.http, 409);
  assert.equal(r.error, AGY_ERRORS.ALREADY_CLAIMED);
});

ok('★ setPrompt 不存在的回合 → 404', () => {
  const t = mk();
  const r = t.setPrompt({ turnId: 't-nope', prompt: 'y' });
  assert.equal(r.http, 404);
  assert.equal(r.error, AGY_ERRORS.TURN_NOT_FOUND);
});

ok('★★ 换班：dropUnclaimed 只丢指定人格的未认领回合（已认领/别人不动）', () => {
  const t = mk();
  const old1 = t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'a' });
  const old2 = t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'b' });
  const other = t.enqueue({ persona: '猫娘侍从', key: 'g', prompt: 'c' });
  const claimed = t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'd' });
  t.claim({ turnId: claimed.turnId, workerId: 'w1' });
  const dropped = t.dropUnclaimed({ persona: '小鲸鱼' });
  const ids = dropped.map((x) => x.turnId).sort();
  assert.deepEqual(ids, [old1.turnId, old2.turnId].sort());
  assert.equal(t.pending('小鲸鱼'), 0, '旧人格的待办应该清空');
  assert.equal(t.pending('猫娘侍从'), 1, '别的人格不能被误伤');
  assert.equal(t.claim({ turnId: other.turnId, persona: '猫娘侍从', workerId: 'w2' }).ok, true, '别的人格的回合应仍可认领');
  // 被认领的那条仍在（worker 手里还有活，让它自然地 complete/超时）
  assert.equal(t.touch({ turnId: claimed.turnId, workerId: 'w1' }).ok, true);
});

ok('★★ 值班者掉线：dropUnclaimed 只丢"老于阈值"的回合', () => {
  let clock = 100_000;
  const t = createAgyTransport({ now: () => clock });
  const oldTurn = t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'old' });
  clock += 60_000;
  const fresh = t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'fresh' });
  const dropped = t.dropUnclaimed({ persona: '小鲸鱼', olderThanMs: 30_000 });
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].turnId, oldTurn.turnId);
  assert.equal(t.pending('小鲸鱼'), 1, '新鲜的回合不能被误丢');
  assert.ok(fresh.turnId);
});

await acount('★★ enqueue({notify:false}) 不叫醒 worker；改写后再 wake 拿到的是**改写后**的 prompt', async () => {
  const t = mk();
  // worker 已经挂在长轮询上（真实 worker 常态）
  const pending = t.wait({ persona: '小鲸鱼', timeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 10));
  const turn = t.enqueue({ persona: '小鲸鱼', key: 'g', prompt: 'X'.repeat(20000), notify: false });
  // 改写（模拟桥接落盘后换成短提示）
  t.setPrompt({ turnId: turn.turnId, prompt: '短提示：请读 state/agy-context-xxx.md' });
  assert.equal(t.pending('小鲸鱼'), 1, '入队了但还没叫醒');
  t.wake('小鲸鱼');
  const got = await pending;
  assert.equal(got.turnId, turn.turnId);
  assert.equal(got.prompt, '短提示：请读 state/agy-context-xxx.md', 'worker 必须拿到改写后的短提示，而不是 20KB 原文 ✗');
});

ok('★★ complete 带 atUserId 会留在回合上（@人用）；脏值当没传', () => {
  const t = mk();
  const good = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  t.claim({ turnId: good.turnId, workerId: 'w1' });
  const r1 = t.complete({ turnId: good.turnId, workerId: 'w1', atUserId: '123456789' });
  assert.equal(r1.ok, true);
  assert.equal(r1.turn.atUserId, '123456789');

  const dirty = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  t.claim({ turnId: dirty.turnId, workerId: 'w1' });
  const r2 = t.complete({ turnId: dirty.turnId, workerId: 'w1', atUserId: 'abc@123' });
  assert.equal(r2.turn.atUserId, null, '脏值不能透传到 at 段');

  const none = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  t.claim({ turnId: none.turnId, workerId: 'w1' });
  assert.equal(t.complete({ turnId: none.turnId, workerId: 'w1' }).turn.atUserId, null);
});

ok('★★ dropTurn：租约超时改走 DSH 时要把那条回合**从队列拿掉**（否则 worker 清醒后双发）', () => {
  let clock = 50_000;
  const t = createAgyTransport({ leaseMs: 1000, now: () => clock });
  const turn = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  t.claim({ turnId: turn.turnId, workerId: 'w1' });
  clock += 1500;
  // 模拟 sweep 的"首次超时 → 重排"：先超时让它回队列
  const swept = t.sweep();
  assert.equal(swept[0].requeued, true);
  assert.equal(t.pending('p'), 1);
  // 桥接拿到这条判"worker 卡住"⇒ 丢掉它
  const r = t.dropTurn(swept[0].turnId);
  assert.equal(r.ok, true);
  assert.equal(t.pending('p'), 0, '丢掉后队列里不能再有它');
  // 幂等：再丢一次是 404，不抛
  assert.equal(t.dropTurn(swept[0].turnId).ok, false);
});

ok('★★ 首次租约到期时**已有新 worker 在等活** ⇒ hasWaiter=true 且回合真的派给了它（防连坐）', async () => {
  // 场景（契约 §10 · AGY 侧 2026-12-13 实测）：Antigravity 崩溃 ⇒ 旧会话留下孤儿 claimed 回合；
  // 侧车拉起新会话开始 wait；5 分钟租约到期时**不能**同一刻丢掉 + 降级，要让它先接一次。
  let clock = 50_000;
  const t = createAgyTransport({ leaseMs: 1000, now: () => clock });
  const turn = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  t.claim({ turnId: turn.turnId, workerId: 'old-session' });
  // 新会话挂了长轮询（旧会话已崩，不会再来）
  const waiting = t.wait({ persona: 'p', workerId: 'new-session', timeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 10));
  clock += 1500;
  const swept = t.sweep();
  assert.equal(swept[0].requeued, true);
  assert.equal(swept[0].hasWaiter, true, '应报告"有人等着接盘"');
  assert.equal(swept[0].attempts, 1);
  // 关键：那个等活的会话**真的拿到了**这条回合（桥接看到 hasWaiter 就不会丢它）
  const got = await waiting;
  assert.equal(got?.turnId, turn.turnId, '新 worker 必须能接到重排后的回合');
  // notifyWaiters 只是把回合"递"给它，正式认领仍要调 claim（真实 worker 就是这么做的）
  const claimed = t.claim({ turnId: got.turnId, workerId: 'new-session' });
  assert.equal(claimed.ok, true, '新会话必须能认领成功（旧会话的 claim 已随重排清掉）');
  assert.equal(t.pending('p'), 0, '被认领走后队列里不该再有');
});

ok('★★ 首次租约到期但**没人在等** ⇒ hasWaiter=false（这时才该丢+降级走 DSH）', () => {
  let clock = 50_000;
  const t = createAgyTransport({ leaseMs: 1000, now: () => clock });
  const turn = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  t.claim({ turnId: turn.turnId, workerId: 'w1' });
  clock += 1500;
  const swept = t.sweep();
  assert.equal(swept[0].requeued, true);
  assert.equal(swept[0].hasWaiter, false);
});

ok('★ 重排到上限（第 3 次到期，attempts 3 > maxAttempts 2）⇒ 不再重排，报 requeued-too-many', () => {
  let clock = 50_000;
  const t = createAgyTransport({ leaseMs: 1000, now: () => clock });
  const turn = t.enqueue({ persona: 'p', key: 'g', prompt: 'x' });
  for (let round = 1; round <= 2; round += 1) {
    t.claim({ turnId: turn.turnId, workerId: `w${round}` });
    clock += 1500;
    const r = t.sweep()[0];
    assert.equal(r.requeued, true, `第 ${round} 次到期应重排`);
    assert.equal(r.attempts, round);
  }
  t.claim({ turnId: turn.turnId, workerId: 'w3' });
  clock += 1500;
  const third = t.sweep()[0];
  assert.equal(third.requeued, false, '第三次到期应丢弃而不是重排');
  assert.equal(third.error, 'requeued-too-many');
});

console.log(`\n全部通过：${n} 项断言组`);
