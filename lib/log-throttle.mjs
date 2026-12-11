// 控制台提示节流：同一种提示在 intervalMs 内只打一次。
//
// 为什么需要：等 token 的那段代码会被重试循环反复调用（截到 → 401 → 再截），
// 不节流的话「还剩 N 秒」「已截到登录态」这类状态行会一秒一行，把真正的进度
// 冲到屏幕外面去。GUI 用的 emit 事件不受影响，这里只节流人类看的 stdout。
//
// @param {number} intervalMs 同 key 的最小打印间隔
// @param {() => number} [now] 取时间（测试里注入假时钟）
// @returns {(key?: string) => boolean} 允许打印时返回 true
export function makeThrottle(intervalMs, now = () => Date.now()) {
  const lastAt = new Map();
  return function allow(key = '') {
    const t = now();
    const prev = lastAt.get(key);
    if (prev != null && t - prev < intervalMs) return false;
    lastAt.set(key, t);
    return true;
  };
}
