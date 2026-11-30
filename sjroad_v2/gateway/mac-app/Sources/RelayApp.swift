// AcciSense Camera Relay for macOS.
//
// For a camera that only this Mac can reach: the bundled MediaMTX pulls the camera's RTSP stream and offers it
// again on this Mac's Tailscale address only (not on the local network, not on the internet). The AcciSense
// laptop, in the same tailnet, pulls it from there for the dashboard and the accident scanner.
//
// The window walks through Tailscale (installed, signed in) and the camera's RTSP address, keeps the Mac awake
// while relaying, and shows the address to send with a Copy button. Settings live in
// ~/Library/Application Support/AcciSense Relay (the same files the older .command script used).
//
// `AcciSense Relay --selftest` checks the RTSP address handling and the bundled MediaMTX, then exits (used by CI).

import AppKit
import CoreLocation
import SwiftUI

/// Tailscale's command line tool: inside the app (App Store and standalone versions), or installed on its own.
let tailscaleCLIs = ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"]

/// Tailscale gives every device an address in 100.64.0.0/10 (carrier-grade NAT range, not used by home networks).
func isTailscaleIPv4(_ hostOrder: UInt32) -> Bool { hostOrder & 0xFFC0_0000 == 0x6440_0000 }

/// This Mac's Tailscale address, read from its network interfaces (a "utun" tunnel), or nil when not connected.
func tailscaleInterfaceIP() -> String? {
    var head: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&head) == 0, let first = head else { return nil }
    defer { freeifaddrs(head) }
    for entry in sequence(first: first, next: { $0.pointee.ifa_next }) {
        guard let sa = entry.pointee.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET),
              String(cString: entry.pointee.ifa_name).hasPrefix("utun") else { continue }
        let raw = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr.s_addr }
        let ip = UInt32(bigEndian: raw)
        if isTailscaleIPv4(ip) { return "\(ip >> 24).\(ip >> 16 & 255).\(ip >> 8 & 255).\(ip & 255)" }
    }
    return nil
}
let relayPort = 8554
let supportDir: URL = {
    let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("AcciSense Relay")
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
}()

// MARK: - pure helpers (checked by --selftest)

/// Percent-encodes the user name and password, so a password typed as-is ("p@ss#1") still works. Already-encoded
/// credentials stay as they are. The host is whatever follows the last "@". Same rule as the Windows gateway.
func normalizeRTSP(_ raw: String) -> String {
    let url = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = url.lowercased()
    guard let scheme = ["rtsp://", "rtsps://"].first(where: { lower.hasPrefix($0) }) else { return url }
    let rest = String(url.dropFirst(scheme.count))
    guard let at = rest.lastIndex(of: "@") else { return url }
    let userinfo = String(rest[..<at])
    let hostPath = String(rest[rest.index(after: at)...])
    if hostPath.split(separator: "/", omittingEmptySubsequences: false).first?.isEmpty ?? true { return url }
    let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
    func encode(_ s: String) -> String { (s.removingPercentEncoding ?? s).addingPercentEncoding(withAllowedCharacters: unreserved) ?? s }
    let credentials: String
    if let colon = userinfo.firstIndex(of: ":") {
        credentials = encode(String(userinfo[..<colon])) + ":" + encode(String(userinfo[userinfo.index(after: colon)...]))
    } else {
        credentials = encode(userinfo)
    }
    return String(url.prefix(scheme.count)) + credentials + "@" + hostPath
}

