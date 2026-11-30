// 灵犀引擎 iOS 远程遥控器
// 角色：远程遥控器（Remote Controller），不是独立 AI 客户端。
//
// 定位（与 Android 端保持一致，勿改）：
//   手机端本身【不产生任何算力】。App 内不含任何推理运行时，不含模型权重，不跑工具。
//   全部智能与算力发生在【引擎所在机器】（你的电脑 / 本地部署 / 云端服务器）上。
//   手机只是同一账号的投影与遥控器：同一套记忆、同一批智能体、同一个工作区、
//   同一批正在运行的长任务、同一批工具能力。
//   - 必须用【同一个账号】登录；
//   - 可指向你自己部署的云端引擎，也可指向你自己电脑上跑的引擎；
//   - 换地址 = 换引擎，不是换 App。
//
// v1.5.0 起（自部署模型）：
//   - 移除「官方连接 Hub」入口：不再默认连接任何官方共享云端。
//     各自部署各自的灵犀（本地电脑 / 自己的云服务器），各自登录各自的实例；
//   - 改为「我的云端」入口：填入你自己的云端灵犀地址，登录与电脑相同的账号后，
//     「我的灵犀」自动列出名下所有在线引擎，人在外面也能一键接管家里电脑；
//   - 官网只提供下载与部署指南，不提供共享算力。
//
// 依赖：零第三方依赖。全部用系统自带 WebKit。

import UIKit
import WebKit
import UniformTypeIdentifiers

// MARK: - 三语（简体 / 繁體 / English）

enum L10n {
    static let codes = ["zh", "zh-TW", "en"]

    static var lang: String {
        get {
            if let v = UserDefaults.standard.string(forKey: "lingxi.lang"), codes.contains(v) { return v }
            let tag = Locale.preferredLanguages.first?.lowercased() ?? "zh"
            if tag.hasPrefix("zh") {
                return (tag.contains("tw") || tag.contains("hk") || tag.contains("hant")) ? "zh-TW" : "zh"
            }
            return tag.hasPrefix("en") ? "en" : "zh"
        }
        set { UserDefaults.standard.set(newValue, forKey: "lingxi.lang") }
    }

