/**
 * 储能试验功率区间结算台 — 零依赖 Node 服务
 *  - 托管 public/ 静态界面
 *  - /api/state、/api/query 经行协议桥接 C 结算守护进程 (build/settle-core daemon)
 *  - /api/bench 一次性运行 C 双核批处理并返回报告
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { PaperStore, PaperValidationError } = require('./paper-store');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const BUILD_DIR = path.join(ROOT, 'build');
const CORE_BIN = path.join(BUILD_DIR, process.platform === 'win32' ? 'settle-core.exe' : 'settle-core');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

const BUILD_ARGS = [
  '-O3', '-std=c11', '-D_GNU_SOURCE', '-Wall', '-Wextra', '-pthread',
  path.join(ROOT, 'core', 'main.c'),
  path.join(ROOT, 'core', 'settle.c'),
  path.join(ROOT, 'core', 'paper.c'),
  '-o', CORE_BIN, '-lm',
];

function ensureCore() {
  if (fs.existsSync(CORE_BIN)) return true;
  try {
    fs.mkdirSync(BUILD_DIR, { recursive: true });
    console.log('[settle] 未发现核心二进制, 正在编译 core/ ...');
    execFileSync('gcc', BUILD_ARGS, { cwd: ROOT, stdio: 'inherit' });
    console.log('[settle] 核心编译完成');
    return true;
  } catch (err) {
    console.error('[settle] 核心编译失败:', err.message);
    return false;
  }
}

/* ---------- C 守护进程桥接 (请求/响应严格串行) ---------- */

let daemon = null;
let daemonBuf = '';
let waiters = [];
let callChain = Promise.resolve();

function killDaemon() {
  if (daemon) {
    try { daemon.kill('SIGTERM'); } catch (_) { /* ignore */ }
    daemon = null;
  }
  for (const w of waiters) w.reject(new Error('core daemon 已退出'));
  waiters = [];
  daemonBuf = '';
}