/// "rtsp://admin:secret@cam" -> "rtsp://***@cam": never show the camera password in the log.
func hidePassword(_ text: String) -> String {
    text.replacingOccurrences(of: #"(rtsps?://)[^@/ ]*@"#, with: "$1***@", options: .regularExpression)
}

func yamlQuoted(_ s: String) -> String {
    "\"" + s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
}

func mediamtxConfig(listen: String, stream: String, source: String) -> String {
    """
    # written by AcciSense Relay on every start
    logLevel: info
    api: false
    metrics: false
    pprof: false
    playback: false
    hls: false
    webrtc: false
    rtmp: false
    srt: false
    moq: false
    rtsp: true
    rtspAddress: \(listen):\(relayPort)
    rtspTransports: [tcp]
    authMethod: internal
    authInternalUsers:
      - user: any
        pass:
        ips: []
        permissions:
          - action: read
    paths:
      \(stream):
        source: \(yamlQuoted(source))
        sourceOnDemand: false
        rtspTransport: tcp

    """
}

/// "13.7565, 121.0583" -> (13.7565, 121.0583): the camera's location as typed or found.
func parseLoc(_ text: String) -> (Double, Double)? {
    let parts = text.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
    guard parts.count == 2, let lat = Double(parts[0]), let lng = Double(parts[1]),
          (-90...90).contains(lat), (-180...180).contains(lng) else { return nil }
    return (lat, lng)
}

/// The address to send: the relay's RTSP address, plus where the camera is (the dashboard places the camera there).
/// Same format as the Windows relay; the gateway drops "?loc=" before pulling the stream.
func shareAddress(ip: String, stream: String, loc: String) -> String {
    let base = "rtsp://\(ip):\(relayPort)/\(stream)"
    guard let place = parseLoc(loc) else { return base }
    return base + String(format: "?loc=%.5f,%.5f", locale: Locale(identifier: "en_US_POSIX"), place.0, place.1)
}

func selfTest() -> Int32 {
    var failed = 0
    func expect(_ got: String, _ want: String) {
        if got != want { print("FAIL: got \(got), want \(want)"); failed += 1 }
    }
    expect(normalizeRTSP("rtsp://admin:p@ss#1@192.168.1.64:554/Streaming/101"), "rtsp://admin:p%40ss%231@192.168.1.64:554/Streaming/101")
    expect(normalizeRTSP("rtsp://admin:p%40ss@cam/x"), "rtsp://admin:p%40ss@cam/x")
    expect(normalizeRTSP(" rtsp://cam/stream "), "rtsp://cam/stream")
    expect(normalizeRTSP("rtsp://u:a!b@cam"), "rtsp://u:a%21b@cam")
    expect(hidePassword("dial rtsp://admin:secret@10.0.0.2:554/x failed"), "dial rtsp://***@10.0.0.2:554/x failed")
    expect(yamlQuoted("a\"b\\c"), "\"a\\\"b\\\\c\"")
    expect(shareAddress(ip: "100.1.2.3", stream: "camera-ab", loc: "13.756512, 121.0583"), "rtsp://100.1.2.3:8554/camera-ab?loc=13.75651,121.05830")
    expect(shareAddress(ip: "100.1.2.3", stream: "camera-ab", loc: "95, 121"), "rtsp://100.1.2.3:8554/camera-ab")
    expect(String(isTailscaleIPv4(0x6440_0001)), "true")    // 100.64.0.1
    expect(String(isTailscaleIPv4(0x647F_FFFE)), "true")    // 100.127.255.254
    expect(String(isTailscaleIPv4(0x6480_0001)), "false")   // 100.128.0.1
    expect(String(isTailscaleIPv4(0xC0A8_0101)), "false")   // 192.168.1.1
    print("Tailscale address on this machine: \(tailscaleInterfaceIP() ?? "none")")
    guard let mtx = Bundle.main.url(forAuxiliaryExecutable: "mediamtx") else { print("FAIL: mediamtx not bundled"); return 1 }
    let p = Process()
    p.executableURL = mtx
    p.arguments = ["--version"]
    let pipe = Pipe()
    p.standardOutput = pipe
    p.standardError = pipe
    do { try p.run() } catch { print("FAIL: cannot run mediamtx: \(error)"); return 1 }
    p.waitUntilExit()
    let out = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    print("mediamtx --version: \(out) (exit \(p.terminationStatus))")
    if p.terminationStatus != 0 { failed += 1 }
    failed += Int(voiceBoxSelfTest())
    print(failed == 0 ? "selftest OK" : "selftest: \(failed) failed")
    return failed == 0 ? 0 : 1
}

// MARK: - where the camera is

/// One position from macOS Location Services (Wi-Fi based on most Macs: about 20-100 m). macOS asks the person once.
final class Locator: NSObject, CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    private var done: ((Result<CLLocation, Error>) -> Void)?

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
    }

    func find(_ completion: @escaping (Result<CLLocation, Error>) -> Void) {
        done = completion
        if manager.authorizationStatus == .notDetermined { manager.requestWhenInUseAuthorization() }  // the answer comes to the delegate
        else { manager.requestLocation() }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard done != nil, manager.authorizationStatus != .notDetermined else { return }
        manager.requestLocation()
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let last = locations.last else { return }
        done?(.success(last)); done = nil
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        done?(.failure(error)); done = nil
    }
}

