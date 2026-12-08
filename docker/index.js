const express = require('express');
const puppeteer = require('puppeteer');
const dns = require('dns').promises;
const net = require('net');
const fs = require('fs');
const path = require('path');
const app = express();

// === Docker 配置：环境变量优先，缺失时读挂载的配置文件 ===
// 数据目录：last-frame.jpg、chrome profile、config.json 都放这里（compose 挂载 ./data）
const DATA_DIR = process.env.DATA_DIR || '/app/data';
const LAST_FRAME = path.join(DATA_DIR, 'last-frame.jpg');
const port = parseInt(process.env.PORT || '6000', 10);
// 常驻截图目标：部署时由 PERMANENT_TARGET 传入；未设置时用占位符（公开版默认值）
const PERMANENT_TARGET = process.env.PERMANENT_TARGET || 'https://your-dashboard.example.com/';
// Token：环境变量优先，其次读 DATA_DIR/config.json（与旧部署的 config.json 格式相同）
let TOKEN = process.env.LIVESHOT_TOKEN || '';
if (!TOKEN) {
  try { TOKEN = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8')).token || ''; } catch (e) { /* 无配置文件 */ }
}
if (!TOKEN) {
  console.error('[System] no token: set LIVESHOT_TOKEN or mount config.json into DATA_DIR');
  process.exit(1);
}

// 缓冲占位图：直播页还没出第一帧时，先发这张顶着，不让观众看黑屏
let bufferingJpeg = null;
try { bufferingJpeg = fs.readFileSync(path.join(__dirname, 'buffering.jpg')); } catch (e) { console.warn('[System] no buffering.jpg, skip placeholder'); }

// === 核心优化配置 ===
const MAX_CONCURRENT_PAGES = 3;
// 空闲检查间隔：120 秒无页面时检查一次浏览器年龄（常驻热浏览器，去掉冷启动）
const IDLE_TIMEOUT_MS = 120000;
// 浏览器最长 6 小时：超了且没人用就关掉清内存，防止 Chromium 久跑漏内存
const BROWSER_MAX_AGE_MS = 6 * 3600 * 1000;
// 截图尺寸上限，防止超大视口撑爆内存
const MAX_WIDTH = 3840;
const MAX_HEIGHT = 2160;
// 制片方帧尺寸（面板原生尺寸）：制片方截图、/gh-shot 默认尺寸、缓存快速通道三处统一引用，别再各写一份数字
const FRAME_W = 1280;
const FRAME_H = 1340;

let activePages = 0;
let browser = null;
let browserPromise = null;
let idleTimer = null;
let browserLaunchTime = 0;

// === 浏览器常驻：去掉冷启动，浏览器一直热着；6 小时以上没人用才关一次清内存 ===
const updateIdleTimer = () => {
  // 先清除旧的计时器
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  // 如果当前没有任何活跃页面，120 秒后检查浏览器年龄
  if (activePages === 0) {
    idleTimer = setTimeout(async () => {
      idleTimer = null;
      if (browser && activePages === 0) {
        const age = Date.now() - browserLaunchTime;
        if (age > BROWSER_MAX_AGE_MS) {
          console.log(`[System] Browser age ${(age / 3600000).toFixed(1)}h > 6h, closing to free memory...`);
          try {
            await browser.close();
          } catch (e) { console.error('Close Error:', e); }
          browser = null;
        } else {
          console.log(`[System] Browser kept warm (age ${(age / 60000).toFixed(0)}m), no cold start for next viewer.`);
        }
      }
    }, IDLE_TIMEOUT_MS);
  }
};

async function getBrowser() {
  // 有新请求，立即取消空闲倒计时
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;

  if (browser && browser.isConnected()) return browser;
  // 并发守卫：启动中的请求共享同一个 Promise，不会重复拉起浏览器
  if (browserPromise) return browserPromise;

  console.log('[System] Launching new browser instance...');
  // Alpine 等系统用发行版自带 chromium（musl 跑不了 puppeteer 自带版）
  let executablePath;
  for (const p of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']) {
    if (fs.existsSync(p)) { executablePath = p; break; }
  }
  browserPromise = puppeteer.launch({
    headless: true,
    executablePath,
    userDataDir: path.join(DATA_DIR, 'chrome-profile'),
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-sync',
      '--disable-translate',
      '--disable-default-apps',
      '--no-default-browser-check',
      '--disable-component-extensions-with-background-pages',
      '--disable-features=TranslateUI',
      '--js-flags=--max-old-space-size=256',
    ],
  }).then((b) => {
    browser = b;
    browserLaunchTime = Date.now();
    browserPromise = null;
    // 浏览器意外退出时清掉引用，下次请求重新拉起
    b.on('disconnected', () => { if (browser === b) browser = null; });
    return b;
  }).catch((e) => {
    browserPromise = null;
    throw e;
  });
  return browserPromise;
}

