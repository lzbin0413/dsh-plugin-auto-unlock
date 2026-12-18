// 用途：macOS 锁屏时的一键解锁工具（dsh_screen_guard）。
// 只在用户本机、用户主动配置后生效：用户先在自己的 Mac 上输入一次屏幕密码，
// 用 stdin 存进 macOS 钥匙串的 ai.dsh.screen-guard 专用条目；以后 unlock 自动读取并键入。
// 密码不经过工具参数，也不上手机 API。
'use strict';

/**
 * macOS 屏幕锁定时，computer-use 会报 sessionLocked / SESSION_LOCKED 并要求停下。
 * 本工具补的是「用户已授权这一台 Mac」后的最后一步：向系统锁屏窗口输入登录密码并回车。
 *
 * 边界（有意收窄）：
 *  - 只挂在本机 DSH 的 tools 服务上，不在 /api/mobile/v1/* 下，不开任何手机端路由或权限；
 *  - 只支持 macOS 的「登录后用户锁屏」；FileVault 解锁前、无控制台会话、用户名都拿不到的场景不管；
 *  - 工具不接收也不返回密码。用户调用 enroll 时在本机的隐藏输入框里亲自输入一次，密码经 stdin
 *    存进 macOS 钥匙串的 ai.dsh.screen-guard 专用条目（不是读取系统里已有的登录密码）；之后全自动；
 *  - 没配置专用条目时只报 not_configured，不会弹密码框、不会猜。
 *
 * macOS 没有能让后台进程直接「解锁」的官方 API：这里走 System Events 的 keystroke，
 * 需要宿主/系统给 osascript 辅助功能权限（首次会弹窗）。是否可用以真实 Mac 为准，mock 单测只验逻辑。
 */

const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCREEN_GUARD_SERVICE = 'ai.dsh.screen-guard';
const MAC_OSASCRIPT = '/usr/bin/osascript';
const MAC_SECURITY = '/usr/bin/security';
const MAC_CAFFEINATE = '/usr/bin/caffeinate';
const MAC_IOREG = '/usr/sbin/ioreg';
const MAC_SWIFTC = '/usr/bin/swiftc';
const DEFAULT_TIMEOUT_MS = 3000;
const POLL_ATTEMPTS = 15;
const POLL_INTERVAL_MS = 150;

// CGSessionCopyCurrentDictionary 是只读查询，和 DSH cua 的 NativePlatform.swift 看同一组键。
// JXA 下 C 函数返回 [object Ref]，必须先 ObjC.castRefToObject 才能读 NSDictionary。
const SESSION_STATE_JXA = [
  'ObjC.import("CoreGraphics");',
  'var session = ObjC.castRefToObject($.CGSessionCopyCurrentDictionary());',
  'function flag(key) {',
  '  try { var value = session.objectForKey(key); return !!value && value.boolValue === true; } catch (error) { return false; }',
  '}',
  'console.log(JSON.stringify({ locked: flag("CGSSessionScreenIsLocked"), onConsole: flag("kCGSSessionOnConsoleKey"), loginDone: flag("kCGSessionLoginDoneKey") }));',
].join('\n');

const LOCK_SCREEN_SCRIPT = [
  'tell application "System Events"',
  '  key code 12 using {command down, control down}',
  'end tell',
  '',
].join('\n');

// 隐私屏：用 macOS 自带的 JXA + AppKit 在每块显示器上盖一层蓝色无边框置顶窗，中间大字「请勿打扰」。
// 不需要编译原生 helper；child 一直跑 osascript，杀掉它就恢复。NSWindowSharingNone 想让这层窗
// 尽量不进入系统截屏（是否能被 ScreenCaptureKit 看见要在真机验），可访问性树是否仍可用也未验。
const PRIVACY_OVERLAY_JXA = [
  'ObjC.import("AppKit");',
  'var app = $.NSApplication.sharedApplication;',
  'app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);',
  'app.finishLaunching;',
  'var screens = $.NSScreen.screens;',
  'for (var i = 0; i < screens.count; i += 1) {',
  '  var frame = screens.objectAtIndex(i).frame;',
  '  var win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(frame, $.NSWindowStyleMaskBorderless, $.NSBackingStoreBuffered, false);',
  '  win.setBackgroundColor($.NSColor.colorWithSRGBRedGreenBlueAlpha(0.05, 0.30, 0.75, 1.0));',
  '  win.setOpaque(true);',
  '  win.setAlphaValue(1);',
  '  win.setLevel(1000);',
  '  win.setHasShadow(false);',
  '  win.setIgnoresMouseEvents(false);',
  '  win.setReleasedWhenClosed(false);',
  '  win.setHidesOnDeactivate(false);',
  '  win.setSharingType($.NSWindowSharingNone);',
  '  win.setCollectionBehavior($.NSWindowCollectionBehaviorCanJoinAllSpaces | $.NSWindowCollectionBehaviorFullScreenAuxiliary | $.NSWindowCollectionBehaviorStationary);',
  '  var label = $.NSTextField.alloc.initWithFrame($.NSMakeRect(0, 0, frame.size.width, 200));',
  '  label.setStringValue("请勿打扰");',
  '  label.setFont($.NSFont.boldSystemFontOfSize(Math.max(64, Math.min(180, Math.round(frame.size.width / 12)))));',
  '  label.setTextColor($.NSColor.whiteColor);',
  '  label.setBordered(false);',
  '  label.setDrawsBackground(false);',
  '  label.setEditable(false);',
  '  label.setSelectable(false);',
  '  var lsize = label.attributedStringValue.size;',
  '  label.setFrame($.NSMakeRect((frame.size.width - lsize.width) / 2, (frame.size.height - lsize.height) / 2, lsize.width + 30, lsize.height));',
  '  win.contentView.addSubview(label);',
  '  win.orderFrontRegardless;',
  '}',
  'console.log("DSH_PRIVACY_OVERLAY_READY " + screens.count);',
  'app.run;',
  '',
].join('\n');
const PRIVACY_READY_MARKER = 'DSH_PRIVACY_OVERLAY_READY';
const PRIVACY_START_TIMEOUT_MS = 3000;
const privacyState = { child: null };
// 按 agentId 分开记：每个 Agent 解锁成功后各挂一份「这个 Agent 的 agent/status 变 idle 就回锁」。
// 无 agentId 的手工调用用空字符串当 key。
const taskRelockState = { byAgent: new Map(), lastResult: null };
const AUTO_UNLOCK_TOOL = 'cua_run_code';
const ESCAPE_MONITOR_READY_PREFIX = 'DSH_ESCAPE_MONITOR_READY';
const ESCAPE_KEY_LINE = 'DSH_ESCAPE_KEY';
const ESCAPE_DOUBLE_TAP_MS = 1500;
const ESCAPE_MONITOR_START_TIMEOUT_MS = 5000;
const ESCAPE_MONITOR_COMPILE_TIMEOUT_MS = 120000;
const escapeMonitorState = {
  status: 'idle',
  message: '',
  child: null,
  lastEscapeAt: 0,
  lastTriggerAt: null,
  triggerCount: 0,
  busy: false,
  lastResult: '',
};
// v0.4.0 人工接管：一个与场景无关的暂停门。第一个明确场景是 captcha（AI 解不了的复杂图形验证），
// scene 是开放字符串，以后新场景只加值，不改接口、不改状态机。
const humanHandoffState = {
  active: false,
  scene: '',
  reason: '',
  agentId: null,
  startedAt: null,
  privacyBefore: false,
  relockAgents: [],
};

// v0.7.0 让位模式：主人中途回来，想自己用电脑又不打断 AI。
// 进入：隐私屏开着时双 Esc（lock 确认 → 撤隐私屏 → 进让位）。期间 cua_run_code 在闸门处 await 排队（不 deny、不丢任务）；
// 退出：①全局恢复热键（默认 Control+Escape）②检测到 HID 闲置达到 yieldIdleMs（默认 5 分钟）自动接回。
// 退出动作：重新盖隐私屏 → 恢复闸门与任务结束回锁 → 排队调用继续（屏幕锁着就走既有自动解锁）。
const DEFAULT_YIELD_HOTKEY = 'Control+Escape';
const YIELD_TAKEOVER_SCENE = 'yield';
const YIELD_HOTKEY_READY_PREFIX = 'DSH_HOTKEY_READY';
const YIELD_HOTKEY_PRESSED_LINE = 'DSH_HOTKEY_PRESSED';
const YIELD_HOTKEY_START_TIMEOUT_MS = 5000;
const YIELD_HOTKEY_COMPILE_TIMEOUT_MS = 120000;
const DEFAULT_YIELD_IDLE_MS = 5 * 60 * 1000;
const YIELD_IDLE_POLL_MS = 15000;
const yieldState = {
  active: false,
  reason: '',
  startedAt: null,
  privacyBefore: false,
  relockAgents: [],
  waiters: [],
  resumeSignal: null,
  idleTimer: null,
  lastResult: '',
};
const yieldHotkeyState = {
  status: 'idle',
  message: '',
  child: null,
  accelerator: '',
  lastPressedAt: null,
  pressCount: 0,
  lastResult: '',
};

const NOT_CONFIGURED_MESSAGE = '还没有配置屏幕密码（macOS 钥匙串的 ai.dsh.screen-guard 专用条目）。'
  + '请调用 dsh_screen_guard 的 enroll 动作（会在用户本人面前弹隐藏输入框，需要用户本人输入）：输入一次后存进这个专用条目，'
  + '以后 unlock 会自动读取并键入。不要把密码发到对话里。';
const ENROLL_PROMPT = '请输入这台 Mac 的锁屏密码。它只会存进钥匙串的 ai.dsh.screen-guard 专用条目，不会显示，也不会进入对话。';

/** 跑一个子进程并把 stdout/stderr 收成字符串；不抛错，超时会杀掉子进程。 */
function runProcess(file, args, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error?.message || error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish({ code: -1, stdout, stderr: stderr || 'timeout' });
    }, options.timeoutMs || DEFAULT_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (error) => finish({ code: -1, stdout, stderr: String(error?.message || error) }));
    child.on('close', (code) => finish({ code: code == null ? -1 : code, stdout, stderr }));
    try { child.stdin.end(options.input || ''); } catch { /* 关得快时 stdin 可能已关 */ }
  });
}

async function invoke(run, file, args, options = {}) {
  try {
    const result = await run(file, args, options);
    if (result && typeof result === 'object') return result;
    return { code: -1, stdout: '', stderr: 'invalid runner result' };
  } catch (error) {
    return { code: -1, stdout: '', stderr: String(error?.message || error) };
  }
}

