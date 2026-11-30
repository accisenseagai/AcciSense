// AcciSense voice box over Bluetooth (experimental): this Mac acts as a Bluetooth hands-free headset for the gateway
// phone, with Apple's public IOBluetoothHandsFreeDevice. During a call the phone sends the call's audio over the
// Bluetooth voice link (SCO); macOS shows it as a Bluetooth audio device, and while it is open this Mac's sound output
// is switched to it, so the voice box's reading goes into the call instead of out of the speakers. The output goes
// back when the call ends. Every step is sent to diagnostics, because whether macOS opens the audio link depends on
// the Mac, the macOS version and the phone.

import CoreAudio
import Foundation
import IOBluetooth

extension Notification.Name {
    static let accisenseOutputChanged = Notification.Name("accisenseOutputChanged")
}

struct PairedPhone: Identifiable, Hashable {
    let id: String     // Bluetooth address
    let name: String
}

final class HandsFree: NSObject, ObservableObject, IOBluetoothHandsFreeDeviceDelegate {
    @Published var phones: [PairedPhone] = []
    @Published var status = "Off"
    @Published var connected = false
    @Published var audioLinked = false
    @Published var selected: String { didSet { UserDefaults.standard.set(selected, forKey: "handsFreePhone") } }
    @Published var enabled: Bool {
        didSet {
            UserDefaults.standard.set(enabled, forKey: "handsFree")
            if enabled { attempts = 0; connect() } else { disconnect() }
        }
    }

    private var device: IOBluetoothHandsFreeDevice?
    private var previousOutput: AudioDeviceID?
    private var retry: Timer?
    private var watchdog: Timer?
    private var poller: Timer?
    private var attempts = 0
    private static let maxAttempts = 3
    private static var hfRecord: IOBluetoothSDPServiceRecord?   // this Mac announced as a hands-free unit

    override init() {
        selected = UserDefaults.standard.string(forKey: "handsFreePhone") ?? ""
        _enabled = Published(initialValue: UserDefaults.standard.bool(forKey: "handsFree"))
        super.init()
        refreshPhones()
        if enabled { connect() }
    }

    func refreshPhones() {
        let paired = (IOBluetoothDevice.pairedDevices() as? [IOBluetoothDevice]) ?? []
        var seen = Set<String>()   // macOS can list the same phone twice
        phones = paired.compactMap { d in
            guard let address = d.addressString, seen.insert(address).inserted else { return nil }
            return PairedPhone(id: address, name: d.name ?? address)
        }
        if selected.isEmpty, let first = phones.first { selected = first.id }
        Diagnostics.send("hf_phones", ["paired": phones.map { "\($0.name) [\($0.id)]" }, "selected": selected])
    }

    /// Announces this Mac as a Bluetooth hands-free unit (SDP record, UUID 0x111E). Phones decide from this whether a
    /// device may carry calls: without it Android lists the Mac for contact sharing but shows no "Calls" switch.
    static func publishHandsFreeRecord() -> [String: Any] {
        if let record = hfRecord {
            var channel: BluetoothRFCOMMChannelID = 0
            return ["already": true, "rfcomm_channel": record.getRFCOMMChannelID(&channel) == kIOReturnSuccess ? Int(channel) : -1]
        }
        let uuid = { (v: UInt16) in Data([UInt8(v >> 8), UInt8(v & 0xff)]) }
        let uint = { (v: Int, size: Int) -> [String: Any] in ["DataElementType": 1, "DataElementSize": size, "DataElementValue": v] }
        let record: [String: Any] = [
            "0001 - ServiceClassIDList": [uuid(0x111E), uuid(0x1203)],                    // Handsfree, Generic Audio
            "0004 - ProtocolDescriptorList": [[uuid(0x0100)], [uuid(0x0003), uint(10, 1)]], // L2CAP, RFCOMM channel (macOS may pick another)
            "0005 - BrowseGroupList*": [uuid(0x1002)],
            "0009 - BluetoothProfileDescriptorList": [[uuid(0x111E), uint(0x0107, 2)]],   // HFP 1.7
            "0100 - ServiceName*": "AcciSense Hands-Free",
            "0311 - SupportedFeatures": uint(0x0010, 2),                                 // remote volume control
        ]
        guard let published = IOBluetoothSDPServiceRecord.publishedServiceRecord(with: record) else {
            return ["published": false]
        }
        hfRecord = published
        var channel: BluetoothRFCOMMChannelID = 0
        let got = published.getRFCOMMChannelID(&channel)
        return ["published": true, "rfcomm_channel": got == kIOReturnSuccess ? Int(channel) : -1]
    }

