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
const DEFAULT_HUMAN_TAKEOVER_HOTKEY = 'Control+Escape';
const HUMAN_TAKEOVER_SCENE = 'hotkey';
const HOTKEY_READY_PREFIX = 'DSH_HOTKEY_READY';
const HOTKEY_PRESSED_LINE = 'DSH_HOTKEY_PRESSED';
const HOTKEY_START_TIMEOUT_MS = 5000;
const HOTKEY_COMPILE_TIMEOUT_MS = 120000;
const humanHotkeyState = {
  status: 'idle',
  accelerator: '',
  message: '',
  child: null,
  lastPressedAt: null,
  lastResult: '',
  pressCount: 0,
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
function scanPrivacyOverlayPids() {
  try {
    const out = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 2000 });
    const pids = [];
    for (const line of out.split('\n')) {
      if (!line.includes(PRIVACY_READY_MARKER) || !line.includes('osascript')) continue;
      const match = line.trim().match(/^(\d+)\s/);
      if (match) pids.push(Number(match[1]));
    }
    return pids;
  } catch {
    return [];
  }
}

function privacyOverlayPids(deps = {}) {
  return typeof deps.listPrivacyOverlayPids === 'function' ? deps.listPrivacyOverlayPids() : scanPrivacyOverlayPids();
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
      if (text.includes(PRIVACY_READY_MARKER)) finish({ ok: true, child });
      else if (text.length > 4096) text = text.slice(-1024);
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
  if (!started || !started.ok || !started.child) {
    const detail = redact(started && started.error ? started.error : '', null);
    return { action: 'privacy_on', ok: false, changed: false, state: 'unknown', code: 'privacy_unavailable', message: `隐私屏遮罩启动失败${detail ? '：' + detail : ''}` };
  }
  state.child = started.child;
  if (typeof started.child.once === 'function') {
    started.child.once('exit', () => { if (state.child === started.child) state.child = null; });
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

const HUMAN_HOTKEY_MODIFIERS = Object.freeze({
  control: 4096,
  ctrl: 4096,
  option: 2048,
  alt: 2048,
  shift: 512,
  command: 256,
  cmd: 256,
});
// macOS Carbon 虚拟键码（Events.h）。字母按 ANSI 键盘位置，不是字母顺序。
const HUMAN_HOTKEY_KEY_CODES = Object.freeze({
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

function humanHotkeyStateFor(deps = {}) {
  return deps.hotkeyState || humanHotkeyState;
}

function humanTakeoverHotkeySpec(deps = {}) {
  const raw = deps.humanTakeoverHotkey;
  if (raw === undefined) return DEFAULT_HUMAN_TAKEOVER_HOTKEY;
  if (raw === null) return '';
  return String(raw).trim();
}

/** 把 `Control+Escape` 这类的配置解析成 Carbon 的 keyCode + modifiers。 */
function parseHumanTakeoverHotkey(accelerator) {
  const text = String(accelerator == null ? '' : accelerator).trim();
  if (!text) {
    return { ok: false, code: 'hotkey_empty', message: '未配置人工接管热键（humanTakeoverHotkey 为空）。' };
  }
  let modifiers = 0;
  let keyCode = null;
  for (const rawToken of text.split('+')) {
    const token = rawToken.trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(HUMAN_HOTKEY_MODIFIERS, lower)) {
      modifiers |= HUMAN_HOTKEY_MODIFIERS[lower];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(HUMAN_HOTKEY_KEY_CODES, lower)) {
      return { ok: false, code: 'invalid_hotkey', message: `无法识别人工接管热键里的键名：${token}` };
    }
    if (keyCode !== null) {
      return { ok: false, code: 'invalid_hotkey', message: '人工接管热键只能包含一个主键。' };
    }
    keyCode = HUMAN_HOTKEY_KEY_CODES[lower];
  }
  if (keyCode === null) {
    return { ok: false, code: 'invalid_hotkey', message: '人工接管热键缺少主键（例：Control+Escape）。' };
  }
  if ((modifiers & (4096 | 2048 | 256)) === 0) {
    return { ok: false, code: 'invalid_hotkey', message: '人工接管热键至少要带 Control、Option 或 Command 之一，避免抢走普通按键。' };
  }
  return { ok: true, keyCode, modifiers };
}

function humanHotkeyStatus(deps = {}) {
  const state = humanHotkeyStateFor(deps);
  const accelerator = humanTakeoverHotkeySpec(deps);
  const enabled = accelerator !== '';
  const status = enabled ? (state.status || 'idle') : 'disabled';
  return {
    enabled,
    accelerator,
    status,
    registered: status === 'registered',
    message: state.message || '',
    lastPressedAt: state.lastPressedAt || null,
  };
}

/** 用户按下全局人工接管热键：不在接管中 → human_handoff；已在接管中 → human_resume。 */
async function handleHumanTakeoverHotkeyPress(deps = {}) {
  const state = humanHotkeyStateFor(deps);
  state.lastPressedAt = Date.now();
  state.pressCount = (state.pressCount || 0) + 1;
  try {
    const active = humanHandoffStateFor(deps).active === true;
    const result = active
      ? await humanResume(deps)
      : await humanHandoff({ ...deps, agentId: null, scene: HUMAN_TAKEOVER_SCENE, reason: 'user_hotkey' });
    state.lastResult = result && result.code ? String(result.code) : '';
    return result;
  } catch (error) {
    state.lastResult = 'hotkey_error';
    state.message = `人工接管热键处理失败：${String(error?.message || error).slice(0, 300)}`;
    return null;
  }
}

async function resolveHumanHotkeyHelperBinary(deps = {}) {
  if (deps.hotkeyHelperBinary) return deps.hotkeyHelperBinary;
  const source = deps.hotkeyHelperSource || path.join(__dirname, 'human-takeover-hotkey.swift');
  const info = fs.statSync(source);
  const hash = crypto.createHash('sha1')
    .update(`${source}:${info.size}:${info.mtimeMs}:${process.arch}`)
    .digest('hex')
    .slice(0, 16);
  const binary = path.join(os.tmpdir(), `dsh-screen-guard-hotkey-${hash}`);
  if (!fs.existsSync(binary)) {
    const run = deps.run || runProcess;
    const built = await run(MAC_SWIFTC, ['-O', source, '-o', binary], { timeoutMs: HOTKEY_COMPILE_TIMEOUT_MS });
    if (built.code !== 0) {
      throw new Error(`swiftc exit ${built.code}: ${String(built.stderr || built.stdout || '').slice(0, 300)}`);
    }
  }
  return binary;
}

/**
 * 启动 macOS 全局热键 helper（Carbon RegisterEventHotKey：不需要辅助功能权限，也不把按键传给前台 App）。
 * helper 第一行 DSH_HOTKEY_READY 才算注册成功；之后每行 DSH_HOTKEY_PRESSED 就是用户按了。
 */
async function startHumanTakeoverHotkey(deps = {}) {
  const state = humanHotkeyStateFor(deps);
  const accelerator = humanTakeoverHotkeySpec(deps);
  state.accelerator = accelerator;
  if (!accelerator) {
    state.status = 'disabled';
    state.message = '人工接管热键已关闭（humanTakeoverHotkey 为空）。';
    return false;
  }
  const parsed = parseHumanTakeoverHotkey(accelerator);
  if (!parsed.ok) {
    state.status = 'invalid';
    state.message = parsed.message;
    return false;
  }
  if (state.status === 'registered' && state.child) return true;
  state.status = 'starting';
  state.message = `正在注册人工接管热键 ${accelerator}...`;
  let binary;
  try {
    binary = await (deps.resolveHotkeyHelper || resolveHumanHotkeyHelperBinary)(deps);
  } catch (error) {
    state.status = 'unavailable';
    state.message = `人工接管热键不可用：${String(error?.message || error).slice(0, 300)}`;
    return false;
  }
  let child;
  try {
    child = (deps.spawnHotkeyHelper || spawn)(binary, [String(parsed.keyCode), String(parsed.modifiers)], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    state.status = 'unavailable';
    state.message = `人工接管热键不可用：${String(error?.message || error).slice(0, 300)}`;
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
      state.message = '人工接管热键 helper 启动超时。';
      resolve(false);
    }, deps.hotkeyStartTimeoutMs || HOTKEY_START_TIMEOUT_MS);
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
      if (text.startsWith(HOTKEY_READY_PREFIX)) {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);
        state.status = 'registered';
        state.message = `人工接管热键已注册：${accelerator}。按一下进入人工接管，再按一下恢复。`;
        resolve(true);
        return;
      }
      if (text === HOTKEY_PRESSED_LINE) handleHumanTakeoverHotkeyPress(deps).catch(() => {});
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
    if (child.stderr) {
      child.stderr.on('data', (chunk) => { stderrText = (stderrText + String(chunk)).slice(-1000); });
    }
    if (typeof child.once === 'function') {
      child.once('error', (error) => fail(`人工接管热键不可用：${String(error?.message || error).slice(0, 300)}`));
      child.once('exit', (code, signal) => {
        if (state.child === child) state.child = null;
        if (!resolved) fail(`人工接管热键 helper 退出（code ${code}${signal ? ', signal ' + signal : ''}）${stderrText ? ': ' + stderrText.trim().slice(0, 250) : ''}`);
        else if (state.status === 'registered') {
          state.status = 'stopped';
          state.message = '人工接管热键已停止。';
        }
      });
    }
  });
}