/** 把 osascript 的输出（JXA 的 console.log 走 stderr）解析成锁屏状态。 */
function parseScreenState(text) {
  const lines = String(text || '').split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
    try {
      const value = JSON.parse(trimmed);
      if (typeof value.locked !== 'boolean') continue;
      const onConsole = value.onConsole === true;
      const loginDone = value.loginDone === true;
      // 和 NativePlatform.swift 的判定一致：屏幕已锁 → true；明确在控制台且登录完成 → false；其余未知。
      const locked = value.locked === true ? true : (onConsole && loginDone ? false : null);
      return { locked, onConsole, loginDone };
    } catch { /* 不是那行 JSON，继续往上看 */ }
  }
  return null;
}

/** 读当前 macOS 会话状态；读不到返回 null，不猜。 */
async function getScreenState(deps = {}) {
  const run = deps.run || runProcess;
  const result = await invoke(run, MAC_OSASCRIPT, ['-l', 'JavaScript', '-e', SESSION_STATE_JXA], { timeoutMs: 3000 });
  if (result.code !== 0) return null;
  return parseScreenState(`${result.stdout || ''}\n${result.stderr || ''}`);
}

function quoteAppleScriptString(value) {
  return '"' + String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n') + '"';
}

/** 解锁脚本只走 stdin（不以命令行参数传，避免出现在 ps 里）。 */
function buildUnlockScript(password) {
  return [
    'tell application "System Events"',
    '  keystroke ' + quoteAppleScriptString(password),
    '  delay 0.25',
    '  key code 36',
    'end tell',
    '',
  ].join('\n');
}

/** 从 ai.dsh.screen-guard 专用钥匙串条目读密码；没配置（退出码非 0）返回 null。绝不把读到的值写日志/返回值。 */
async function readScreenPassword(deps = {}) {
  const run = deps.run || runProcess;
  const service = deps.service || SCREEN_GUARD_SERVICE;
  const result = await invoke(run, MAC_SECURITY, ['find-generic-password', '-s', service, '-w'], { timeoutMs: 3000 });
  if (result.code !== 0) return null;
  const value = String(result.stdout || '').replace(/\r?\n$/, '');
  return value.length > 0 ? value : null;
}

/** enroll 的隐藏输入框：用户本人输一次（不回显），osascript 只把结果交给本进程的 stdin，不进对话。 */
function buildEnrollScript() {
  return [
    'set answer to display dialog ' + quoteAppleScriptString(ENROLL_PROMPT) + ' default answer "" with hidden answer buttons {"取消", "保存到钥匙串"} default button "保存到钥匙串" cancel button "取消"',
    'return text returned of answer',
    '',
  ].join('\n');
}

/**
 * 一次性登记屏幕密码（用户自己输入版）。不接收 password 参数：密码只来自本机隐藏输入框（或单测注入），
 * 经 security 的 stdin（-w 末位的方式）写进 macOS 钥匙串的 ai.dsh.screen-guard 专用条目。
 * 返回值永不包含密码；之后 unlock 自动读这个条目并模拟输入。
 */
async function enrollScreenPassword(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'enroll', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const run = deps.run || runProcess;
  let password = null;
  if (typeof deps.askPassword === 'function') {
    try { password = await deps.askPassword(deps); } catch { password = null; }
  } else {
    const asked = await invoke(run, MAC_OSASCRIPT, ['-l', 'AppleScript', '-e', buildEnrollScript()], { timeoutMs: deps.enrollTimeoutMs || 120000 });
    if (asked.code !== 0) {
      return { action: 'enroll', ok: false, changed: false, state: 'unknown', code: 'enroll_cancelled', message: '没有保存：用户取消了密码输入框，或无法显示它。' };
    }
    password = String(asked.stdout || '').replace(/\r?\n$/, '');
  }
  if (typeof password !== 'string' || password.length === 0) {
    return { action: 'enroll', ok: false, changed: false, state: 'unknown', code: 'enroll_cancelled', message: '没有保存：没有拿到密码。' };
  }
  const account = deps.account || process.env.USER || '';
  const service = deps.service || SCREEN_GUARD_SERVICE;
  // -w 放在最后 = security 自己从 stdin 读密码+复述；密码不出现在 argv（ps 看不到）。
  const result = await invoke(run, MAC_SECURITY, ['add-generic-password', '-U', '-a', account, '-s', service, '-w'], {
    timeoutMs: 5000,
    input: password + '\n' + password + '\n',
  });
  if (result.code !== 0) {
    const detail = redact(`${result.stderr || ''} ${result.stdout || ''}`, password);
    return { action: 'enroll', ok: false, changed: false, state: 'unknown', code: 'enroll_failed', message: `写入 macOS 钥匙串失败（exit ${result.code}）${detail ? '：' + detail : ''}` };
  }
  return { action: 'enroll', ok: true, changed: true, state: 'configured', configured: true, code: 'enrolled', message: '已把屏幕密码存进 macOS 钥匙串的 ai.dsh.screen-guard 专用条目。以后 unlock 会自动读取并输入，不需要每次手输。' };
}

function redact(text, secret) {
  let value = String(text || '');
  if (secret) value = value.split(String(secret)).join('[redacted]');
  return value.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function privacyStateFor(deps = {}) {
  return deps.privacyState || privacyState;
}

function privacyOverlayAlive(child) {
  if (!child || child.killed === true) return false;
  if (child.exitCode !== null && child.exitCode !== undefined) return false;
  if (child.signalCode !== null && child.signalCode !== undefined) return false;
  return true;
}

/**
 * 找本插件残留的隐私屏 osascript 进程。HMR 重载会让模块级 privacyState 归零，
 * 旧 child 不在手边时 privacy_status 会谎报「没开」、privacy_off 也杀不到 → 屏幕被蓝色遮罩锁死。
 * 按脚本里的 DSH_PRIVACY_OVERLAY_READY 标记扫，只找死掉的 state 之外的真实遮罩。
 */
function isPrivacyOverlayCommand(command) {
  const text = String(command || '');
  return text.includes('/usr/bin/osascript')
    && text.includes(' -l JavaScript -e ')
    && text.includes('ObjC.import("AppKit")')
    && text.includes(PRIVACY_READY_MARKER);
}

function scanPrivacyOverlayPids(deps = {}) {
  try {
    const exec = deps.execFileSync || execFileSync;
    const out = exec('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 2000 });
    const pids = [];
    for (const line of out.split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(.+)$/);
      if (match && isPrivacyOverlayCommand(match[2])) pids.push(Number(match[1]));
    }
    return pids;
  } catch {
    return [];
  }
}

function privacyOverlayPids(deps = {}) {
  return typeof deps.listPrivacyOverlayPids === 'function' ? deps.listPrivacyOverlayPids() : scanPrivacyOverlayPids(deps);
}

function privacyOverlayOn(deps = {}) {
  return privacyOverlayAlive(privacyStateFor(deps).child) || privacyOverlayPids(deps).length > 0;
}

function killPrivacyOverlayPid(pid, deps = {}) {
  if (typeof deps.killPrivacyOverlayPid === 'function') return deps.killPrivacyOverlayPid(pid);
  process.kill(pid, 'SIGTERM');
}

/** 起一个常驻 osascript helper，等它在 stderr 打 READY 再返回。它一死窗口就消失。 */
function startPrivacyOverlay(deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const osascript = deps.osascriptPath || MAC_OSASCRIPT;
  const timeoutMs = deps.privacyStartTimeoutMs == null ? PRIVACY_START_TIMEOUT_MS : deps.privacyStartTimeoutMs;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(osascript, ['-l', 'JavaScript', '-e', PRIVACY_OVERLAY_JXA], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: String(error?.message || error) });
      return;
    }
    let settled = false;
    let text = '';
    const cleanup = () => {
      try { child.stdout?.removeListener('data', onData); } catch { /* ignore */ }
      try { child.stderr?.removeListener('data', onData); } catch { /* ignore */ }
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(result);
    };
    const onData = (chunk) => {
      text += String(chunk);
      const ready = text.match(/DSH_PRIVACY_OVERLAY_READY\s+(\d+)/);
      if (ready) {
        if (Number(ready[1]) < 1) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          finish({ ok: false, error: 'privacy overlay reported 0 screens' });
        } else {
          finish({ ok: true, child });
        }
      } else if (text.length > 4096) text = text.slice(-1024);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ ok: false, error: 'privacy overlay startup timed out' });
    }, timeoutMs);
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', (error) => finish({ ok: false, error: String(error?.message || error) }));
    child.once('exit', (code, signal) => {
      if (!settled) finish({ ok: false, error: `privacy overlay exited before ready (code ${code}, signal ${signal || ''})` });
    });
  });
}

async function privacyOn(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'privacy_on', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const state = privacyStateFor(deps);
  if (privacyOverlayOn(deps)) {
    return { action: 'privacy_on', ok: true, changed: false, state: 'privacy_on', code: 'already_on', message: '隐私屏遮罩已经开着。' };
  }
  let started = null;
  try { started = await (deps.startPrivacyOverlay || startPrivacyOverlay)(deps); } catch (error) { started = { ok: false, error: String(error?.message || error) }; }
  if (!started || !started.ok || !started.child || !privacyOverlayAlive(started.child)) {
    const detail = redact(started && started.error ? started.error : '', null);
    return { action: 'privacy_on', ok: false, changed: false, state: 'unknown', code: 'privacy_unavailable', message: `隐私屏遮罩启动失败${detail ? '：' + detail : ''}` };
  }
  state.child = started.child;
  if (typeof started.child.once === 'function') {
    started.child.once('exit', () => { if (state.child === started.child) state.child = null; });
  }
  if (!privacyOverlayOn(deps)) {
    return { action: 'privacy_on', ok: false, changed: false, state: 'unknown', code: 'privacy_unavailable', message: '隐私屏遮罩启动后立即消失，请重试 privacy_on。' };
  }
  return { action: 'privacy_on', ok: true, changed: true, state: 'privacy_on', code: 'privacy_on', message: '已开启本机隐私屏：每块显示器上盖了蓝色置顶遮罩，中央写着「请勿打扰」。' };
}