    /// Every fact that tells why a hands-free connection does or does not come up.
    private func environment(_ phone: IOBluetoothDevice) -> [String: Any] {
        let host = IOBluetoothHostController.default()
        let selectors = ["handsFree:connected:", "handsFree:disconnected:", "handsFree:scoConnectionOpened:", "handsFree:scoConnectionClosed:"]
        return [
            "host_power_on": host.map { $0.powerState == 1 } ?? false,   // kBluetoothHCIPowerStateON
            "host_address": host?.addressAsString() ?? "?",
            "phone_paired": phone.isPaired(),
            "phone_connected": phone.isConnected(),
            "phone_class_of_device": Int(phone.classOfDevice),
            "phone_handsfree_gateway_record": phone.getServiceRecord(for: IOBluetoothSDPUUID(uuid16: 0x111F)) != nil,
            "delegate_methods_seen_by_objc": selectors.filter { self.responds(to: NSSelectorFromString($0)) },
            "mac_handsfree_record": Self.publishHandsFreeRecord(),
        ]
    }

    func connect() {
        retry?.invalidate()
        attempts += 1
        _ = Self.publishHandsFreeRecord()   // announce the hands-free service before asking the phone
        guard !selected.isEmpty, let phone = IOBluetoothDevice(addressString: selected) else {
            status = "Pick the gateway phone (pair it with this Mac in System Settings > Bluetooth first)"
            Diagnostics.send("hf_connect", ["ok": false, "why": selected.isEmpty ? "no phone picked" : "macOS does not know the address \(selected)"])
            return
        }
        device?.disconnect()
        // the basic Bluetooth link first: the hands-free connection rides on it, and a phone that only "remembers" the
        // Mac (paired, not connected) never answers a hands-free request
        let link = phone.isConnected() ? kIOReturnSuccess : phone.openConnection()
        // does the phone offer the hands-free service a headset connects to (Handsfree Audio Gateway, UUID 0x111F)?
        _ = phone.performSDPQuery(nil)
        let gateway = phone.getServiceRecord(for: IOBluetoothSDPUUID(uuid16: 0x111F)) != nil
        guard let hf = IOBluetoothHandsFreeDevice(device: phone, delegate: self) else {
            status = "macOS refused to create a hands-free link for \(phone.name ?? selected)"
            Diagnostics.send("hf_connect", ["ok": false, "phone": phone.name ?? selected, "why": "IOBluetoothHandsFreeDevice init returned nil"])
            return
        }
        device = hf
        hf.connect()
        status = "Connecting to \(phone.name ?? selected)…"
        var info: [String: Any] = ["ok": true, "attempt": attempts, "phone": phone.name ?? selected, "phone_connected_to_mac": phone.isConnected(),
                                   "open_link_result": String(format: "0x%08X", UInt32(bitPattern: link)), "phone_offers_handsfree_gateway": gateway,
                                   "services": (phone.services as? [IOBluetoothSDPServiceRecord] ?? []).compactMap { $0.getServiceName() }]
        info.merge(environment(phone)) { a, _ in a }
        Diagnostics.send("hf_connect", info)
        // every 2 s while waiting: log each change of the link, the hands-free connection and the audio link
        poller?.invalidate()
        var last = ""
        var ticks = 0
        poller = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] timer in
            ticks += 1
            let now = "link=\(phone.isConnected()) hf=\(hf.isConnected) sco=\(hf.isSCOConnected())"
            if now != last { Diagnostics.send("hf_poll", ["t_s": ticks * 2, "state": now]); last = now }
            if ticks >= 15 || self?.device !== hf { timer.invalidate() }
        }
        // no answer from the phone at all: say so instead of "Connecting…" forever, then try again
        watchdog?.invalidate()
        watchdog = Timer.scheduledTimer(withTimeInterval: 20, repeats: false) { [weak self] _ in
            guard let self, self.enabled, !self.connected else { return }
            self.status = gateway
                ? "The phone did not answer the headset connection. On the phone: Bluetooth > this Mac > turn on \"Calls\" (or \"Phone calls\"), then wait for the retry."
                : "The phone does not offer calls to this Mac over Bluetooth. On the phone: Bluetooth > this Mac > turn on \"Calls\" if it is there; otherwise use the speakers or the cable."
            Diagnostics.send("hf_timeout", ["attempt": self.attempts, "phone_connected_to_mac": phone.isConnected(), "hf_connected": hf.isConnected])
            hf.disconnect()
            if self.attempts >= Self.maxAttempts {
                self.status = "Stopped after \(Self.maxAttempts) tries: the phone never accepted this Mac as its headset. Send report; turn this off and on to try again."
                Diagnostics.send("hf_gave_up", ["attempts": self.attempts])
            } else {
                self.scheduleRetry()
            }
        }
    }

    func disconnect() {
        retry?.invalidate()
        watchdog?.invalidate()
        poller?.invalidate()
        device?.disconnect()
        device = nil
        restoreOutput()
        connected = false
        audioLinked = false
        status = "Off"
    }

    // MARK: IOBluetoothHandsFreeDelegate

    func handsFree(_ device: IOBluetoothHandsFree!, connected status: NSNumber!) {
        DispatchQueue.main.async {
            let ok = (status?.intValue ?? -1) == 0
            self.watchdog?.invalidate()
            self.connected = ok
            self.status = ok ? "Connected as the phone's headset. Calls will use this Mac." : "Could not connect (error \(status?.intValue ?? -1)). Retrying in 15 s."
            Diagnostics.send("hf_connected", ["status": status?.intValue ?? -1])
            if !ok { self.scheduleRetry() }
        }
    }

    func handsFree(_ device: IOBluetoothHandsFree!, disconnected status: NSNumber!) {
        DispatchQueue.main.async {
            self.connected = false
            self.audioLinked = false
            self.restoreOutput()
            self.status = "Disconnected from the phone. Retrying in 15 s."
            Diagnostics.send("hf_disconnected", ["status": status?.intValue ?? -1])
            self.scheduleRetry()
        }
    }

    func handsFree(_ device: IOBluetoothHandsFree!, scoConnectionOpened status: NSNumber!) {
        DispatchQueue.main.async {
            self.audioLinked = (status?.intValue ?? -1) == 0
            // macOS needs a moment to publish the Bluetooth audio device
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { self.routeOutputToCall() }
        }
    }

    func handsFree(_ device: IOBluetoothHandsFree!, scoConnectionClosed status: NSNumber!) {
        DispatchQueue.main.async {
            self.audioLinked = false
            self.restoreOutput()
            self.status = self.connected ? "Connected as the phone's headset. Calls will use this Mac." : self.status
            Diagnostics.send("hf_sco_closed", ["status": status?.intValue ?? -1])
        }
    }

    private func note(_ event: String, _ value: Any?) {
        DispatchQueue.main.async { Diagnostics.send("hf_event", ["event": event, "value": value.map { "\($0)" } ?? "nil"]) }
    }
    func handsFree(_ device: IOBluetoothHandsFreeDevice!, isServiceAvailable available: NSNumber!) { note("service_available", available) }
    func handsFree(_ device: IOBluetoothHandsFreeDevice!, isCallActive active: NSNumber!) { note("call_active", active) }
    func handsFree(_ device: IOBluetoothHandsFreeDevice!, callSetupMode mode: NSNumber!) { note("call_setup", mode) }
    func handsFree(_ device: IOBluetoothHandsFreeDevice!, signalStrength strength: NSNumber!) { note("signal", strength) }
    func handsFree(_ device: IOBluetoothHandsFreeDevice!, batteryCharge charge: NSNumber!) { note("battery", charge) }
    func handsFree(_ device: IOBluetoothHandsFreeDevice!, incomingCallFrom number: String!) { note("incoming_call", "yes") }
    func handsFree(_ device: IOBluetoothHandsFreeDevice!, callHoldState state: NSNumber!) { note("hold", state) }

    private func scheduleRetry() {
        guard enabled else { return }
        retry?.invalidate()
        retry = Timer.scheduledTimer(withTimeInterval: 15, repeats: false) { [weak self] _ in
            guard let self, self.enabled, !self.connected else { return }
            self.connect()
        }
    }

    // MARK: call audio routing

    /// The call is open: send this Mac's sound into it (the phone's Bluetooth audio device), remembering the old output.
    func routeOutputToCall() {
        let devices = audioDevices()
        let phoneName = phones.first { $0.id == selected }?.name ?? ""
        let bluetooth = devices.filter { $0.bluetooth && $0.outputs > 0 }
        let target = bluetooth.first { !phoneName.isEmpty && $0.name.localizedCaseInsensitiveContains(phoneName) } ?? bluetooth.first { $0.inputs > 0 }
        Diagnostics.send("hf_sco_opened", ["audio_devices": devices.map { "\($0.name) (\($0.bluetooth ? "bluetooth" : "other"), in \($0.inputs), out \($0.outputs))" },
                                           "chosen": target?.name ?? "none"])
        guard let target else {
            status = "The call's audio link opened, but macOS shows no Bluetooth audio device for it."
            return
        }
        if previousOutput == nil { previousOutput = defaultOutput() }
        let ok = setDefaultOutput(target.id)
        NotificationCenter.default.post(name: .accisenseOutputChanged, object: nil)
        status = ok ? "In a call: this Mac's voice goes into the call (\(target.name))." : "In a call, but macOS would not switch the sound output to \(target.name)."
        Diagnostics.sendWithAudio("hf_output_switched", ["ok": ok, "to": target.name])
    }

    func restoreOutput() {
        guard let previous = previousOutput else { return }
        previousOutput = nil
        _ = setDefaultOutput(previous)
        NotificationCenter.default.post(name: .accisenseOutputChanged, object: nil)
        Diagnostics.sendWithAudio("hf_output_restored")
    }
}

