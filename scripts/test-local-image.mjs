// 本地图片安全校验的离线回归（POST /api/agy/send-image 的前置闸门）
//
// 这个闸门失败的方式很危险：太松 ⇒ 别的 agent 可以把任意本地文件改名成 .png 发进群（泄露）；
// 太紧 ⇒ AGY 正常生出来的图发不出去。两头都要钉。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MAX_IMAGE_BYTES, sniffImageMime, validateLocalImage } from '../src/local-image.js';

let n = 0;
const ok = (name, fn) => { fn(); n += 1; console.log(`  ✅ ${name}`); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-image-test-'));
const write = (name, buf) => { const p = path.join(dir, name); fs.writeFileSync(p, buf); return p; };

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4, 0), Buffer.from('WEBP'), Buffer.alloc(64, 3)]);
const TEXT = Buffer.from('这不是图片，只是一段文本。'.repeat(4), 'utf8');

console.log('文件头识别：');

ok('PNG / JPEG / WEBP 都认得，文本认不出', () => {
  assert.equal(sniffImageMime(PNG), 'image/png');
  assert.equal(sniffImageMime(JPEG), 'image/jpeg');
  assert.equal(sniffImageMime(WEBP), 'image/webp');
  assert.equal(sniffImageMime(TEXT), null);
  assert.equal(sniffImageMime(Buffer.alloc(4)), null, '太短不算');
});

console.log('\n正常图片通过：');

ok('png / jpg / jpeg / webp 都能过，并带回字节数', () => {
  for (const [name, buf, mime] of [
    ['a.png', PNG, 'image/png'],
    ['a.jpg', JPEG, 'image/jpeg'],
    ['a.jpeg', JPEG, 'image/jpeg'],
    ['a.webp', WEBP, 'image/webp']
  ]) {
    const r = validateLocalImage(write(name, buf));
    assert.equal(r.ok, true, name);
    assert.equal(r.mime, mime, name);
    assert.equal(r.bytes, buf.length, name);
  }
});

console.log('\n该拒的要拒：');

ok('★★ 文本改名成 .png ⇒ 拒绝（防"别的文件冒充图片"）', () => {
  const r = validateLocalImage(write('fake.png', TEXT));
  assert.equal(r.ok, false);
  assert.match(r.error, /文件头不像图片/);
});

ok('★★ 扩展名与真实类型不符 ⇒ 拒绝', () => {
  const r = validateLocalImage(write('real-jpeg.png', JPEG));
  assert.equal(r.ok, false);
  assert.match(r.error, /不一致/);
});

ok('★ 不支持的扩展名（.gif / .bmp / 无扩展名 / .exe）⇒ 拒绝', () => {
  for (const name of ['x.gif', 'x.bmp', 'x', 'x.exe']) {
    const r = validateLocalImage(write(name, PNG));
    assert.equal(r.ok, false, name);
  }
});

ok('★ 不存在的文件 / 目录 / 空文件 / 空路径 ⇒ 拒绝', () => {
  assert.equal(validateLocalImage(path.join(dir, 'nope.png')).ok, false);
  assert.equal(validateLocalImage(dir).ok, false, '目录不算');
  assert.equal(validateLocalImage(write('empty.png', Buffer.alloc(0))).ok, false);
  assert.equal(validateLocalImage('').ok, false);
});

ok('★ 超过 size 上限 ⇒ 拒绝（默认 20MB）', () => {
  assert.equal(DEFAULT_MAX_IMAGE_BYTES, 20 * 1024 * 1024);
  const p = write('big.png', PNG);
  const r = validateLocalImage(p, { maxBytes: 8 });   // 用极小的上限模拟
  assert.equal(r.ok, false);
  assert.match(r.error, /图片过大/);
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n全部通过：${n} 项断言组`);