    static func t(_ key: String) -> String {
        let d: [String: [String: String]] = [
            "zh": [
                "appName": "灵犀",
                "connecting": "正在连接引擎…",
                "connected": "已连接 · 算力运行在引擎端（你的电脑/服务器）",
                "offline": "未连接",
                "cannotConnect": "无法连接到灵犀引擎",
                "retry": "重 试",
                "changeEndpoint": "更换引擎地址",
                "chooseEngine": "选择要操控的引擎",
                "chooseMsg": "登录账号后，云端和你电脑上的灵犀都会出现在「我的灵犀」里。\n电脑需要保持引擎运行并登录同一账号，才会显示为在线。\n\n这里也可以直接填一台自建引擎的地址。",
                "endpointHint": "例如 http://192.168.1.10:3456 或 https://你的域名",
                "connect": "连接",
                "cancel": "取消",
                "myCloud": "我的云端",
                "myCloudTitle": "我的云端灵犀",
                "myCloudMsg": "填入你自己部署的云端灵犀地址。登录与电脑相同的账号后，手机就能在外面远程接管家里电脑。\n\n还没有云端服务器？官网下载页有一键部署指南（Docker / 安装脚本），部署在你自己的服务器上，数据完全归你。",
                "myCloudHint": "例如 https://lingxi.你的域名.com",
                "language": "语言 / Language",
                "langChanged": "语言已切换",
                "exitTitle": "退出灵犀？",
                "exitMsg": "引擎端的任务不会停止，只是断开遥控。",
                "exit": "退出",
                "stay": "留在灵犀",
                "noMobilePage": "这台引擎上没有手机版页面",
                "engineError": "引擎返回了错误",
                "cannotReach": "连不上这台引擎",
                "timeout": "连接超时",
                "hostNotFound": "找不到这台引擎",
                "portClosed": "引擎端口没开",
                "noInternet": "手机没连网",
                "certProblem": "HTTPS 证书有问题",
                "atsBlocked": "系统禁止了不安全的 http 连接",
                "hintSameNetwork": "· 手机和引擎要在同一网络，或引擎已开放公网地址",
                "hintEngineRunning": "· 确认引擎已启动并在监听端口",
                "hintChangeEndpoint": "· 顶栏点一下可以更换引擎地址",
                "statusScanning": "正在自动搜索局域网内的灵犀…",
                "foundTitle": "发现灵犀引擎",
                "foundMsg": "选择要连接的设备：\n\n· 💻 局域网引擎：直连，速度最快\n· 🌐 我的云端：你自己部署的云端灵犀，登录与电脑相同的账号，自动列出你名下所有在线引擎，人在外面也能一键接管",
                "noneFoundTitle": "未发现局域网引擎",
                "noneFoundMsg": "没有扫描到同一 Wi-Fi 下的灵犀引擎。\n\n· 确认电脑上已启动灵犀引擎\n· 或选「我的云端」：填入你自己的云端地址，登录账号远程控制，无需同一 Wi-Fi\n· 也可以手动输入地址（公网 / Tailscale 等）",
                "optionHub": "🌐 我的云端 · 远程控制（自己的服务器）",
                "optionManual": "✏️ 手动输入地址",
                "setupNeeded": "第一次使用灵犀手机版\n\n灵犀是「遥控器」：算力在你自己的电脑/服务器上，手机只负责操控。\n\n正在自动搜索同一 Wi-Fi 下的灵犀引擎…\n搜到后点一下即可连接。\n\n也可以点下方「更换引擎地址」：\n· 选「我的云端」填入你自己的云端地址，登录账号远程控制\n· 或手动输入引擎地址",
                "engineSwitched": "已切换引擎",
                "endpointEmpty": "地址不能为空",
                "err410": "这个地址的服务已下线\n\n地址：%1$s\n\n(HTTP 410)\n\n· 点顶栏「更换引擎地址」\n· 局域网引擎会自动扫描；也可填入你自己的云端地址",
                "errConnect": "连不上这台引擎\n\n地址：%1$s\n\n(%2$d) %3$s\n\n· 局域网直连：手机和电脑要在同一 Wi-Fi，且电脑上的灵犀已启动\n· 人在外面：请改用「我的云端」（你自己的服务器）登录账号接管\n· 点顶栏可以更换引擎地址",
                "err404": "这台引擎上没有手机版页面\n\n地址：%1$s\n\n(HTTP 404)\n\n· 可能不是灵犀引擎，或版本太老\n· 请升级到最新版再试",
                "errHttp": "引擎返回了错误\n\n地址：%1$s\n\n(HTTP %2$d)\n\n· 引擎可能正在重启，稍后重试\n· 点顶栏可以更换引擎地址",
                "fileChooser": "选择要交给引擎的文件",
                "noFilePicker": "这台手机没有可用的文件选择器",
                "cantOpenPicker": "无法打开文件选择器",
                "downloadOnPc": "这个文件需要到电脑上下载",
                "noApp": "没有能打开该链接的应用",
            ],
            "zh-TW": [
                "appName": "靈犀",
                "connecting": "正在連線引擎…",
                "connected": "已連線 · 算力運行在引擎端（你的電腦/伺服器）",
                "offline": "未連線",
                "cannotConnect": "無法連線到靈犀引擎",
                "retry": "重 試",
                "changeEndpoint": "更換引擎位址",
                "chooseEngine": "選擇要操控的引擎",
                "chooseMsg": "登入帳號後，雲端和你電腦上的靈犀都會出現在「我的靈犀」裡。\n電腦需要保持引擎運行並登入同一個帳號，才會顯示為在線。\n\n這裡也可以直接填一台自建引擎的位址。",
                "endpointHint": "例如 http://192.168.1.10:3456 或 https://你的域名",
                "connect": "連線",
                "cancel": "取消",
                "myCloud": "我的雲端",
                "myCloudTitle": "我的雲端靈犀",
                "myCloudMsg": "填入你自己部署的雲端靈犀位址。登入與電腦相同的帳號後，手機就能在外面遠程接管家裡電腦。\n\n還沒有雲端伺服器？官網下載頁有一鍵部署指南（Docker / 安裝腳本），部署在你自己的伺服器上，資料完全歸你。",
                "myCloudHint": "例如 https://lingxi.你的域名.com",
                "language": "語言 / Language",
                "langChanged": "語言已切換",
                "exitTitle": "退出靈犀？",
                "exitMsg": "引擎端的任務不會停止，只是斷開遙控。",
                "exit": "退出",
                "stay": "留在靈犀",
                "noMobilePage": "這台引擎上沒有手機版頁面",
                "engineError": "引擎回傳了錯誤",
                "cannotReach": "連不上這台引擎",
                "timeout": "連線逾時",
                "hostNotFound": "找不到這台引擎",
                "portClosed": "引擎連接埠沒開",
                "noInternet": "手機沒連網",
                "certProblem": "HTTPS 憑證有問題",
                "atsBlocked": "系統禁止了不安全的 http 連線",
                "hintSameNetwork": "· 手機和引擎要在同一網路，或引擎已開放公網位址",
                "hintEngineRunning": "· 確認引擎已啟動並在監聽連接埠",
                "hintChangeEndpoint": "· 頂欄點一下可以更換引擎位址",
                "statusScanning": "正在自動搜尋區域網路內的靈犀…",
                "foundTitle": "發現靈犀引擎",
                "foundMsg": "選擇要連線的設備：\n\n· 💻 區域網路引擎：直連，速度最快\n· 🌐 我的雲端：你自己部署的雲端靈犀，登入與電腦相同的帳號，自動列出你名下所有在線引擎，人在外面也能一鍵接管",
                "noneFoundTitle": "未發現區域網路引擎",
                "noneFoundMsg": "沒有掃描到同一 Wi-Fi 下的靈犀引擎。\n\n· 確認電腦上已啟動靈犀引擎\n· 或選「我的雲端」：填入你自己的雲端位址，登入帳號遠程控制，無需同一 Wi-Fi\n· 也可以手動輸入位址（公網 / Tailscale 等）",
                "optionHub": "🌐 我的雲端 · 遠程控制（自己的伺服器）",
                "optionManual": "✏️ 手動輸入位址",
                "setupNeeded": "第一次使用靈犀手機版\n\n靈犀是「遙控器」：算力在你自己的電腦/伺服器上，手機只負責操控。\n\n正在自動搜尋同一 Wi-Fi 下的靈犀引擎…\n搜到後點一下即可連線。\n\n也可以點下方「更換引擎位址」：\n· 選「我的雲端」填入你自己的雲端位址，登入帳號遠程控制\n· 或手動輸入引擎位址",
                "engineSwitched": "已切換引擎",
                "endpointEmpty": "位址不能為空",
                "err410": "這個位址的服務已下線\n\n位址：%1$s\n\n(HTTP 410)\n\n· 點頂欄「更換引擎位址」\n· 區域網路引擎會自動掃描；也可填入你自己的雲端位址",
                "errConnect": "連不上這台引擎\n\n位址：%1$s\n\n(%2$d) %3$s\n\n· 區域網路直連：手機和電腦要在同一 Wi-Fi，且電腦上的靈犀已啟動\n· 人在外面：請改用「我的雲端」（你自己的伺服器）登入帳號接管\n· 點頂欄可以更換引擎位址",
                "err404": "這台引擎上沒有手機版頁面\n\n位址：%1$s\n\n(HTTP 404)\n\n· 可能不是靈犀引擎，或版本太舊\n· 請升級到最新版再試",
                "errHttp": "引擎回傳了錯誤\n\n位址：%1$s\n\n(HTTP %2$d)\n\n· 引擎可能正在重啟，稍後重試\n· 點頂欄可以更換引擎位址",
                "fileChooser": "選擇要交給引擎的檔案",
                "noFilePicker": "這台手機沒有可用的檔案選擇器",
                "cantOpenPicker": "無法打開檔案選擇器",
                "downloadOnPc": "這個檔案需要到電腦上下載",
                "noApp": "沒有能打開該連結的應用程式",
            ],
            "en": [
                "appName": "LingXi",
                "connecting": "Connecting to your engine…",
                "connected": "Connected · compute runs on your engine (computer or cloud)",
                "offline": "Disconnected",
                "cannotConnect": "Cannot reach LingXi engine",
                "retry": "Retry",
                "changeEndpoint": "Change engine address",
                "chooseEngine": "Choose the engine to control",
                "chooseMsg": "Sign in once and both your cloud and computer LingXi show up under “My LingXi”.\\nYour computer must keep the engine running and be signed in with the same account to appear online.\\n\\nYou can also enter a self-hosted engine address here.",
                "endpointHint": "e.g. http://192.168.1.10:3456 or https://your.domain.com",
                "connect": "Connect",
                "cancel": "Cancel",
                "myCloud": "My Cloud",
                "myCloudTitle": "My Cloud LingXi",
                "myCloudMsg": "Enter your self-hosted cloud LingXi address. Sign in with the same account as your computer to remotely take over your home machine from anywhere.\\n\\nDon't have a cloud server yet? The official download page has one-click deployment guides (Docker / install script) to deploy on your own server — your data, your control.",
                "myCloudHint": "e.g. https://lingxi.yourdomain.com",
                "language": "Language / 语言",
                "langChanged": "Language changed",
                "exitTitle": "Leave LingXi?",
                "exitMsg": "Tasks on the engine keep running — only the remote control disconnects.",
                "exit": "Leave",
                "stay": "Stay",
                "noMobilePage": "This engine has no mobile page",
                "engineError": "The engine returned an error",
                "cannotReach": "Cannot reach this engine",
                "timeout": "Connection timed out",
                "hostNotFound": "Engine host not found",
                "portClosed": "Engine port is closed",
                "noInternet": "No internet on this phone",
                "certProblem": "HTTPS certificate problem",
                "atsBlocked": "iOS blocked an insecure http connection",
                "hintSameNetwork": "· Phone and engine must share a network, or the engine must be public",
                "hintEngineRunning": "· Make sure the engine is running and listening",
                "hintChangeEndpoint": "· Tap the top bar to change the engine address",
                "statusScanning": "Scanning for LingXi engines on LAN…",
                "foundTitle": "Found LingXi Engines",
                "foundMsg": "Choose an engine to connect:\\n\\n· 💻 LAN Engine: direct, fastest\\n· 🌐 My Cloud: your self-hosted cloud LingXi, sign in with same account to list all your online engines and remote control from anywhere",
                "noneFoundTitle": "No LAN Engines Found",
                "noneFoundMsg": "No LingXi engine found on this Wi-Fi.\\n\\n· Make sure the engine is running on your computer\\n· Or choose “My Cloud”: enter your cloud address, sign in to remote control without same Wi-Fi\\n· Or enter address manually (public / Tailscale)",
                "optionHub": "🌐 My Cloud · Remote (your server)",
                "optionManual": "✏️ Enter address manually",
                "setupNeeded": "First time using LingXi Mobile\\n\\nLingXi is a “remote control”: compute runs on your computer/server, phone only controls.\\n\\nAuto-scanning for LingXi engines on this Wi-Fi…\\nTap to connect when found.\\n\\nOr tap “Change Engine Address” below:\\n· Choose “My Cloud” to enter your cloud address\\n· Or enter engine address manually",
                "engineSwitched": "Engine switched",
                "endpointEmpty": "Address cannot be empty",
                "err410": "This engine service is gone\\n\\nAddress: %1$s\\n\\n(HTTP 410)\\n\\n· Tap top bar to change engine address\\n· LAN engines auto-scan; or enter your cloud address",
                "errConnect": "Cannot reach this engine\\n\\nAddress: %1$s\\n\\n(%2$d) %3$s\\n\\n· LAN: phone & computer on same Wi-Fi, engine running\\n· Away from home: use “My Cloud” (your server) to sign in\\n· Tap top bar to change engine address",
                "err404": "This engine has no mobile page\\n\\nAddress: %1$s\\n\\n(HTTP 404)\\n\\n· Might not be a LingXi engine, or version too old\\n· Upgrade to latest and try again",
                "errHttp": "Engine returned an error\\n\\nAddress: %1$s\\n\\n(HTTP %2$d)\\n\\n· Engine might be restarting, retry later\\n· Tap top bar to change engine address",
                "fileChooser": "Select files for the engine",
                "noFilePicker": "No file picker available on this phone",
                "cantOpenPicker": "Cannot open file picker",
                "downloadOnPc": "Download this file on your computer",
                "noApp": "No app can open this link",
            ]
        ]
        return d[lang]?[key] ?? d["zh"]?[key] ?? key
    }
}