// MARK: - the relay

enum RelayState: Equatable {
    case idle, starting, connected, waiting(String), stopped(String)
}

final class Relay: ObservableObject {
    @Published var tailscaleInstalled = false
    @Published var tailscaleState = "checking"
    @Published var tailscaleName = ""
    @Published var tailscaleIP = ""
    @Published var camera: String
    @Published var state: RelayState = .idle
    @Published var log: [String] = []
    @Published var copied = false
    @Published var loc: String { didSet { try? loc.trimmingCharacters(in: .whitespaces).write(to: supportDir.appendingPathComponent("location.txt"), atomically: true, encoding: .utf8) } }
    @Published var locNote = ""
    @Published var locating = false
    private let locator = Locator()

    let stream: String
    private var process: Process?
    private var pending = ""
    private var awake: NSObjectProtocol?
    private var timer: Timer?

    var address: String { shareAddress(ip: tailscaleIP, stream: stream, loc: loc) }
    var signedIn: Bool { tailscaleState == "Running" && !tailscaleIP.isEmpty }
    var running: Bool { process?.isRunning ?? false }

    init() {
        camera = (try? String(contentsOf: supportDir.appendingPathComponent("camera.txt"), encoding: .utf8)) ?? ""
        loc = ((try? String(contentsOf: supportDir.appendingPathComponent("location.txt"), encoding: .utf8)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let streamFile = supportDir.appendingPathComponent("stream.txt")
        if let saved = try? String(contentsOf: streamFile, encoding: .utf8), !saved.isEmpty {
            stream = saved.trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            stream = "camera-" + String(format: "%08x", UInt32.random(in: 0...UInt32.max)) // random part, kept between runs
            try? stream.write(to: streamFile, atomically: true, encoding: .utf8)
        }
        refreshTailscale()
        if loc.isEmpty { findLocation() }   // first run: the relay usually sits next to the camera
        timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in self?.refreshTailscale() }
    }

    func findLocation() {
        locating = true
        locator.find { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                self.locating = false
                switch result {
                case .success(let place):
                    self.loc = String(format: "%.5f, %.5f", locale: Locale(identifier: "en_US_POSIX"), place.coordinate.latitude, place.coordinate.longitude)
                    self.locNote = "Found from this Mac's location, within about \(Int(place.horizontalAccuracy.rounded())) m. Change it if the camera is elsewhere."
                case .failure:
                    self.locNote = "macOS could not tell this Mac's location. Allow it in System Settings > Privacy & Security > Location Services, or type it (in Google Maps, right-click the spot and click the numbers to copy them)."
                }
            }
        }
    }

    func say(_ text: String) {
        let stamp = DateFormatter.localizedString(from: Date(), dateStyle: .none, timeStyle: .medium)
        log.append("\(stamp)  \(hidePassword(text))")
        if log.count > 300 { log.removeFirst(log.count - 300) }
    }

    @Published var checking = false
    private var lastTailscaleNote = ""

