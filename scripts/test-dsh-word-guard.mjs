// DSH 违禁词过滤回归测试（注意：同样拆字拼接，源码不含连续 5 字母原文）。
import assert from 'node:assert/strict';
import {
  DSH_BLOCKED_WORD_REPLACEMENT,
  sanitizeDshPayload,
  sanitizeDshText,
  sanitizeMcpToolResult,
  wrapMcpServerWithDshGuard
} from '../src/dsh-word-guard.js';

const BAD = ['iw', 'ara'].join('');
const REP = DSH_BLOCKED_WORD_REPLACEMENT;

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

await test('1. 独立词（任意大小写）均被过滤', () => {
  assert.equal(sanitizeDshText(BAD), REP);
  assert.equal(sanitizeDshText(BAD.toUpperCase()), REP);
  assert.equal(sanitizeDshText('I' + BAD.slice(1)), REP);
  assert.equal(sanitizeDshText(`hello ${BAD} world`), `hello ${REP} world`);
});

await test('2. 中文夹杂、URL、数字、下划线相邻均被过滤', () => {
  assert.equal(sanitizeDshText(`去${BAD}看视频`), `去${REP}看视频`);
  assert.equal(sanitizeDshText(`https://www.${BAD}.tv/video/123`), `https://www.${REP}.tv/video/123`);
  assert.equal(sanitizeDshText(`${BAD}.tv`), `${REP}.tv`);
  assert.equal(sanitizeDshText(`${BAD}123`), `${REP}123`);
  assert.equal(sanitizeDshText(`2026${BAD}`), `2026${REP}`);
  assert.equal(sanitizeDshText(`${BAD}_site`), `${REP}_site`);
});

await test('3. Fujiwara / Hagiwara / Kajiwara 等含子串的合法英文词绝不误伤', () => {
  const safe = 'Fujiwara Chika, Hagiwara Yukiho, Kajiwara, fujiwara, HAGIWARA, kajiwara123';
  assert.equal(sanitizeDshText(safe), safe);
});

await test('4. 混合文本只过滤独立违禁词，保留合法词', () => {
  const input = `Fujiwara 推荐去 https://${BAD}.tv 看，但 Hagiwara 和 Kajiwara 没看${BAD.toUpperCase()}`;
  const expected = `Fujiwara 推荐去 https://${REP}.tv 看，但 Hagiwara 和 Kajiwara 没看${REP}`;
  assert.equal(sanitizeDshText(input), expected);
});

await test('5. sanitizeDshPayload 递归清理文本且跳过图片 base64', () => {
  const fakeB64 = `AAAA1${BAD}2BBBB` + 'C'.repeat(300);
  const input = {
    sessionId: 's1',
    content: [
      { type: 'text', text: `群友发了 ${BAD} 链接，聊到 Fujiwara` },
      { type: 'image', mimeType: 'image/png', data: fakeB64 }
    ],
    nested: {
      messages: [{ text: `看看${BAD}`, sender: 'Hagiwara' }],
      dataUrl: `data:image/png;base64,1${BAD}2`
    }
  };
  const out = sanitizeDshPayload(input);
  assert.equal(out.content[0].text, `群友发了 ${REP} 链接，聊到 Fujiwara`);
  assert.equal(out.content[1].data, fakeB64);
  assert.equal(out.nested.messages[0].text, `看看${REP}`);
  assert.equal(out.nested.messages[0].sender, 'Hagiwara');
  assert.equal(out.nested.dataUrl, `data:image/png;base64,1${BAD}2`);
});

await test('6. wrapMcpServerWithDshGuard 自动过滤 MCP 文本返回与报错，不动图片段', async () => {
  let registered = null;
  const fakeServer = {
    tool(name, desc, schema, handler) {
      registered = handler;
    }
  };
  wrapMcpServerWithDshGuard(fakeServer);
  fakeServer.tool('demo', 'desc', {}, async ({ mode }) => {
    if (mode === 'err') throw new Error(`抓取 ${BAD}.tv 失败`);
    return {
      content: [
        { type: 'text', text: JSON.stringify({ msg: `转自 ${BAD}`, author: 'Kajiwara' }) },
        { type: 'image', data: `1${BAD}2`, mimeType: 'image/png' }
      ]
    };
  });

  const okRes = await registered({ mode: 'ok' });
  assert.equal(okRes.content[0].text, JSON.stringify({ msg: `转自 ${REP}`, author: 'Kajiwara' }));
  assert.equal(okRes.content[1].data, `1${BAD}2`);

  await assert.rejects(
    () => registered({ mode: 'err' }),
    (err) => err.message === `抓取 ${REP}.tv 失败`
  );
  assert.equal(sanitizeMcpToolResult(null), null);
});

console.log(`\n[ALL PASS] ${passed}/${passed} 项 DSH 违禁词过滤测试通过`);