final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = EngineViewController()
        window.makeKeyAndVisible()
        self.window = window
        return true
    }
}

// MARK: - 引擎地址存储

enum EngineStore {
    private static let endpointKey = "lingxi.endpoint"
    private static let myCloudKey = "lingxi.myCloud"

    /// v1.5.0: 无默认官方云端。留空 = 纯本地模式，首次启动自动扫描局域网。
    static var endpoint: String {
        get {
            let raw = UserDefaults.standard.string(forKey: endpointKey) ?? ""
            return normalize(raw)
        }
        set { UserDefaults.standard.set(normalize(newValue), forKey: endpointKey) }
    }

    /// v1.5.0: 「我的云端」地址 —— 用户自己部署的云端灵犀
    static var myCloudEndpoint: String {
        get { UserDefaults.standard.string(forKey: myCloudKey) ?? "" }
        set { UserDefaults.standard.set(normalize(newValue), forKey: myCloudKey) }
    }

    /// 手机 App 入口：先登录账号，再在「我的灵犀」里选择云端 / 电脑引擎。
    static var appURL: URL? {
        guard let base = URL(string: endpoint), !endpoint.isEmpty else { return nil }
        var s = base.absoluteString
        if s.hasSuffix("/") { s.removeLast() }
        return URL(string: s + "/app/?lang=" + L10n.lang)
    }

