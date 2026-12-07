// 本机 PAC 服务：Windows 靠注册表指向它，macOS 靠 networksetup 指向它
// 规则跟原版一致：wahlap.net 走本机 MITM，其余流量走上游代理（没有上游就直连）
import http from 'node:http';

export const PAC_DEFAULT_PORT = 45931;

export function pacScript({ mitmPort, upstream }) {
  const rest = upstream ? "'PROXY " + upstream + "; DIRECT'" : "'DIRECT'";
  return "function FindProxyForURL(u,h){ if(dnsDomainIs(h,'wahlap.net')) " +
    "return 'PROXY 127.0.0.1:" + mitmPort + "'; return " + rest + "; }\n";
}

// 端口可能被上一轮残留进程占着，换一个再试。
// 路径固定（跟 Windows 版一致）：macOS 的「自动代理」URL 字段没法用 networksetup 清空，
// 开关关掉后残留的地址就是这一条，下一轮同一个 URL 还会被重新服务，不会变成死链接。
// 顺带对任意路径都应答，这样上一轮留下的旧路径/旧端口快照也能照常跑。
export async function startPacServer({ port = PAC_DEFAULT_PORT, mitmPort = 8899, upstream = null, tries = 10 } = {}) {
  const body = pacScript({ mitmPort, upstream });
  for (let i = 0; i < tries; i++) {
    const server = http.createServer((req, res) => {
      res.writeHead(200, {
        'content-type': 'application/x-ns-proxy-autoconfig',
        'cache-control': 'no-store, must-revalidate',
      });
      res.end(body);
    });
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      const base = 'http://127.0.0.1:' + port + '/commands/pac';
      return {
        port,
        url: base,
        script: body,
        close() {
          return new Promise((resolve) => {
            try { server.close(() => resolve()); } catch { resolve(); }
          });
        },
      };
    } catch (e) {
      try { server.close(); } catch {}
      if (i === tries - 1) throw new Error('找不到空闲端口跑 PAC 服务：' + e.message);
      port++;
    }
  }
  throw new Error('找不到空闲端口跑 PAC 服务');
}