    /// Tailscale's state. Asks its command line tool first; when that gives no answer (the Mac App Store version run
    /// from an app instead of Terminal can refuse or hang), the Tailscale address on this Mac's own network interface
    /// is enough: connected means it has a 100.64.0.0/10 address. Runs off the main thread, one check at a time.
    func refreshTailscale() {
        guard !checking else { return }
        checking = true
        DispatchQueue.global(qos: .utility).async {
            let appThere = FileManager.default.fileExists(atPath: "/Applications/Tailscale.app")
            let cli = tailscaleCLIs.first { FileManager.default.isExecutableFile(atPath: $0) }
            var state = "not running", name = "", ip = "", note = ""
            if let cli {
                let (data, err) = Self.run(cli, ["status", "--json"])
                if let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    state = json["BackendState"] as? String ?? "unknown"
                    name = ((json["Self"] as? [String: Any])?["DNSName"] as? String ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "."))
                    ip = ((json["Self"] as? [String: Any])?["TailscaleIPs"] as? [String])?.first { $0.contains(".") } ?? ""
                } else {
                    note = "Tailscale's command line tool gave no answer (\(err)); checking this Mac's network instead"
                }
            }
            if ip.isEmpty || state != "Running", let found = tailscaleInterfaceIP() {
                ip = found; state = "Running"   // the tunnel is up: that is all the relay needs
                if name.isEmpty { name = Host.current().localizedName ?? "this Mac" }
            } else if state != "Running" {
                ip = ""
            }
            let installed = appThere || cli != nil || !ip.isEmpty
            if !installed { state = "not installed" }
            let summary = state == "Running" ? "Tailscale connected: \(name) (\(ip))" : "Tailscale: \(state)" + (note.isEmpty ? "" : " · \(note)")
            DispatchQueue.main.async {
                self.tailscaleInstalled = installed
                self.tailscaleState = state
                self.tailscaleName = name
                self.tailscaleIP = ip
                self.checking = false
                if summary != self.lastTailscaleNote {
                    self.say(summary)
                    self.lastTailscaleNote = summary
                    Diagnostics.send("tailscale", ["summary": summary, "state": state, "cli": cli ?? "none", "installed": installed])
                }
            }
        }
    }

    /// Runs a command line tool and returns its output, or nil and why. Gives up after `timeout` seconds.
    static func run(_ path: String, _ args: [String], timeout: TimeInterval = 5) -> (Data?, String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: path)
        p.arguments = args
        let out = Pipe(), err = Pipe()
        p.standardOutput = out
        p.standardError = err
        p.standardInput = FileHandle.nullDevice
        do { try p.run() } catch { return (nil, error.localizedDescription) }
        var data = Data()
        let reading = DispatchGroup()
        reading.enter()
        DispatchQueue.global(qos: .utility).async { data = out.fileHandleForReading.readDataToEndOfFile(); reading.leave() }
        if reading.wait(timeout: .now() + timeout) == .timedOut {
            p.terminate()
            return (nil, "no answer in \(Int(timeout)) s")
        }
        p.waitUntilExit()
        if p.terminationStatus != 0 {
            let why = String(decoding: err.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            return (nil, why.isEmpty ? "exit \(p.terminationStatus)" : String(why.prefix(160)))
        }
        return (data, "")
    }

    var cameraProblem: String? {
        let c = camera.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if c.isEmpty || c == "rtsp://" { return "Enter the camera's RTSP address." }
        if !(c.hasPrefix("rtsp://") || c.hasPrefix("rtsps://")) || c.count < 9 { return "It must start with rtsp://" }
        return nil
    }

    func start() {
        guard signedIn, cameraProblem == nil, !running else { return }
        guard let mtx = Bundle.main.url(forAuxiliaryExecutable: "mediamtx") else { state = .stopped("MediaMTX is missing from the app. Download it again."); return }
        let cameraFile = supportDir.appendingPathComponent("camera.txt")
        try? camera.trimmingCharacters(in: .whitespacesAndNewlines).write(to: cameraFile, atomically: true, encoding: .utf8)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: cameraFile.path)
        let config = supportDir.appendingPathComponent("mediamtx.yml")
        do {
            try mediamtxConfig(listen: tailscaleIP, stream: stream, source: normalizeRTSP(camera)).write(to: config, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: config.path)
        } catch {
            state = .stopped("Cannot write the settings: \(error.localizedDescription)")
            return
        }
        let p = Process()
        p.executableURL = mtx
        p.arguments = [config.path]
        p.currentDirectoryURL = supportDir
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { handle.readabilityHandler = nil; return }   // MediaMTX ended: stop reading
            let text = String(decoding: data, as: UTF8.self)
            DispatchQueue.main.async { self?.received(text) }
        }
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async { self?.ended(proc.terminationStatus) }
        }
        do { try p.run() } catch {
            state = .stopped("Cannot start MediaMTX: \(error.localizedDescription)")
            return
        }
        process = p
        state = .starting
        say("relay started: \(address)")
        Diagnostics.send("relay_start", ["listen": tailscaleIP, "stream": stream, "port": relayPort])
        // keep the Mac awake (not the display) while relaying
        awake = ProcessInfo.processInfo.beginActivity(options: [.idleSystemSleepDisabled, .userInitiated], reason: "Relaying a camera to AcciSense")
    }

    func stop() {
        process?.terminate()
    }

    private func ended(_ status: Int32) {
        process = nil
        if let awake { ProcessInfo.processInfo.endActivity(awake) }
        awake = nil
        if case .stopped = state { } else { state = .idle }
        say("relay stopped (exit \(status))")
        Diagnostics.send("relay_stopped", ["exit": Int(status)])
    }

    private func received(_ text: String) {
        pending += text
        while let newline = pending.firstIndex(of: "\n") {
            let line = String(pending[..<newline])
            pending = String(pending[pending.index(after: newline)...])
            handle(line)
        }
    }

    private func handle(_ line: String) {
        say(line)
        if line.contains("[path \(stream)]") && line.contains("available and online") {
            if state != .connected {
                state = .connected
                Diagnostics.send("relay_connected", ["stream": stream])
                copyAddress()
            }
        } else if line.contains("[path \(stream)]") && line.contains("ERR") {
            let reason = line.components(separatedBy: "[RTSP source] ").last ?? line
            // macOS 15+: an app needs Local Network permission to reach a camera on the LAN (Terminal has its own,
            // which is why the old .command script worked); without it connections fail with "no route to host"
            let blocked = reason.lowercased().contains("no route to host") || reason.lowercased().contains("operation not permitted")
            if case .waiting = state { } else { Diagnostics.send("relay_waiting", ["reason": hidePassword(reason), "local_network_blocked": blocked]) }
            state = .waiting(blocked
                ? "macOS is blocking this app from the local network. Open System Settings > Privacy & Security > Local Network, turn on AcciSense Relay, then click Stop and Start relay again. (\(hidePassword(reason)))"
                : hidePassword(reason))
        } else if line.contains("address already in use") {
            state = .stopped("Port \(relayPort) is already used on this Mac. Is the relay open twice, or the old relay script still running?")
        }
    }

    func copyAddress() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(address, forType: .string)
        copied = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.copied = false }
    }
}