    static var myCloudAppURL: URL? {
        guard let base = URL(string: myCloudEndpoint), !myCloudEndpoint.isEmpty else { return nil }
        var s = base.absoluteString
        if s.hasSuffix("/") { s.removeLast() }
        return URL(string: s + "/app/?lang=" + L10n.lang)
    }

    static func normalize(_ raw: String) -> String {
        var v = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if v.isEmpty { return "" }
        if !v.hasPrefix("http://") && !v.hasPrefix("https://") { v = "http://" + v }
        while v.hasSuffix("/") { v.removeLast() }
        return v
    }

    static func shorten(_ s: String) -> String {
        var t = s.replacingOccurrences(of: "http://", with: "")
        t = t.replacingOccurrences(of: "https://", with: "")
        if t.count > 22 {
            t = String(t.prefix(10)) + "…" + String(t.suffix(8))
        }
        return t
    }

    /// 是否留在 App 内：站内 + 其它灵犀引擎（/app/ 接管、/m/ 聊天、局域网地址）。
    /// 手机在云端点「接管」会跳到另一台引擎，不能用「同一台引擎」判断，
    /// 否则会被当成外链交给 Safari，接管直接断掉。
    static func shouldKeepInside(_ url: URL) -> Bool {
        if isSameEngine(url) { return true }
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return false }
        let host = (url.host ?? "").lowercased()
        if host == "localhost" || host == "127.0.0.1" || host.hasPrefix("192.168.")
            || host.hasPrefix("10.") || host.range(of: "^172\\.(1[6-9]|2\\d|3[01])\\.", options: .regularExpression) != nil {
            return true
        }
        let path = url.path
        return path == "/m" || path.hasPrefix("/m/")
            || path.hasPrefix("/app")
            || path.hasPrefix("/chat")
            || path == "/login" || path == "/register"
            || path == "/login.html" || path == "/register.html"
    }

    /// 是否属于同一台引擎 —— 必须同时比 host 和 port。
    /// 只比 host 的话，同一台机器的 3456（引擎）和 8080（路由器后台）会被误判为站内，
    /// 链接会卡在壳里打不开。
    static func isSameEngine(_ url: URL) -> Bool {
        guard let a = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let b = URLComponents(string: endpoint),
              let h1 = a.host, let h2 = b.host,
              h1.caseInsensitiveCompare(h2) == .orderedSame else { return false }
        let p1 = a.port ?? (a.scheme == "https" ? 443 : 80)
        let p2 = b.port ?? (b.scheme == "https" ? 443 : 80)
        return p1 == p2
    }
}

// MARK: - 局域网发现结果

private struct DiscoveredEngine {
    let endpoint: String
    let label: String
}

// MARK: - 主界面：遥控台

final class EngineViewController: UIViewController {

    private var web: WKWebView!
    private let progress = UIProgressView(progressViewStyle: .bar)
    private let statusBar = UILabel()
    private let topBar = UIView()
    private let endpointLabel = UILabel()
    private let titleLabel = UILabel()
    private let retryBtn = UIButton(type: .system)
    private let settingsBtn = UIButton(type: .system)
    private let errorView = UIStackView()
    private let errorLabel = UILabel()

    private var loadObserver: NSKeyValueObservation?
    private var failed = false
    private var discovering = false

    /// WebView 发起的文件选择回调；非 nil 时说明有一次待处理的选择在飞。
    private var openPanelCompletion: (([URL]?) -> Void)?

    private let topH: CGFloat = 52
    private let statusH: CGFloat = 28

