// 登录接口结构归档（安全版）：只记录字段名、类型、长度、脱敏指纹与过期相关数值，
// 不把 access_token / refresh_token / code / openid / session_key 等敏感值写进磁盘或日志。
import crypto from 'node:crypto';

const SENSITIVE_KEY = /(secret|session|ticket|password|passwd|pwd|signature|cookie|authorization|openid|unionid|encrypt|(^|_)(code|sign|key|iv)$)/i;
function isSensitiveKey(k) {
  // token_type / expires_in 等元数据保留；真正的 token 值一律脱敏
  if (/^token_type$|expire|ttl/i.test(k)) return false;
  return SENSITIVE_KEY.test(k) || /token/i.test(k);
}
const SENSITIVE_HEADER = /(atk|cookie|authorization|token|secret)/i;

export function fingerprint(value) {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 8);
}

function redactScalar(v) {
  if (typeof v === 'string') {
    return '<redacted string len=' + v.length + ' sha256=' + fingerprint(v) + '>';
  }
  return '<redacted ' + (v === null ? 'null' : typeof v) + '>';
}

export function redactObject(value, depth = 0) {
  if (depth > 8) return '<max-depth>';
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.length <= 5
      ? value.map((x) => redactObject(x, depth + 1))
      : { __array: true, length: value.length, first: value.slice(0, 3).map((x) => redactObject(x, depth + 1)) };
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveKey(k)) out[k] = redactScalar(v);
      else out[k] = redactObject(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 300) return value.slice(0, 300) + '…(len=' + value.length + ')';
  return value;
}

function safeHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const key = k.toLowerCase();
    if (SENSITIVE_HEADER.test(key)) out[key] = '<redacted len=' + String(v).length + '>';
    else if (['content-type', 'content-length', 'accept-encoding', 'xweb_xhr', 'user-agent', 'referer', 'host'].includes(key)) out[key] = String(v).slice(0, 260);
  }
  return out;
}

function parseMaybe(s) {
  try { return { ok: true, value: JSON.parse(String(s)) }; } catch { return { ok: false, value: null }; }
}

export function summarizeAuthExchange(ev, now = new Date()) {
  const reqP = parseMaybe(ev.reqBody || '');
  const resP = parseMaybe(ev.text || '');
  const summary = {
    at: now.toISOString(),
    host: ev.host || '', url: ev.url || '', method: ev.method || '', status: ev.status ?? null,
    action: ev.action || (reqP.ok && reqP.value && reqP.value.action) || null,
    request: {
      body: reqP.ok ? redactObject(reqP.value) : { __nonJson: true, length: String(ev.reqBody || '').length, head: String(ev.reqBody || '').slice(0, 0) },
      headers: safeHeaders(ev.reqHeaders),
    },
    response: {
      contentType: ev.contentType || '',
      body: resP.ok ? redactObject(resP.value) : { __nonJson: true, length: String(ev.text || '').length },
    },
  };
  // 显式标出与续期判断直接相关的字段（不包含敏感值）
  const findKeys = (obj, pred, prefix = '', out = []) => {
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj)) {
      const p = prefix ? prefix + '.' + k : k;
      if (pred(k)) out.push({ path: p, type: Array.isArray(v) ? 'array' : (v === null ? 'null' : typeof v), value: typeof v === 'number' || typeof v === 'boolean' ? v : undefined });
      if (v && typeof v === 'object') findKeys(v, pred, p, out);
    }
    return out;
  };
  summary.signals = {
    requestKeys: reqP.ok ? findKeys(reqP.value, () => true).map((x) => x.path) : [],
    responseKeys: resP.ok ? findKeys(resP.value, () => true).map((x) => x.path) : [],
    expiryFields: resP.ok ? findKeys(resP.value, (k) => /expire|ttl|life|valid|deadline/i.test(k)) : [],
    refreshLikeFields: resP.ok ? findKeys(resP.value, (k) => /refresh|renew|reauth|rotate/i.test(k)) : [],
    hasRefreshTokenField: resP.ok ? findKeys(resP.value, (k) => /refresh/i.test(k)).length > 0 : false,
    hasExpiresField: resP.ok ? findKeys(resP.value, (k) => /expire|ttl|life/i.test(k)).length > 0 : false,
  };
  return summary;
}
