import AppKit
import Foundation

// dsh_screen_guard 的隐私屏双 Esc 接管 helper。
// NSEvent 全局被动监听 keyDown，只报告 Esc（keyCode 53，忽略长按重复）；
// 双 Esc 的 1.5 秒间隔判定和「必须隐私屏开着」的检查在 screen-guard.cjs 里做。
// 这是被动监听：不注册、不占用快捷键，也不吞 Esc。需要辅助功能权限才能收到其他 App 的按键。

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.finishLaunching()

let monitor = NSEvent.addGlobalMonitorForEvents(matching: [.keyDown]) { event in
    guard event.keyCode == 53, !event.isARepeat else { return }
    print("DSH_ESCAPE_KEY")
    fflush(stdout)
}

if monitor == nil {
    FileHandle.standardError.write(Data("DSH_ESCAPE_MONITOR_FAILED monitor\n".utf8))
    exit(3)
}

print("DSH_ESCAPE_MONITOR_READY")
fflush(stdout)
app.run()
