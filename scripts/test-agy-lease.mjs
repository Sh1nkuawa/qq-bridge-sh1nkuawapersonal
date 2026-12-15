// [06] AGY 租约标识与重复退回幂等
import assert from 'node:assert/strict';
import { createAgyTransport, AGY_ERRORS } from '../src/agy-transport.js';

const t = createAgyTransport({ leaseMs: 1000, maxAttempts: 2 });
const turn = t.enqueue({ persona: 'p', key: 'group:1', prompt: 'x' });
const c1 = t.claim({ turnId: turn.turnId, workerId: 'w1' });
assert.equal(c1.ok, true);
assert.ok(c1.turn.leaseId, '认领应返回租约标识');
const lease = c1.turn.leaseId;
// 错租约的 touch / complete 都要拒绝
assert.equal(t.touch({ turnId: turn.turnId, workerId: 'w1', leaseId: 'wrong' }).error, AGY_ERRORS.STALE_LEASE);
assert.equal(t.complete({ turnId: turn.turnId, workerId: 'w1', leaseId: 'wrong' }).error, AGY_ERRORS.STALE_LEASE);
// 正确租约退回
const r1 = t.requeue({ turnId: turn.turnId, workerId: 'w1', leaseId: lease, reason: 'refusal' });
assert.equal(r1.ok, true);
assert.equal(r1.attempts, 1);
// 重复退回：必须拒绝，不加次数、不重复插队
const r2 = t.requeue({ turnId: turn.turnId, workerId: 'w1', leaseId: lease, reason: 'refusal' });
assert.equal(r2.ok, false);
assert.equal(r2.error, AGY_ERRORS.TURN_NOT_CLAIMED);
assert.equal(t.pending('p'), 1, '重复退回不能重复入队');
// 重新认领后，旧租约不能完成
const c2 = t.claim({ turnId: turn.turnId, workerId: 'w2' });
assert.equal(c2.ok, true);
assert.equal(t.complete({ turnId: turn.turnId, workerId: 'w2', leaseId: lease }).error, AGY_ERRORS.STALE_LEASE, '旧租约应失效');
assert.equal(t.complete({ turnId: turn.turnId, workerId: 'w2', leaseId: c2.turn.leaseId }).ok, true, '新租约应成功完成');
console.log('全部通过：AGY 租约与重复退回（06）');
