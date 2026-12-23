// 仅加载本地隔离页面和合成图片，不接触 HGhubX 的 WKWebsiteDataStore 或用户数据。
import AppKit
import Foundation
import WebKit

guard CommandLine.arguments.count == 3, let pageURL = URL(string: CommandLine.arguments[1]),
      pageURL.host == "127.0.0.1", pageURL.scheme == "http" else { exit(2) }
let resultPath = CommandLine.arguments[2]
let application = NSApplication.shared
application.setActivationPolicy(.regular)

final class CoverScheme: NSObject, WKURLSchemeHandler {
    let origin: URL
    let session: URLSession
    var jobs = Set<ObjectIdentifier>()
    var events = [[String: Any]]()
    init(origin: URL) {
        self.origin = origin
        let configuration = URLSessionConfiguration.ephemeral
        configuration.connectionProxyDictionary = [:]
        configuration.timeoutIntervalForRequest = 45
        configuration.httpMaximumConnectionsPerHost = 64
        self.session = URLSession(configuration: configuration)
        super.init()
    }
    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let requested = urlSchemeTask.request.url,
              let source = URLComponents(url: requested, resolvingAgainstBaseURL: false),
              ["/img", "/hls", "/seg"].contains(requested.path) else { urlSchemeTask.didFailWithError(NSError(domain: "CoverFixture", code: 1)); return }
        var target = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
        target.path = requested.path == "/img" ? "/image" : requested.path
        target.queryItems = source.queryItems
        let key = ObjectIdentifier(urlSchemeTask as AnyObject)
        jobs.insert(key); events.append(["event": "start", "request": requested.absoluteString])
        session.dataTask(with: target.url!) { data, response, error in
            DispatchQueue.main.async {
                guard self.jobs.remove(key) != nil else {
                    // 与 Wry 一样：旧任务停止后仍可收到后端200，但不再交付给已停止的 WebView 任务。
                    self.events.append(["event": "response_after_stop", "request": requested.absoluteString]); return
                }
                if let error = error { urlSchemeTask.didFailWithError(error); return }
                guard let data = data, let http = response as? HTTPURLResponse else {
                    urlSchemeTask.didFailWithError(NSError(domain: "CoverFixture", code: 2)); return
                }
                var headers = [String: String]()
                for (name, value) in http.allHeaderFields { headers[String(describing: name)] = String(describing: value) }
                guard let delivered = HTTPURLResponse(url: requested, statusCode: http.statusCode, httpVersion: "HTTP/1.1", headerFields: headers) else {
                    urlSchemeTask.didFailWithError(NSError(domain: "CoverFixture", code: 3)); return
                }
                self.events.append(["event": "response", "request": requested.absoluteString, "status": http.statusCode, "bytes": data.count])
                urlSchemeTask.didReceive(delivered); urlSchemeTask.didReceive(data); urlSchemeTask.didFinish()
            }
        }.resume()
    }
    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        jobs.remove(ObjectIdentifier(urlSchemeTask as AnyObject))
        events.append(["event": "stop", "request": urlSchemeTask.request.url?.absoluteString ?? ""])
    }
}

final class CoverMessages: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let scheme: CoverScheme
    init(scheme: CoverScheme) { self.scheme = scheme }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        if type == "foreground" {
            NSApplication.shared.unhide(nil)
            NSApplication.shared.windows.first?.makeKeyAndOrderFront(nil)
            NSApplication.shared.windows.first?.orderFrontRegardless()
            NSApplication.shared.activate(ignoringOtherApps: true)
            return
        }
        if type == "case", let result = body["result"] as? [String: Any] {
            print("WKWebView: \(result["name"] ?? "") \(result["status"] ?? "")")
            fflush(stdout)
        }
        if type == "result", var result = body["result"] as? [String: Any] {
            result["scheme_events"] = scheme.events
            result["isolated_data_store"] = true
            do {
                let data = try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
                try data.write(to: URL(fileURLWithPath: resultPath), options: .atomic)
                NSApplication.shared.terminate(nil)
            } catch { fputs("结果写入失败: \(error)\n", stderr); exit(3) }
        }
    }
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let target = navigationAction.request.url
        decisionHandler(target?.host == "127.0.0.1" && target?.port == scheme.origin.port ? .allow : .cancel)
    }
}

let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
configuration.mediaTypesRequiringUserActionForPlayback = []
let scheme = CoverScheme(origin: pageURL)
configuration.setURLSchemeHandler(scheme, forURLScheme: "hg")
let messages = CoverMessages(scheme: scheme)
configuration.userContentController.add(messages, name: "coverTest")
let window = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 1000, height: 800), styleMask: [.titled, .closable], backing: .buffered, defer: false)
window.title = "HGhubX 封面隔离测试（合成图片，无账号数据）"
let webView = WKWebView(frame: window.contentView!.bounds, configuration: configuration)
webView.autoresizingMask = [.width, .height]
webView.navigationDelegate = messages
window.contentView!.addSubview(webView)
// 性能计时期间避免测试窗口被遮挡而暂停渲染；仅用于隔离测试。
if URLComponents(url: pageURL, resolvingAgainstBaseURL: false)?.queryItems?.contains(where: { $0.name == "performance" }) == true { window.level = .floating
    window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    // 计时必须在可见窗口中完成；后台样本由页面明确判为失败，不伪造可见状态。
    Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in
        if !window.occlusionState.contains(.visible) {
            application.unhide(nil); window.orderFrontRegardless()
            application.activate(ignoringOtherApps: true)
        }
    }
}
window.makeKeyAndOrderFront(nil)
application.activate(ignoringOtherApps: true)
webView.load(URLRequest(url: pageURL))
DispatchQueue.main.asyncAfter(deadline: .now() + 600) {
    fputs("原生隔离页面超时，未将未完成用例记为通过\n", stderr); exit(4)
}
application.run()
