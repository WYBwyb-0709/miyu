/* ══════════════════════════════════════════════════════════
   phone-auth.mjs · 手机号确定性登录回归
   运行：node tests/phone-auth.mjs
   验证：同一手机号 + 密码在新设备派生同一身份；本地账户密码错误不会切到新身份
   ══════════════════════════════════════════════════════════ */
import { chromium } from 'playwright-core';
import { startRelay } from '../relay/src/core.js';
import { startStaticServer } from '../scripts/static-server.mjs';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PHONE = '13800138000';
const PASSWORD = 'phone-pass-1';
let passed = 0;
let failed = 0;

function ok(cond, label, extra) {
  if (cond) { passed++; console.log('  ✓', label); }
  else { failed++; console.error('  ✗', label, extra == null ? '' : extra); }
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

async function enterPhone(page, { phone, password, confirm }) {
  await page.fill('#phoneNumber', phone);
  await page.fill('#phonePassword', password);
  if (confirm != null) await page.fill('#phonePasswordConfirm', confirm);
  await page.click('#btnPhoneSubmit');
}

const site = await startStaticServer({ root: join(root, 'app/www'), port: 0 });
const tempDir = mkdtempSync(join(tmpdir(), 'miyu-phone-auth-'));
const relay = await startRelay({ host: '127.0.0.1', port: 0, dataFile: join(tempDir, 'events.jsonl'), logger: false });
let browser = null;
try {
  const executablePath = browserPath();
  if (!executablePath) throw new Error('未找到 Edge / Chrome');
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });

  console.log('1. 首次手机号注册');
  const ctxA = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const a = await ctxA.newPage();
  await a.goto(site.url + '/', { waitUntil: 'domcontentloaded' });
  await a.waitForFunction(() => window.MY && document.getElementById('btnPhoneSubmit'), null, { timeout: 20000 });
  await enterPhone(a, { phone: PHONE, password: PASSWORD, confirm: PASSWORD });
  await a.waitForFunction(() => MY.state.ready && MY.state.pub, null, { timeout: 30000 });
  const first = await a.evaluate(() => ({ pub: MY.state.pub, name: MY.state.name, phone: localStorage.getItem('miyu.phone') }));
  ok(!!first.pub && first.phone === PHONE, '手机号账户已创建并记录手机号', first);
  ok(first.name === '用户8000', '默认昵称取手机号后四位', first.name);

  console.log('2. 好友码为 npub');
  await a.click('#btnNewDM');
  const code = await a.$eval('#contactMyCode', (el) => el.value);
  ok(/^npub1/.test(code), '加好友弹层展示 npub 好友码', code);
  await a.click('#btnCancelContact');

  console.log('3. 重载后密码错误不切换身份');
  await a.reload({ waitUntil: 'domcontentloaded' });
  await a.waitForFunction(() => window.MY && document.getElementById('btnPhoneSubmit'), null, { timeout: 20000 });
  ok(await a.$eval('#phoneNumber', (el) => el.value) === PHONE, '手机号已预填');
  ok(await a.$eval('#phoneConfirmWrap', (el) => el.classList.contains('hidden')), '登录态隐藏确认密码');
  await enterPhone(a, { phone: PHONE, password: 'wrong-pass' });
  await a.waitForFunction(() => (document.getElementById('phoneError').textContent || '').length > 0, null, { timeout: 15000 });
  const err = await a.$eval('#phoneError', (el) => el.textContent);
  ok(/手机号或密码不正确/.test(err), '错误密码给出明确提示', err);
  ok(!(await a.evaluate(() => MY.state.ready)), '错误密码不会进入应用');

  console.log('4. 正确密码登录');
  await a.fill('#phonePassword', PASSWORD);
  await a.click('#btnPhoneSubmit');
  await a.waitForFunction(() => MY.state.ready && MY.state.pub, null, { timeout: 30000 });
  ok((await a.evaluate(() => MY.state.pub)) === first.pub, '同设备登录身份一致');
  await ctxA.close();

  console.log('5. 新设备用同一手机号 + 密码恢复');
  const ctxB = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const b = await ctxB.newPage();
  await b.goto(site.url + '/', { waitUntil: 'domcontentloaded' });
  await b.waitForFunction(() => window.MY && document.getElementById('btnPhoneSubmit'), null, { timeout: 20000 });
  await enterPhone(b, { phone: PHONE, password: PASSWORD, confirm: PASSWORD });
  await b.waitForFunction(() => MY.state.ready && MY.state.pub, null, { timeout: 30000 });
  const second = await b.evaluate(() => MY.state.pub);
  ok(second === first.pub, '新设备派生同一公钥', { first: first.pub, second });
  await ctxB.close();
} catch (e) {
  failed++;
  console.error('测试异常：', e && e.stack ? e.stack : e);
} finally {
  try { if (browser) await browser.close(); } catch { /* 忽略 */ }
  try { await site.close(); } catch { /* 忽略 */ }
  try { await relay.stop(); } catch { /* 忽略 */ }
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
