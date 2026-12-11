// 本地图片的**安全校验**（纯函数，离线可测）
//
// 用途：`POST /api/agy/send-image` —— AGY 用它自己原生 image-generator 出的本地 PNG 发进群。
// 为什么不能只信扩展名：调用方是"另一个 agent"，理论上可以把任意本地文件改名成 .png 发出去。
// 所以在**发之前**按文件头（magic bytes）确认它真的是图片，并且有大小上限。
//
// 规则（与契约 §10 · AGY 侧 2026-12-12 需求一致）：
//   - 扩展名只认 .png / .jpg / .jpeg / .webp
//   - 必须存在、是普通文件、非空
//   - ≤ maxBytes（默认 20MB）
//   - 文件头必须和扩展名对得上（PNG / JPEG / WEBP）

export const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;

import nodeFs from 'node:fs';

const EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
};

/** 按文件头判断真实类型；认不出返回 null。 */
export function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  // WEBP: "RIFF" .... "WEBP"
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  return null;
}

/**
 * 校验路径是否是一张可发送的本地图片。
 * @returns {{ok:true, ext:string, mime:string, bytes:number} | {ok:false, error:string}}
 * 不读整文件：只读头 32 字节 + stat 拿大小（20MB 的图读整份只为校验太浪费）。
 */
export function validateLocalImage(filePath, { maxBytes = DEFAULT_MAX_IMAGE_BYTES, fsImpl = nodeFs } = {}) {
  const fs = fsImpl;
  const p = String(filePath ?? '').trim();
  if (!p) return { ok: false, error: 'filePath 不能为空' };
  const ext = (p.match(/\.[A-Za-z0-9]+$/)?.[0] ?? '').toLowerCase();
  if (!EXT_MIME[ext]) return { ok: false, error: `只接受 .png/.jpg/.jpeg/.webp（收到 ${ext || '无扩展名'}）` };
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return { ok: false, error: `文件不可读：${p}` };
  }
  if (!st.isFile()) return { ok: false, error: '不是普通文件' };
  if (!(st.size > 0)) return { ok: false, error: '文件为空' };
  if (st.size > maxBytes) return { ok: false, error: `图片过大（${(st.size / 1048576).toFixed(1)}MB > ${Math.round(maxBytes / 1048576)}MB）` };
  let head;
  try {
    const fd = fs.openSync(p, 'r');
    try {
      head = Buffer.alloc(Math.min(32, st.size));
      fs.readSync(fd, head, 0, head.length, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { ok: false, error: `读取文件头失败：${p}` };
  }
  const sniffed = sniffImageMime(head);
  if (!sniffed) return { ok: false, error: '文件头不像图片（拒绝发送：防止把别的文件改名成图片发出去）' };
  if (sniffed !== EXT_MIME[ext]) {
    return { ok: false, error: `扩展名 ${ext} 与真实类型 ${sniffed} 不一致` };
  }
  return { ok: true, ext, mime: sniffed, bytes: st.size };
}
