// Voice box: spoken alerts for calls placed by the AcciSense Gateway Android app.
//
// Android lets no app send sound into a phone call, and phones filter out sound played next to their microphone. So an
// audio cable runs from this Mac's headphone jack into the phone's headset microphone (a TRRS headset splitter): to the
// phone it is a wired headset, and whatever this Mac says goes into the call. When the phone places an alert call it
// sends POST /speak {"text", "seconds"} with "Authorization: Bearer <access code>" to this Mac; the Mac reads the text
// aloud, again and again, until the call ends.

import AVFoundation
import Foundation
import Network
import SwiftUI

let voiceBoxPort: UInt16 = 8766

struct SpeakRequest: Equatable {
    let text: String
    let seconds: Int
}

/// True once the bytes hold the whole request: headers and Content-Length bytes of body.
func requestComplete(_ data: Data) -> Bool {
    guard let text = String(data: data, encoding: .utf8), let end = text.range(of: "\r\n\r\n") else { return false }
    let head = text[..<end.lowerBound].lowercased()
    let length = head.components(separatedBy: "\r\n").first { $0.hasPrefix("content-length:") }
        .flatMap { Int($0.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) } ?? 0
    return text[end.upperBound...].utf8.count >= length
}

/// Reads one HTTP request: GET anything = 200 (a check that the box is on); POST /speak with the right access code and a
/// JSON body with "text" = 200 + what to say; a wrong code = 401; anything else = 400 or 404. Pure: checked by --selftest.
func parseSpeakRequest(_ raw: String, token: String) -> (Int, SpeakRequest?) {
    guard let headEnd = raw.range(of: "\r\n\r\n") else { return (400, nil) }
    let lines = raw[..<headEnd.lowerBound].components(separatedBy: "\r\n")
    let parts = (lines.first ?? "").split(separator: " ")
    guard parts.count >= 2 else { return (400, nil) }
    if parts[0] == "GET" { return (200, nil) }
    guard parts[0] == "POST", parts[1] == "/speak" || parts[1] == "/stop" else { return (404, nil) }
    let auth = lines.dropFirst().first { $0.lowercased().hasPrefix("authorization:") }
        .map { String($0.dropFirst("authorization:".count)).trimmingCharacters(in: .whitespaces) } ?? ""
    guard !token.isEmpty, auth == "Bearer \(token)" else { return (401, nil) }
    if parts[1] == "/stop" { return (200, SpeakRequest(text: "", seconds: 0)) }   // the call ended: stop reading
    guard let data = String(raw[headEnd.upperBound...]).data(using: .utf8),
          let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let text = (json["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty
    else { return (400, nil) }
    let seconds = min(max((json["seconds"] as? Int) ?? 40, 5), 120)
    return (200, SpeakRequest(text: String(text.prefix(1000)), seconds: seconds))
}

/// A Tailscale address (100.64.0.0/10) as text.
func isTailscaleAddress(_ ip: String) -> Bool {
    let p = ip.split(separator: ".").compactMap { UInt32($0) }
    return p.count == 4 && isTailscaleIPv4(p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3])
}

/// This Mac's IPv4 addresses (Wi-Fi, Ethernet, Tailscale), for the phone app's "Voice box address".
func localIPv4() -> [String] {
    var out = Set<String>()
    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0, let first = list else { return [] }
    defer { freeifaddrs(list) }
    for item in sequence(first: first, next: { $0.pointee.ifa_next }) {
        let flags = Int32(item.pointee.ifa_flags)
        guard let addr = item.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET),
              flags & IFF_UP != 0, flags & IFF_LOOPBACK == 0 else { continue }
        var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        if getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
            out.insert(String(cString: host))
        }
    }
    return out.sorted()
}

func voiceBoxSelfTest() -> Int32 {
    var failed: Int32 = 0
    func check(_ ok: Bool, _ what: String) { if !ok { print("FAIL: voice box \(what)"); failed += 1 } }
    let body = "{\"text\":\"Crash at Rizal Ave\",\"seconds\":30}"
    let good = "POST /speak HTTP/1.1\r\nAuthorization: Bearer abc12345\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)"
    check(requestComplete(Data(good.utf8)), "complete request")
    check(!requestComplete(Data(good.dropLast(5).utf8)), "partial request")
    let parsed = parseSpeakRequest(good, token: "abc12345")
    check(parsed.0 == 200 && parsed.1 == SpeakRequest(text: "Crash at Rizal Ave", seconds: 30), "good request")
    check(parseSpeakRequest(good, token: "other").0 == 401, "wrong code")
    check(parseSpeakRequest("GET / HTTP/1.1\r\n\r\n", token: "abc12345").0 == 200, "status check")
    check(parseSpeakRequest("POST /speak HTTP/1.1\r\nAuthorization: Bearer abc12345\r\n\r\n{}", token: "abc12345").0 == 400, "empty text")
    let stop = parseSpeakRequest("POST /stop HTTP/1.1\r\nAuthorization: Bearer abc12345\r\nContent-Length: 0\r\n\r\n", token: "abc12345")
    check(stop.0 == 200 && stop.1 == SpeakRequest(text: "", seconds: 0), "stop request")
    check(parseSpeakRequest("POST /stop HTTP/1.1\r\nContent-Length: 0\r\n\r\n", token: "abc12345").0 == 401, "stop needs the code")
    return failed
}