// MARK: - CoreAudio helpers

struct AudioDevice {
    let id: AudioDeviceID
    let name: String
    let bluetooth: Bool
    let inputs: Int
    let outputs: Int
}

private func property<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal, _ value: inout T) -> Bool {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    var size = UInt32(MemoryLayout<T>.size)
    return withUnsafeMutablePointer(to: &value) { AudioObjectGetPropertyData(object, &address, 0, nil, &size, $0) } == noErr
}

private func channels(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> Int {
    var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(id, &address, 0, nil, &size) == noErr, size > 0 else { return 0 }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, raw) == noErr else { return 0 }
    let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    return list.reduce(0) { $0 + Int($1.mNumberChannels) }
}

func audioDevices() -> [AudioDevice] {
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr else { return [] }
    var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &ids) == noErr else { return [] }
    return ids.map { id in
        var name: Unmanaged<CFString>?
        let named = property(id, kAudioObjectPropertyName, kAudioObjectPropertyScopeGlobal, &name)
        var transport: UInt32 = 0
        _ = property(id, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal, &transport)
        let bluetooth = transport == kAudioDeviceTransportTypeBluetooth || transport == kAudioDeviceTransportTypeBluetoothLE
        return AudioDevice(id: id, name: named ? (name?.takeRetainedValue() as String? ?? "?") : "?", bluetooth: bluetooth,
                           inputs: channels(id, kAudioObjectPropertyScopeInput), outputs: channels(id, kAudioObjectPropertyScopeOutput))
    }
}

func defaultOutput() -> AudioDeviceID? {
    var id = AudioDeviceID(0)
    return property(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, &id) ? id : nil
}

@discardableResult
func setDefaultOutput(_ id: AudioDeviceID) -> Bool {
    var value = id
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    return AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, UInt32(MemoryLayout<AudioDeviceID>.size), &value) == noErr
}