// MARK: - look (matches the AcciSense dashboard)

extension NSColor {
    convenience init(hex: UInt32) { self.init(srgbRed: CGFloat(hex >> 16 & 0xff) / 255, green: CGFloat(hex >> 8 & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1) }
}

extension Color {
    /// The dashboard's light colour, or its dark one when the window is dark (follows the theme switch / macOS).
    static func themed(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor(hex: dark) : NSColor(hex: light)
        })
    }
    static let page = themed(0xEDF2EF, 0x0C171B)
    static let card = themed(0xFFFFFF, 0x132328)
    static let field = themed(0xF4F8F6, 0x172A30)
    static let line = themed(0xE2EAE6, 0x293B40)
    static let ink = themed(0x10201A, 0xE8F1EF)
    static let muted = themed(0x4F635C, 0xA1B1AF)
    static let lime = themed(0xD9FA57, 0xD9FA57)
    static let limeInk = themed(0x1D2606, 0x1A2B27)
    static let good = themed(0x15965F, 0x3DDC84)
    static let warn = themed(0xC98A2F, 0xF0B54A)
    static let bad = themed(0xD9534F, 0xF06B63)
    static let tile = themed(0x1F2421, 0x1F2421)
}

/// "system", "light" or "dark": the whole app's appearance (nil = follow macOS).
func applyTheme(_ theme: String) {
    NSApp.appearance = theme == "light" ? NSAppearance(named: .aqua) : theme == "dark" ? NSAppearance(named: .darkAqua) : nil
}

struct Card<Content: View>: View {
    let content: Content
    init(@ViewBuilder _ content: () -> Content) { self.content = content() }
    var body: some View {
        VStack(alignment: .leading, spacing: 10) { content }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 16).fill(Color.card))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color.line))
    }
}

struct LimeButton: ButtonStyle {
    var secondary = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .semibold))
            .padding(.horizontal, 14).padding(.vertical, 8)
            .foregroundColor(secondary ? .ink : .limeInk)
            .background(Capsule().fill(secondary ? Color.field : Color.lime))
            .overlay(Capsule().stroke(secondary ? Color.line : Color.clear))
            .opacity(configuration.isPressed ? 0.75 : 1)
    }
}