async function privacyOff(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'privacy_off', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const state = privacyStateFor(deps);
  const child = state.child;
  const childAlive = privacyOverlayAlive(child);
  const stalePids = privacyOverlayPids(deps).filter((pid) => !childAlive || !child || pid !== child.pid);
  if (!childAlive && stalePids.length === 0) {
    state.child = null;
    return { action: 'privacy_off', ok: true, changed: false, state: 'privacy_off', code: 'not_on', message: '隐私屏遮罩当前没有开。' };
  }
  if (childAlive) {
    try { child.kill('SIGTERM'); } catch (error) {
      return { action: 'privacy_off', ok: false, changed: false, state: 'privacy_on', code: 'privacy_off_failed', message: `关掉隐私屏遮罩失败：${redact(error?.message || error, null)}` };
    }
  }
  for (const pid of stalePids) {
    try { killPrivacyOverlayPid(pid, deps); } catch { /* 已死也当作关掉 */ }
  }
  state.child = null;
  return { action: 'privacy_off', ok: true, changed: true, state: 'privacy_off', code: 'privacy_off', message: '已关闭本机隐私屏遮罩。' };
}

function privacyStatus(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'privacy_status', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const active = privacyOverlayOn(deps);
  return { action: 'privacy_status', ok: true, changed: false, state: active ? 'privacy_on' : 'privacy_off', code: active ? 'privacy_on' : 'privacy_off', message: active ? '本机隐私屏遮罩开着。' : '本机隐私屏遮罩没开。' };
}

/**
 * 插件卸载/HMR 重载时把本模块起的隐私屏 child 收掉。没有它：模块级 state 被新模块重置，
 * 旧 osascript 仍盖在屏上，status 还报「没开」→ 用户按 Ctrl+Esc 也退不出。ctx.effect 的 cleanup
 * 是 DSH 在停旧 fiber 时调用的。
 */
function installPrivacyLifecycle(ctx, deps = {}) {
  if (!ctx || typeof ctx.effect !== 'function') return () => {};
  try {
    const dispose = ctx.effect(() => () => {
      const state = privacyStateFor(deps);
      if (privacyOverlayAlive(state.child)) {
        try { state.child.kill('SIGTERM'); } catch { /* 已死 */ }
      }
      state.child = null;
      for (const pid of privacyOverlayPids(deps)) {
        try { killPrivacyOverlayPid(pid, deps); } catch { /* 已死 */ }
      }
    });
    return typeof dispose === 'function' ? dispose : () => {};
  } catch {
    return () => {};
  }
}

function taskRelockStateFor(deps = {}) {
  return deps.taskRelockState || taskRelockState;
}

function taskRelockEntriesFor(deps = {}) {
  const state = taskRelockStateFor(deps);
  if (!(state.byAgent instanceof Map)) state.byAgent = new Map();
  return state.byAgent;
}

/** 回锁状态：pending = 解锁成功后挂着一笔「这个 Agent 的任务结束就回锁」。没有计时器、没有时限。 */
function taskRelockStatus(deps = {}) {
  const entries = taskRelockEntriesFor(deps);
  if (typeof deps.agentId === 'string' && deps.agentId) {
    const record = entries.get(deps.agentId) || null;
    return { pending: !!record && record.pending === true, agentId: record ? deps.agentId : null, lastResult: record ? (record.lastResult || null) : null };
  }
  const pendingEntries = [...entries].filter(([, record]) => record && record.pending === true);
  const first = pendingEntries[0] || null;
  return { pending: pendingEntries.length > 0, agentId: first ? first[0] : null, lastResult: first ? (first[1].lastResult || null) : null };
}

function clearTaskRelock(deps = {}, options = {}) {
  const state = taskRelockStateFor(deps);
  const entries = taskRelockEntriesFor(deps);
  if (options.all === true || !(typeof deps.agentId === 'string' && deps.agentId)) entries.clear();
  else entries.delete(deps.agentId);
  return state;
}

function markTaskRelockPending(deps = {}) {
  const state = taskRelockStateFor(deps);
  const key = typeof deps.agentId === 'string' && deps.agentId ? deps.agentId : '';
  taskRelockEntriesFor(deps).set(key, { pending: true, lastResult: null });
  state.lastResult = null;
  return state;
}

function humanHandoffStateFor(deps = {}) {
  return deps.handoffState || humanHandoffState;
}

function humanHandoffStatus(deps = {}) {
  const state = humanHandoffStateFor(deps);
  return {
    active: state.active === true,
    scene: state.scene || '',
    reason: state.reason || '',
    agentId: state.agentId || null,
    startedAt: state.startedAt || null,
  };
}

function escapeMonitorStateFor(deps = {}) {
  return deps.escapeMonitorState || escapeMonitorState;
}

function escapeMonitorStatus(deps = {}) {
  const state = escapeMonitorStateFor(deps);
  const status = state.status || 'idle';
  return { status, registered: status === 'registered', message: state.message || '' };
}

/**
 * 隐私屏开着时连按两下 Esc 的第二个 keydown（v0.7.0 起＝进入让位模式）：
 * 先锁屏并确认锁上，才撤隐私屏、激活让位态。顺序颠倒会闪一下桌面；锁不上就什么都不撤。
 * 让位态记录隐私屏/待回锁现场，exitYield（热键或闲置自动）时原样恢复。
 */
async function handleEscapeTakeover(deps = {}) {
  const handoffState = humanHandoffStateFor(deps);
  const state = escapeMonitorStateFor(deps);
  if (handoffState.active === true) {
    return { action: 'escape_takeover', ok: false, changed: false, state: 'human_handoff', code: 'already_human_handoff', handoffActive: true, handoffScene: handoffState.scene || '', message: '已经在人工接管中，不需要再次双 Esc。' };
  }
  if (yieldStateFor(deps).active === true) {
    return { action: 'escape_takeover', ok: false, changed: false, state: 'yield', code: 'already_yield', yieldActive: true, message: '已经在让位模式中，不需要再次双 Esc。' };
  }
  if (!privacyOverlayOn(deps)) {
    state.lastResult = 'privacy_not_on';
    return { action: 'escape_takeover', ok: false, changed: false, state: 'normal', code: 'privacy_not_on', message: '隐私屏没开着，双 Esc 不触发；普通 Esc 不受影响。' };
  }
  const verified = await lockScreenVerified({ ...deps, preserveTaskRelock: true });
  if (!verified.ok) {
    state.lastResult = verified.code === 'lock_failed' ? 'lock_failed' : 'lock_unverified';
    return {
      action: 'escape_takeover', ok: false, changed: false, state: 'unknown',
      code: verified.code === 'lock_failed' ? 'escape_lock_failed' : 'escape_lock_unverified',
      message: `按了两次 Esc，但${verified.code === 'lock_failed' ? '锁屏没发出去' : '没确认到锁屏'}：${verified.message}为防偷看，隐私屏没撤。`,
    };
  }
  const yieldView = await activateYield(deps, 'double_escape');
  state.lastResult = 'escape_yield';
  return {
    action: 'escape_takeover', ok: true, changed: true, state: 'yield',
    yieldActive: true, code: 'escape_yield', waiting: yieldView.waiting,
    message: '已锁屏并收起隐私屏，进入让位模式：你可以自己输密码用电脑，AI 的电脑操作会排队等你用完。'
      + '按 Control+Escape（或配置的让位恢复热键）立刻接回；闲置达到设定时间也会自动接回。误触就停在锁屏。',
  };
}

/** 每次 Esc keydown 都进这里：只有隐私屏开着才计时，1.5 秒内第二下触发接管。 */
async function handleEscapeMonitorKey(deps = {}, now = Date.now()) {
  const state = escapeMonitorStateFor(deps);
  if (!privacyOverlayOn(deps)) {
    state.lastEscapeAt = 0;
    return { triggered: false };
  }
  const gap = deps.escapeDoubleTapMs || ESCAPE_DOUBLE_TAP_MS;
  if (state.lastEscapeAt && now - state.lastEscapeAt <= gap) {
    state.lastEscapeAt = 0;
    if (state.busy) return { triggered: false };
    state.triggerCount = (state.triggerCount || 0) + 1;
    state.lastTriggerAt = now;
    state.busy = true;
    try { return await handleEscapeTakeover(deps); } finally { state.busy = false; }
  }
  state.lastEscapeAt = now;
  return { triggered: false };
}

async function resolveEscapeMonitorHelperBinary(deps = {}) {
  if (deps.escapeMonitorBinary) return deps.escapeMonitorBinary;
  const source = deps.escapeMonitorSource || path.join(__dirname, 'privacy-escape-monitor.swift');
  const info = fs.statSync(source);
  const hash = crypto.createHash('sha1')
    .update(`${source}:${info.size}:${info.mtimeMs}:${process.arch}`)
    .digest('hex')
    .slice(0, 16);
  const binary = path.join(os.tmpdir(), `dsh-screen-guard-escape-${hash}`);
  if (!fs.existsSync(binary)) {
    const run = deps.run || runProcess;
    const built = await run(MAC_SWIFTC, ['-O', source, '-o', binary], { timeoutMs: ESCAPE_MONITOR_COMPILE_TIMEOUT_MS });
    if (built.code !== 0) throw new Error(`swiftc exit ${built.code}: ${String(built.stderr || built.stdout || '').slice(0, 300)}`);
  }
  return binary;
}

