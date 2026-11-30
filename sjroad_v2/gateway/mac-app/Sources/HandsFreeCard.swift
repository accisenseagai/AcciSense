// The window's card for the voice box over Bluetooth (HandsFree.swift).

import SwiftUI

struct HandsFreeCard: View {
    @EnvironmentObject var hf: HandsFree

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Toggle(isOn: $hf.enabled) {
                HStack(spacing: 6) {
                    Text("Voice box over Bluetooth").font(.system(size: 14, weight: .semibold)).foregroundColor(.ink)
                    Text("EXPERIMENTAL").font(.system(size: 10, weight: .bold)).foregroundColor(.warn)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(Capsule().fill(Color.warn.opacity(0.15)))
                }
            }
            .toggleStyle(.switch)
            Text("No cable and no room noise: this Mac becomes the gateway phone's Bluetooth headset, so during a call the voice box reads the alert straight into the call. Whether macOS allows the call's audio link depends on the Mac and the phone; if it does not work, use the speakers or the cable.")
                .font(.system(size: 11)).foregroundColor(.muted).fixedSize(horizontal: false, vertical: true)
            HStack {
                Picker("Gateway phone", selection: $hf.selected) {
                    if hf.phones.isEmpty { Text("No paired phones").tag("") }
                    ForEach(hf.phones) { Text($0.name).tag($0.id) }
                }
                .frame(maxWidth: 320)
                .disabled(hf.enabled)
                Button("Refresh") { hf.refreshPhones() }.buttonStyle(LimeButton(secondary: true))
            }
            if hf.enabled {
                HStack(spacing: 8) {
                    Circle().fill(hf.audioLinked ? Color.good : hf.connected ? Color.warn : Color.bad).frame(width: 9, height: 9)
                    Text(hf.status).font(.system(size: 12)).foregroundColor(.ink).fixedSize(horizontal: false, vertical: true)
                }
            }
            Text("Setup: 1. Pair the phone with this Mac (System Settings > Bluetooth, or from the phone). 2. Pick it above and turn this on. 3. On the phone, keep \"How calls play the spoken alert\" on \"Audio cable from a computer\" with this Mac's Wi-Fi address: the alert text still comes over Wi-Fi, only the sound goes over Bluetooth. 4. Unplug any cable from the phone.")
                .font(.system(size: 11)).foregroundColor(.muted).fixedSize(horizontal: false, vertical: true)
        }
    }
}