    // MARK: 生命周期

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.051, green: 0.067, blue: 0.090, alpha: 1)

        buildTopBar()
        buildWebView()
        buildProgress()
        buildStatusBar()
        buildErrorView()

        loadEngine()
    }

    deinit { loadObserver?.invalidate() }

    // MARK: 顶栏

    private func buildTopBar() {
        topBar.backgroundColor = UIColor(red: 0.086, green: 0.106, blue: 0.133, alpha: 1)
        topBar.isUserInteractionEnabled = true
        view.addSubview(topBar)

        let icon = UIImageView(image: UIImage(systemName: "sparkles"))
        icon.tintColor = UIColor(red: 0.49, green: 0.36, blue: 1, alpha: 1)
        icon.contentMode = .scaleAspectFit
        icon.isUserInteractionEnabled = false
        topBar.addSubview(icon)

        titleLabel.text = L10n.t("appName")
        titleLabel.textColor = UIColor(red: 0.902, green: 0.929, blue: 0.953, alpha: 1)
        titleLabel.font = .systemFont(ofSize: 15, weight: .semibold)
        titleLabel.isUserInteractionEnabled = false
        topBar.addSubview(titleLabel)

        endpointLabel.font = .systemFont(ofSize: 11)
        endpointLabel.textColor = UIColor(red: 0.486, green: 0.522, blue: 0.565, alpha: 1)
        endpointLabel.lineBreakMode = .byTruncatingMiddle
        endpointLabel.textAlignment = .right
        endpointLabel.isUserInteractionEnabled = false
        topBar.addSubview(endpointLabel)

        let refresh = UIButton(type: .system)
        refresh.setImage(UIImage(systemName: "arrow.clockwise"), for: .normal)
        refresh.tintColor = UIColor(red: 0.486, green: 0.522, blue: 0.565, alpha: 1)
        refresh.addTarget(self, action: #selector(reloadEngine), for: .touchUpInside)
        topBar.addSubview(refresh)

        let langBtn = UIButton(type: .system)
        langBtn.setTitle("文", for: .normal)
        langBtn.titleLabel?.font = .systemFont(ofSize: 15, weight: .medium)
        langBtn.setTitleColor(UIColor(red: 0.537, green: 0.588, blue: 0.659, alpha: 1), for: .normal)
        langBtn.addTarget(self, action: #selector(promptLanguage), for: .touchUpInside)
        langBtn.isUserInteractionEnabled = true
        topBar.addSubview(langBtn)
        langBtn.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            langBtn.trailingAnchor.constraint(equalTo: refresh.leadingAnchor, constant: -2),
            langBtn.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
            langBtn.widthAnchor.constraint(equalToConstant: 40),
            langBtn.heightAnchor.constraint(equalToConstant: 40)
        ])

        // 点标题区域可换引擎（按钮自己处理点击，事件不会穿透，故单独绑）
        titleLabel.isUserInteractionEnabled = true
        titleLabel.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(promptEndpoint)))

        topBar.translatesAutoresizingMaskIntoConstraints = false
        icon.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        endpointLabel.translatesAutoresizingMaskIntoConstraints = false
        refresh.translatesAutoresizingMaskIntoConstraints = false

        NSLayoutConstraint.activate([
            topBar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            topBar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            topBar.topAnchor.constraint(equalTo: view.topAnchor),
            topBar.heightAnchor.constraint(equalToConstant: topH),

            icon.leadingAnchor.constraint(equalTo: topBar.leadingAnchor, constant: 14),
            icon.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
            icon.widthAnchor.constraint(equalToConstant: 20),
            icon.heightAnchor.constraint(equalToConstant: 20),

            titleLabel.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 8),
            titleLabel.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: endpointLabel.leadingAnchor, constant: -8),

            refresh.trailingAnchor.constraint(equalTo: topBar.trailingAnchor, constant: -6),
            refresh.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
            refresh.widthAnchor.constraint(equalToConstant: 40),
            refresh.heightAnchor.constraint(equalToConstant: 40),

            endpointLabel.trailingAnchor.constraint(equalTo: refresh.leadingAnchor, constant: -6),
            endpointLabel.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
            endpointLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 150)
        ])
    }

    // MARK: WebView

    private func buildWebView() {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        if #available(iOS 15.0, *) {
            config.defaultWebpagePreferences.allowsContentJavaScript = true
        }

        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        view.addSubview(web)

        loadObserver = web.observe(\.estimatedProgress, options: [.new]) { [weak self] w, _ in
            guard let self = self else { return }
            self.progress.setProgress(Float(w.estimatedProgress), animated: false)
            self.progress.isHidden = w.estimatedProgress >= 1.0
        }
    }

    // MARK: 进度条 / 状态条

    private func buildProgress() {
        progress.progressTintColor = UIColor(red: 0.49, green: 0.36, blue: 1, alpha: 1)
        progress.trackTintColor = .clear
        view.addSubview(progress)
    }

    private func buildStatusBar() {
        statusBar.font = .systemFont(ofSize: 11)
        statusBar.textColor = UIColor(red: 0.486, green: 0.522, blue: 0.565, alpha: 1)
        statusBar.backgroundColor = UIColor(red: 0.086, green: 0.106, blue: 0.133, alpha: 1)
        statusBar.text = L10n.t("connecting")
        view.addSubview(statusBar)
    }

    private func buildErrorView() {
        errorView.axis = .vertical
        errorView.alignment = .center
        errorView.spacing = 12
        errorView.backgroundColor = view.backgroundColor
        errorView.isHidden = true
        view.addSubview(errorView)

        let icon = UILabel()
        icon.text = "📡"
        icon.font = .systemFont(ofSize: 48)
        errorView.addArrangedSubview(icon)

        errorLabel.font = .systemFont(ofSize: 15)
        errorLabel.textColor = UIColor(red: 0.788, green: 0.819, blue: 0.851, alpha: 1)
        errorLabel.textAlignment = .center
        errorLabel.numberOfLines = 0
        errorLabel.text = L10n.t("cannotConnect")
        errorView.addArrangedSubview(errorLabel)

        retryBtn.setTitle(L10n.t("retry"), for: .normal)
        retryBtn.setTitleColor(.white, for: .normal)
        retryBtn.backgroundColor = UIColor(red: 0.49, green: 0.36, blue: 1, alpha: 1)
        retryBtn.layer.cornerRadius = 8
        retryBtn.contentEdgeInsets = UIEdgeInsets(top: 10, left: 28, bottom: 10, right: 28)
        retryBtn.addTarget(self, action: #selector(reloadEngine), for: .touchUpInside)
        errorView.addArrangedSubview(retryBtn)

        settingsBtn.setTitle(L10n.t("changeEndpoint"), for: .normal)
        settingsBtn.setTitleColor(UIColor(red: 0.788, green: 0.819, blue: 0.851, alpha: 1), for: .normal)
        settingsBtn.addTarget(self, action: #selector(promptEndpoint), for: .touchUpInside)
        errorView.addArrangedSubview(settingsBtn)
    }

    // MARK: 加载 / 重载

    private func loadEngine() {
        endpointLabel.text = EngineStore.endpoint.isEmpty ? L10n.t("endpointUnset") : EngineStore.shorten(EngineStore.endpoint)
        guard let url = EngineStore.appURL else {
            showSetupGuide()
            startDiscovery()
            return
        }
        failed = false
        errorView.isHidden = true
        statusBar.text = L10n.t("connecting")
        web.load(URLRequest(url: url))
    }

    @objc private func reloadEngine() {
        failed = false
        errorView.isHidden = true
        loadEngine()
    }

    // MARK: 错误 / 引导

    private func showError(_ msg: String) {
        failed = true
        errorLabel.text = msg
        errorView.isHidden = false
        statusBar.text = L10n.t("offline")
    }

    private func showSetupGuide() {
        failed = true
        errorLabel.text = L10n.t("setupNeeded")
        errorView.isHidden = false
        statusBar.text = L10n.t("statusScanning")
    }

    // MARK: 换引擎 / 我的云端

    @objc private func promptEndpoint() {
        let alert = UIAlertController(
            title: L10n.t("chooseEngine"),
            message: L10n.t("chooseMsg"),
            preferredStyle: .alert
        )
        alert.addTextField { tf in
            tf.text = EngineStore.endpoint
            tf.placeholder = L10n.t("endpointHint")
            tf.keyboardType = .URL
            tf.autocapitalizationType = .none
            tf.autocorrectionType = .no
        }
        alert.addAction(UIAlertAction(title: L10n.t("cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: L10n.t("myCloud"), style: .default) { [weak self] _ in
            self?.promptMyCloud()
        })
        alert.addAction(UIAlertAction(title: L10n.t("connect"), style: .default) { [weak self] _ in
            let before = EngineStore.endpoint
            let typed = EngineStore.normalize(alert.textFields?.first?.text ?? "")
            if !typed.isEmpty {
                EngineStore.endpoint = typed
                // 换引擎 = 换一套会话，清干净免得串号
                if typed != before { self?.clearWebsiteData() }
            }
            self?.loadEngine()
        })
        present(alert, animated: true)
    }

    /// v1.5.0: 「我的云端」—— 填入自己部署的云端灵犀地址，保存后记住。
    private func promptMyCloud() {
        let alert = UIAlertController(
            title: L10n.t("myCloudTitle"),
            message: L10n.t("myCloudMsg"),
            preferredStyle: .alert
        )
        alert.addTextField { tf in
            tf.text = EngineStore.myCloudEndpoint
            tf.placeholder = L10n.t("myCloudHint")
            tf.keyboardType = .URL
            tf.autocapitalizationType = .none
            tf.autocorrectionType = .no
        }
        alert.addAction(UIAlertAction(title: L10n.t("cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: L10n.t("connect"), style: .default) { [weak self] _ in
            let v = EngineStore.normalize(alert.textFields?.first?.text ?? "")
            if v.isEmpty {
                let toast = UIAlertController(title: nil, message: L10n.t("endpointEmpty"), preferredStyle: .alert)
                toast.addAction(UIAlertAction(title: "好", style: .default))
                self?.present(toast, animated: true)
                return
            }
            EngineStore.myCloudEndpoint = v
            EngineStore.endpoint = v
            self?.clearWebsiteData()
            self?.loadEngine()
        })
        present(alert, animated: true)
    }

    // MARK: 语言

    @objc private func promptLanguage() {
        let sheet = UIAlertController(title: L10n.t("language"), message: nil, preferredStyle: .actionSheet)
        let names = ["zh": "简体中文", "zh-TW": "繁體中文", "en": "English"]
        for code in L10n.codes {
            sheet.addAction(UIAlertAction(title: names[code], style: .default) { [weak self] _ in
                L10n.lang = code
                self?.refreshLocalizedTexts()
                self?.loadEngine()
            })
        }
        sheet.addAction(UIAlertAction(title: L10n.t("cancel"), style: .cancel))
        if let pop = sheet.popoverPresentationController {
            pop.sourceView = self.view
            pop.sourceRect = CGRect(x: self.view.bounds.midX, y: self.view.bounds.maxY - 60, width: 1, height: 1)
        }
        present(sheet, animated: true)
    }

    private func refreshLocalizedTexts() {
        titleLabel.text = L10n.t("appName")
        retryBtn.setTitle(L10n.t("retry"), for: .normal)
        settingsBtn.setTitle(L10n.t("changeEndpoint"), for: .normal)
        errorLabel.text = L10n.t("cannotConnect")
        if failed { statusBar.text = L10n.t("offline") }
        else if web.isLoading { statusBar.text = L10n.t("connecting") }
        else { statusBar.text = L10n.t("connected") }
    }

    /// 换引擎时清掉旧会话（Cookie / localStorage），否则会带着上一个引擎的登录态串号。
    private func clearWebsiteData() {
        let types = WKWebsiteDataStore.allWebsiteDataTypes()
        web.configuration.websiteDataStore
            .removeData(ofTypes: types, modifiedSince: .distantPast) { [weak self] in
                self?.web.configuration.websiteDataStore.httpCookieStore
                    .deleteAllCookies { }
            }
    }

    // MARK: 局域网自动发现（v1.5.0 新增，与 Android 端对齐）

    /// 开始自动发现：UDP 3457 灯塔监听 + 本网段 3456 端口 TCP 探测
    private func startDiscovery() {
        if discovering { return }
        discovering = true
        statusBar.text = L10n.t("statusScanning")

        var found = [DiscoveredEngine]()
        let foundLock = NSLock()

        // ① UDP 灯塔监听（4.2 秒）
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.listenBeacons(found: &found, lock: foundLock, windowMs: 4200)

            // ② TCP 扫描本网段 /24
            self?.scanSubnet(found: &found, lock: foundLock)

            // 等待 UDP 结束
            Thread.sleep(forTimeInterval: 0.5)

            DispatchQueue.main.async { [weak self] in
                self?.discovering = false
                // 扫描期间用户可能已手动设置了地址
                if !EngineStore.endpoint.isEmpty { return }
                let merged = self?.dedupe(found) ?? []
                self?.showDiscoveredDialog(merged)
            }
        }
    }

    /// UDP 3457 灯塔监听：解析 lingxi-beacon JSON
    private func listenBeacons(found: inout [DiscoveredEngine], lock: NSLock, windowMs: Int) {
        var socket: Darwin.socket_t?
        let port: UInt16 = 3457

        // 创建 UDP socket
        socket = Darwin.socket(AF_INET, SOCK_DGRAM, 0)
        guard socket != nil, socket! >= 0 else { return }
        defer { if let s = socket { Darwin.close(s) } }

        var reuse: Int32 = 1
        Darwin.setsockopt(socket!, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = INADDR_ANY
        addr.sin_len = __uint8_t(MemoryLayout<sockaddr_in>.size)

        let bindResult = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(socket!, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        if bindResult != 0 { return }

        // 设置接收超时
        var timeout = timeval(tv_sec: 0, tv_usec: 400_000)
        Darwin.setsockopt(socket!, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))

        let deadline = Date().timeIntervalSince1970 * 1000 + Double(windowMs)
        let myIps = localIpv4s()
        var buffer = [UInt8](repeating: 0, count: 8192)

        while Date().timeIntervalSince1970 * 1000 < deadline {
            var fromAddr = sockaddr_in()
            var fromLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let received = withUnsafeMutablePointer(to: &fromAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { ptr in
                    Darwin.recvfrom(socket!, &buffer, buffer.count, 0, ptr, &fromLen)
                }
            }
            guard received > 0 else { continue }

            let data = Data(buffer.prefix(received))
            guard let jsonStr = String(data: data, encoding: .utf8),
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  json["type"] as? String == "lingxi-beacon",
                  json["proto"] as? Int == 1 else { continue }

            let port = json["port"] as? Int ?? 3456
            let version = json["version"] as? String ?? ""
            var who = ""
            if let users = json["users"] as? [[String: Any]], let first = users.first {
                who = first["displayName"] as? String ?? ""
            }

            // 选 IP：优先同网段，其次 lanIp，最后包来源
            var ip = pickBeaconIp(json, myIps: myIps, srcAddr: String(cString: inet_ntoa(fromAddr.sin_addr)))
            if ip.isEmpty { continue }

            let label = (who.isEmpty ? "灵犀引擎" : who) + (version.isEmpty ? "" : " · v\(version)")
            let endpoint = "http://\(ip):\(port)"

            lock.lock()
            if !found.contains(where: { $0.endpoint == endpoint }) {
                found.append(DiscoveredEngine(endpoint: endpoint, label: label))
            }
            lock.unlock()
        }
    }

    private func pickBeaconIp(_ json: [String: Any], myIps: [String], srcAddr: String) -> String {
        if let ips = json["lanIps"] as? [String] {
            for ip in ips {
                guard !ip.isEmpty, !ip.hasPrefix("127.") else { continue }
                let pre = subnetPrefix(ip)
                for my in myIps where subnetPrefix(my) == pre { return ip }
            }
        }
        if let lanIp = json["lanIp"] as? String, !lanIp.isEmpty, !lanIp.hasPrefix("127."), lanIp != "0.0.0.0" {
            return lanIp
        }
        return srcAddr
    }

    private func subnetPrefix(_ ip: String) -> String {
        guard let i = ip.lastIndex(of: ".") else { return ip }
        return String(ip[..<i])
    }

    /// 本网段 /24 快速 TCP 扫描：3456 端口连通后再用 /api/health 确认
    private func scanSubnet(found: inout [DiscoveredEngine], lock: NSLock) {
        let myIps = localIpv4s()
        guard !myIps.isEmpty else { return }

        let group = DispatchGroup()
        let queue = DispatchQueue.global(qos: .userInitiated)

        for my in myIps {
            let pre = subnetPrefix(my)
            for h in 1...254 {
                let ip = "\(pre).\(h)"
                if ip == my { continue }
                group.enter()
                queue.async {
                    defer { group.leave() }
                    if let version = self.healthCheck(ip) {
                        let endpoint = "http://\(ip):3456"
                        let label = "灵犀引擎" + (version.isEmpty ? "" : " · v\(version)")
                        lock.lock()
                        if !found.contains(where: { $0.endpoint == endpoint }) {
                            found.append(DiscoveredEngine(endpoint: endpoint, label: label))
                        }
                        lock.unlock()
                    }
                }
            }
        }
        group.wait(timeout: .now() + 6)
    }

    /// GET /api/health：200 且 JSON 含 ok 字段才认定是灵犀引擎
    private func healthCheck(_ ip: String) -> String? {
        guard let url = URL(string: "http://\(ip):3456/api/health") else { return nil }
        var request = URLRequest(url: url)
        request.timeoutInterval = 1.5
        request.httpMethod = "GET"

        let semaphore = DispatchSemaphore(value: 0)
        var result: String? = nil

        URLSession.shared.dataTask(with: request) { data, response, _ in
            defer { semaphore.signal() }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  json["ok"] != nil else { return }
            result = json["version"] as? String ?? ""
        }.resume()

        _ = semaphore.wait(timeout: .now() + 2)
        return result
    }

    private func localIpv4s() -> [String] {
        var out = [String]()
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return out }
        defer { freeifaddrs(ifaddr) }

        var ptr = first
        while ptr.pointee.ifa_next != nil {
            defer { ptr = ptr.pointee.ifa_next }
            let flags = Int32(ptr.pointee.ifa_flags)
            if (flags & (IFF_UP | IFF_LOOPBACK)) != (IFF_UP) { continue }
            guard let addr = ptr.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) else { continue }
            var hostname = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            getnameinfo(addr, socklen_t(addr.pointee.sa_len), &hostname, socklen_t(hostname.count), nil, 0, NI_NUMERICHOST)
            let ip = String(cString: hostname)
            if !out.contains(ip) { out.append(ip) }
        }
        return out
    }

    private func dedupe(_ in: [DiscoveredEngine]) -> [DiscoveredEngine] {
        var seen = Set<String>()
        return `in`.filter { seen.insert($0.endpoint).inserted }
    }

    /// 扫描结果选择框：发现的引擎 + 我的云端 + 手动输入
    private func showDiscoveredDialog(_ engines: [DiscoveredEngine]) {
        var items = [String]()
        for e in engines { items.append("💻 \(e.label)\n\(e.endpoint)") }
        items.append(L10n.t("optionHub"))
        items.append(L10n.t("optionManual"))

        let title = engines.isEmpty ? L10n.t("noneFoundTitle") : L10n.t("foundTitle")
        let msg = engines.isEmpty ? L10n.t("noneFoundMsg") : L10n.t("foundMsg")

        let alert = UIAlertController(title: title, message: msg, preferredStyle: .alert)
        for (idx, item) in items.enumerated() {
            alert.addAction(UIAlertAction(title: item, style: .default) { [weak self] _ in
                if idx < engines.count {
                    self?.connectTo(engines[idx].endpoint)
                } else if idx == engines.count {
                    self?.promptMyCloud()
                } else {
                    self?.promptEndpoint()
                }
            })
        }
        alert.addAction(UIAlertAction(title: L10n.t("cancel"), style: .cancel))
        present(alert, animated: true)
    }

    private func connectTo(_ endpoint: String) {
        let before = EngineStore.endpoint
        EngineStore.endpoint = endpoint
        if endpoint != before { clearWebsiteData() }
        failed = false
        errorView.isHidden = true
        loadEngine()
    }

    // MARK: 布局

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let safe = view.safeAreaInsets
        let w = view.bounds.width
        let h = view.bounds.height

        topBar.frame = CGRect(x: 0, y: 0, width: w, height: safe.top + topH)

        let webTop = topBar.frame.maxY
        let webH = max(0, h - webTop - statusH)
        web.frame = CGRect(x: 0, y: webTop, width: w, height: webH)
        errorView.frame = web.frame
        progress.frame = CGRect(x: 0, y: webTop - 2, width: w, height: 2)
        statusBar.frame = CGRect(x: 0, y: h - statusH, width: w, height: statusH)
    }
}

