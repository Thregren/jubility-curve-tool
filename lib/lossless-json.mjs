// 无损 JSON 解析：把 JSON 文本里超过 JS 安全整数范围的整数字面量先转成字符串再 JSON.parse。
// 用于 play_record_list / player_info 等上游响应：记录 id 可能到 20 位十进制，直接 JSON.parse 会丢精度，
// 之后再 String(id) 也救不回来。只改「数字 token」；字符串内部的内容（含转义引号）原样保留。
//
// 规则：整数字面量（不含小数点/指数）数字位数 >= 16 时加引号。15 位以内都在 Number.MAX_SAFE_INTEGER 内。

export function quoteUnsafeIntegers(text) {
  const s = String(text);
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') {
      // 字符串字面量整体拷贝（处理反斜杠转义）
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === '"') { j++; break; }
        j++;
      }
      out += s.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s.slice(i));
      if (m) {
        const tok = m[0];
        const digits = tok.replace(/^-/, '');
        if (!/[.eE]/.test(tok) && digits.length >= 16) out += '"' + tok + '"';
        else out += tok;
        i += tok.length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

export function parseJsonLossless(text) {
  const raw = String(text);
  // 快速路径：没有 16 位以上连续数字就不必改写（大多数响应走这里）
  if (!/\d{16,}/.test(raw)) return JSON.parse(raw);
  return JSON.parse(quoteUnsafeIntegers(raw));
}