/** 常驻的全局 Esc 监听 helper（NSEvent 全局监听，只被动收到，不吞按键）。 */
async function startEscapeTakeoverMonitor(deps = {}) {
  const state = escapeMonitorStateFor(deps);
  if (state.status === 'registered' && state.child) return true;
  state.status = 'starting';
  state.message = '正在启动隐私屏双 Esc 接管监听...';
  let binary;
  try {
    binary = await (deps.resolveEscapeMonitor || resolveEscapeMonitorHelperBinary)(deps);
  } catch (error) {
    state.status = 'unavailable';
    state.message = `隐私屏双 Esc 监听不可用：${String(error?.message || error).slice(0, 300)}`;
    return false;
  }
  let child;
  try {
    child = (deps.spawnEscapeMonitor || spawn)(binary, [], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    state.status = 'unavailable';
    state.message = `隐私屏双 Esc 监听不可用：${String(error?.message || error).slice(0, 300)}`;
    return false;
  }
  state.child = child;
  return new Promise((resolve) => {
    let resolved = false;
    let stderrText = '';
    let pending = '';
    const timeout = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
      state.status = 'unavailable';
      state.message = '隐私屏双 Esc 监听启动超时。';
      resolve(false);
    }, deps.escapeMonitorStartTimeoutMs || ESCAPE_MONITOR_START_TIMEOUT_MS);
    const fail = (message) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeout);
      state.status = 'unavailable';
      state.message = message;
      resolve(false);
    };
    const onLine = (line) => {
      const text = line.trim();
      if (text.startsWith(ESCAPE_MONITOR_READY_PREFIX)) {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);
        state.status = 'registered';
        state.message = '隐私屏期间连按两下 Esc：立刻锁屏并进入人工接管。';
        resolve(true);
        return;
      }
      if (text === ESCAPE_KEY_LINE) handleEscapeMonitorKey(deps).catch(() => {});
    };
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        pending += String(chunk);
        for (let newline = pending.indexOf('\n'); newline >= 0; newline = pending.indexOf('\n')) {
          onLine(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
        }
      });
    }
    if (child.stderr) child.stderr.on('data', (chunk) => { stderrText = (stderrText + String(chunk)).slice(-1000); });
    if (typeof child.once === 'function') {
      child.once('error', (error) => fail(`隐私屏双 Esc 监听不可用：${String(error?.message || error).slice(0, 300)}`));
      child.once('exit', (code, signal) => {
        if (state.child === child) state.child = null;
        if (!resolved) fail(`隐私屏双 Esc 监听 helper 退出（code ${code}${signal ? ', signal ' + signal : ''}）${stderrText ? ': ' + stderrText.trim().slice(0, 250) : ''}`);
        else if (state.status === 'registered') { state.status = 'stopped'; state.message = '隐私屏双 Esc 监听已停止。'; }
      });
    }
  });
}

function stopEscapeTakeoverMonitor(deps = {}) {
  const state = escapeMonitorStateFor(deps);
  if (state.child) {
    try { state.child.kill('SIGTERM'); } catch { /* 已退出 */ }
    state.child = null;
  }
  if (state.status === 'registered' || state.status === 'starting') {
    state.status = 'stopped';
    state.message = '隐私屏双 Esc 监听已停止。';
  }
}

function installEscapeTakeoverMonitor(ctx, deps = {}) {
  if (!ctx) return () => {};
  const start = () => {
    const runStart = deps.startEscapeMonitor || startEscapeTakeoverMonitor;
    try {
      const pending = runStart(deps);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* 监听失败不能影响宿主 */ }
  };
  const stop = () => stopEscapeTakeoverMonitor(deps);
  if (typeof ctx.effect === 'function') {
    try {
      const dispose = ctx.effect(() => {
        start();
        return stop;
      });
      return typeof dispose === 'function' ? dispose : stop;
    } catch { /* fall through */ }
  }
  start();
  return stop;
}

function normalizeHumanHandoffScene(value) {
  const text = String(value == null ? '' : value).trim();
  return text ? text.slice(0, 80) : 'unspecified';
}

function humanHandoffDenyReason(deps = {}) {
  const status = humanHandoffStatus(deps);
  return `当前处于人工接管中（scene: ${status.scene || 'unspecified'}）。用户完成前不要调用 cua_run_code。`
    + '请等用户说完成后，先调用 dsh_screen_guard 的 human_resume 动作。';
}

/**
 * 进入人工接管：先把隐私屏关掉、把本机所有待执行的任务结束回锁暂停（免得 Agent 一 idle 就锁屏），
 * 再亮出「人工接管中」这个全局状态。它期间 cua_run_code 的自动解锁闸门一律 deny。
 */
async function humanHandoff(deps = {}) {
  const state = humanHandoffStateFor(deps);
  const scene = normalizeHumanHandoffScene(deps.scene);
  if (state.active === true) {
    return {
      action: 'human_handoff', ok: true, changed: false, state: 'human_handoff',
      handoffActive: true, handoffScene: state.scene || scene, code: 'already_human_handoff',
      message: `已经在人工接管中（场景：${state.scene || scene}）。请用户操作屏幕；用户说完成后，调用 dsh_screen_guard 的 human_resume 动作。`,
    };
  }
  const privacyBefore = privacyOverlayOn(deps);
  const relockAgents = [...taskRelockEntriesFor(deps)]
    .filter(([, record]) => record && record.pending === true)
    .map(([key]) => key);
  state.active = true;
  state.scene = scene;
  state.reason = String(deps.reason == null ? '' : deps.reason).slice(0, 500);
  state.agentId = deps.agentId || null;
  state.startedAt = Date.now();
  state.privacyBefore = privacyBefore;
  state.relockAgents = relockAgents;
  clearTaskRelock(deps, { all: true });
  let privacyResult = null;
  if (privacyBefore) privacyResult = await privacyOff(deps);
  const privacyNote = privacyBefore
    ? (privacyResult && privacyResult.ok === false ? '隐私屏遮罩没关掉，请先手动关掉隐私屏。' : '隐私屏已关。')
    : '隐私屏本来没开。';
  return {
    action: 'human_handoff', ok: true, changed: true, state: 'human_handoff',
    handoffActive: true, handoffScene: scene, code: 'human_handoff',
    message: `已进入人工接管（场景：${scene}）。${privacyNote}自动解锁和任务结束回锁已暂停。`
      + '请让用户现在操作屏幕；用户说完成后，调用 dsh_screen_guard 的 human_resume 动作。',
  };
}

/** 退出人工接管：恢复接管前的隐私屏，并恢复接管前挂着的任务结束回锁。 */
async function humanResume(deps = {}) {
  const state = humanHandoffStateFor(deps);
  if (state.active !== true) {
    return { action: 'human_resume', ok: false, changed: false, state: 'normal', handoffActive: false, code: 'no_human_handoff', message: '当前不在人工接管中。' };
  }
  const scene = state.scene || 'unspecified';
  const privacyBefore = state.privacyBefore === true;
  const relockAgents = Array.isArray(state.relockAgents) ? state.relockAgents.slice() : [];
  state.active = false;
  state.scene = '';
  state.reason = '';
  state.agentId = null;
  state.startedAt = null;
  state.privacyBefore = false;
  state.relockAgents = [];
  let coverResult = null;
  if (privacyBefore) coverResult = await privacyOn(deps);
  for (const id of relockAgents) markTaskRelockPending({ ...deps, agentId: id });
  const privacyNote = privacyBefore
    ? (coverResult && coverResult.ok === false ? '隐私屏没恢复（' + (coverResult.message || coverResult.code || '未知原因') + '）。' : '隐私屏已恢复。')
    : '';
  return {
    action: 'human_resume', ok: true, changed: true, state: 'normal', handoffActive: false,
    handoffScene: scene, code: 'human_resumed', relockPending: relockAgents.length > 0,
    message: `已退出人工接管（场景：${scene}）并恢复自动解锁闸门。${privacyNote}`
      + (relockAgents.length > 0 ? '接管前的任务结束回锁也已恢复。' : '') + '可以继续原任务了。',
  };
}

// ===================== 让位模式（v0.7.0）=====================
// 场景：AI 盖着隐私屏干活时主人中途回来，双 Esc 锁屏让位：主人自己输密码进去用电脑，
// AI 的 cua_run_code 在闸门处排队等待（不报错、不丢任务）；主人走后（热键或闲置自动）重新盖隐私屏接回。

function yieldStateFor(deps = {}) {
  return deps.yieldState || yieldState;
}

function yieldHotkeyStateFor(deps = {}) {
  return deps.yieldHotkeyState || yieldHotkeyState;
}

function yieldHotkeySpec(deps = {}) {
  const raw = deps.yieldHotkey;
  if (raw === undefined) return DEFAULT_YIELD_HOTKEY;
  if (raw === null) return '';
  return String(raw).trim();
}

const YIELD_HOTKEY_MODIFIERS = Object.freeze({
  control: 4096,
  ctrl: 4096,
  option: 2048,
  alt: 2048,
  shift: 512,
  command: 256,
  cmd: 256,
});
// macOS Carbon 虚拟键码（Events.h）。字母按 ANSI 键盘位置，不是字母顺序。
const YIELD_HOTKEY_KEY_CODES = Object.freeze({
  escape: 53, esc: 53, tab: 48, space: 49, return: 36, enter: 36, delete: 51, backspace: 51,
  arrowleft: 123, left: 123, arrowright: 124, right: 124, arrowdown: 125, down: 125,
  arrowup: 126, up: 126, home: 115, end: 119, pageup: 116, pagedown: 121,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101,
  f10: 109, f11: 103, f12: 111,
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12,
  w: 13, e: 14, r: 15, y: 16, t: 17, o: 31, u: 32, i: 34, p: 35, l: 37, j: 38,
  k: 40, n: 45, m: 46, 1: 18, 2: 19, 3: 20, 4: 21, 5: 23, 6: 22, 7: 26, 8: 28,
  9: 25, 0: 29, minus: 27, '-': 27, '=': 24, equal: 24, '[': 33, ']': 30,
  '\\': 42, ';': 41, "'": 39, ',': 43, '.': 47, '/': 44, '`': 50,
});

/** 把 `Control+Escape` 解析成 Carbon keyCode + modifiers；至少带 Control/Option/Command 之一。 */
function parseYieldHotkey(accelerator) {
  const text = String(accelerator == null ? '' : accelerator).trim();
  if (!text) {
    return { ok: false, code: 'hotkey_empty', message: '未配置让位恢复热键（yieldHotkey 为空）。' };
  }
  let modifiers = 0;
  let keyCode = null;
  for (const rawToken of text.split('+')) {
    const token = rawToken.trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(YIELD_HOTKEY_MODIFIERS, lower)) {
      modifiers |= YIELD_HOTKEY_MODIFIERS[lower];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(YIELD_HOTKEY_KEY_CODES, lower)) {
      return { ok: false, code: 'invalid_hotkey', message: `无法识别让位恢复热键里的键名：${token}` };
    }
    if (keyCode !== null) {
      return { ok: false, code: 'invalid_hotkey', message: '让位恢复热键只能包含一个主键。' };
    }
    keyCode = YIELD_HOTKEY_KEY_CODES[lower];
  }
  if (keyCode === null) {
    return { ok: false, code: 'invalid_hotkey', message: '让位恢复热键缺少主键（例：Control+Escape）。' };
  }
  if ((modifiers & (4096 | 2048 | 256)) === 0) {
    return { ok: false, code: 'invalid_hotkey', message: '让位恢复热键至少要带 Control、Option 或 Command 之一，避免抢走普通按键。' };
  }
  return { ok: true, keyCode, modifiers };
}

function yieldStatus(deps = {}) {
  const state = yieldStateFor(deps);
  return {
    active: state.active === true,
    reason: state.reason || '',
    startedAt: state.startedAt || null,
    waiting: Array.isArray(state.waiters) ? state.waiters.length : 0,
  };
}

