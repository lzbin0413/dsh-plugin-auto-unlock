import AppKit
import Carbon
import Foundation

// dsh_screen_guard 的 macOS 全局人工接管热键小 helper。
// 用法：human-takeover-hotkey <Carbon 虚拟键码> <Carbon 修饰键掩码>
// stdout 协议：启动成功先打 DSH_HOTKEY_READY；每按一次打一行 DSH_HOTKEY_PRESSED。
// 用 RegisterEventHotKey（不用全局键鼠监听）：不需要辅助功能权限，也不把按键传给前台 App。

guard CommandLine.arguments.count >= 3,
      let keyCode = UInt32(CommandLine.arguments[1]),
      let modifiers = UInt32(CommandLine.arguments[2]) else {
    FileHandle.standardError.write(Data("usage: human-takeover-hotkey <keyCode> <modifiers>\n".utf8))
    exit(2)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.finishLaunching()

let hotKeyID = EventHotKeyID(signature: OSType(0x44534848), id: 1) // "DSHH"
var hotKeyRef: EventHotKeyRef?
var handlerRef: EventHandlerRef?
var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))

let handlerStatus = InstallEventHandler(GetApplicationEventTarget(), { _, event, _ -> OSStatus in
    var received = EventHotKeyID()
    GetEventParameter(
        event,
        EventParamName(kEventParamDirectObject),
        EventParamType(typeEventHotKeyID),
        nil,
        MemoryLayout<EventHotKeyID>.size,
        nil,
        &received
    )
    if received.id == 1 {
        print("DSH_HOTKEY_PRESSED")
        fflush(stdout)
    }
    return noErr
}, 1, &eventType, nil, &handlerRef)

if handlerStatus != noErr {
    FileHandle.standardError.write(Data("DSH_HOTKEY_FAILED handler \(handlerStatus)\n".utf8))
    exit(3)
}

let registerStatus = RegisterEventHotKey(keyCode, modifiers, hotKeyID, GetApplicationEventTarget(), 0, &hotKeyRef)
if registerStatus != noErr {
    FileHandle.standardError.write(Data("DSH_HOTKEY_FAILED register \(registerStatus)\n".utf8))
    exit(4)
}

print("DSH_HOTKEY_READY \(keyCode) \(modifiers)")
fflush(stdout)
app.run()