// MARK: - WKNavigationDelegate

extension EngineViewController: WKNavigationDelegate {

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if !failed {
            errorView.isHidden = true
            statusBar.text = L10n.t("connected")
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showError(Self.describe(error))
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showError(Self.describe(error)
            + "\n\n" + L10n.t("hintSameNetwork")
            + "\n" + L10n.t("hintEngineRunning")
            + "\n" + L10n.t("hintChangeEndpoint"))
    }

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if EngineStore.shouldKeepInside(url) {
            decisionHandler(.allow)
            return
        }
        // 站内留 WebView；外链交给 Safari，避免卡在壳里出不去
        UIApplication.shared.open(url, options: [:]) { _ in decisionHandler(.cancel) }
    }

    /// 引擎活着但返回 4xx/5xx 时也要给提示，否则用户对着白屏发呆。
    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if let http = navigationResponse.response as? HTTPURLResponse,
           let url = navigationResponse.response.url,
           EngineStore.isSameEngine(url) {
            let code = http.statusCode
            if code == 404 {
                showError(L10n.t("noMobilePage") + "\n\n\(url.absoluteString)\n\n(HTTP 404)"
                    + "\n\n· 这台引擎可能不是灵犀引擎，或版本太老"
                    + "\n· 请到引擎根地址确认一下，再重试")
                decisionHandler(.cancel)
                return
            }
            if code >= 400 {
                showError(L10n.t("engineError") + "\n\n\(url.absoluteString)\n\n(HTTP \(code))"
                    + "\n\n· 引擎服务可能正在重启，稍后重试")
                decisionHandler(.cancel)
                return
            }
        }
        decisionHandler(.allow)
    }

    private static func describe(_ error: Error) -> String {
        let ns = error as NSError
        var head = L10n.t("cannotReach")
        var detail = ns.localizedDescription
        if ns.domain == NSURLErrorDomain {
            switch ns.code {
            case NSURLErrorTimedOut:
                head = L10n.t("timeout")
            case NSURLErrorCannotFindHost:
                head = L10n.t("hostNotFound")
            case NSURLErrorCannotConnectToHost:
                head = L10n.t("portClosed")
            case NSURLErrorNotConnectedToInternet:
                head = L10n.t("noInternet")
            case NSURLErrorSecureConnectionFailed:
                head = L10n.t("certProblem")
            case NSURLErrorAppTransportSecurityRequiresSecureConnection:
                head = L10n.t("atsBlocked")
                detail = "iOS 默认拦截 http。请用 https 访问这台引擎，或在 Info.plist 放开 ATS。"
            default:
                head = "连不上这台引擎"
            }
        }
        let url = EngineStore.appURL?.absoluteString ?? EngineStore.endpoint
        return "\(head)\n\n地址：\(url)\n\n\(detail)"
    }
}