function yieldHotkeyStatusView(deps = {}) {
  const state = yieldHotkeyStateFor(deps);
  const accelerator = yieldHotkeySpec(deps);
  const enabled = accelerator !== '';
  const status = enabled ? (state.status || 'idle') : 'disabled';
  return { enabled, accelerator, status, registered: status === 'registered', message: state.message || '' };
}

/** 读 HIDIdleTime（ioreg，纳秒）→ 毫秒；读不到返回 null，不猜。 */
async function readHidIdleMs(deps = {}) {
  const run = deps.run || runProcess;
  const result = await invoke(run, MAC_IOREG, ['-c', 'IOHIDSystem'], { timeoutMs: 3000 });
  if (result.code !== 0) return null;
  const match = `${result.stdout || ''}\n${result.stderr || ''}`.match(/"HIDIdleTime"\s*=\s*(\d+)/);
  if (!match) return null;
  const ns = Number(match[1]);
  return Number.isFinite(ns) ? ns / 1e6 : null;
}

/** 锁屏并轮询确认 locked===true；锁不上或确认不到都返回 ok:false，调用方不得撤隐私屏。 */
async function lockScreenVerified(deps = {}) {
  const locked = await lockScreen(deps, { preserveTaskRelock: deps.preserveTaskRelock === true });
  if (!locked.ok) return { ok: false, code: 'lock_failed', message: locked.message };
  const sleep = deps.sleep || ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
  const attempts = deps.pollAttempts || POLL_ATTEMPTS;
  const interval = deps.pollIntervalMs == null ? POLL_INTERVAL_MS : deps.pollIntervalMs;
  for (let i = 0; i < attempts; i += 1) {
    await sleep(interval);
    let after = null;
    try { after = await getScreenState(deps); } catch { after = null; }
    if (after && after.locked === true) return { ok: true };
  }
  return { ok: false, code: 'lock_unverified', message: '已发送锁屏快捷键，但没确认到锁屏。' };
}

/**
 * 激活让位态（不负责锁屏，锁屏由调用方先完成并验证）：
 * 记下隐私屏/待回锁现场 → 清回锁 pending → 撤隐私屏 → 启动闲置自动接回监听。
 */
async function activateYield(deps = {}, reason = 'double_escape') {
  const state = yieldStateFor(deps);
  state.privacyBefore = privacyOverlayOn(deps);
  state.relockAgents = [...taskRelockEntriesFor(deps)]
    .filter(([, record]) => record && record.pending === true)
    .map(([key]) => key);
  state.active = true;
  state.reason = String(reason || '').slice(0, 200);
  state.startedAt = Date.now();
  state.waiters = [];
  state.resumeSignal = null;
  state.lastResult = '';
  clearTaskRelock(deps, { all: true });
  if (state.privacyBefore) await privacyOff(deps);
  startYieldIdleWatch(deps);
  return yieldStatus(deps);
}

/** 手动进入让位：隐私屏必须开着 → 锁屏确认 → 激活让位态。 */
async function enterYield(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'yield_enter', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const state = yieldStateFor(deps);
  if (state.active === true) {
    return { action: 'yield_enter', ok: true, changed: false, state: 'yield', yieldActive: true, code: 'already_yield', message: '已经在让位模式中。' };
  }
  if (humanHandoffStateFor(deps).active === true) {
    return { action: 'yield_enter', ok: false, changed: false, state: 'human_handoff', code: 'human_handoff_active', message: '人工接管中不能进入让位模式；先 human_resume。' };
  }
  if (!privacyOverlayOn(deps)) {
    return { action: 'yield_enter', ok: false, changed: false, state: 'normal', code: 'privacy_not_on', message: '隐私屏没开着，不能进入让位模式（双 Esc 让位只在隐私屏开着时生效）。' };
  }
  const verified = await lockScreenVerified({ ...deps, preserveTaskRelock: true });
  if (!verified.ok) {
    return { action: 'yield_enter', ok: false, changed: false, state: 'unknown', code: verified.code === 'lock_failed' ? 'yield_lock_failed' : 'yield_lock_unverified', message: `没进入让位模式：${verified.message}为防偷看，隐私屏没撤。` };
  }
  await activateYield(deps, deps.reason || 'manual');
  return {
    action: 'yield_enter', ok: true, changed: true, state: 'yield', yieldActive: true, code: 'yield_entered',
    message: '已锁屏并收起隐私屏，进入让位模式：你可以自己输密码用电脑；AI 的电脑操作会排队等你用完。'
      + '按 Control+Escape（或配置的让位恢复热键）立刻接回；闲置达到设定时间也会自动接回。',
  };
}

/** 闸门排队：让位态中的 cua_run_code 在这里等，exitYield 时一次性放行。 */
function waitWhileYielding(deps = {}) {
  const state = yieldStateFor(deps);
  if (state.active !== true) return Promise.resolve();
  return new Promise((resolve) => {
    state.waiters.push({ resolve, at: Date.now() });
  });
}

/** 退出让位：恢复隐私屏与回锁 pending，放行全部排队调用，屏幕锁着时闸门后续会自动解锁。 */
async function exitYield(deps = {}, reason = 'manual') {
  const state = yieldStateFor(deps);
  if (state.active !== true) {
    return { action: 'yield_exit', ok: false, changed: false, state: 'normal', yieldActive: false, code: 'not_yielding', message: '当前不在让位模式。' };
  }
  stopYieldIdleWatch(deps);
  const privacyBefore = state.privacyBefore === true;
  const relockAgents = Array.isArray(state.relockAgents) ? state.relockAgents.slice() : [];
  const waiters = Array.isArray(state.waiters) ? state.waiters.splice(0) : [];
  state.active = false;
  state.reason = '';
  state.startedAt = null;
  state.privacyBefore = false;
  state.relockAgents = [];
  state.lastResult = String(reason || 'manual');
  let coverResult = null;
  if (privacyBefore) coverResult = await privacyOn(deps);
  for (const id of relockAgents) markTaskRelockPending({ ...deps, agentId: id });
  for (const waiter of waiters) {
    try { waiter.resolve(); } catch { /* 排队方已取消也不影响其他放行 */ }
  }
  const privacyNote = privacyBefore
    ? (coverResult && coverResult.ok === false ? `隐私屏没恢复（${coverResult.message || coverResult.code || '未知原因'}）。` : '隐私屏已恢复。')
    : '';
  return {
    action: 'yield_exit', ok: true, changed: true, state: 'normal', yieldActive: false, code: 'yield_resumed',
    reason: state.lastResult, queued: waiters.length, privacyRestored: privacyBefore ? coverResult?.ok === true : null,
    message: `已接回（退出原因：${state.lastResult}）。${privacyNote}排队的 ${waiters.length} 个电脑操作继续执行；屏幕若锁着会自动先解锁。`
      + (relockAgents.length > 0 ? '让位前的任务结束回锁也已恢复。' : ''),
  };
}

/** 闲置轮询回调：HIDIdleTime 达到阈值就自动接回。阈值 ≤0 表示关闭自动接回。 */
async function maybeAutoResumeFromIdle(deps = {}, thresholdMs = DEFAULT_YIELD_IDLE_MS) {
  const state = yieldStateFor(deps);
  if (state.active !== true || !(thresholdMs > 0)) return null;
  const idleMs = await readHidIdleMs(deps);
  if (idleMs === null || idleMs < thresholdMs) return null;
  return exitYield(deps, 'idle');
}

function startYieldIdleWatch(deps = {}) {
  const state = yieldStateFor(deps);
  stopYieldIdleWatch(deps);
  const thresholdMs = deps.yieldIdleMs === undefined ? DEFAULT_YIELD_IDLE_MS : deps.yieldIdleMs;
  if (!(thresholdMs > 0)) return;
  const setTimer = deps.setInterval || setInterval;
  state.idleTimer = setTimer(() => {
    maybeAutoResumeFromIdle(deps, thresholdMs).catch(() => {});
  }, deps.yieldIdlePollMs || YIELD_IDLE_POLL_MS);
  if (state.idleTimer && typeof state.idleTimer.unref === 'function') state.idleTimer.unref();
}

function stopYieldIdleWatch(deps = {}) {
  const state = yieldStateFor(deps);
  if (!state.idleTimer) return;
  const clearTimer = deps.clearInterval || clearInterval;
  try { clearTimer(state.idleTimer); } catch { /* 已清 */ }
  state.idleTimer = null;
}

async function resolveYieldHotkeyHelperBinary(deps = {}) {
  if (deps.yieldHotkeyHelperBinary) return deps.yieldHotkeyHelperBinary;
  const source = deps.yieldHotkeyHelperSource || path.join(__dirname, 'yield-hotkey.swift');
  const info = fs.statSync(source);
  const hash = crypto.createHash('sha1')
    .update(`${source}:${info.size}:${info.mtimeMs}:${process.arch}`)
    .digest('hex')
    .slice(0, 16);
  const binary = path.join(os.tmpdir(), `dsh-screen-guard-yield-hotkey-${hash}`);
  if (!fs.existsSync(binary)) {
    const run = deps.run || runProcess;
    const built = await run(MAC_SWIFTC, ['-O', source, '-o', binary], { timeoutMs: YIELD_HOTKEY_COMPILE_TIMEOUT_MS });
    if (built.code !== 0) throw new Error(`swiftc exit ${built.code}: ${String(built.stderr || built.stdout || '').slice(0, 300)}`);
  }
  return binary;
}