// === SSRF 防护：解析出真实 IP 再按网段校验 ===
// URL 校验结果缓存：同一域名 1 小时内不用重复 DNS，首帧更快
const urlCheckCache = new Map(); // url -> { value, time }
function isPrivateIP(ip) {
  if (net.isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 10 ||                          // 10.0.0.0/8
      (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
      (a === 192 && b === 168) ||          // 192.168.0.0/16
      a === 127 ||                         // 127.0.0.0/8
      (a === 169 && b === 254) ||          // 169.254.0.0/16 链路本地/云元数据
      a === 0                              // 0.0.0.0/8
    );
  }
  if (net.isIP(ip) === 6) {
    const lower = ip.toLowerCase();
    if (lower.startsWith('::ffff:')) return isPrivateIP(lower.slice(7)); // IPv4 映射地址
    return (
      lower === '::1' ||                   // loopback
      lower.startsWith('fc') ||            // fc00::/7 唯一本地
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||           // fe80::/10 链路本地
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb')
    );
  }
  return true; // 不是合法 IP，一律按内网处理
}

async function assertPublicURL(raw) {
  let u;
  try {
    u = new URL(raw.startsWith('http') ? raw : `http://${raw}`);
  } catch {
    throw new Error('Invalid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) allowed');
  const host = u.hostname;
  if (net.isIP(host)) {
    if (isPrivateIP(host)) throw new Error('Block Private IP');
    return u.toString();
  }
  // 域名：解析后逐个校验（防 DNS 重绑定与 0177.0.0.1 这类写法绕过）
  // 校验结果缓存 1 小时，同一域名不用每次都 DNS，首帧更快
  const key = u.toString();
  const hit = urlCheckCache.get(key);
  if (hit && Date.now() - hit.time < 3600000) return hit.value;
  let addrs;
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    throw new Error('DNS lookup failed');
  }
  if (!addrs.length || addrs.some((a) => isPrivateIP(a.address))) {
    throw new Error('Block Private IP');
  }
  urlCheckCache.set(key, { value: key, time: Date.now() });
  return key;
}

const clampInt = (v, def, min, max) => {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(max, Math.max(min, n));
};

const auth = (req, res, next) => {
  // Token 不再放 URL：?token= / Bearer 头 / Cookie 三种方式都认，
  // 首次用 ?token= 验证通过后种下 HttpOnly Cookie，之后干净地址直接用
  const q = req.query.token;
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)ls_token=([^;]+)/);
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const provided = q || (m && decodeURIComponent(m[1])) || bearer;
  if (provided !== TOKEN) return res.status(403).send('Invalid Token');
  if (q) res.cookie('ls_token', TOKEN, { httpOnly: true, secure: true, sameSite: 'none', maxAge: 30 * 24 * 3600 * 1000 });
  next();
};

// 刷新随机换颜色：每次新开页面随机换一个主题，默认首次是樱粉，且保证每次都跟上次不同
const SHOT_THEMES = ['tz-sakura', 'tz-teal', 'tz-coffee', 'tz-white'];
let lastTheme = null;
function nextTheme() {
  let t;
  if (lastTheme === null) {
    t = 'tz-sakura'; // 默认樱粉
  } else {
    const pool = SHOT_THEMES.filter((x) => x !== lastTheme);
    t = pool[Math.floor(Math.random() * pool.length)];
  }
  lastTheme = t;
  return t;
}

// 地图下方加时间标签（透明背景，北京时间，带秒，每秒更新）：只在截图页里注入，不改面板本身
async function injectTimeLabel(page) {
  await page.evaluate(() => {
    if (document.getElementById('liveshot-clock')) return;
    let mapBox = null;
    for (const cv of document.querySelectorAll('canvas')) {
      const p = cv.parentElement;
      if (p && p.getAttribute('aria-hidden') === 'true' && p.querySelectorAll('canvas').length >= 2) { mapBox = p; break; }
    }
    if (!mapBox || !mapBox.parentElement) return;
    const el = document.createElement('div');
    el.id = 'liveshot-clock';
    el.style.cssText = 'background: transparent; text-align: left; color: var(--tz-line); font-size: 36px; line-height: 1.4; padding: 6px 0 2px; font-variant-numeric: tabular-nums; letter-spacing: 0.04em;';
    const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    const tick = () => {
      const o = {};
      for (const p of fmt.formatToParts(new Date())) o[p.type] = p.value;
      el.textContent = `${o.year}-${o.month}-${o.day} ${o.hour}:${o.minute}:${o.second}`;
    };
    tick();
    setInterval(tick, 1000);
    mapBox.parentElement.insertBefore(el, mapBox.nextSibling);
  }).catch(() => {});
}