// MARK: - WKUIDelegate（文件选择 / 新窗口）

extension EngineViewController: WKUIDelegate {

    /// 引擎里点附件上传：拉起系统文件选择器。
    /// 缺这个实现，WebView 会静默取消 —— 用户表现为「点了附件没反应」。
    func webView(_ webView: WKWebView,
                 runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        var types: [UTType] = [.data]
        if parameters.acceptsImages { types.append(.image) }
        if parameters.acceptsMedia {
            types.append(contentsOf: [.movie, .audio])
        }
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: true)
        picker.allowsMultipleSelection = parameters.allowsMultipleSelection
        picker.delegate = self
        picker.modalPresentationStyle = .formSheet

        if let prev = openPanelCompletion { prev(nil) }
        openPanelCompletion = completionHandler
        present(picker, animated: true)
    }

    /// 引擎里 window.open 弹新标签：站内留壳内，站外交给 Safari。
    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 forWindowFeatures windowFeatures: WKWindowFeatures) {
        guard let url = navigationAction.request.url else { return }
        if EngineStore.isSameEngine(url) {
            webView.load(URLRequest(url: url))
        } else {
            UIApplication.shared.open(url, options: [:])
        }
    }

    /// JS alert/confirm/prompt：壳内必须处理，否则网页弹窗全部卡死。
    func webView(_ webView: WKWebView,
                 runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
        present(a, animated: true)
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        present(a, animated: true)
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        let a = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        a.addTextField { $0.text = defaultText }
        a.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(nil) })
        a.addAction(UIAlertAction(title: "确定", style: .default) { _ in
            completionHandler(a.textFields?.first?.text)
        })
        present(a, animated: true)
    }
}

// MARK: - 文件选择结果回填

extension EngineViewController: UIDocumentPickerDelegate {

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        let completion = openPanelCompletion
        openPanelCompletion = nil
        completion?(urls)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        let completion = openPanelCompletion
        openPanelCompletion = nil
        completion?(nil)
    }
}