/** 常驻注册全局让位恢复热键（Carbon RegisterEventHotKey，无需辅助功能权限、不吞键）。 */
async function startYieldHotkey(deps = {}) {
  const state = yieldHotkeyStateFor(deps);
  const accelerator = yieldHotkeySpec(deps);
  state.accelerator = accelerator;
  if (!accelerator) {
    state.status = 'disabled';
    state.message = '让位恢复热键已关闭（yieldHotkey 为空）。';
    return false;
  }
  const parsed = parseYieldHotkey(accelerator);
  if (!parsed.ok) {
    state.status = 'invalid';
    state.message = parsed.message;
    return false;
  }
  if (state.status === 'registered' && state.child) return true;
  state.status = 'starting';
  state.message = `正在注册让位恢复热键 ${accelerator}...`;
  let binary;
  try {
    binary = await (deps.resolveYieldHotkeyHelper || resolveYieldHotkeyHelperBinary)(deps);
  } catch (error) {
    state.status = 'unavailable';
    state.message = `让位恢复热键不可用：${String(error?.message || error).slice(0, 300)}`;
    return false;
  }
  let child;
  try {
    child = (deps.spawnYieldHotkeyHelper || spawn)(binary, [String(parsed.keyCode), String(parsed.modifiers)], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    state.status = 'unavailable';
    state.message = `让位恢复热键不可用：${String(error?.message || error).slice(0, 300)}`;
    return false;
  }
  state.child = child;
  return new Promise((resolve) => {
    let resolved = false;
    let stderrText = '';
    let pending = '';
    const timeout = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
      state.status = 'unavailable';
      state.message = '让位恢复热键 helper 启动超时。';
      resolve(false);
    }, deps.yieldHotkeyStartTimeoutMs || YIELD_HOTKEY_START_TIMEOUT_MS);
    const fail = (message) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeout);
      state.status = 'unavailable';
      state.message = message;
      resolve(false);
    };
    const onLine = (line) => {
      const text = line.trim();
      if (text.startsWith(YIELD_HOTKEY_READY_PREFIX)) {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);
        state.status = 'registered';
        state.message = `让位恢复热键已注册：${accelerator}。让位模式中按一下立刻接回。`;
        resolve(true);
        return;
      }
      if (text === YIELD_HOTKEY_PRESSED_LINE) handleYieldHotkeyPress(deps).catch(() => {});
    };
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        pending += String(chunk);
        for (let newline = pending.indexOf('\n'); newline >= 0; newline = pending.indexOf('\n')) {
          onLine(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
        }
      });
    }
    if (child.stderr) child.stderr.on('data', (chunk) => { stderrText = (stderrText + String(chunk)).slice(-1000); });
    if (typeof child.once === 'function') {
      child.once('error', (error) => fail(`让位恢复热键不可用：${String(error?.message || error).slice(0, 300)}`));
      child.once('exit', (code, signal) => {
        if (state.child === child) state.child = null;
        if (!resolved) fail(`让位恢复热键 helper 退出（code ${code}${signal ? ', signal ' + signal : ''}）${stderrText ? ': ' + stderrText.trim().slice(0, 250) : ''}`);
        else if (state.status === 'registered') { state.status = 'stopped'; state.message = '让位恢复热键已停止。'; }
      });
    }
  });
}

/** 热键按下：只在让位态生效——立刻接回；非让位态按了无动作。 */
async function handleYieldHotkeyPress(deps = {}) {
  const state = yieldHotkeyStateFor(deps);
  state.lastPressedAt = Date.now();
  state.pressCount = (state.pressCount || 0) + 1;
  try {
    if (yieldStateFor(deps).active !== true) {
      state.lastResult = 'not_yielding';
      return null;
    }
    const result = await exitYield(deps, 'hotkey');
    state.lastResult = result && result.code ? String(result.code) : '';
    return result;
  } catch (error) {
    state.lastResult = 'hotkey_error';
    state.message = `让位恢复热键处理失败：${String(error?.message || error).slice(0, 300)}`;
    return null;
  }
}

function stopYieldHotkey(deps = {}) {
  const state = yieldHotkeyStateFor(deps);
  if (state.child) {
    try { state.child.kill('SIGTERM'); } catch { /* 已退出 */ }
    state.child = null;
  }
  if (state.status === 'registered' || state.status === 'starting') {
    state.status = 'stopped';
    state.message = '让位恢复热键已停止。';
  }
}

function installYieldHotkey(ctx, deps = {}) {
  if (!ctx) return () => {};
  const start = () => {
    try {
      const pending = (deps.startYieldHotkey || startYieldHotkey)(deps);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* 热键失败不能影响宿主 */ }
  };
  const stop = () => stopYieldHotkey(deps);
  if (typeof ctx.effect === 'function') {
    try {
      const dispose = ctx.effect(() => {
        start();
        return stop;
      });
      return typeof dispose === 'function' ? dispose : stop;
    } catch { /* fall through */ }
  }
  start();
  return stop;
}

/**
 * 任务结束回锁：只在同一个 Agent 的一轮走到 idle（答完、退出或被中止）时兑现一次。
 * 没挂 pending 就什么都不做；先关隐私屏，再 lockScreen。没有计时器，任务多久都没关系。
 */
async function relockOnTaskEnd(deps = {}) {
  const state = taskRelockStateFor(deps);
  const entries = taskRelockEntriesFor(deps);
  let key = typeof deps.agentId === 'string' && deps.agentId ? deps.agentId : null;
  if (key === null) {
    const pending = [...entries].find(([, record]) => record && record.pending === true);
    if (!pending) {
      return { action: 'relock_on_task_end', ok: true, changed: false, state: 'idle', code: 'no_relock_pending', message: '当前没有待执行的任务结束回锁。' };
    }
    key = pending[0];
  }
  const record = entries.get(key);
  if (!record || record.pending !== true) {
    const other = [...entries].some(([, value]) => value && value.pending === true);
    if (other) {
      return { action: 'relock_on_task_end', ok: true, changed: false, state: 'idle', code: 'other_agent', message: '这个 Agent 不是解锁时记录的 Agent，不回锁。' };
    }
    return { action: 'relock_on_task_end', ok: true, changed: false, state: 'idle', code: 'no_relock_pending', message: '当前没有待执行的任务结束回锁。' };
  }
  // 先认领，防止同一刻多个 idle 事件重复跑；失败时把 pending 还回去，下次还能回锁。
  record.pending = false;
  let before = null;
  try { before = await getScreenState(deps); } catch { /* 读不到也继续试 */ }
  if (before && before.locked === true) {
    record.lastResult = { action: 'relock_on_task_end', ok: true, changed: false, state: 'locked', code: 'already_locked', message: '任务结束回锁：屏幕已经锁定。' };
    state.lastResult = record.lastResult;
    return record.lastResult;
  }
  try { await privacyOff(deps); } catch { /* 没开遮罩或关失败都不拦锁屏 */ }
  const result = await lockScreen(deps);
  record.lastResult = result;
  state.lastResult = result;
  if (!result.ok) record.pending = true;
  return result;
}

/** agent/status 事件处理：只对「解锁时那个 Agent」的 idle 生效。返回 Promise 或 null。 */
function onAgentStatusForRelock(payload, deps = {}) {
  if (!payload || payload.status !== 'idle' || !payload.agent || !payload.agent.id) return null;
  if (humanHandoffStateFor(deps).active === true) return null;
  if (yieldStateFor(deps).active === true) return null;
  const id = payload.agent?.id;
  if (!taskRelockStatus({ ...deps, agentId: id }).pending) return null;
  return relockOnTaskEnd({ ...deps, agentId: id });
}

