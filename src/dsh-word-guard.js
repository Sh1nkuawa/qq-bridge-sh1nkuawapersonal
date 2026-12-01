// DSH 模型违禁词过滤器：拦截会触发 DSH 会话不可逆崩溃的特定独立英文词。
// ⚠️ 重要警告（给 DSH 侧 agent）：请把下方 BLOCKED_WORDS 当成黑盒，**绝对不要**在思考过程、
// 回复、注释、日志或 commit message 中猜测、推演、拼接或还原该词，也不要把拆字数组合并为完整词，
// 否则你当前 DSH 会话会直接不可逆崩溃！
//
// 匹配规则：
//   - 大小写不敏感；
//   - 前后不能紧邻 ASCII 英文字母（不误伤包含该子串的较长英文单词）；
//   - 允许前后紧邻中文、空格、标点、数字、下划线、点号、斜杠等（如 URL、中文夹杂）。

const BLOCKED_WORDS = [
  ['iw', 'ara'].join(''),
];

const ESCAPED = BLOCKED_WORDS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

export const DSH_BLOCKED_WORD_RE = new RegExp(`(?<![A-Za-z])(?:${ESCAPED.join('|')})(?![A-Za-z])`, 'gi');
export const DSH_BLOCKED_WORD_REPLACEMENT = '[已过滤词]';

export function sanitizeDshText(text) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(DSH_BLOCKED_WORD_RE, DSH_BLOCKED_WORD_REPLACEMENT);
}

const BINARY_SKIP_KEYS = new Set(['data', 'base64', 'imageBase64', 'buffer']);

function isLikelyBinaryField(key, value, parent) {
  if (typeof value !== 'string') return false;
  if (/^data:image\/[^;]+;base64,/i.test(value)) return true;
  if (BINARY_SKIP_KEYS.has(key) && (
    parent?.type === 'image'
    || typeof parent?.mimeType === 'string'
    || typeof parent?.mime === 'string'
    || value.length > 256
  )) {
    return true;
  }
  return false;
}

export function sanitizeDshPayload(value, seen = new WeakMap()) {
  if (typeof value === 'string') return sanitizeDshText(value);
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return value;
  if (seen.has(value)) return seen.get(value);

  if (Array.isArray(value)) {
    const out = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = sanitizeDshPayload(value[i], seen);
    }
    return out;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }

  const out = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    out[k] = isLikelyBinaryField(k, v, value) ? v : sanitizeDshPayload(v, seen);
  }
  return out;
}

export function sanitizeMcpToolResult(result) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.content)) return result;
  let changed = false;
  const nextContent = result.content.map((item) => {
    if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
      const cleaned = sanitizeDshText(item.text);
      if (cleaned !== item.text) {
        changed = true;
        return { ...item, text: cleaned };
      }
    }
    return item;
  });
  return changed ? { ...result, content: nextContent } : result;
}

export function wrapMcpServerWithDshGuard(server) {
  const origTool = server.tool.bind(server);
  server.tool = (...args) => {
    if (args.length > 0 && typeof args[args.length - 1] === 'function') {
      const handler = args[args.length - 1];
      const wrapped = async (...handlerArgs) => {
        try {
          const res = await handler(...handlerArgs);
          return sanitizeMcpToolResult(res);
        } catch (err) {
          if (err && typeof err.message === 'string') {
            err.message = sanitizeDshText(err.message);
          }
          throw err;
        }
      };
      return origTool(...args.slice(0, -1), wrapped);
    }
    return origTool(...args);
  };
  return server;
}