// 打开一个已加载好数据的面板页：播种主题 -> 加载 -> 等表格 -> 冻结动画。
// 冻结分两层：CSS 动画/过渡（进度条、辉光、脉冲）+ 地图的 requestAnimationFrame
// 逐帧重绘节流到 2 秒一次（canvas 动画，CSS 冻不住；标记一直在、跟得上最忙最快，CPU 也低）。
// 这样页面在两次截图之间几乎不消耗 CPU，截图本身也不用等动画。
async function openPanelPage(target, width, height) {
  const b = await getBrowser();
  const page = await b.newPage();
  try {
    await page.setViewport({ width, height });
    const preset = nextTheme(); // 每次新开页面随机换一个主题，首次默认樱粉、之后必跟上次不同
    const seedHost = (() => { try { return new URL(PERMANENT_TARGET).hostname; } catch { return ''; } })(); // 主题播种只对常驻面板的域名生效
    await page.evaluateOnNewDocument((host, preset) => { try { if (host && location.hostname === host) { localStorage.setItem("theme-preset", preset); localStorage.setItem("theme", "light"); } } catch (e) {} }, seedHost, preset); // 面板截图固定亮模式（2026-12-05 用户令，之前写死 dark）
    console.log(`[Theme] ${target} -> ${preset}`);
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForSelector('tbody tr', { timeout: 3000 }).catch(() => {}); // 等表格数据出来再截，颜色/数据才稳定（3 秒够用，太久拖慢首帧）
    await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' }).catch(() => {}); // 冻结页面动画：截图/直播逐帧出图，动画看不见，冻住能省 CPU
    await page.evaluate(() => { window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 2000); }).catch(() => {}); // 地图 canvas 重绘节流到 2 秒一次：标记一直在、跟得上最忙最快，CPU 也低
    await injectTimeLabel(page); // 地图下方加时间标签（透明背景，北京时间带秒）
    return page;
  } catch (e) {
    await page.close().catch(() => {});
    throw e;
  }
}

