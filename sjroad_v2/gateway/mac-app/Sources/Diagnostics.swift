// AcciSense diagnostics: what the relay and the voice box do goes to Supabase (public.debug_events), so the team can
// see why a relay or a spoken call failed without the Mac in hand. Insert-only with the public key; only staff read
// it. Never sends passwords, access codes or the camera's address. Off with the "Send diagnostics" switch.

import CoreAudio
import Foundation

enum Diagnostics {
    private static let endpoint = URL(string: "https://ffaoqffqrydnyikjctph.supabase.co/rest/v1/debug_events")!
    private static let key = "sb_publishable_PKvqvrf8Flx1TC9HCbwU-A_ZZjv5-fW"   // public key: can only add rows here

    static var enabled: Bool { UserDefaults.standard.object(forKey: "diagnostics") as? Bool ?? true }

    /// "MacBookAir10,1 · macOS 15.1 · relay 1.0": the model, not the Mac's name (that is often a person's name).
    static let device: String = {
        var size = 0
        sysctlbyname("hw.model", nil, &size, nil, 0)
        var model = [CChar](repeating: 0, count: max(size, 1))
        sysctlbyname("hw.model", &model, &size, nil, 0)
        let v = ProcessInfo.processInfo.operatingSystemVersion
        let app = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?"
        return "\(String(cString: model)) · macOS \(v.majorVersion).\(v.minorVersion).\(v.patchVersion) · relay \(app)"
    }()

    /// Sends one event in the background; never throws.
    static func send(_ kind: String, _ detail: [String: Any] = [:]) {
        guard enabled else { return }
        let row: [String: Any] = ["source": "mac", "device": String(device.prefix(120)), "kind": String(kind.prefix(60)), "detail": detail]
        guard let body = try? JSONSerialization.data(withJSONObject: row) else { return }
        var request = URLRequest(url: endpoint, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue(key, forHTTPHeaderField: "apikey")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("return=minimal", forHTTPHeaderField: "Prefer")
        request.httpBody = body
        URLSession.shared.dataTask(with: request).resume()
    }

    /// send() plus where this Mac's sound goes right now (looked up off the main thread).
    static func sendWithAudio(_ kind: String, _ detail: [String: Any] = [:]) {
        guard enabled else { return }
        DispatchQueue.global(qos: .utility).async { send(kind, detail.merging(audioOutput()) { a, _ in a }) }
    }

    /// Where this Mac's sound goes: the default output device's name, the volume (0-100) and mute.
    static func audioOutput() -> [String: Any] {
        var out: [String: Any] = ["output_device": defaultOutputName() ?? "unknown"]
        if let volume = Self.osascript("output volume of (get volume settings)") { out["volume"] = volume }
        if let muted = Self.osascript("output muted of (get volume settings)") { out["muted"] = muted }
        return out
    }

    private static func defaultOutputName() -> String? {
        var device = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                                                 mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr else { return nil }
        var name: Unmanaged<CFString>?
        size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        address.mSelector = kAudioObjectPropertyName
        let status = withUnsafeMutablePointer(to: &name) { AudioObjectGetPropertyData(device, &address, 0, nil, &size, $0) }
        guard status == noErr, let name else { return nil }
        return name.takeRetainedValue() as String
    }

    private static func osascript(_ script: String) -> String? {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        p.arguments = ["-e", script]
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = Pipe()
        guard (try? p.run()) != nil else { return nil }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : text
    }
}
