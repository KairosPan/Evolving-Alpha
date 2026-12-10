// 轮回.app — the workbench page (http://127.0.0.1:4174, kept running by the
// LaunchAgent com.lunhui.workbench) in a Mac window of its own: its own Dock
// icon, ⌘Q, ⌘R, ⌘+/⌘−. It only shows the page; the service does the work, so
// closing the window stops nothing (自动复盘、盘中更新照常跑).
//
// Links to other sites (news posts, index sources) open in the default browser.
// While the service cannot be reached the window says so and tries again every
// 3 seconds.
//
// Build and install: frontend/mac-app/build.sh
// Check a build without touching anything: Lunhui --snapshot <png> loads the
// page, waits 8 s, writes a picture of the window, prints what it read, quits.

import AppKit
import WebKit

let home = URL(string: "http://127.0.0.1:4174/")!
let zoomKey = "pageZoom"

/// The workbench itself: http on 127.0.0.1 or localhost, on its port.
func isWorkbench(_ url: URL) -> Bool {
    url.scheme == "http" && ["127.0.0.1", "localhost"].contains(url.host ?? "") && url.port == home.port
}

let offlinePage = """
<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
body{font:20px/1.7 -apple-system,"PingFang SC",sans-serif;color:#1d2a26;background:#fff;
margin:0;height:100vh;display:flex;align-items:center;justify-content:center}
main{max-width:560px;padding:32px}h1{font-size:28px;margin:0 0 12px}
code{font-size:15px;background:#f1f4f2;padding:2px 6px;border-radius:6px}
</style></head><body><main>
<h1>连不上工作台服务</h1>
<p>它平时开机后自己运行（127.0.0.1:4174）。刚开机或刚重启时要等几秒，这里每 3 秒再试一次，连上就自己打开。</p>
<p>一直连不上的话，在终端运行：<br><code>launchctl kickstart -k gui/$(id -u)/com.lunhui.workbench</code></p>
</main></body></html>
"""

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    var retryTimer: Timer?
    var showingOffline = false
    var snapshotStarted = false

    let snapshotPath: String? = {
        let args = CommandLine.arguments
        guard let i = args.firstIndex(of: "--snapshot"), i + 1 < args.count else { return nil }
        return args[i + 1]
    }()

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()

        let config = WKWebViewConfiguration()
        // Keep the page updating while the window is behind others or minimized,
        // so it is current the moment it is looked at (盘中要实时).
        config.preferences.inactiveSchedulingPolicy = .none
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isInspectable = true
        let savedZoom = UserDefaults.standard.double(forKey: zoomKey)
        webView.pageZoom = savedZoom > 0 ? savedZoom : 1

        let visible = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let size = NSSize(width: min(1440, visible.width * 0.9), height: min(960, visible.height * 0.9))
        window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "轮回"
        window.minSize = NSSize(width: 800, height: 500)
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("main") // comes back where it was left
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()

        if snapshotPath != nil {
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(40))
                print("timeout: the page did not finish loading")
                fflush(stdout)
                exit(1)
            }
        }
        loadHome()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    // MARK: Loading, and the service being down

    func loadHome() {
        showingOffline = false
        webView.load(URLRequest(url: home))
    }

    func showOffline() {
        if !showingOffline {
            showingOffline = true
            webView.loadHTMLString(offlinePage, baseURL: nil)
        }
        if retryTimer == nil {
            retryTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.probe() }
            }
        }
    }

    /// Asks the service quietly; loads the page only once it answers, so the
    /// window does not flash between tries.
    func probe() {
        var request = URLRequest(url: home)
        request.timeoutInterval = 2
        request.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: request) { [weak self] _, response, _ in
            guard response is HTTPURLResponse else { return }
            Task { @MainActor in self?.serviceIsBack() }
        }.resume()
    }

    func serviceIsBack() {
        guard showingOffline else { return }
        retryTimer?.invalidate()
        retryTimer = nil
        loadHome()
    }

    func failed(_ error: Error) {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return } // a newer load took over
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return }              // a link we sent to the browser
        showOffline()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loadHome()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let path = snapshotPath, !showingOffline, !snapshotStarted else { return }
        snapshotStarted = true
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(8)) // the pages read their data after the load
            webView.takeSnapshot(with: nil) { image, error in
                guard let image, let tiff = image.tiffRepresentation,
                      let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]),
                      (try? png.write(to: URL(fileURLWithPath: path))) != nil else {
                    print("snapshot failed: \(String(describing: error))")
                    fflush(stdout)
                    exit(1)
                }
                webView.evaluateJavaScript("document.title + ' | ' + document.body.innerText.replace(/\\s+/g, ' ').slice(0, 400)") { result, _ in
                    print("url: \(webView.url?.absoluteString ?? "")")
                    print("read: \(result ?? "")")
                    print("snapshot: \(path)")
                    fflush(stdout)
                    exit(0)
                }
            }
        }
    }

    // MARK: Links: the workbench stays here, everything else goes to the browser

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { return decisionHandler(.allow) }
        if isWorkbench(url) || ["about", "data", "blob"].contains(url.scheme ?? "") {
            return decisionHandler(.allow)
        }
        // A new window (target="_blank") has no target frame; the main frame is the page itself.
        if navigationAction.targetFrame?.isMainFrame ?? true {
            NSWorkspace.shared.open(url)
            return decisionHandler(.cancel)
        }
        decisionHandler(.allow) // something inside a frame of the page
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isWorkbench(url) { webView.load(navigationAction.request) } else { NSWorkspace.shared.open(url) }
        }
        return nil // one window
    }

    // MARK: Menu

    @objc func reload() {
        if showingOffline { probe() } else { webView.reload() }
    }
    @objc func zoomIn() { setZoom(webView.pageZoom * 1.1) }
    @objc func zoomOut() { setZoom(webView.pageZoom / 1.1) }
    @objc func zoomReset() { setZoom(1) }
    @objc func openInBrowser() {
        NSWorkspace.shared.open(webView.url.flatMap { isWorkbench($0) ? $0 : nil } ?? home)
    }

    func setZoom(_ zoom: CGFloat) {
        let z = min(3, max(0.5, zoom))
        webView.pageZoom = z
        UserDefaults.standard.set(Double(z), forKey: zoomKey)
    }

    func buildMenu() {
        let bar = NSMenu()
        func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
            let m = NSMenu(title: title)
            items.forEach(m.addItem)
            let top = NSMenuItem()
            top.submenu = m
            bar.addItem(top)
            return m
        }
        func item(_ title: String, _ action: Selector, _ key: String,
                  _ mods: NSEvent.ModifierFlags = .command, mine: Bool = false) -> NSMenuItem {
            let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
            i.keyEquivalentModifierMask = mods
            if mine { i.target = self }
            return i
        }
        // ⌘+ is ⌘⇧= on the keyboard: a hidden twin of 放大 catches it.
        let zoomInPlus = item("放大", #selector(zoomIn), "+", mine: true)
        zoomInPlus.isHidden = true
        zoomInPlus.allowsKeyEquivalentWhenHidden = true

        _ = menu("轮回", [
            item("关于 轮回", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""),
            .separator(),
            item("隐藏 轮回", #selector(NSApplication.hide(_:)), "h"),
            item("隐藏其他", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            item("全部显示", #selector(NSApplication.unhideAllApplications(_:)), ""),
            .separator(),
            item("退出 轮回", #selector(NSApplication.terminate(_:)), "q"),
        ])
        _ = menu("编辑", [
            item("撤销", Selector(("undo:")), "z"),
            item("重做", Selector(("redo:")), "z", [.command, .shift]),
            .separator(),
            item("剪切", #selector(NSText.cut(_:)), "x"),
            item("拷贝", #selector(NSText.copy(_:)), "c"),
            item("粘贴", #selector(NSText.paste(_:)), "v"),
            item("全选", #selector(NSText.selectAll(_:)), "a"),
        ])
        _ = menu("显示", [
            item("重新载入", #selector(reload), "r", mine: true),
            .separator(),
            item("放大", #selector(zoomIn), "=", mine: true),
            zoomInPlus,
            item("缩小", #selector(zoomOut), "-", mine: true),
            item("实际大小", #selector(zoomReset), "0", mine: true),
            .separator(),
            item("在浏览器中打开", #selector(openInBrowser), "o", [.command, .shift], mine: true),
        ])
        NSApp.windowsMenu = menu("窗口", [
            item("最小化", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("缩放", #selector(NSWindow.performZoom(_:)), ""),
            .separator(),
            item("关闭", #selector(NSWindow.performClose(_:)), "w"),
        ])
        NSApp.mainMenu = bar
    }
}

MainActor.assumeIsolated { // the program starts on the main thread
    let app = NSApplication.shared
    let delegate = AppDelegate() // app.delegate is weak; this keeps it for as long as run() runs
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    app.run()
}
