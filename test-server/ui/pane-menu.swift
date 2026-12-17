import ApplicationServices
import Foundation

func attribute(_ e: AXUIElement, _ key: String) -> AnyObject? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, key as CFString, &value) == .success ? value : nil
}
func text(_ e: AXUIElement, _ key: String) -> String { attribute(e,key) as? String ?? "" }
func children(_ e: AXUIElement) -> [AXUIElement] { attribute(e,kAXChildrenAttribute) as? [AXUIElement] ?? [] }
let pid = pid_t(CommandLine.arguments[1])!
let target = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : "Go to Folder…"
// "inspect" reports the item's enabled state and help text instead of pressing it.
let inspect = CommandLine.arguments.count > 3 && CommandLine.arguments[3] == "inspect"
let app = AXUIElementCreateApplication(pid)
let windows = attribute(app,kAXWindowsAttribute) as? [AXUIElement] ?? []
var menus = windows.flatMap { children($0) }.filter { text($0,kAXRoleAttribute) == kAXMenuRole }
let point = CGEvent(source:nil)!.location
var hovered: AXUIElement?
var hoveredPid: pid_t = 0
if AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(),Float(point.x),Float(point.y),&hovered) == .success,
   var item = hovered,
   AXUIElementGetPid(item, &hoveredPid) == .success,
   hoveredPid == pid {
    for _ in 0..<8 {
        if text(item,kAXRoleAttribute) == kAXMenuRole { menus.insert(item,at:0); break }
        guard let parent = attribute(item,kAXParentAttribute) else { break }
        item = parent as! AXUIElement
    }
}
// A pop-up menu is not always listed in the app's AXWindows. Fall back to the
// system-wide focused element's ancestor chain (the test moves the pointer
// over the More button before opening the menu).
var focusedValue: CFTypeRef?
let systemWide = AXUIElementCreateSystemWide()
if AXUIElementCopyAttributeValue(systemWide, kAXFocusedUIElementAttribute as CFString, &focusedValue) == .success,
   let focused = focusedValue as! AXUIElement? {
    var focusedPid: pid_t = 0
    if AXUIElementGetPid(focused, &focusedPid) == .success, focusedPid == pid {
        var item = focused
        for _ in 0..<8 {
            if text(item,kAXRoleAttribute) == kAXMenuRole { menus.append(item); break }
            guard let parent = attribute(item,kAXParentAttribute) else { break }
            item = parent as! AXUIElement
        }
    }
}

for menu in menus {
    let items = children(menu)
    let names = items.map { text($0,kAXTitleAttribute) }
    // macOS folds an item's sublabel into its title as "Label, sublabel".
    let matches = { (title: String) in title == target || (inspect && title.hasPrefix(target + ", ")) }
    if names.contains(where: matches) {
        guard let item=items.first(where:{matches(text($0,kAXTitleAttribute))}) else { continue }
        if inspect {
            // Report the item's state and dismiss the menu without choosing anything.
            let enabled = attribute(item,kAXEnabledAttribute) as? Bool ?? true
            let help = text(item,kAXHelpAttribute)
            let title = text(item,kAXTitleAttribute)
            AXUIElementPerformAction(menu,kAXCancelAction as CFString)
            print(String(data:try! JSONSerialization.data(withJSONObject:["enabled":enabled,"help":help,"title":title]),encoding:.utf8)!)
            exit(0)
        }
        guard AXUIElementPerformAction(item,kAXPressAction as CFString) == .success else { exit(2) }
        print(String(data:try! JSONSerialization.data(withJSONObject:names),encoding:.utf8)!)
        exit(0)
    }
}
print("No menu with \(target). AX menus: \(menus.map { children($0).map { text($0,kAXTitleAttribute) } })")
exit(1)