function startDaemon() {
  if (daemon && daemon.exitCode === null && !daemon.killed) return daemon;
  const child = spawn(CORE_BIN, ['daemon'], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  daemon = child;
  daemonBuf = '';

  child.stdout.on('data', (chunk) => {
    daemonBuf += chunk.toString('utf8');
    let nl;
    while ((nl = daemonBuf.indexOf('\n')) >= 0) {
      const line = daemonBuf.slice(0, nl).trim();
      daemonBuf = daemonBuf.slice(nl + 1);
      if (!line) continue;
      const w = waiters.shift();
      if (!w) {
        console.log('[settle-daemon] 未配对响应:', line.slice(0, 200));
        continue;
      }
      try {
        w.resolve(JSON.parse(line));
      } catch (err) {
        w.reject(new Error('核心返回非法 JSON: ' + line.slice(0, 200)));
      }
    }
  });
  child.stderr.on('data', (d) => console.error('[settle-daemon]', d.toString().trim()));
  child.on('exit', (code, signal) => {
    console.log(`[settle-daemon] 退出 code=${code} signal=${signal}`);
    if (daemon === child) daemon = null;
    const pending = waiters;
    waiters = [];
    for (const w of pending) w.reject(new Error('核心守护进程退出'));
  });
  return child;
}

function coreCall(line) {
  const run = callChain.then(() => new Promise((resolve, reject) => {
    if (!fs.existsSync(CORE_BIN)) {
      reject(new Error('核心二进制不存在, 请先运行 npm run build'));
      return;
    }
    const child = startDaemon();
    waiters.push({ resolve, reject });
    child.stdin.write(line + '\n', (err) => {
      if (err) {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(err);
      }
    });
  }));
  callChain = run.catch(() => { /* 保持链条不断 */ });
  return run;
}

function runBench() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(CORE_BIN)) {
      reject(new Error('核心二进制不存在'));
      return;
    }
    const child = spawn(CORE_BIN, ['bench', '--json'], { cwd: ROOT });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(err.trim() || `bench 退出码 ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(new Error('bench JSON 解析失败: ' + out.slice(0, 300)));
      }
    });
  });
}

/* ---------- 压测缓存 (启动即跑一次, 界面直接展示) ---------- */

let benchCache = null;
let benchRunning = false;
let benchError = null;
let benchInflight = null;

function refreshBench() {
  if (benchInflight) return benchInflight;
  benchRunning = true;
  benchError = null;
  benchInflight = runBench()
    .then((r) => { benchCache = r; return r; })
    .catch((e) => { benchError = e.message; throw e; })
    .finally(() => { benchRunning = false; benchInflight = null; });
  return benchInflight;
}

/* 按钮/验收触发: 总是执行一次全新批处理 */
function runBenchFresh() {
  benchRunning = true;
  return runBench()
    .then((r) => { benchCache = r; benchError = null; return r; })
    .catch((e) => { benchError = e.message; throw e; })
    .finally(() => { benchRunning = false; });
}

/* ---------- 纸账迁阅: C 纸账性能报告 (150 万区间账 / 证据 SLA) ---------- */

let paperPerfCache = null;
let paperPerfRunning = false;
let paperPerfError = null;
let paperPerfInflight = null;

function runPaperPerf() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(CORE_BIN)) {
      reject(new Error('核心二进制不存在'));
      return;
    }
    const child = spawn(CORE_BIN, ['paper', 'perf', '--json', '--threads', '4'], { cwd: ROOT });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      let parsed = null;
      try { parsed = JSON.parse(out); } catch (_) { /* 保留退出码判断 */ }
      if (code !== 0 || !parsed) {
        reject(new Error(err.trim() || `paper perf 退出码 ${code}: ${out.slice(0, 200)}`));
        return;
      }
      resolve(parsed);
    });
  });
}

function refreshPaperPerf() {
  if (paperPerfInflight) return paperPerfInflight;
  paperPerfRunning = true;
  paperPerfError = null;
  paperPerfInflight = runPaperPerf()
    .then((r) => { paperPerfCache = r; return r; })
    .catch((e) => { paperPerfError = e.message; throw e; })
    .finally(() => { paperPerfRunning = false; paperPerfInflight = null; });
  return paperPerfInflight;
}

function runPaperPerfFresh() {
  paperPerfRunning = true;
  return runPaperPerf()
    .then((r) => { paperPerfCache = r; paperPerfError = null; return r; })
    .catch((e) => { paperPerfError = e.message; throw e; })
    .finally(() => { paperPerfRunning = false; });
}

/* ---------- 纸账迁阅: 包数据 + 持久化合并层 ---------- */

let paperBundle = null;
let paperStore = null;
let paperReadyPromise = null;
let paperWarm = 'idle';

function paperCalc(dialMilli, multiplier, priceBp) {
  return coreCall(`PAPER CALC ${Math.trunc(dialMilli)} ${Math.trunc(multiplier)} ${Math.trunc(priceBp)}`);
}

function initPaper() {
  paperReadyPromise = (async () => {
    try {
      const bundle = await coreCall('PAPER BUNDLE');
      if (!bundle || !bundle.ok || !Array.isArray(bundle.rows) || !bundle.new_volume_seal) {
        throw new Error('PAPER BUNDLE 返回结构不完整');
      }
      paperBundle = bundle;
      paperStore = new PaperStore();
      paperStore.init(paperBundle);
      paperWarm = 'warming';
      coreCall('PAPER WARM').then((r) => {
        paperWarm = r && r.ok ? 'ready' : 'failed';
      }).catch((e) => { paperWarm = 'failed'; console.error('[paper] 预热失败:', e.message); });
      refreshPaperPerf().catch((e) => console.error('[paper] 性能报告失败:', e.message));
      console.log('[paper] 纸账迁阅已就绪: 48 盖章账 /', bundle.summary.rows_total, '行 / 新卷密封', bundle.new_volume_seal.fingerprint);
    } catch (e) {
      paperWarm = 'failed';
      console.error('[paper] 初始化失败:', e.message);
    }
  })();
  return paperReadyPromise;
}

async function paperReady() {
  if (paperReadyPromise) await paperReadyPromise;
  if (!paperStore || !paperBundle) throw new Error('纸账模块尚未就绪');
}

/* ---------- HTTP 工具 ---------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1 << 16) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/') rel = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found: ' + rel);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(data);
  });
}

/* ---------- 路由 ---------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    if (p === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        coreBinary: fs.existsSync(CORE_BIN),
        benchRunning,
        paper: {
          ready: !!paperStore,
          warm: paperWarm,
          perfRunning: paperPerfRunning,
          perfPass: paperPerfCache ? !!paperPerfCache.pass : null,
        },
        bench: benchCache ? {
          pass: benchCache.pass, total_ms: benchCache.total_ms,
          peak_rss_mib: benchCache.peak_rss_mib, samples: benchCache.samples,
          queries: benchCache.queries, threads: benchCache.threads,
        } : null,
      });
      return;
    }

    if (p === '/api/state' && req.method === 'GET') {
      const state = await coreCall('STATE');
      sendJson(res, state.ok ? 200 : 500, state);
      return;
    }

    if (p === '/api/query' && req.method === 'POST') {
      const raw = await readBody(req);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (_) { /* 使用默认校验 */ }
      const t0 = Number(body.t0_ms ?? body.t0);
      const t1 = Number(body.t1_ms ?? body.t1);
      if (!Number.isFinite(t0) || !Number.isFinite(t1) || t0 < 0 || t1 <= t0) {
        sendJson(res, 400, { ok: false, error: '参数需要 t0_ms/t1_ms 且 0 <= t0 < t1' });
        return;
      }
      const result = await coreCall(`Q ${Math.trunc(t0)} ${Math.trunc(t1)}`);
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (p === '/api/bench' && req.method === 'POST') {
      const report = await runBenchFresh();
      sendJson(res, 200, report);
      return;
    }

    if (p === '/api/bench' && req.method === 'GET') {
      if (benchCache) sendJson(res, 200, benchCache);
      else sendJson(res, 202, { status: benchRunning ? 'running' : 'idle', error: benchError });
      return;
    }

    /* ---------------- 纸账迁阅 ---------------- */

    if (p === '/api/paper/overview' && req.method === 'GET') {
      await paperReady();
      sendJson(res, 200, paperStore.mergeOverview(paperBundle));
      return;
    }

    if (p === '/api/paper/bundle' && req.method === 'GET') {
      const bundle = await coreCall('PAPER BUNDLE');
      sendJson(res, bundle.ok ? 200 : 500, bundle);
      return;
    }

    if (p === '/api/paper/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true, ready: !!paperStore, warm: paperWarm,
        perfRunning: paperPerfRunning,
        perf: paperPerfCache ? {
          pass: paperPerfCache.pass, pass_open: paperPerfCache.pass_open,
          pass_evidence: paperPerfCache.pass_evidence, pass_correct: paperPerfCache.pass_correct,
          open_ms: paperPerfCache.open_ms, open_limit_ms: paperPerfCache.open_limit_ms,
          evidence_max_ms: paperPerfCache.evidence_max_ms, evidence_limit_ms: paperPerfCache.evidence_limit_ms,
          intervals: paperPerfCache.intervals, threads: paperPerfCache.threads,
          mismatches: paperPerfCache.mismatches,
        } : null,
        perfError: paperPerfError,
        newVolume: paperStore ? paperStore.state.newVolume : null,
        verify: paperStore ? paperStore.verifyNewVolume(paperBundle) : null,
      });
      return;
    }

    const evMatch = p.match(/^\/api\/paper\/evidence\/([^/]+)$/);
    if (evMatch && req.method === 'GET') {
      await paperReady();
      const evidenceId = decodeURIComponent(evMatch[1]);
      if (!/^\d+$/.test(evidenceId)) {
        sendJson(res, 400, { ok: false, error: 'evidence id 必须为数字' });
        return;
      }
      const result = await coreCall(`PAPER EVIDENCE ${evidenceId}`);
      sendJson(res, result.ok ? 200 : 404, result);
      return;
    }

    if (p === '/api/paper/calc' && req.method === 'POST') {
      const raw = await readBody(req);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (_) { /* 校验兜底 */ }
      const dialMilli = Number(
        body.dial_milli != null ? body.dial_milli
          : (body.dial_delta != null ? Math.round(Number(body.dial_delta) * 1000) : NaN),
      );
      const multiplier = Number(body.multiplier == null || body.multiplier === '' ? 0 : body.multiplier);
      let priceBp;
      if (body.price_bp != null && body.price_bp !== '') {
        priceBp = Number(body.price_bp);
      } else if (body.price_yuan != null && body.price_yuan !== '') {
        priceBp = Math.round(Number(body.price_yuan) * 10000);
      } else {
        // 与 PaperStore 录入口径一致：单价留空时按资金流向取记账惯例价
        priceBp = body.direction === 'discharge' ? 6800 : 7200;
      }
      if (!Number.isFinite(dialMilli) || dialMilli < 0 ||
          !Number.isInteger(multiplier) || multiplier < 0 || multiplier > 10000 ||
          !Number.isFinite(priceBp) || priceBp <= 0) {
        sendJson(res, 400, { ok: false, error: '计算参数非法：需要 dial_milli>=0、整数 multiplier；单价留空时按流向取惯例 充电7200bp / 放电6800bp' });
        return;
      }
      const result = await paperCalc(dialMilli, multiplier, priceBp);
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (p === '/api/paper/entries' && req.method === 'POST') {
      await paperReady();
      const raw = await readBody(req);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (e) {
        sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        return;
      }
      try {
        const row = await paperStore.addEntry(body, paperCalc);
        sendJson(res, 200, { ok: true, row, newVolume: paperStore.state.newVolume, verify: paperStore.verifyNewVolume(paperBundle) });
      } catch (err) {
        if (err instanceof PaperValidationError) sendJson(res, 400, { ok: false, error: err.message });
        else throw err;
      }
      return;
    }

    const patchMatch = p.match(/^\/api\/paper\/entries\/([^/]+)$/);
    if (patchMatch && req.method === 'PATCH') {
      await paperReady();
      const rowId = decodeURIComponent(patchMatch[1]);
      const raw = await readBody(req);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (_) { /* 仅取 multiplier */ }
      try {
        const row = await paperStore.patchEntry(rowId, body || {}, paperCalc);
        sendJson(res, 200, { ok: true, row, newVolume: paperStore.state.newVolume, verify: paperStore.verifyNewVolume(paperBundle) });
      } catch (err) {
        if (err instanceof PaperValidationError) sendJson(res, 400, { ok: false, error: err.message });
        else throw err;
      }
      return;
    }

    if (p === '/api/paper/migrate' && req.method === 'POST') {
      await paperReady();
      try {
        const result = await paperStore.migrateSupplement(paperCalc);
        sendJson(res, 200, result);
      } catch (err) {
        if (err instanceof PaperValidationError) sendJson(res, 400, { ok: false, error: err.message });
        else throw err;
      }
      return;
    }

    if (p === '/api/paper/new-volume' && req.method === 'GET') {
      await paperReady();
      sendJson(res, 200, { ok: true, newVolume: paperStore.state.newVolume, verify: paperStore.verifyNewVolume(paperBundle) });
      return;
    }

    if (p === '/api/paper/new-volume/verify' && req.method === 'POST') {
      await paperReady();
      sendJson(res, 200, { ok: true, ...paperStore.verifyNewVolume(paperBundle) });
      return;
    }

    if (p === '/api/paper/perf' && req.method === 'POST') {
      const report = await runPaperPerfFresh();
      sendJson(res, 200, report);
      return;
    }

    if (p === '/api/paper/perf' && req.method === 'GET') {
      if (paperPerfCache) sendJson(res, 200, paperPerfCache);
      else sendJson(res, 202, { status: paperPerfRunning ? 'running' : 'idle', error: paperPerfError });
      return;
    }

    if (p.startsWith('/api/')) {
      sendJson(res, 404, { ok: false, error: '未知 API: ' + p });
      return;
    }

    if (req.method === 'GET') {
      serveStatic(req, res, p);
      return;
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
  } catch (err) {
    console.error('[settle] 请求处理失败:', err);
    sendJson(res, 500, { ok: false, error: err.message || String(err) });
  }
});

ensureCore();
server.listen(PORT, HOST, () => {
  console.log(`[settle] 功率区间结算台已启动: http://localhost:${PORT}/ (host ${HOST})`);
  refreshBench().catch((e) => console.error('[settle] 启动压测失败:', e.message));
  initPaper();
});

function shutdown() {
  console.log('[settle] 正在关闭...');
  server.close(() => { killDaemon(); process.exit(0); });
  setTimeout(() => { killDaemon(); process.exit(0); }, 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