// === 直播共享制：同一目标只开一个页面，所有观众共用它的帧 ===
// 之前每个观众各开一个页面各截各的，人一多 CPU 直接拉满还 503。
// 现在制片方每 2 秒截一帧广播给所有观众；新观众进来立刻拿到最新一帧，
// 不用等冷启动；常驻制片方永久在线（没人看也不关），其他目标没人看了立刻关页。
const liveProducers = new Map(); // target -> { page, clients:Set, latest:Buffer|null, timer, reloadTimer, starting:Promise }
// 跨会话帧缓存：制片方关掉后，最后一帧留着给下个观众秒开（先看到图，再等直播帧）
const lastFrameCache = new Map(); // target -> { buf, time }
// 启动时读盘上的最后一帧进缓存：重启后第一个观众也能先看到静态图，再切直播
try {
  const st = fs.statSync(LAST_FRAME);
  if (Date.now() - st.mtimeMs < 3600000) {
    lastFrameCache.set(PERMANENT_TARGET, { buf: fs.readFileSync(LAST_FRAME), time: st.mtimeMs });
    console.log('[System] loaded last-frame.jpg from disk');
  }
} catch (e) { /* 还没有盘上的帧 */ }
function stopLiveProducer(target) {
  const p = liveProducers.get(target);
  if (!p) return;
  liveProducers.delete(target);
  if (p.timer) clearTimeout(p.timer);
  if (p.reloadTimer) clearInterval(p.reloadTimer);
  if (p.page && !p.page.isClosed()) p.page.close().catch(() => {});
  activePages--;
  // 关页后立即 GC，把这一页的帧缓冲从 Node 堆里清掉
  if (global.gc) global.gc();
  updateIdleTimer();
}
// 制片方永久常驻（v4.18）：常驻制片方启动即开，没人看也不关，新观众首帧约 0.5 秒
// PERMANENT_TARGET 已在文件顶部由环境变量定义，这里不再重复定义
// 防内存泄漏：制片方页面每 6 小时重载一次，清空 JS 堆与 DOM，客户端不断线
const PRODUCER_RELOAD_MS = 6 * 3600 * 1000;
function startPermanentProducer() {
  getLiveProducer(PERMANENT_TARGET).catch((e) => {
    console.error('[Live] permanent producer start failed, retry in 5s:', e.message);
    setTimeout(startPermanentProducer, 5000);
  });
}
async function getLiveProducer(target) {
  let p = liveProducers.get(target);
  if (p) return p;
  if (activePages >= MAX_CONCURRENT_PAGES) throw new Error('Server Busy');
  activePages++;
  p = { target, page: null, clients: new Set(), latest: null, latestFast: null, fastTime: 0, fastWanted: false, timer: null, reloadTimer: null, starting: null };
  liveProducers.set(target, p);
  p.starting = (async () => {
    const page = await openPanelPage(target, FRAME_W, FRAME_H);
    p.page = page;
    let frames = 0;
    let reloading = false;
    const loop = async () => {
      if (!liveProducers.has(target) || !p.page || p.page.isClosed()) return;
      if (reloading) { p.timer = setTimeout(loop, 1000); return; }
      try {
        const buf = await p.page.screenshot({ type: 'jpeg', quality: 72 });
        p.latest = buf;
        lastFrameCache.set(target, { buf, time: Date.now() });
        for (const res of [...p.clients]) {
          try {
            res.write('--frame\r\nContent-Type: image/jpeg\r\n\r\n');
            res.write(buf);
            res.write('\r\n');
          } catch { p.clients.delete(res); }
        }
        // 有新观众在等首帧时顺带截一张低码率快速帧（体积约正常帧一半）：只在被请求的那一轮截，无人看不截、不耗 CPU
        if (p.fastWanted) {
          p.fastWanted = false;
          try { p.latestFast = await p.page.screenshot({ type: 'jpeg', quality: 35 }); p.fastTime = Date.now(); } catch {}
        }
        // 每 10 帧（约 20 秒）强制一次 GC，并把最新帧写盘，重启后也能先出静态图
        if (++frames % 10 === 0) {
          if (global.gc) global.gc();
          fs.writeFile(LAST_FRAME, buf, () => {});
        }
      } catch (e) { /* 单帧失败跳过，下轮再截 */ }
      if (liveProducers.has(target)) p.timer = setTimeout(loop, 2000);
    };
    loop();
    // 每 6 小时重载页面防内存泄漏：清空 JS 堆与 DOM，客户端不断线（重载时发上一帧顶着，不出缓冲）
    p.reloadTimer = setInterval(async () => {
      if (!liveProducers.has(target) || !p.page || p.page.isClosed()) return;
      reloading = true;
      if (p.timer) { clearTimeout(p.timer); p.timer = null; }
      await new Promise((r) => setTimeout(r, 1000)); // 等在途截图完成，别截到重载中的半成品
      try {
        console.log(`[Live] reloading page to prevent memory leak: ${target}`);
        // 整页重建（不用 goto）：openPanelPage 内部抽新主题、重新播种、冻结动画、注入时间标签
        const newPage = await openPanelPage(target, FRAME_W, FRAME_H);
        const oldPage = p.page;
        p.page = newPage;
        if (oldPage && !oldPage.isClosed()) await oldPage.close().catch(() => {});
        if (global.gc) global.gc();
        console.log(`[Live] page reloaded: ${target}`);
      } catch (e) {
        console.error('[Live] reload failed:', e.message);
      } finally {
        reloading = false;
        if (liveProducers.has(target)) loop();
      }
    }, PRODUCER_RELOAD_MS);
  })().catch((e) => {
    console.error('[Live] producer failed:', e.message);
    for (const res of [...p.clients]) { try { if (!res.writableEnded) res.end(); } catch {} }
    stopLiveProducer(target);
    // 常驻制片方挂了就 5 秒后重开，保证一直有人在截
    if (target === PERMANENT_TARGET) setTimeout(startPermanentProducer, 5000);
  });
  return p;
}

