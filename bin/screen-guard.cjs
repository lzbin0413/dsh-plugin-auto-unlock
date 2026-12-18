#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const guard = require(path.join(__dirname, '..', 'src', 'screen-guard.cjs'));

const PID_FILE = path.join(os.tmpdir(), 'dsh-screen-guard-privacy.pid');

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readPrivacyPid() {
  try { return Number.parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10) || null; } catch { return null; }
}

function writePrivacyPid(pid) {
  try { if (Number.isInteger(pid) && pid > 0) fs.writeFileSync(PID_FILE, String(pid)); } catch { /* best effort */ }
}

function clearPrivacyPid() {
  try { fs.unlinkSync(PID_FILE); } catch { /* already gone */ }
}

const COMMANDS = new Map([
  ['status', () => guard.screenGuardStatus({})],
  ['unlock', async () => {
    // 上一个 CLI 进程留下的遮罩（如果有）先收掉，再走 unlock 新建自己的遮罩。
    const stalePid = readPrivacyPid();
    if (pidAlive(stalePid)) { try { process.kill(stalePid, 'SIGTERM'); } catch { /* ignore */ } clearPrivacyPid(); }
    const privacyState = { child: null };
    const result = await guard.unlockScreen({ privacyOnUnlock: true, relockOnTaskEnd: false, privacyState });
    if (privacyState.child && privacyState.child.pid) writePrivacyPid(privacyState.child.pid);
    return result;
  }],
  ['lock', () => guard.lockScreen({})],
  ['privacy-on', async () => {
    const existing = readPrivacyPid();
    if (pidAlive(existing)) return { action: 'privacy_on', ok: true, changed: false, state: 'privacy_on', code: 'already_on', message: '隐私屏遮罩已经开着。' };
    const privacyState = { child: null };
    const result = await guard.privacyOn({ privacyState });
    if (privacyState.child && privacyState.child.pid) writePrivacyPid(privacyState.child.pid);
    return result;
  }],
  ['privacy-off', async () => {
    const result = await guard.privacyOff({});
    if (result.ok === true && result.changed === true) { clearPrivacyPid(); return result; }
    const pid = readPrivacyPid();
    if (pidAlive(pid)) {
      try { process.kill(pid, 'SIGTERM'); clearPrivacyPid(); return { action: 'privacy_off', ok: true, changed: true, state: 'privacy_off', code: 'privacy_off', message: '已关闭 CLI 开的隐私屏遮罩。' }; } catch (error) {
        return { action: 'privacy_off', ok: false, changed: false, state: 'privacy_on', code: 'privacy_off_failed', message: `关掉隐私屏遮罩失败：${String(error?.message || error)}` };
      }
    }
    clearPrivacyPid();
    return result;
  }],
  ['privacy-status', () => {
    const result = guard.privacyStatus({});
    if (result.state === 'privacy_on') return result;
    if (pidAlive(readPrivacyPid())) return { ...result, state: 'privacy_on', code: 'privacy_on', message: '本机隐私屏遮罩开着（CLI）。' };
    return result;
  }],
  // 让位态的排队/闲置监听/热键都活在宿主插件的常驻进程里；CLI 是独立短命进程，
  // 这里的状态带不到宿主，显式报错而不是假装成功。真要用：隐私屏上双 Esc、Control+Escape，或调 dsh_screen_guard 工具。
  ['yield-enter', () => ({ action: 'yield_enter', ok: false, changed: false, state: 'normal', code: 'cli_yield_unsupported', message: '让位模式只在 DSH 宿主插件进程内有效：请在隐私屏开着时连按两下 Esc，或调用 dsh_screen_guard 工具的 yield_enter。' })],
  ['yield-exit', () => ({ action: 'yield_exit', ok: false, changed: false, state: 'normal', code: 'cli_yield_unsupported', message: '接回只在 DSH 宿主插件进程内有效：请按 Control+Escape（或配置的让位恢复热键），或调用 dsh_screen_guard 工具的 yield_exit。' })],
]);

const USAGE = [
  'Usage: dsh-screen-guard <command>',
  '',
  'Commands:',
  '  status           Report locked/unlocked and whether the screen password is configured.',
  '  unlock           Unlock once (blue privacy screen first, then type the saved password).',
  '  lock             Send the lock-screen shortcut (Control-Command-Q).',
  '  privacy-on       Cover every display with the blue 请勿打扰 privacy overlay.',
  '  privacy-off      Remove the privacy overlay.',
  '  privacy-status   Report whether the privacy overlay is on.',
  '  yield-enter      Not supported in CLI (host-process state); use double-Esc or the tool action.',
  '  yield-exit       Not supported in CLI (host-process state); use the hotkey or the tool action.',
  '',
  'Prints one JSON object. Exit code is 0 when ok is true, otherwise 1.',
].join('\n');

async function run(argv) {
  const raw = argv[0];
  if (!raw) {
    process.stderr.write(USAGE + '\n');
    return 2;
  }
  if (raw === '--help' || raw === '-h' || raw === 'help') {
    process.stdout.write(USAGE + '\n');
    return 0;
  }
  const command = raw.replace(/_/g, '-');
  const handler = COMMANDS.get(command);
  if (!handler) {
    process.stderr.write(`Unknown command: ${raw}\n\n${USAGE}\n`);
    return 2;
  }
  let result;
  try {
    result = await handler();
  } catch (error) {
    result = { action: command, ok: false, code: 'cli_error', message: String(error?.message || error) };
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  return result && result.ok === true ? 0 : 1;
}

run(process.argv.slice(2)).then((code) => {
  process.stdout.write('', () => process.exit(code));
});
