import ApplicationServices
import CoreGraphics
import Foundation

func attribute(_ e: AXUIElement, _ key: String) -> AnyObject? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, key as CFString, &value) == .success ? value : nil
}
func text(_ e: AXUIElement, _ key: String) -> String { attribute(e, key) as? String ?? "" }
func children(_ e: AXUIElement) -> [AXUIElement] { attribute(e, kAXChildrenAttribute) as? [AXUIElement] ?? [] }

func menuAncestor(of element: AXUIElement, pid: pid_t) -> AXUIElement? {
    var ownerPid: pid_t = 0
    guard AXUIElementGetPid(element, &ownerPid) == .success, ownerPid == pid else { return nil }
    var current = element
    for _ in 0..<8 {
        if text(current, kAXRoleAttribute) == kAXMenuRole { return current }
        guard let parent = attribute(current, kAXParentAttribute) else { break }
        current = parent as! AXUIElement
    }
    return nil
}

func findMenus(app: AXUIElement, pid: pid_t) -> [AXUIElement] {
    var menus: [AXUIElement] = []
    let systemWide = AXUIElementCreateSystemWide()

    // On macOS, NSMenu.popUp creates an elevated on-screen window (typically layer 101)
    // that is not always listed under AXWindows. Locate the popup window's bounds via
    // CoreGraphics and hit-test its interior instead of reading the real cursor position.
    if let windowList = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] {
        let popupWindows = windowList
            .filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) && (($0[kCGWindowLayer as String] as? Int) ?? 0) > 0 }
            .sorted { (($0[kCGWindowLayer as String] as? Int) ?? 0) > (($1[kCGWindowLayer as String] as? Int) ?? 0) }
        let sampleFractions: [(Double, Double)] = [(0.5, 0.5), (0.5, 0.35), (0.5, 0.65), (0.35, 0.5), (0.65, 0.5)]
        for win in popupWindows {
            guard let bounds = win[kCGWindowBounds as String] as? [String: Any],
                  let x = bounds["X"] as? Double,
                  let y = bounds["Y"] as? Double,
                  let width = bounds["Width"] as? Double,
                  let height = bounds["Height"] as? Double,
                  width > 0, height > 0 else { continue }
            for (fx, fy) in sampleFractions {
                let px = Float(x + width * fx)
                let py = Float(y + height * fy)
                var hit: AXUIElement?
                if AXUIElementCopyElementAtPosition(app, px, py, &hit) == .success,
                   let hitElem = hit,
                   let menu = menuAncestor(of: hitElem, pid: pid) {
                    menus.append(menu)
                    break
                }
                if AXUIElementCopyElementAtPosition(systemWide, px, py, &hit) == .success,
                   let hitElem = hit,
                   let menu = menuAncestor(of: hitElem, pid: pid) {
                    menus.append(menu)
                    break
                }
            }
        }
    }

    let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
    menus.append(contentsOf: windows.flatMap { children($0) }.filter { text($0, kAXRoleAttribute) == kAXMenuRole })
    menus.append(contentsOf: children(app).filter { text($0, kAXRoleAttribute) == kAXMenuRole })

    for root in [app, systemWide] {
        if let focused = attribute(root, kAXFocusedUIElementAttribute),
           let menu = menuAncestor(of: focused as! AXUIElement, pid: pid) {
            menus.append(menu)
        }
    }

    return menus
}

let pid = pid_t(CommandLine.arguments[1])!
let app = AXUIElementCreateApplication(pid)
let deadline = Date().addingTimeInterval(2.5)
var lastMenus: [AXUIElement] = []

while true {
    let menus = findMenus(app: app, pid: pid)
    lastMenus = menus
    for menu in menus {
        let items = children(menu)
        let names = items.map { text($0, kAXTitleAttribute) }
        if names.contains("Rename") || names.contains("Edit…") {
            if CommandLine.arguments.count > 2 {
                guard let item = items.first(where: { text($0, kAXTitleAttribute) == CommandLine.arguments[2] }) else { continue }
                guard AXUIElementPerformAction(item, kAXPressAction as CFString) == .success else { exit(2) }
            }
            print(String(data: try! JSONSerialization.data(withJSONObject: names), encoding: .utf8)!)
            exit(0)
        }
    }
    if Date() >= deadline { break }
    Thread.sleep(forTimeInterval: 0.05)
}

print("No file/favorite menu. AX menus: \(lastMenus.map { children($0).map { text($0, kAXTitleAttribute) } })")
exit(1)
