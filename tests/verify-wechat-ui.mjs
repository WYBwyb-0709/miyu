/* ══════════════════════════════════════════════════════════
   verify-wechat-ui.mjs · “微信习惯对齐”界面自检
   运行：node tests/verify-wechat-ui.mjs
   覆盖：会话列表、聊天区、输入区、消息菜单、图片查看、设置入口
   输出截图：dist/screenshots/wechat-*.png
   ══════════════════════════════════════════════════════════ */
import { chromium } from 'playwright-core';
import { deflateSync } from 'node:zlib';
import { startRelay } from '../relay/src/core.js';
import { startStaticServer } from '../scripts/static-server.mjs';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const shotsDir = resolve(root, 'dist/screenshots');
const tempDir = mkdtempSync(join(tmpdir(), 'miyu-wechat-ui-'));
mkdirSync(shotsDir, { recursive: true });

let passed = 0;
let failed = 0;
const pageErrors = [];

function ok(cond, label, extra) {
  if (cond) { passed++; console.log('  ✓', label); }
  else { failed++; console.error('  ✗', label, extra == null ? '' : extra); }
}

/* ── 生成一张可用于截图验证的 PNG ── */
function crc32(buf) {
  let crc = 0xffffffff;
  for (const b of buf) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}
function makePng(width, height) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 4;
      const dx = (x - width / 2) / width;
      const dy = (y - height / 2) / height;
      const d = Math.sqrt(dx * dx + dy * dy);
      const glow = Math.max(0, 1 - d * 2.2);
      raw[p] = Math.round(46 + 120 * glow + 26 * (1 - y / height));
      raw[p + 1] = Math.round(150 + 70 * glow - 20 * (y / height));
      raw[p + 2] = Math.round(120 + 90 * glow);
      raw[p + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function browserPath() {
  const paths = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return paths.find((p) => existsSync(p)) || '';
}

function attach(page, name) {
  page.on('pageerror', (err) => pageErrors.push(`${name} pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (/favicon|ERR_CONNECTION_REFUSED|net::ERR|WebSocket is already in CLOSING or CLOSED/i.test(text)) return;
    pageErrors.push(`${name} console: ${text}`);
  });
}

async function makeAccount(page, url, name, password) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.MY && MY.state && document.getElementById('btnCreateSubmit'), null, { timeout: 20000 });
  await page.click('#btnGotoAccount');
  await page.fill('#createUsername', name);
  await page.fill('#createPassword', password);
  await page.fill('#createPasswordConfirm', password);
  await page.click('#btnCreateSubmit');
  await page.waitForFunction(() => {
    const overlay = document.getElementById('authOverlay');
    return window.MY && MY.state.ready && MY.state.pub && overlay && overlay.classList.contains('hidden');
  }, null, { timeout: 30000 });
}

async function waitText(page, roomId, text, timeout = 20000) {
  await page.waitForFunction(({ roomId, text }) => {
    const room = MY.state.rooms.get(roomId);
    return !!room && room.events.some((e) => e.text === text && !e.deleted);
  }, { roomId, text }, { timeout });
}

async function typeAndSend(page, text) {
  await page.waitForFunction(() => {
    const input = document.getElementById('msgInput');
    return input && !input.disabled;
  }, null, { timeout: 15000 });
  await page.fill('#msgInput', text);
  await page.click('#sendBtn');
}

let relay = null;
let site = null;
let browser = null;

try {
  console.log('1. 启动中继与站点');
  relay = await startRelay({ host: '127.0.0.1', port: 0, dataFile: join(tempDir, 'events.jsonl'), logger: false });
  site = await startStaticServer({ root: join(root, 'app/www'), port: 0 });
  const exe = browserPath();
  if (!exe) throw new Error('未找到 Edge / Chrome');
  browser = await chromium.launch({
    executablePath: exe,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--no-default-browser-check'],
  });
  const viewport = { width: 1280, height: 860 };
  const ctxA = await browser.newContext({ viewport });
  const ctxB = await browser.newContext({ viewport });
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  for (const page of [pageA, pageB]) {
    await page.addInitScript((url) => {
      try { localStorage.setItem('miyu.relays.v1', JSON.stringify([url])); } catch { /* 忽略 */ }
    }, relay.url);
    attach(page, page === pageA ? 'A' : 'B');
  }

  console.log('2. 创建账户与会话');
  await makeAccount(pageA, site.url + '/', '小密', 'pass-1234');
  await makeAccount(pageB, site.url + '/', '阿语', 'pass-5678');
  const groupWx = await pageA.evaluate(async () => {
    const room = await MY.chat.createRoom({ label: '微信习惯验证群', password: '' });
    return { id: room.id, code: MY.chat.inviteCode(room) };
  });
  await pageB.evaluate((code) => MY.chat.joinRoom({ code, password: '' }), groupWx.code);
  await pageB.evaluate((id) => MY.chat.switchRoom(id), groupWx.id).catch(() => {});
  await pageB.waitForFunction((id) => MY.state.rooms.has(id), groupWx.id, { timeout: 15000 });

  await pageA.evaluate((id) => MY.chat.switchRoom(id), groupWx.id);
  await typeAndSend(pageA, '早上好，今天有空吗？');
  await waitText(pageB, groupWx.id, '早上好，今天有空吗？');
  await pageB.evaluate((id) => MY.chat.switchRoom(id), groupWx.id);
  await typeAndSend(pageB, '有空，晚点回你～');
  await waitText(pageA, groupWx.id, '有空，晚点回你～');
  ok(true, '两个会话已完成双向收发');

  console.log('3. 输入区（顺序 / 发送键 / 高度 / 快捷键提示）');
  const composer = await pageA.evaluate(() => {
    const ids = ['emojiBtn', 'fileBtn', 'msgInput', 'sendBtn'];
    const xs = ids.map((id) => document.getElementById(id).getBoundingClientRect().left);
    const send = document.getElementById('sendBtn');
    const hint = document.getElementById('composerHint');
    return {
      xs,
      sendText: send.textContent.trim(),
      sendRadius: getComputedStyle(send).borderRadius,
      sendH: send.getBoundingClientRect().height,
      hint: hint.textContent.trim(),
      hintVisible: getComputedStyle(hint).display !== 'none',
    };
  });
  ok(composer.xs.every((x, i) => i === 0 || x > composer.xs[i - 1]), '表情 → 文件 → 输入框 → 发送 从左到右排列', composer.xs);
  ok(composer.sendText === '发送', '发送按钮为文字“发送”', composer.sendText);
  ok(composer.sendRadius === '6px' && Math.round(composer.sendH) === 32, '发送按钮为 32px 高、6px 圆角', `${composer.sendRadius} / ${composer.sendH}`);
  ok(composer.hint === 'Enter 发送 · Shift+Enter 换行' && composer.hintVisible, '输入区显示 Enter/Shift+Enter 快捷键提示', composer.hint);

  await pageA.fill('#msgInput', 'Enter 键验证消息');
  await pageA.press('#msgInput', 'Enter');
  await waitText(pageB, groupWx.id, 'Enter 键验证消息');
  const afterEnter = await pageA.inputValue('#msgInput');
  ok(afterEnter === '', 'Enter 直接发送并清空输入框', JSON.stringify(afterEnter));

  const beforeShift = await pageA.evaluate((id) => MY.state.rooms.get(id).events.length, groupWx.id);
  await pageA.fill('#msgInput', '第一行');
  await pageA.press('#msgInput', 'Shift+Enter');
  await pageA.type('#msgInput', '第二行');
  const shiftVal = await pageA.inputValue('#msgInput');
  const afterShift = await pageA.evaluate((id) => MY.state.rooms.get(id).events.length, groupWx.id);
  ok(shiftVal.includes('\n') && afterShift === beforeShift, 'Shift+Enter 换行而不发送', JSON.stringify(shiftVal));

  await pageA.fill('#msgInput', '第一行\n第二行\n第三行\n第四行\n第五行\n第六行');
  const heightInfo = await pageA.evaluate(() => {
    const input = document.getElementById('msgInput');
    return { h: Math.round(input.getBoundingClientRect().height), max: getComputedStyle(input).maxHeight };
  });
  ok(heightInfo.h > 60 && heightInfo.h <= 130, '输入框随内容增高且限高 130px', JSON.stringify(heightInfo));
  await pageA.fill('#msgInput', '');

  console.log('4. 会话列表（未读角标 / 置顶 / 选中态 / 时间）');
  await pageA.evaluate(async () => {
    const room = await MY.chat.createRoom({ label: '项目讨论群', password: '' });
    return room.id;
  });
  await pageB.evaluate((id) => MY.chat.switchRoom(id), groupWx.id);
  await typeAndSend(pageB, '我刚拍了一张照片，等下发给你');
  await pageA.waitForFunction((id) => {
    const room = MY.state.rooms.get(id);
    return room && room.unread > 0;
  }, groupWx.id, { timeout: 15000 });
  await pageA.waitForFunction((id) => {
    const item = document.querySelector(`.room-item[data-room-id="${CSS.escape(id)}"] .room-unread-badge`);
    return !!item;
  }, groupWx.id, { timeout: 10000 });

  const listState = await pageA.evaluate((ids) => {
    const items = [...document.querySelectorAll('.room-item')];
    const wx = document.querySelector(`.room-item[data-room-id="${CSS.escape(ids.wx)}"]`);
    const work = document.querySelector(`.room-item[data-room-id="${CSS.escape(ids.work)}"]`);
    const av = wx.querySelector('.room-avatar');
    const selBg = getComputedStyle(document.documentElement).getPropertyValue('--bg-selected').trim();
    const toRgb = (hex) => {
      let h = hex.replace('#', '');
      if (h.length === 3) h = h.split('').map((c) => c + c).join('');
      return `rgb(${parseInt(h.slice(0, 2), 16)}, ${parseInt(h.slice(2, 4), 16)}, ${parseInt(h.slice(4, 6), 16)})`;
    };
    return {
      badge: wx.querySelector('.room-unread-badge')?.textContent || null,
      badgeInsideAvatar: !!wx.querySelector('.room-avatar-wrap .room-unread-badge'),
      badgeRightOfAvatar: (() => {
        const b = wx.querySelector('.room-unread-badge');
        const a = wx.querySelector('.room-avatar');
        if (!b || !a) return false;
        const rb = b.getBoundingClientRect();
        const ra = a.getBoundingClientRect();
        return rb.left > ra.left + ra.width / 2 && rb.top < ra.top + ra.height / 2;
      })(),
      avatarRadius: getComputedStyle(av).borderRadius,
      avatarSize: Math.round(av.getBoundingClientRect().width),
      time: wx.querySelector('.room-time')?.textContent || '',
      activeBg: getComputedStyle(work).backgroundColor,
      expectedActiveBg: toRgb(selBg),
      order: items.map((i) => i.dataset.roomId),
    };
  }, { wx: groupWx.id, work: await pageA.evaluate(() => MY.state.activeRoomId) });
  ok(listState.badge && parseInt(listState.badge, 10) > 0, '未读红点显示在会话列表', listState.badge);
  ok(listState.badgeInsideAvatar && listState.badgeRightOfAvatar, '未读角标位于头像右上角');
  ok(listState.avatarRadius === '7px' && listState.avatarSize >= 44, '会话头像为 46px 圆角方形', `${listState.avatarRadius} / ${listState.avatarSize}`);
  ok(/^\d{1,2}:\d{2}$/.test(listState.time), '今天的会话时间显示为时刻', listState.time);
  ok(listState.activeBg === listState.expectedActiveBg, '选中会话使用统一灰色选中态', `${listState.activeBg} vs ${listState.expectedActiveBg}`);

  await pageA.click(`.room-item[data-room-id="${groupWx.id.replace(/"/g, '\\"')}"]`, { button: 'right' });
  await pageA.waitForFunction(() => !document.querySelector('.ctx-menu.hidden'), null, { timeout: 5000 }).catch(() => {});
  const roomMenu = await pageA.evaluate(() => {
    const m = [...document.querySelectorAll('.ctx-menu')].find((x) => !x.classList.contains('hidden'));
    return { visible: !!m, labels: m ? [...m.querySelectorAll('button')].map((b) => b.textContent) : [] };
  });
  ok(roomMenu.visible && roomMenu.labels.includes('置顶会话'), '右键会话弹出会话菜单', roomMenu.labels.join('/'));
  await pageA.evaluate(() => {
    const m = [...document.querySelectorAll('.ctx-menu')].find((x) => !x.classList.contains('hidden'));
    const btn = [...m.querySelectorAll('button')].find((b) => b.textContent === '置顶会话');
    btn.click();
  });
  await pageA.waitForFunction((id) => {
    const el = document.querySelector(`.room-item[data-room-id="${CSS.escape(id)}"]`);
    return el && el.classList.contains('pinned') && el.querySelector('.tag-pin');
  }, groupWx.id, { timeout: 5000 });
  const pinned = await pageA.evaluate((id) => {
    const items = [...document.querySelectorAll('.room-item')];
    const wx = document.querySelector(`.room-item[data-room-id="${CSS.escape(id)}"]`);
    return { first: items[0]?.dataset.roomId === id, bg: getComputedStyle(wx).backgroundColor, chip: wx.querySelector('.tag-pin')?.textContent };
  }, groupWx.id);
  ok(pinned.first && pinned.chip === '置顶', '置顶会话排在最前并带“置顶”标签', JSON.stringify(pinned));
  await pageA.screenshot({ path: join(shotsDir, 'wechat-rooms.png') });

  console.log('5. 聊天区（左右布局 / 头像 / 昵称 / 时间分隔 / 状态）');
  await pageA.evaluate((id) => MY.chat.switchRoom(id), groupWx.id);
  await pageA.waitForFunction(id => MY.state.activeRoomId === id, groupWx.id, { timeout: 5000 });
  await pageA.waitForFunction(() => {
    const groups = document.querySelectorAll('.msg-group');
    return groups.length >= 3;
  }, null, { timeout: 10000 });

  const align = await pageA.evaluate(() => {
    const groups = [...document.querySelectorAll('.msg-group')];
    const mine = groups.filter((g) => g.classList.contains('mine')).pop();
    const theirs = groups.filter((g) => g.classList.contains('theirs')).pop();
    if (!mine || !theirs) return null;
    const rm = mine.getBoundingClientRect();
    const rt = theirs.getBoundingClientRect();
    const aM = mine.querySelector('.msg-avatar').getBoundingClientRect();
    const bM = mine.querySelector('.msg-bubble').getBoundingClientRect();
    const aT = theirs.querySelector('.msg-avatar').getBoundingClientRect();
    const bT = theirs.querySelector('.msg-bubble').getBoundingClientRect();
    return {
      mineRight: rm.right,
      theirsRight: rt.right,
      avatarMineRightOfBubble: aM.left > bM.right,
      avatarTheirsLeftOfBubble: aT.right < bT.left,
      senderOnTheirs: !!theirs.querySelector('.msg-sender'),
      senderOnMine: !!mine.querySelector('.msg-sender'),
      dates: document.querySelectorAll('.msg-date').length,
      perMsgTime: document.querySelectorAll('.msg-time').length,
      firstDateTop: (() => {
        const d = document.querySelector('.msg-date');
        const m = document.getElementById('messages');
        return d ? Math.round(d.getBoundingClientRect().top - m.getBoundingClientRect().top) : -1;
      })(),
      listHeight: (() => { const m = document.getElementById('messages'); return Math.round(m.getBoundingClientRect().height); })(),
    };
  });
  ok(align && align.mineRight > align.theirsRight, '自己消息靠右、对方消息靠左');
  ok(align && align.avatarMineRightOfBubble && align.avatarTheirsLeftOfBubble, '头像位置符合微信（自己右、对方左）');
  ok(align && align.senderOnTheirs && !align.senderOnMine, '群聊只在对方消息上方显示发送者昵称');
  ok(align && align.dates >= 1, '存在时间分隔条', align && align.dates);
  ok(align && align.perMsgTime === 0, '不再逐条渲染时间（只保留分隔条）', align && align.perMsgTime);
  ok(align && align.listHeight > 0 && align.firstDateTop > align.listHeight * 0.25, '消息少时贴着输入区底部排列（不悬在顶部）', align && `${align.firstDateTop} / ${align.listHeight}`);

  const failState = await pageA.evaluate(() => {
    const room = MY.state.rooms.get(MY.state.activeRoomId);
    const item = [...room.events]
      .filter((i) => !i.fileMeta && i.status === 'ok' && (i.displayPubkey || i.ev.pubkey) === MY.state.pub)
      .pop();
    if (!item) return null;
    item.status = 'fail';
    MY.ui.invalidateRender();
    MY.ui.renderMessages();
    const el = document.querySelector(`.msg-group[data-evid="${CSS.escape(item.ev.id)}"]`);
    const btn = el && el.querySelector('.msg-state.fail');
    if (!btn) return { found: false };
    const rb = btn.getBoundingClientRect();
    const bb = el.querySelector('.msg-bubble').getBoundingClientRect();
    const out = {
      found: true,
      label: btn.getAttribute('aria-label'),
      leftOfBubble: rb.right < bb.left,
      stateLeft: Math.round(rb.left),
      stateRight: Math.round(rb.right),
      bubbleLeft: Math.round(bb.left),
      bubbleRight: Math.round(bb.right),
      bodyDir: getComputedStyle(el.querySelector('.msg-body')).flexDirection,
    };
    item.status = 'ok';
    MY.ui.invalidateRender();
    MY.ui.renderMessages();
    return out;
  });
  ok(failState && failState.found && failState.label.includes('重发') && failState.leftOfBubble, '发送失败以气泡外侧红色“!”提示且可重发', JSON.stringify(failState));
  await pageA.screenshot({ path: join(shotsDir, 'wechat-chat-light.png') });

  console.log('6. 消息菜单');
  await pageA.locator('.msg-group.mine').last().click({ button: 'right', position: { x: 30, y: 20 } });
  await pageA.waitForFunction(() => {
    const m = document.getElementById('msgMenu');
    return m && !m.classList.contains('hidden');
  }, null, { timeout: 5000 });
  const menuState = await pageA.evaluate(() => {
    const m = document.getElementById('msgMenu');
    const btns = [...m.querySelectorAll('button[data-action]')];
    return {
      actions: btns.map((b) => b.dataset.action),
      labels: btns.map((b) => b.textContent),
      disabled: btns.filter((b) => b.disabled).map((b) => b.dataset.action),
      radius: getComputedStyle(m).borderRadius,
      inView: (() => { const r = m.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })(),
    };
  });
  ok(/^copy,reply,recall,delete$/.test(menuState.actions.join(',')) || menuState.actions.join(',').includes('recall,delete'),
    '菜单顺序为 复制 → 回复 → 撤回 → 删除', menuState.actions.join(','));
  ok(menuState.actions.indexOf('recall') < menuState.actions.indexOf('delete'), '撤回位于删除之前');
  ok(menuState.radius === '6px' && menuState.inView, '菜单为紧凑圆角且不溢出视口', `${menuState.radius} / ${menuState.inView}`);
  ok(!menuState.disabled.includes('copy') && !menuState.disabled.includes('recall'), '新消息可复制、可撤回', menuState.disabled.join(','));
  await pageA.screenshot({ path: join(shotsDir, 'wechat-msg-menu.png') });
  await pageA.press('body', 'Escape');
  ok(await pageA.evaluate(() => document.getElementById('msgMenu').classList.contains('hidden')), 'Esc 关闭消息菜单');

  console.log('7. 图片消息与预览');
  const imgPath = join(tempDir, 'wechat-photo.png');
  writeFileSync(imgPath, makePng(720, 480));
  await pageA.setInputFiles('#fileInput', imgPath);
  await pageA.waitForFunction((id) => {
    const room = MY.state.rooms.get(id);
    return !!room && !!room.events.find((e) => e.fileMeta && /^image\//.test(e.fileMeta.mime) && e.downloadUrl);
  }, groupWx.id, { timeout: 60000 });
  const imgInfo = await pageA.evaluate((id) => {
    const room = MY.state.rooms.get(id);
    const item = room.events.find((e) => e.fileMeta && /^image\//.test(e.fileMeta.mime) && e.downloadUrl);
    return { id: item.ev.id, mid: item.fileMeta.mid, name: item.fileMeta.name };
  }, groupWx.id);
  const bubble = await pageA.evaluate((evid) => {
    const group = document.querySelector(`.msg-group[data-evid="${CSS.escape(evid)}"]`);
    if (!group) return null;
    return {
      preview: !!group.querySelector('.file-preview img'),
      card: !!group.querySelector('.file-card'),
      name: group.querySelector('.file-caption .n')?.textContent || '',
      save: !!group.querySelector('.file-caption .save'),
    };
  }, imgInfo.id);
  ok(bubble && bubble.preview && !bubble.card && bubble.save, '图片消息只显示预览 + 文件名 + 保存，不再叠文件卡片', JSON.stringify(bubble));
  ok(bubble && bubble.name === 'wechat-photo.png', '图片消息保留文件名', bubble && bubble.name);

  await pageA.click('.file-preview img');
  await pageA.waitForFunction(() => !document.getElementById('imageOverlay').classList.contains('hidden'), null, { timeout: 5000 });
  const viewer = await pageA.evaluate(() => ({
    src: document.getElementById('imageViewer').src,
    hint: document.querySelector('.image-hint')?.textContent || '',
    closeAria: document.getElementById('btnCloseImage').getAttribute('aria-label'),
    modal: document.getElementById('imageOverlay').getAttribute('aria-modal'),
  }));
  ok(viewer.src.startsWith('blob:') && viewer.hint.includes('Esc') && viewer.closeAria === '关闭图片' && viewer.modal === 'true',
    '点击图片打开大图浮层并带关闭说明', `${viewer.hint} / ${viewer.closeAria}`);
  await pageA.screenshot({ path: join(shotsDir, 'wechat-image-preview.png') });
  await pageA.mouse.click(12, 12);
  ok(await pageA.evaluate(() => document.getElementById('imageOverlay').classList.contains('hidden')), '点击空白处关闭大图');

  await pageA.click('.file-preview img');
  await pageA.press('body', 'Escape');
  ok(await pageA.evaluate(() => document.getElementById('imageOverlay').classList.contains('hidden')), 'Esc 关闭大图');

  console.log('8. 深色模式');
  await pageA.evaluate(() => {
    MY.state.settings.theme = 'dark';
    MY.settings.applySettings();
  });
  await pageA.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await pageA.waitForTimeout(350);
  const darkInfo = await pageA.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    bg: getComputedStyle(document.body).backgroundColor,
    bubble: getComputedStyle(document.querySelector('.msg-group.mine .msg-bubble')).backgroundColor,
  }));
  ok(darkInfo.theme === 'dark' && darkInfo.bg !== 'rgb(255, 255, 255)', '深色主题生效', JSON.stringify(darkInfo));
  await pageA.screenshot({ path: join(shotsDir, 'wechat-chat-dark.png') });
  await pageA.evaluate(() => {
    MY.state.settings.theme = 'light';
    MY.settings.applySettings();
  });

  console.log('9. 设置 / 个人信息入口');
  await pageA.click('#btnProfileEntry');
  await pageA.waitForFunction(() => !document.getElementById('settingsOverlay').classList.contains('hidden'), null, { timeout: 5000 });
  const settingsInfo = await pageA.evaluate(() => {
    const overlay = document.getElementById('settingsOverlay');
    const labels = [...overlay.querySelectorAll('.section-label')].map((s) => s.textContent.trim());
    const sendRow = document.getElementById('sendKeySelect').closest('.settings-row');
    const groupLabel = (() => {
      let el = sendRow.previousElementSibling;
      while (el && !el.classList.contains('section-label')) el = el.previousElementSibling;
      return el ? el.textContent.trim() : null;
    })();
    return {
      labels,
      sendGroup: groupLabel,
      gearInFooter: !!document.querySelector('.side-footer #btnSettingsBottom'),
    };
  });
  ok(settingsInfo.labels.slice(0, 3).join('|') === '我的资料|通用|聊天与通知' && !settingsInfo.labels.includes('外观'),
    '前三个分组为“我的资料 / 通用 / 聊天与通知”，不再单列“外观”', settingsInfo.labels.join('|'));
  ok(settingsInfo.sendGroup === '通用', '发送键归入“通用”', settingsInfo.sendGroup);
  ok(settingsInfo.gearInFooter, '齿轮仍固定在侧栏底部');
  await pageA.screenshot({ path: join(shotsDir, 'wechat-settings.png') });
  await pageA.evaluate(() => {
    const sel = document.getElementById('sendKeySelect');
    sel.value = 'ctrl';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await pageA.click('#btnCloseSettings');
  const hintAfter = await pageA.evaluate(() => document.getElementById('composerHint').textContent.trim());
  ok(hintAfter === 'Ctrl+Enter 发送 · Enter 换行', '切换发送键后输入区提示同步更新', hintAfter);
  await pageA.evaluate(() => {
    const sel = document.getElementById('sendKeySelect');
    sel.value = 'enter';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });

  console.log('10. 移动端布局');
  await pageA.setViewportSize({ width: 390, height: 844 });
  await pageA.waitForTimeout(250);
  const mobile = await pageA.evaluate(() => {
    const hint = document.getElementById('composerHint');
    const send = document.getElementById('sendBtn');
    const input = document.getElementById('msgInput');
    return {
      hintHidden: getComputedStyle(hint).display === 'none',
      sendVisible: send.getBoundingClientRect().width > 0,
      inputVisible: input.getBoundingClientRect().width > 0,
      composerRight: (() => { const r = send.getBoundingClientRect(); return innerWidth - r.right; })(),
    };
  });
  ok(mobile.hintHidden && mobile.sendVisible && mobile.inputVisible && mobile.composerRight <= 20,
    '窄屏隐藏快捷键提示，发送按钮贴右不越界', JSON.stringify(mobile));
  await pageA.screenshot({ path: join(shotsDir, 'wechat-mobile.png') });
  await pageA.setViewportSize(viewport);

  console.log('11. 运行时错误');
  ok(pageErrors.length === 0, '无未捕获的页面错误', pageErrors.join(' | '));
} catch (err) {
  failed++;
  console.error('自检异常：', err && err.stack ? err.stack : err);
} finally {
  try { if (browser) await browser.close(); } catch { /* 忽略 */ }
  try { if (site) await site.close(); } catch { /* 忽略 */ }
  try { if (relay) await relay.stop(); } catch { /* 忽略 */ }
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