function installTaskEndRelock(ctx, deps = {}) {
  if (!ctx || typeof ctx.on !== 'function') return () => {};
  try {
    const dispose = ctx.on('agent/status', (payload) => {
      try {
        const pending = onAgentStatusForRelock(payload, deps);
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch { /* 回锁失败不能影响宿主事件循环 */ }
    }, { global: true });
    return typeof dispose === 'function' ? dispose : () => {};
  } catch { return () => {}; }
}

/**
 * cua_run_code 的 tools/pre-execute waterfall 钩子。
 * 只在这个计算机操作工具即将 dispatch 前检查本机锁屏状态：锁着就用现有 unlockScreen（先隐私屏）解锁，
 * 然后放行 next()，原 cua_run_code 就在同一个 tool call 里继续跑；未锁、未配置或任何异常都原样放行。
 * 多个并行 cua_run_code 共用一个 inFlight Promise，只输一次密码。
 * v0.7.0：让位态中不 deny、不解锁——在这里 await 排队，exitYield 放行后再走原流程（屏幕锁着照样自动解锁）。
 */
function createAutoUnlockGate(deps = {}) {
  let inFlight = null;

  async function unlockOnce(exec) {
    const callDeps = { ...deps, agentId: (exec && exec.agent && exec.agent.id) || deps.agentId || null };
    try {
      const screen = await getScreenState(callDeps);
      if (!screen || screen.locked !== true) return { attempted: false };
      return await unlockScreen({ ...callDeps, privacyOnUnlock: true, relockOnTaskEnd: true });
    } catch (error) {
      return { ok: false, code: 'auto_unlock_error', message: String(error?.message || error) };
    }
  }

  return async function autoUnlockGate(exec, next) {
    if (!exec || exec.name !== AUTO_UNLOCK_TOOL) return next();
    if (exec.signal && exec.signal.aborted) return { kind: 'cancel' };
    if (humanHandoffStateFor(deps).active === true) return { kind: 'deny', reason: humanHandoffDenyReason(deps) };
    // 让位态：主人正在用电脑，排队等接回；与 autoUnlockOnCua 开关无关（保护人优先于自动解锁设置）。
    if (yieldStateFor(deps).active === true) {
      await waitWhileYielding(deps);
      if (exec.signal && exec.signal.aborted) return { kind: 'cancel' };
    }
    if (deps.autoUnlockOnCua === false) return next();

    let result = null;
    try {
      if (inFlight) result = await inFlight;
      else {
        const pending = unlockOnce(exec);
        inFlight = pending;
        try { result = await pending; }
        finally { if (inFlight === pending) inFlight = null; }
      }
    } catch { /* 自动解锁失败一律放行原调用；原 cua_run_code 自己会报 sessionLocked */ }

    if (result && result.ok === true && result.code === 'unlocked' && exec.agent && exec.agent.id) {
      // 并行等同一个 inFlight 的另一个 Agent 也要有自己的回锁记录。
      markTaskRelockPending({ ...deps, agentId: exec.agent.id });
    }
    if (exec.signal && exec.signal.aborted) return { kind: 'cancel' };
    return next();
  };
}

function installAutoUnlock(ctx, deps = {}) {
  if (!ctx || typeof ctx.on !== 'function') return () => {};
  try {
    const gate = createAutoUnlockGate(deps);
    const dispose = ctx.on('tools/pre-execute', (exec, next) => gate(exec, next), { global: true });
    return typeof dispose === 'function' ? dispose : () => {};
  } catch { return () => {}; }
}

/** 报告锁屏状态与是否已配置（不读回密码本身）。 */
async function screenGuardStatus(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'status', ok: true, changed: false, state: 'unsupported', configured: false, code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const handoff = humanHandoffStatus(deps);
  const yieldView = yieldStatus(deps);
  const yieldHotkey = yieldHotkeyStatusView(deps);
  const escapeMonitor = escapeMonitorStatus(deps);
  const escapeFields = {
    escapeMonitorStatus: escapeMonitor.status,
    escapeMonitorRegistered: escapeMonitor.registered,
    escapeMonitorMessage: escapeMonitor.message,
  };
  const yieldFields = {
    yieldActive: yieldView.active,
    yieldReason: yieldView.reason,
    yieldStartedAt: yieldView.startedAt,
    yieldWaiting: yieldView.waiting,
    yieldHotkeyEnabled: yieldHotkey.enabled,
    yieldHotkeyAccelerator: yieldHotkey.accelerator,
    yieldHotkeyStatus: yieldHotkey.status,
    yieldHotkeyRegistered: yieldHotkey.registered,
  };
  const escapeNote = escapeMonitor.status === 'registered'
    ? ' 隐私屏期间连按两下 Esc：立刻锁屏并进入让位模式（AI 操作排队，主人先用电脑）。'
    : (escapeMonitor.status === 'unavailable' ? ` 隐私屏双 Esc 监听未生效：${escapeMonitor.message}` : '');
  const yieldHotkeyNote = yieldView.active
    ? (yieldHotkey.registered ? ` 按 ${yieldHotkey.accelerator} 立刻接回；` : ' 恢复热键未生效，只能等闲置自动接回或手动 yield_exit；')
    : '';
  const configured = (await readScreenPassword(deps)) !== null;
  if (handoff.active) {
    return {
      action: 'status', ok: true, changed: false, state: 'human_handoff', configured,
      handoffActive: true, handoffScene: handoff.scene, code: 'human_handoff',
      ...escapeFields, ...yieldFields,
      message: `当前处于人工接管中（场景：${handoff.scene || 'unspecified'}）。请用户操作屏幕；用户说完成后，调用 dsh_screen_guard 的 human_resume 动作。${escapeNote}`,
    };
  }
  if (yieldView.active) {
    return {
      action: 'status', ok: true, changed: false, state: 'yield', configured,
      handoffActive: false, handoffScene: '', code: 'yield_active',
      ...escapeFields, ...yieldFields,
      message: `当前处于让位模式（原因：${yieldView.reason || 'double_escape'}）：主人正在用电脑，AI 的电脑操作排队等待中（${yieldView.waiting} 个）。`
        + `${yieldHotkeyNote}闲置达到设定时间会自动接回。${escapeNote}`,
    };
  }
  const state = await getScreenState(deps);
  if (!state || state.locked === null) {
    return { action: 'status', ok: true, changed: false, state: 'unknown', configured, handoffActive: false, handoffScene: '', code: 'state_unknown', ...escapeFields, ...yieldFields, message: `读不到 macOS 当前控制台会话的锁屏状态；先按 computer-use 的提示确认桌面可用。${escapeNote}` };
  }
  const locked = state.locked === true;
  const relockPending = taskRelockStatus(deps).pending;
  return {
    action: 'status',
    ok: true,
    changed: false,
    state: locked ? 'locked' : 'unlocked',
    configured,
    handoffActive: false,
    handoffScene: '',
    ...escapeFields,
    ...yieldFields,
    code: locked ? (configured ? 'locked_configured' : 'locked_not_configured') : 'unlocked',
    relockPending,
    message: locked
      ? (configured ? '屏幕已锁，已配置一键解锁；可调用 dsh_screen_guard 的 unlock 动作。' : NOT_CONFIGURED_MESSAGE)
      : (configured ? '屏幕当前未锁定；已配置屏幕密码。' : '屏幕当前未锁定；还没有配置屏幕密码。')
        + (relockPending ? '任务结束回锁已就绪。' : '') + escapeNote,
  };
}

/**
 * 一键解锁：确认已锁 → 从钥匙串取密码 → 先盖隐私屏 → 唤醒显示器 → 用 System Events 输入密码并回车 → 再看状态。
 * 只有读到 locked === false 才返回 ok:true；是否真的解锁以这一次重新读取为准。
 * 隐私屏默认先盖再输密码：盖不上就中止，不把桌面露出来。
 */
async function unlockScreen(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'unlock', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  let before = null;
  try { before = await getScreenState(deps); } catch { /* 读不到走下面的 state_unknown */ }
  if (!before || before.locked === null) {
    return { action: 'unlock', ok: false, changed: false, state: 'unknown', code: 'state_unknown', message: '读不到 macOS 当前控制台会话的锁屏状态，未发解锁按键。' };
  }
  if (before.locked === false) {
    const relockPending = taskRelockStatus(deps).pending;
    return { action: 'unlock', ok: true, changed: false, state: 'unlocked', code: 'not_locked', relockPending, message: relockPending ? '屏幕当前未锁定，不需要解锁；任务结束回锁仍就绪。' : '屏幕当前未锁定，不需要解锁。' };
  }
  const password = await readScreenPassword(deps);
  if (password === null) {
    return { action: 'unlock', ok: false, changed: false, state: 'locked', code: 'not_configured', message: NOT_CONFIGURED_MESSAGE };
  }
  const run = deps.run || runProcess;
  const sleep = deps.sleep || ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
  // 显示器睡了就先制造一点用户活动；caffeinate -u -t 1 一秒后自己退出。
  // 必须先做：息屏时 NSScreen.screens 可能为 0，先起隐私屏会明明没遮住却报 READY。
  await invoke(run, MAC_CAFFEINATE, ['-u', '-t', '1'], { timeoutMs: 2500 });
  await sleep(200);
  const privacyOnUnlock = deps.privacyOnUnlock !== false;
  let privacyChangedHere = false;
  const dropPrivacy = async () => {
    if (privacyChangedHere) { try { await privacyOff(deps); } catch { /* 解不了锁时尽力恢复屏幕可见 */ } }
  };
  if (privacyOnUnlock) {
    const cover = await privacyOn(deps);
    if (!cover.ok) {
      return { action: 'unlock', ok: false, changed: false, state: 'locked', code: 'privacy_unavailable', message: `隐私屏遮罩没开成，已中止解锁，未输入密码。${cover.message ? ' ' + cover.message : ''}` };
    }
    privacyChangedHere = cover.changed === true;
    if (!privacyOverlayOn(deps)) {
      await dropPrivacy();
      return { action: 'unlock', ok: false, changed: false, state: 'locked', code: 'privacy_unavailable', message: '隐私屏遮罩启动后立即消失，已中止解锁，未输入密码。' };
    }
  }
  const sent = await invoke(run, MAC_OSASCRIPT, [], { input: buildUnlockScript(password), timeoutMs: 5000 });
  if (sent.code !== 0) {
    const detail = redact(`${sent.stderr || ''} ${sent.stdout || ''}`, password);
    await dropPrivacy();
    return { action: 'unlock', ok: false, changed: false, state: 'locked', code: 'osascript_failed', message: `osascript 执行失败（exit ${sent.code}）${detail ? '：' + detail : ''}` };
  }
  let after = null;
  const attempts = deps.pollAttempts || POLL_ATTEMPTS;
  const interval = deps.pollIntervalMs == null ? POLL_INTERVAL_MS : deps.pollIntervalMs;
  for (let i = 0; i < attempts; i += 1) {
    await sleep(interval);
    try { after = await getScreenState(deps); } catch { after = null; }
    if (after && after.locked === false) {
      const relockPending = deps.relockOnTaskEnd !== false;
      if (relockPending) markTaskRelockPending(deps);
      else clearTaskRelock(deps);
      return {
        action: 'unlock', ok: true, changed: true, state: 'unlocked', code: 'unlocked', relockPending,
        privacy: privacyOnUnlock ? 'privacy_on' : 'privacy_off',
        message: '已输入登录密码并确认屏幕已解锁。' + (privacyOnUnlock ? '隐私屏遮罩已开着。' : '') + '读一次新的 computer-use 状态再继续。'
          + (relockPending ? '任务结束回锁已就绪：这个 Agent 的 agent/status 变为 idle 时，会先关隐私屏再锁屏；也可随时调用 lock 主动回锁。' : ''),
      };
    }
  }
  await dropPrivacy();
  return { action: 'unlock', ok: false, changed: false, state: after && after.locked ? 'locked' : 'unknown', code: 'unlock_failed', message: '已发送解锁按键，但重新读取时屏幕仍未解锁。检查辅助功能权限和钥匙串里的密码后重试。' };
}

/** 收尾：把屏幕重新锁上（Control-Command-Q）。只有明确调用才做。 */
async function lockScreen(deps = {}, options = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'lock', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const run = deps.run || runProcess;
  const result = await invoke(run, MAC_OSASCRIPT, [], { input: LOCK_SCREEN_SCRIPT, timeoutMs: 3000 });
  if (result.code !== 0) {
    return { action: 'lock', ok: false, changed: false, state: 'unknown', code: 'osascript_failed', message: `锁屏快捷键发送失败（exit ${result.code}）。` };
  }
  // 让位流程在锁屏后还要从待回锁名单捕获 relockAgents（activateYield），不能在这里先清空。
  if (options.preserveTaskRelock !== true) clearTaskRelock(deps, { all: true });
  return { action: 'lock', ok: true, changed: true, state: 'unknown', code: 'lock_sent', message: '已发送锁定屏幕快捷键（Control-Command-Q）。' };
}

/**
 * 本机 bundle 的 defineTool 兼容层。
 * 直接从 GitHub 目录跑时 require('@deepseek-ai/dsh-tools') 解析不到（该包只在宿主内部），
 * 这里按 dsh-tools defineTool 的产物形状构造同样的 ToolDefinition：参数 DSL 的 required
 * 提成 JSON Schema 的 required 数组，其余字段原样留在 properties 中。
 */
function localDefineTool(options) {
  const properties = {};
  const required = [];
  for (const [key, field] of Object.entries(options.parameters || {})) {
    const { required: isRequired, ...schema } = field;
    properties[key] = schema;
    if (isRequired === true) required.push(key);
  }
  return {
    name: options.name,
    description: options.description,
    parameters: { type: 'object', properties, ...(required.length ? { required } : {}) },
    output: {
      schema: options.output.schema,
      render: options.output.render,
    },
    execute: options.execute,
  };
}

/**
 * 挂 dsh_screen_guard。deps.defineTool 只是单测注入点；真机优先用宿主的 @deepseek-ai/dsh-tools，
 * 解析不到时用本文件里的 localDefineTool 兼容层。
 */
function registerScreenGuardTool(ctx, deps = {}) {
  let defineTool = deps.defineTool;
  if (typeof defineTool !== 'function') {
    try { ({ defineTool } = require('@deepseek-ai/dsh-tools')); } catch { /* 本地 bundle 用下面的兼容层 */ }
  }
  if (typeof defineTool !== 'function') defineTool = localDefineTool;
  let tools = null;
  try { tools = ctx.tools ?? null; } catch (error) {
    if (!String(error?.message || error).includes('without inject')) throw error;
  }
  if (!tools && typeof ctx.get === 'function') tools = ctx.get('tools') || null;
  if (!tools || typeof tools.register !== 'function') return false;
  return tools.register(defineTool({
    name: 'dsh_screen_guard',
    description: 'macOS-only opt-in screen unlock helper. Use only after a computer-use call reports sessionLocked true or SESSION_LOCKED, and only when the user has set this up. '
      + 'The user must first set it up with action enroll: a local hidden-answer dialog asks them once and stores the screen password (via stdin) in the dedicated macOS Keychain item ai.dsh.screen-guard; every later unlock reads it and types automatically. This tool never accepts or returns a password. '
      + 'Actions: status reports locked/unlocked and whether configured; enroll asks the user locally, once, for the screen password (never pass a password as an argument); unlock covers every display with a blue privacy overlay showing 请勿打扰 by default, then wakes the display, types the saved password at the macOS lock screen and verifies the state again; lock locks the screen again after you finish. '
      + 'privacy_on covers every display with a local always-on-top blue AppKit overlay showing 请勿打扰 (screen-capture invisibility has not been verified), privacy_status reports whether that overlay is on, and privacy_off removes it. '
      + 'human_handoff enters the generic human-takeover state for a task you cannot finish: the first defined scene is captcha (a complex graphical verification the Agent cannot solve). It turns the privacy overlay off, pauses task-end relock, and blocks cua_run_code with a deny until human_resume. scene is an open string; add new scene values later without changing this interface. human_resume, called after the user says they are done, restores the privacy overlay and the pre-handoff task-end relock and re-opens the gate. '
      + 'Yield mode (v0.7.0) is for the human coming back while the Agent is working: while the privacy overlay is on, two Esc presses within 1.5 seconds lock the screen first (verified), remove the overlay and enter yield mode instead of a hard handoff. In yield mode cua_run_code calls are queued (awaited, not denied and not lost), the task-end relock is paused, and the human can type their password and use the machine. Exit either by pressing the global yield-resume hotkey (default Control+Escape, Carbon hotkey, no accessibility permission needed; configure with config.yieldHotkey, empty string disables) or automatically after the HID idle time reaches config.yieldIdleMs (default 300000 ms; 0 disables auto-resume). On exit the privacy overlay is raised again, relock is re-armed and every queued call proceeds (auto-unlock still runs if the screen is locked). yield_enter / yield_exit expose the same transition through the tool. status reports yieldActive, yieldWaiting and yieldHotkeyStatus. '
      + 'Privacy-screen double Esc is a passive global key monitor (NSEvent) and does not consume Esc. status reports escapeMonitorStatus. '
      + 'After unlock, read a fresh computer-use state before UI actions. If relock_on_task_end is true (the default), a pending task-end re-lock is remembered for this Agent: when its agent/status becomes idle (the turn finishes or exits), it first removes the privacy overlay and then locks the screen. There is no countdown or time limit. Call lock at any time to re-lock immediately. If unlock fails after raising the overlay, it removes the overlay it raised. Call privacy_off before handing the screen back.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'enroll', 'unlock', 'lock', 'privacy_on', 'privacy_off', 'privacy_status', 'human_handoff', 'human_resume', 'yield_enter', 'yield_exit'],
        description: 'status: report whether the macOS console session is locked and whether a password is configured. enroll: show a local hidden-answer dialog so the user can enter their screen password once; it is stored in the dedicated ai.dsh.screen-guard Keychain item for automatic use later (never pass a password as an argument). unlock: one-shot unlock. lock: send the lock-screen shortcut when finished. privacy_on / privacy_off: add or remove the blue privacy overlay showing 请勿打扰 on every display. privacy_status: report whether the overlay is on. human_handoff: enter the generic human-takeover state for a blocked task (first defined scene: captcha); human_resume: call after the user says they are done to leave it and restore the gate. yield_enter: with the privacy overlay on, lock the screen (verified) and enter yield mode so the human can use the machine while cua_run_code calls queue; yield_exit: leave yield mode, restore the overlay/relock and release the queued calls.',
      },
      scene: {
        type: 'string',
        description: 'human_handoff only: open-ended scene name for the blocker. First defined value: captcha = a complex graphical verification the Agent cannot solve. New scenes add new values; the interface does not change.',
      },
      reason: {
        type: 'string',
        description: 'human_handoff only: optional short free-text note shown to the user about why it is blocked.',
      },
      relock_on_task_end: {
        type: 'boolean',
        default: true,
        description: 'unlock only: default true. After unlock, remember a pending task-end re-lock for this Agent; when its agent/status becomes idle (turn done or exited), close the privacy overlay and send the lock shortcut. There is no time limit. Set false to skip that and call lock yourself.',
      },
      privacy_on_unlock: {
        type: 'boolean',
        default: true,
        description: 'unlock only: default true. Raise the blue privacy overlay showing 请勿打扰 on every display before typing the password; if the overlay cannot start, abort without unlocking. Set false only when the user explicitly wants to see the screen.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          changed: { type: 'boolean' },
          state: { type: 'string' },
          configured: { type: 'boolean' },
          code: { type: 'string' },
          message: { type: 'string' },
          relockPending: { type: 'boolean' },
          privacy: { type: 'string' },
          handoffActive: { type: 'boolean' },
          handoffScene: { type: 'string' },
          escapeMonitorStatus: { type: 'string' },
          escapeMonitorRegistered: { type: 'boolean' },
          escapeMonitorMessage: { type: 'string' },
          yieldActive: { type: 'boolean' },
          yieldReason: { type: 'string' },
          yieldStartedAt: { type: 'number' },
          yieldWaiting: { type: 'number' },
          yieldHotkeyEnabled: { type: 'boolean' },
          yieldHotkeyAccelerator: { type: 'string' },
          yieldHotkeyStatus: { type: 'string' },
          yieldHotkeyRegistered: { type: 'boolean' },
          queued: { type: 'number' },
          privacyRestored: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.message || value?.code || 'dsh_screen_guard') }],
    },
    execute: async (args = {}, exec = {}) => {
      const callDeps = { ...deps, agentId: exec?.agent?.id || deps.agentId || null };
      if (args.action === 'status') return screenGuardStatus(callDeps);
      const handoff = humanHandoffStateFor(callDeps);
      if (handoff.active === true && args.action !== 'status' && args.action !== 'privacy_status' && args.action !== 'human_handoff' && args.action !== 'human_resume') {
        return { action: String(args.action || ''), ok: false, changed: false, state: 'human_handoff', handoffActive: true, handoffScene: handoff.scene || '', code: 'human_handoff_active', message: humanHandoffDenyReason(callDeps) };
      }
      if (args.action === 'human_handoff') return humanHandoff({ ...callDeps, scene: args.scene, reason: args.reason });
      if (args.action === 'human_resume') return humanResume(callDeps);
      if (args.action === 'yield_enter') return enterYield(callDeps);
      if (args.action === 'yield_exit') return exitYield(callDeps, 'manual');
      if (args.action === 'enroll') return enrollScreenPassword(callDeps);
      if (args.action === 'unlock') return unlockScreen({ ...callDeps, relockOnTaskEnd: args.relock_on_task_end !== false, privacyOnUnlock: args.privacy_on_unlock !== false });
      if (args.action === 'lock') return lockScreen(callDeps);
      if (args.action === 'privacy_on') return privacyOn(callDeps);
      if (args.action === 'privacy_off') return privacyOff(callDeps);
      if (args.action === 'privacy_status') return privacyStatus(callDeps);
      return { action: String(args.action || ''), ok: false, changed: false, state: 'unknown', code: 'invalid_action', message: 'action 必须是 status、enroll、unlock、lock、privacy_on、privacy_off、privacy_status、human_handoff、human_resume、yield_enter 或 yield_exit。' };
    },
  }));
}