function stopHumanTakeoverHotkey(deps = {}) {
  const state = humanHotkeyStateFor(deps);
  if (state.child) {
    try { state.child.kill('SIGTERM'); } catch { /* 已退出 */ }
    state.child = null;
  }
  if (state.status === 'registered' || state.status === 'starting') {
    state.status = 'stopped';
    state.message = '人工接管热键已停止。';
  }
}

/** 把热键进程挂到 DSH 插件上下文的生命周期上；重载时由 ctx.effect 的 cleanup 杀掉旧 helper。 */
function installHumanTakeoverHotkey(ctx, deps = {}) {
  if (!ctx) return () => {};
  const start = () => {
    const runStart = deps.startHumanHotkey || startHumanTakeoverHotkey;
    try {
      const pending = runStart(deps);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* 热键失败不能影响宿主 */ }
  };
  const stop = () => stopHumanTakeoverHotkey(deps);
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
  const hotkey = humanHotkeyStatus(deps);
  const hotkeyFields = {
    hotkeyRegistered: hotkey.registered,
    hotkey: hotkey.accelerator,
    hotkeyStatus: hotkey.status,
    hotkeyMessage: hotkey.message,
  };
  const hotkeyNote = hotkey.status === 'registered'
    ? ` 人工接管热键：${hotkey.accelerator}（按一下进入人工接管，再按一下恢复）。`
    : (hotkey.status === 'unavailable' || hotkey.status === 'invalid' ? ` 人工接管热键未生效：${hotkey.message}` : '');
  const configured = (await readScreenPassword(deps)) !== null;
  if (handoff.active) {
    return {
      action: 'status', ok: true, changed: false, state: 'human_handoff', configured,
      handoffActive: true, handoffScene: handoff.scene, code: 'human_handoff',
      ...hotkeyFields,
      message: `当前处于人工接管中（场景：${handoff.scene || 'unspecified'}）。请用户操作屏幕；用户说完成后，调用 dsh_screen_guard 的 human_resume 动作。${hotkeyNote}`,
    };
  }
  const state = await getScreenState(deps);
  if (!state || state.locked === null) {
    return { action: 'status', ok: true, changed: false, state: 'unknown', configured, handoffActive: false, handoffScene: '', code: 'state_unknown', ...hotkeyFields, message: `读不到 macOS 当前控制台会话的锁屏状态；先按 computer-use 的提示确认桌面可用。${hotkeyNote}` };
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
    ...hotkeyFields,
    code: locked ? (configured ? 'locked_configured' : 'locked_not_configured') : 'unlocked',
    relockPending,
    message: locked
      ? (configured ? '屏幕已锁，已配置一键解锁；可调用 dsh_screen_guard 的 unlock 动作。' : NOT_CONFIGURED_MESSAGE)
      : (configured ? '屏幕当前未锁定；已配置屏幕密码。' : '屏幕当前未锁定；还没有配置屏幕密码。')
        + (relockPending ? '任务结束回锁已就绪。' : '') + hotkeyNote,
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
  const privacyOnUnlock = deps.privacyOnUnlock !== false;
  let privacyChangedHere = false;
  if (privacyOnUnlock) {
    const cover = await privacyOn(deps);
    if (!cover.ok) {
      return { action: 'unlock', ok: false, changed: false, state: 'locked', code: 'privacy_unavailable', message: `隐私屏遮罩没开成，已中止解锁，未输入密码。${cover.message ? ' ' + cover.message : ''}` };
    }
    privacyChangedHere = cover.changed === true;
  }
  const dropPrivacy = async () => {
    if (privacyChangedHere) { try { await privacyOff(deps); } catch { /* 解不了锁时尽力恢复屏幕可见 */ } }
  };
  const run = deps.run || runProcess;
  const sleep = deps.sleep || ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
  // 显示器睡了就先制造一点用户活动；caffeinate -u -t 1 一秒后自己退出。
  await invoke(run, MAC_CAFFEINATE, ['-u', '-t', '1'], { timeoutMs: 2500 });
  await sleep(200);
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
async function lockScreen(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'lock', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const run = deps.run || runProcess;
  const result = await invoke(run, MAC_OSASCRIPT, [], { input: LOCK_SCREEN_SCRIPT, timeoutMs: 3000 });
  if (result.code !== 0) {
    return { action: 'lock', ok: false, changed: false, state: 'unknown', code: 'osascript_failed', message: `锁屏快捷键发送失败（exit ${result.code}）。` };
  }
  clearTaskRelock(deps, { all: true });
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
      + 'A user-configured global hotkey (default Control+Escape; set humanTakeoverHotkey to an empty string to disable) toggles the same human-takeover state: first press enters with scene hotkey, next press calls human_resume. status reports hotkeyRegistered and hotkeyStatus. '
      + 'After unlock, read a fresh computer-use state before UI actions. If relock_on_task_end is true (the default), a pending task-end re-lock is remembered for this Agent: when its agent/status becomes idle (the turn finishes or exits), it first removes the privacy overlay and then locks the screen. There is no countdown or time limit. Call lock at any time to re-lock immediately. If unlock fails after raising the overlay, it removes the overlay it raised. Call privacy_off before handing the screen back.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'enroll', 'unlock', 'lock', 'privacy_on', 'privacy_off', 'privacy_status', 'human_handoff', 'human_resume'],
        description: 'status: report whether the macOS console session is locked and whether a password is configured. enroll: show a local hidden-answer dialog so the user can enter their screen password once; it is stored in the dedicated ai.dsh.screen-guard Keychain item for automatic use later (never pass a password as an argument). unlock: one-shot unlock. lock: send the lock-screen shortcut when finished. privacy_on / privacy_off: add or remove the blue privacy overlay showing 请勿打扰 on every display. privacy_status: report whether the overlay is on. human_handoff: enter the generic human-takeover state for a blocked task (first defined scene: captcha); human_resume: call after the user says they are done to leave it and restore the gate.',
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
          hotkeyRegistered: { type: 'boolean' },
          hotkey: { type: 'string' },
          hotkeyStatus: { type: 'string' },
          hotkeyMessage: { type: 'string' },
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
      if (args.action === 'enroll') return enrollScreenPassword(callDeps);
      if (args.action === 'unlock') return unlockScreen({ ...callDeps, relockOnTaskEnd: args.relock_on_task_end !== false, privacyOnUnlock: args.privacy_on_unlock !== false });
      if (args.action === 'lock') return lockScreen(callDeps);
      if (args.action === 'privacy_on') return privacyOn(callDeps);
      if (args.action === 'privacy_off') return privacyOff(callDeps);
      if (args.action === 'privacy_status') return privacyStatus(callDeps);
      return { action: String(args.action || ''), ok: false, changed: false, state: 'unknown', code: 'invalid_action', message: 'action 必须是 status、enroll、unlock、lock、privacy_on、privacy_off、privacy_status、human_handoff 或 human_resume。' };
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
  installHumanTakeoverHotkey(ctx, deps);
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
  humanHotkeyStateFor,
  humanHotkeyStatus,
  humanTakeoverHotkeySpec,
  humanResume,
  handleHumanTakeoverHotkeyPress,
  installHumanTakeoverHotkey,
  installPrivacyLifecycle,
  installAutoUnlock,
  installScreenGuard,
  installTaskEndRelock,
  lockScreen,
  markTaskRelockPending,
  onAgentStatusForRelock,
  parseHumanTakeoverHotkey,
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
  startHumanTakeoverHotkey,
  startPrivacyOverlay,
  stopHumanTakeoverHotkey,
  taskRelockStateFor,
  taskRelockStatus,
  relockOnTaskEnd,
  unlockScreen,
};