app.get('/gh-shot', auth, async (req, res) => {
  const { url, width, height, full } = req.query;
  if (activePages >= MAX_CONCURRENT_PAGES) {
    console.warn(`[Busy] Rejecting shot ${url || ''}, active: ${activePages}`);
    return res.status(503).send(`Server Busy: Too many active windows (${activePages}/${MAX_CONCURRENT_PAGES})`);
  }
  console.log(`[Shot] ${url} (Active: ${activePages + 1})`);
  let page = null;
  try {
    activePages++;
    const target = await assertPublicURL(url || '');
    // 默认尺寸且非整页时，有 60 秒内的缓存帧就直接发，不用重新开页截图（秒开）
    const w = clampInt(width, FRAME_W, 320, MAX_WIDTH);
    const h = clampInt(height, FRAME_H, 240, MAX_HEIGHT);
    if (full !== 'true' && ((!width && !height) || (w === FRAME_W && h === FRAME_H))) {
      const c = lastFrameCache.get(target);
      if (c && Date.now() - c.time < 60000) {
        res.set('Content-Type', 'image/jpeg');
        res.set('Cache-Control', 'no-store');
        res.send(c.buf);
        return; // finally 会做 activePages-- 与 updateIdleTimer
      }
      // 内存缓存过期了，读盘上的 last-frame.jpg（1 小时内都算新鲜）：没人看直播时也能秒开
      try {
        const st = await fs.promises.stat(LAST_FRAME);
        if (Date.now() - st.mtimeMs < 3600000) {
          const buf = await fs.promises.readFile(LAST_FRAME);
          lastFrameCache.set(target, { buf, time: st.mtimeMs });
          res.set('Content-Type', 'image/jpeg');
          res.set('Cache-Control', 'no-store');
          res.send(buf);
          return; // finally 会做 activePages-- 与 updateIdleTimer
        }
      } catch (e) { /* 盘上也没有，往下走现截 */ }
    }
    page = await openPanelPage(target, w, h);
    await new Promise((r) => setTimeout(r, 500)); // 等首屏渲染，比 networkidle2 快得多
    const img = await page.screenshot({ type: 'jpeg', quality: 85, fullPage: full === 'true' });
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'no-store');
    res.send(img);
  } catch (e) {
    if (!res.headersSent) res.status(e.message === 'Block Private IP' ? 403 : 500).send(e.message);
  } finally {
    if (page) await page.close().catch(() => {});
    if (global.gc) global.gc();
    activePages--;
    updateIdleTimer(); // 请求结束，尝试重置空闲计时器
  }
});

app.get('/gh-live', auth, async (req, res) => {
  const { url } = req.query;
  let target;
  try {
    target = await assertPublicURL(url || '');
  } catch (e) {
    return res.status(e.message === 'Block Private IP' ? 403 : 500).send(e.message);
  }
  let p;
  try {
    p = await getLiveProducer(target);
  } catch (e) {
    return res.status(503).send(`Server Busy: Too many active windows (${activePages}/${MAX_CONCURRENT_PAGES})`);
  }
  // 订阅共享帧：不用自己开页，立刻拿到最新一帧
  res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store' });
  p.clients.add(res);
  // 连续观看超 2 分钟断开（省流量）：120 秒后主动结束本次直播流，观众刷新可再看
  const liveTimer = setTimeout(() => {
    try { if (!res.writableEnded) res.end(); } catch {}
  }, 120000);
  // 新观众先发一帧：优先发低码率快速帧秒开（30 秒内截的才算新鲜），没有就发正常帧；都没有才发缓冲动画
  p.fastWanted = true; // 让制片方本轮顺带截一张新的快速帧，供下个新观众秒开
  const firstFrame = (p.latestFast && Date.now() - p.fastTime < 30000) ? p.latestFast : p.latest;
  if (firstFrame) {
    try {
      res.write('--frame\r\nContent-Type: image/jpeg\r\n\r\n');
      res.write(firstFrame);
      res.write('\r\n');
    } catch { p.clients.delete(res); }
  } else if (bufferingJpeg) {
    // 还没帧（冷启动中）：先发缓冲动画，观众立刻看到"正在缓冲"，不等黑屏
    try {
      res.write('--frame\r\nContent-Type: image/jpeg\r\n\r\n');
      res.write(bufferingJpeg);
      res.write('\r\n');
    } catch { p.clients.delete(res); }
  }
  console.log(`[Live] ${url} (viewers: ${p.clients.size}, pages: ${activePages})`);
  req.on('close', () => {
    clearTimeout(liveTimer);
    p.clients.delete(res);
    // 没人看了就关页（常驻制片方除外，它一直开着）：下次有人来就新开一页、随机换个颜色，刷新必换色
    if (p.clients.size === 0 && target !== PERMANENT_TARGET) stopLiveProducer(target);
  });
});

app.listen(port, '0.0.0.0', () => {
  console.log(`Ready on 0.0.0.0:${port}`);
  updateIdleTimer(); // 启动时也初始化计时器
  startPermanentProducer(); // 制片方永久常驻：启动即开常驻制片方，新观众首帧约 0.5 秒
});