final class VoiceBox: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
    @Published var enabled: Bool {
        didSet {
            UserDefaults.standard.set(enabled, forKey: "voiceBox")
            if enabled { start() } else { stop() }
        }
    }
    @Published var status = "Off"
    @Published var lastCall = ""
    let token: String

    private var listener: NWListener?
    private var synth = AVSpeechSynthesizer()
    private var text = ""
    private var until = Date.distantPast

    override init() {
        let file = supportDir.appendingPathComponent("voice-code.txt")
        let code: String
        if let saved = try? String(contentsOf: file, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines), saved.count >= 6 {
            code = saved
        } else {
            code = String((0..<8).map { _ in "abcdefghjkmnpqrstuvwxyz23456789".randomElement()! })   // kept between runs
            try? code.write(to: file, atomically: true, encoding: .utf8)
        }
        token = code
        _enabled = Published(initialValue: UserDefaults.standard.bool(forKey: "voiceBox"))
        super.init()
        synth.delegate = self
        if enabled { start() }
        NotificationCenter.default.addObserver(forName: .accisenseOutputChanged, object: nil, queue: .main) { [weak self] _ in self?.newSynth() }
    }

    /// The sound output moved (into a Bluetooth call or back): read on with a synthesizer that uses the new output.
    private func newSynth() {
        let reading = Date() < until && !text.isEmpty
        synth.delegate = nil
        synth.stopSpeaking(at: .immediate)
        synth = AVSpeechSynthesizer()
        synth.delegate = self
        if reading { sayOnce() }
    }

    func start() {
        guard listener == nil, let port = NWEndpoint.Port(rawValue: voiceBoxPort) else { return }
        do {
            let l = try NWListener(using: .tcp, on: port)
            l.newConnectionHandler = { [weak self] conn in self?.serve(conn) }
            l.stateUpdateHandler = { [weak self] state in
                DispatchQueue.main.async {
                    switch state {
                    case .ready:
                        self?.status = "Listening on port \(voiceBoxPort)"
                        Diagnostics.send("voicebox_listener", ["status": "listening", "port": Int(voiceBoxPort), "addresses": localIPv4()])
                    case .failed(let error):
                        self?.status = "Cannot listen on port \(voiceBoxPort): \(error.localizedDescription)"
                        Diagnostics.send("voicebox_listener", ["status": "failed", "error": error.localizedDescription])
                        self?.listener?.cancel()
                        self?.listener = nil
                    default: break
                    }
                }
            }
            l.start(queue: .global(qos: .userInitiated))
            listener = l
        } catch {
            status = "Cannot listen on port \(voiceBoxPort): \(error.localizedDescription)"
        }
    }

    func stop() {
        listener?.cancel()
        listener = nil
        synth.stopSpeaking(at: .immediate)
        status = "Off"
    }

    private func serve(_ conn: NWConnection) {
        conn.start(queue: .global(qos: .userInitiated))
        receive(conn, Data())
    }

    private func receive(_ conn: NWConnection, _ buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, error in
            guard let self else { conn.cancel(); return }
            var all = buffer
            if let data { all.append(data) }
            guard requestComplete(all) || done || error != nil || all.count > 65536 else {
                self.receive(conn, all)
                return
            }
            let (code, request) = parseSpeakRequest(String(decoding: all, as: UTF8.self), token: self.token)
            Diagnostics.send("voicebox_request", ["from": "\(conn.endpoint)", "code": code, "seconds": request?.seconds ?? 0,
                                                  "text_start": String((request?.text ?? "").prefix(80)), "bytes": all.count])
            let body = code == 200 ? "AcciSense voice box: ok" : code == 401 ? "wrong access code" : "bad request"
            let reply = "HTTP/1.1 \(code) \(code == 200 ? "OK" : "Error")\r\nContent-Type: text/plain\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
            conn.send(content: Data(reply.utf8), completion: .contentProcessed { _ in conn.cancel() })
            if let request {
                DispatchQueue.main.async {
                    if request.text.isEmpty { self.stopReading() } else { self.speak(request.text, seconds: request.seconds, from: "phone") }
                }
            }
        }
    }

    /// Reads [text] aloud now, then again 1.5 s after each reading until [seconds] have passed.
    func speak(_ text: String, seconds: Int, from: String = "test_button") {
        Diagnostics.sendWithAudio("voicebox_speak", ["from": from, "seconds": seconds, "chars": text.count])
        self.text = text
        until = Date().addingTimeInterval(TimeInterval(seconds))
        lastCall = "Last alert read at \(DateFormatter.localizedString(from: Date(), dateStyle: .none, timeStyle: .medium)), for \(seconds) s"
        synth.stopSpeaking(at: .immediate)
        sayOnce()
    }

    /// The call ended: stop now instead of reading on until the time the phone first asked for.
    func stopReading() {
        until = .distantPast
        synth.stopSpeaking(at: .immediate)
        lastCall += " (stopped when the call ended)"
        Diagnostics.send("voicebox_stop")
    }

    private func sayOnce() {
        let utterance = AVSpeechUtterance(string: text)
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 0.9
        synth.speak(utterance)
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self, Date() < self.until, !self.synth.isSpeaking else { return }
            self.sayOnce()
        }
    }
}