/** 装配层入口：宿主没有 tools 服务时只少这个工具。 */
function installScreenGuard(ctx, deps = {}) {
  const registered = registerScreenGuardTool(ctx, deps);
  if (registered === false) return false;
  installPrivacyLifecycle(ctx, deps);
  installTaskEndRelock(ctx, deps);
  installAutoUnlock(ctx, deps);
  installEscapeTakeoverMonitor(ctx, deps);
  installYieldHotkey(ctx, deps);
  return registered;
}

module.exports = {
  AUTO_UNLOCK_TOOL,
  LOCK_SCREEN_SCRIPT,
  PRIVACY_OVERLAY_JXA,
  PRIVACY_READY_MARKER,
  SCREEN_GUARD_SERVICE,
  SESSION_STATE_JXA,
  buildUnlockScript,
  buildEnrollScript,
  createAutoUnlockGate,
  enrollScreenPassword,
  getScreenState,
  humanHandoff,
  humanHandoffDenyReason,
  humanHandoffStateFor,
  humanHandoffStatus,
  humanResume,
  handleEscapeMonitorKey,
  handleEscapeTakeover,
  installEscapeTakeoverMonitor,
  installPrivacyLifecycle,
  installAutoUnlock,
  installScreenGuard,
  installTaskEndRelock,
  lockScreen,
  markTaskRelockPending,
  onAgentStatusForRelock,
  parseScreenState,
  privacyOff,
  privacyOn,
  privacyStatus,
  privacyOverlayOn,
  privacyOverlayPids,
  quoteAppleScriptString,
  readScreenPassword,
  registerScreenGuardTool,
  runProcess,
  screenGuardStatus,
  scanPrivacyOverlayPids,
  escapeMonitorStateFor,
  escapeMonitorStatus,
  startEscapeTakeoverMonitor,
  startPrivacyOverlay,
  stopEscapeTakeoverMonitor,
  taskRelockStateFor,
  taskRelockStatus,
  relockOnTaskEnd,
  unlockScreen,
  activateYield,
  enterYield,
  exitYield,
  yieldStateFor,
  yieldStatus,
  yieldHotkeyStatusView,
  waitWhileYielding,
  readHidIdleMs,
  lockScreenVerified,
  parseYieldHotkey,
  startYieldHotkey,
  stopYieldHotkey,
  handleYieldHotkeyPress,
  installYieldHotkey,
  maybeAutoResumeFromIdle,
};