struct StepRow<Extra: View>: View {
    let number: Int
    let title: String
    let done: Bool
    let detail: String
    let extra: Extra
    init(_ number: Int, _ title: String, done: Bool, detail: String, @ViewBuilder extra: () -> Extra) {
        self.number = number; self.title = title; self.done = done; self.detail = detail; self.extra = extra()
    }
    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            ZStack {
                Circle().fill(done ? Color.good : Color.field).frame(width: 28, height: 28)
                if done { Image(systemName: "checkmark").font(.system(size: 12, weight: .bold)).foregroundColor(.white) }
                else { Text("\(number)").font(.system(size: 13, weight: .bold)).foregroundColor(.muted) }
            }
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(.system(size: 14, weight: .semibold)).foregroundColor(.ink)
                Text(detail).font(.system(size: 12)).foregroundColor(.muted).fixedSize(horizontal: false, vertical: true)
                extra
            }
            Spacer(minLength: 0)
        }
    }
}

struct ContentView: View {
    @EnvironmentObject var relay: Relay
    @EnvironmentObject var voiceBox: VoiceBox
    @State private var showLog = false
    @State private var reportSent = false
    @AppStorage("diagnostics") private var diagnostics = true
    @AppStorage("theme") private var theme = "system"

    var banner: (String, String, Color) {
        switch relay.state {
        case .connected: return ("Relaying the camera", "Keep this app open and the Mac on.", .good)
        case .starting: return ("Connecting to the camera…", "This takes a few seconds.", .warn)
        case .waiting(let why): return ("Cannot reach the camera yet", why, .bad)
        case .stopped(let why): return ("Stopped", why, .bad)
        case .idle:
            if !relay.tailscaleInstalled { return ("Set up in 3 steps", "Start with Tailscale below.", .muted) }
            if !relay.signedIn { return ("Sign in to Tailscale", "Step 2 below.", .warn) }
            return ("Ready", "Enter the camera's address and press Start.", .muted)
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                header
                statusBanner
                Card { steps }
                if relay.state == .connected || relay.running { Card { addressCard } }
                Card { VoiceBoxCard() }
                Card { HandsFreeCard() }
                Card { logCard }
            }
            .padding(20)
        }
        .background(Color.page)
        .frame(minWidth: 520, minHeight: 600)
    }

    var header: some View {
        HStack(spacing: 12) {
            if let logo = Bundle.main.url(forResource: "logo", withExtension: "png").flatMap(NSImage.init(contentsOf:)) {
                Image(nsImage: logo).resizable().scaledToFit().padding(6).frame(width: 46, height: 46)
                    .background(RoundedRectangle(cornerRadius: 12).fill(Color.tile))
            }
            VStack(alignment: .leading, spacing: 2) {
                Text("AcciSense Camera Relay").font(.system(size: 20, weight: .bold)).foregroundColor(.ink)
                Text("Every second seen, every life matters.").font(.system(size: 12)).foregroundColor(.muted)
            }
            Spacer()
            Picker("Theme", selection: $theme) {
                Text("System").tag("system")
                Text("Light").tag("light")
                Text("Dark").tag("dark")
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 210)
            .onChange(of: theme) { applyTheme($0) }
        }
    }

    var statusBanner: some View {
        let (title, detail, color) = banner
        return HStack(spacing: 12) {
            Circle().fill(color).frame(width: 12, height: 12)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.system(size: 15, weight: .bold)).foregroundColor(.ink)
                Text(detail).font(.system(size: 12)).foregroundColor(.muted).lineLimit(3)
            }
            Spacer()
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: 16).fill(color.opacity(0.14)))
    }

    @ViewBuilder var steps: some View {
        StepRow(1, "Install Tailscale", done: relay.tailscaleInstalled,
                detail: relay.tailscaleInstalled ? "Installed." : "Tailscale connects this Mac to the AcciSense laptop privately. Install it, open it and allow the VPN configuration.") {
            if !relay.tailscaleInstalled {
                HStack {
                    Button("Download Tailscale") { NSWorkspace.shared.open(URL(string: "https://tailscale.com/download/mac")!) }.buttonStyle(LimeButton())
                    Button(relay.checking ? "Checking…" : "Refresh") { relay.refreshTailscale() }
                        .buttonStyle(LimeButton(secondary: true))
                        .disabled(relay.checking)
                }
            }
        }
        Divider()
        StepRow(2, "Sign in to Tailscale", done: relay.signedIn,
                detail: relay.signedIn ? "Signed in as \(relay.tailscaleName) (\(relay.tailscaleIP))."
                    : "Accept the Tailscale invite email from the AcciSense team, then click the Tailscale icon in the menu bar and choose Log in. Tailscale now says: \(relay.tailscaleState).") {
            HStack {
                if relay.tailscaleInstalled && !relay.signedIn {
                    Button("Open Tailscale") { NSWorkspace.shared.open(URL(fileURLWithPath: "/Applications/Tailscale.app")) }.buttonStyle(LimeButton())
                }
                // checks again now (it also checks by itself every 3 seconds)
                Button(relay.checking ? "Checking…" : "Refresh") { relay.refreshTailscale() }
                    .buttonStyle(LimeButton(secondary: true))
                    .disabled(relay.checking)
            }
        }
        Divider()
        StepRow(3, "Camera's RTSP address", done: relay.state == .connected,
                detail: "From the camera's app or manual, for example rtsp://admin:password@192.168.1.64:554/Streaming/Channels/101. The password may be typed as it is; it stays on this Mac.") {
            TextField("rtsp://user:password@192.168.1.64:554/stream", text: $relay.camera)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 12, design: .monospaced))
                .disabled(relay.running)
            if let problem = relay.cameraProblem, !relay.camera.isEmpty, relay.camera != "rtsp://" {
                Text(problem).font(.system(size: 11)).foregroundColor(.bad)
            }
            HStack {
                if relay.running {
                    Button("Stop relay") { relay.stop() }.buttonStyle(LimeButton(secondary: true))
                } else {
                    Button("Start relay") { relay.start() }.buttonStyle(LimeButton())
                        .disabled(!relay.signedIn || relay.cameraProblem != nil)
                }
                if !relay.signedIn { Text("Finish step 2 first.").font(.system(size: 11)).foregroundColor(.muted) }
            }
        }
    }

    /// The log: newest line kept in view, errors in red and warnings in amber, Copy and Clear.
    var logCard: some View {
        DisclosureGroup(isExpanded: $showLog) {
            VStack(alignment: .leading, spacing: 8) {
                ScrollViewReader { reader in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 2) {
                            if relay.log.isEmpty {
                                Text("Nothing yet. Tailscale checks and the relay's messages appear here.").foregroundColor(.muted)
                            }
                            ForEach(Array(relay.log.enumerated()), id: \.offset) { i, line in
                                Text(line)
                                    .foregroundColor(line.contains(" ERR ") || line.contains("cannot") ? .bad : line.contains(" WAR ") ? .warn : .ink)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .id(i)
                            }
                        }
                        .font(.system(size: 11, design: .monospaced))
                        .textSelection(.enabled)
                        .padding(8)
                    }
                    .frame(height: 200)
                    .background(RoundedRectangle(cornerRadius: 10).fill(Color.field))
                    .onChange(of: relay.log.count) { count in
                        if count > 0 { withAnimation(.easeOut(duration: 0.15)) { reader.scrollTo(count - 1, anchor: .bottom) } }
                    }
                    .onAppear { if !relay.log.isEmpty { reader.scrollTo(relay.log.count - 1, anchor: .bottom) } }
                }
                HStack {
                    Button("Copy log") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(relay.log.joined(separator: "\n"), forType: .string)
                    }.buttonStyle(LimeButton(secondary: true)).disabled(relay.log.isEmpty)
                    Button("Clear") { relay.log.removeAll() }.buttonStyle(LimeButton(secondary: true)).disabled(relay.log.isEmpty)
                    Spacer()
                    Text("\(relay.log.count) lines · passwords hidden").font(.system(size: 11)).foregroundColor(.muted)
                }
                Divider()
                HStack {
                    Toggle("Send diagnostics to the AcciSense team", isOn: $diagnostics).toggleStyle(.switch).font(.system(size: 12))
                    Spacer()
                    Button(reportSent ? "Report sent" : "Send report") { sendReport() }
                        .buttonStyle(LimeButton(secondary: true))
                        .disabled(!diagnostics || reportSent)
                }
                Text("Relay and voice box events (no passwords, access codes or camera address) go to the team's diagnostics log, so problems can be checked remotely.")
                    .font(.system(size: 11)).foregroundColor(.muted).fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, 6)
        } label: {
            HStack {
                Text("Log").font(.system(size: 13, weight: .semibold)).foregroundColor(.ink)
                if let last = relay.log.last, !showLog {
                    Text(last).font(.system(size: 11, design: .monospaced)).foregroundColor(.muted).lineLimit(1).truncationMode(.middle)
                }
            }
        }
    }

    /// One snapshot for the team: Tailscale, relay, voice box and sound output, plus the last log lines.
    func sendReport() {
        let stateText: String
        switch relay.state {
        case .idle: stateText = "idle"
        case .starting: stateText = "starting"
        case .connected: stateText = "connected"
        case .waiting(let why): stateText = "waiting: " + why
        case .stopped(let why): stateText = "stopped: " + why
        }
        Diagnostics.sendWithAudio("report", [
            "tailscale": relay.tailscaleState, "tailscale_ip": relay.tailscaleIP, "relay": stateText, "relay_running": relay.running,
            "voice_box_on": voiceBox.enabled, "voice_box_status": voiceBox.status, "voice_box_last": voiceBox.lastCall,
            "addresses": localIPv4(), "log": Array(relay.log.suffix(80)),
        ])
        reportSent = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { reportSent = false }
    }

    var addressCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Send this address to the AcciSense team").font(.system(size: 14, weight: .semibold)).foregroundColor(.ink)
            HStack {
                Text(relay.address).font(.system(size: 13, design: .monospaced)).textSelection(.enabled).foregroundColor(.ink)
                Spacer()
                Button(relay.copied ? "Copied" : "Copy") { relay.copyAddress() }.buttonStyle(LimeButton())
            }
            .padding(10)
            .background(RoundedRectangle(cornerRadius: 10).fill(Color.field))
            Text("It works only inside the AcciSense tailnet. If macOS asks whether \"mediamtx\" may accept incoming connections, click Allow.")
                .font(.system(size: 11)).foregroundColor(.muted).fixedSize(horizontal: false, vertical: true)
            Divider()
            Text("Camera location").font(.system(size: 13, weight: .semibold)).foregroundColor(.ink)
            Text("Sent inside the address, so the dashboard puts the camera on the map. Latitude, longitude.")
                .font(.system(size: 11)).foregroundColor(.muted)
            HStack {
                TextField("13.75650, 121.05830", text: $relay.loc)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12, design: .monospaced))
                    .frame(width: 220)
                Button(relay.locating ? "Finding…" : "Find my location") { relay.findLocation() }
                    .buttonStyle(LimeButton())
                    .disabled(relay.locating)
            }
            if !relay.loc.isEmpty && parseLoc(relay.loc) == nil {
                Text("Type it as latitude, longitude, for example 13.75650, 121.05830").font(.system(size: 11)).foregroundColor(.bad)
            } else if !relay.locNote.isEmpty {
                Text(relay.locNote).font(.system(size: 11)).foregroundColor(.muted).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

// MARK: - app

final class AppDelegate: NSObject, NSApplicationDelegate {
    var relay: Relay?
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) { relay?.stop() } // MediaMTX stops with the app
}

@main
struct RelayApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var delegate
    @StateObject private var relay = Relay()
    @StateObject private var voiceBox = VoiceBox()
    @StateObject private var handsFree = HandsFree()

    init() {
        if CommandLine.arguments.contains("--selftest") { exit(selfTest()) }
    }

    var body: some Scene {
        WindowGroup("AcciSense Camera Relay") {
            ContentView()
                .environmentObject(relay)
                .environmentObject(voiceBox)
                .environmentObject(handsFree)
                .onAppear {
                    delegate.relay = relay
                    applyTheme(UserDefaults.standard.string(forKey: "theme") ?? "system")
                }
        }
        .windowResizability(.contentMinSize)
    }
}