struct VoiceBoxCard: View {
    @EnvironmentObject var box: VoiceBox

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Toggle(isOn: $box.enabled) {
                Text("Voice box for spoken calls").font(.system(size: 14, weight: .semibold)).foregroundColor(.ink)
            }
            .toggleStyle(.switch)
            Text("For the AcciSense Gateway phone: an audio cable from this Mac's headphone jack into the phone's headset microphone (a TRRS headset splitter). When the phone calls a responder, this Mac reads the alert and the voice goes into the call.")
                .font(.system(size: 11)).foregroundColor(.muted).fixedSize(horizontal: false, vertical: true)
            if box.enabled {
                Text(box.status).font(.system(size: 12)).foregroundColor(.muted)
                Text("Voice box address: type the Wi-Fi one into the phone, exactly as shown").font(.system(size: 12)).foregroundColor(.muted)
                // verbatim: a number in a SwiftUI Text is otherwise shown with a thousands separator ("8,766")
                ForEach(localIPv4().sorted { (isTailscaleAddress($0) ? 1 : 0, $0) < (isTailscaleAddress($1) ? 1 : 0, $1) }, id: \.self) { ip in
                    HStack(spacing: 8) {
                        Text(verbatim: "http://\(ip):\(voiceBoxPort)").font(.system(size: 13, design: .monospaced)).textSelection(.enabled).foregroundColor(.ink)
                        Text(isTailscaleAddress(ip) ? "Tailscale (only if the phone has Tailscale)" : "Wi-Fi / local network").font(.system(size: 11)).foregroundColor(.muted)
                    }
                }
                HStack {
                    Text("Access code").font(.system(size: 12)).foregroundColor(.muted)
                    Text(box.token).font(.system(size: 13, design: .monospaced)).textSelection(.enabled).foregroundColor(.ink)
                    Spacer()
                    Button("Test voice") {
                        box.speak("This is an AcciSense test call. If you can hear this on the other phone, spoken alerts work.", seconds: 8)
                    }
                    .buttonStyle(LimeButton())
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 10).fill(Color.field))
                Text("On the phone: AcciSense Gateway › Settings › Texts and calls › Spoken calls: set \"How calls play the spoken alert\" to \"Audio cable from a computer\", enter the Wi-Fi address above and the access code, then tap \"Test voice box\". The phone and this Mac must be on the same Wi-Fi.")
                    .font(.system(size: 11)).foregroundColor(.muted).fixedSize(horizontal: false, vertical: true)
                Text("Volume: set this Mac's sound output to the headphone jack and start at 5-10%. If the phone changes its volume or opens Google Assistant, Gemini or Alexa when this Mac speaks, the signal is too strong: the phone takes it for headset button presses. Turn the Mac down, or put a line-to-microphone attenuator in the cable.")
                    .font(.system(size: 11)).foregroundColor(.warn).fixedSize(horizontal: false, vertical: true)
                if !box.lastCall.isEmpty {
                    Text(box.lastCall).font(.system(size: 11)).foregroundColor(.good)
                }
            }
        }
    }
}
