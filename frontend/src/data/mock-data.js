/* BACKEND INTEGRATION: These fixtures define the UI data contract. Map approved service responses to these field names and enum values in a separate client-side adapter. */
(function () {
  const locations = [
    { id: "LOC-ALANGILAN", name: "Alangilan", description: "Northern urban district along the Jose P. Laurel Highway", x: 37, y: 17, lat: 13.783, lng: 121.073 },
    { id: "LOC-BALAGTAS", name: "Balagtas", description: "Northern gateway area near the STAR Tollway exit and Grand Terminal", x: 68, y: 18, lat: 13.7865, lng: 121.082 },
    { id: "LOC-BOLBOK", name: "Bolbok", description: "Western urban area near the diversion road and Bolbok Flyover", x: 22, y: 52, lat: 13.769, lng: 121.042 },
    { id: "LOC-CALICANTO", name: "Calicanto", description: "Central-western commercial crossroads near the city center", x: 40, y: 45, lat: 13.7575, lng: 121.0555 },
    { id: "LOC-CUTA", name: "Cuta", description: "Southwestern coastal area adjacent to the Batangas International Port", x: 18, y: 82, lat: 13.752, lng: 121.044 },
    { id: "LOC-KUMINTANG-IBABA", name: "Kumintang Ibaba", description: "Central residential and institutional area near the Provincial Capitol", x: 53, y: 58, lat: 13.764, lng: 121.061 },
    { id: "LOC-KUMINTANG-ILAYA", name: "Kumintang Ilaya", description: "Central-northern urban area bordering Alangilan and Kumintang Ibaba", x: 53, y: 32, lat: 13.774, lng: 121.065 },
    { id: "LOC-LIBJO", name: "Libjo", description: "Eastern area situated across the Calumpang River", x: 82, y: 51, lat: 13.76, lng: 121.075 }
  ];
  const locationsByName = Object.fromEntries(locations.map((location) => [location.name, location]));
  const dateAt = (daysAgo) => {
    const date = new Date();
    date.setDate(date.getDate() - daysAgo);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  };
  const makeIncident = (sequence, daysAgo, time, locationName, severity, cameraId, type, description) => {
    const date = dateAt(daysAgo);
    const dateKey = date.replaceAll("-", "");
    const location = locationsByName[locationName];
    const offset = ((sequence + daysAgo) % 3 - 1) * 2;
    return {
      id: `INC-${dateKey}-${String(sequence).padStart(3, "0")}`,
      footageRef: `CLIP-${dateKey}-${String(sequence).padStart(3, "0")}`,
      time,
      date,
      location: locationName,
      locationDescription: location?.description || "",
      severity,
      dispatchStatus: "Auto-relayed",
      responderDestination: "Nearest emergency responder",
      routingMode: "AI-triggered automatic relay",
      cameraId,
      type,
      description,
      x: Math.max(5, Math.min(95, (location?.x || 50) + offset)),
      y: Math.max(8, Math.min(92, (location?.y || 50) + offset))
    };
  };
  const makeCamera = (id, name, locationName, status) => {
    const location = locationsByName[locationName];
    return {
      id,
      name,
      location: locationName,
      locationDescription: location.description,
      status,
      x: location.x,
      y: location.y,
      lat: location.lat,
      lng: location.lng
    };
  };
  const makeFacility = (id, name, type, locationName, xOffset, yOffset) => {
    const location = locationsByName[locationName];
    return {
      id,
      name,
      type,
      location: locationName,
      locationDescription: location.description,
      x: location.x + xOffset,
      y: location.y + yOffset,
      lat: location.lat - yOffset * 0.0008,
      lng: location.lng + xOffset * 0.0008
    };
  };
  const currentIncidentId = `INC-${dateAt(0).replaceAll("-", "")}-001`;

  window.ACCISENSE_MOCKS = {
    datasetMode: "Synthetic fixture",
    workspaceName: "Batangas City Traffic Operations",
    operator: { name: "Operations lead", initials: "OL", role: "Administrator" },
    locations,
    cameras: [
      makeCamera("CAM-001", "Laurel Highway", "Alangilan", "live"),
      makeCamera("CAM-002", "STAR Tollway gateway", "Balagtas", "live"),
      makeCamera("CAM-003", "Diversion road", "Bolbok", "live"),
      makeCamera("CAM-004", "City center crossroads", "Calicanto", "live"),
      makeCamera("CAM-005", "Port access", "Cuta", "live"),
      makeCamera("CAM-006", "Provincial Capitol area", "Kumintang Ibaba", "offline"),
      makeCamera("CAM-007", "Northern urban corridor", "Kumintang Ilaya", "live"),
      makeCamera("CAM-008", "Calumpang River area", "Libjo", "maintenance")
    ],
    facilities: [
      makeFacility("FAC-001", "Hospital fixture 01", "Hospital", "Kumintang Ibaba", 7, 3),
      makeFacility("FAC-002", "Hospital fixture 02", "Hospital", "Bolbok", 7, -5),
      makeFacility("FAC-003", "Clinic fixture 01", "Clinic", "Libjo", -7, 4)
    ],
    incidents: [
      { ...makeIncident(1, 0, "10:32 AM", "Alangilan", "High", "CAM-001", "Vehicle collision", "Two vehicles were involved in a collision in the northern district. One lane is obstructed."), verdict: "real" },
      { ...makeIncident(2, 0, "09:47 AM", "Balagtas", "Moderate", "CAM-002", "Vehicle collision", "A low-speed rear-end collision was detected near the northern gateway. Traffic is moving around the scene."), dispatchStatus: "Awaiting review" },
      { ...makeIncident(3, 0, "08:20 AM", "Bolbok", "Low", "CAM-003", "Stopped vehicle", "A vehicle stopped near the diversion road. No lane obstruction was observed."), dispatchStatus: "Awaiting review", verdict: "false_alarm" },
      { ...makeIncident(4, 0, "07:15 AM", "Calicanto", "Moderate", "CAM-004", "Traffic obstruction", "A temporary obstruction affected a commercial crossroads near the city center."), dispatchStatus: "Awaiting review" },
      makeIncident(1, 1, "06:50 PM", "Cuta", "Low", "CAM-005", "Near miss", "A near miss was recorded in the coastal port area during the evening peak."),
      makeIncident(2, 1, "04:18 PM", "Kumintang Ilaya", "High", "CAM-007", "Vehicle collision", "A collision was detected in the central-northern urban area."),
      makeIncident(3, 1, "02:06 PM", "Kumintang Ibaba", "Moderate", "CAM-006", "Traffic obstruction", "A stopped service vehicle briefly affected the area near the Provincial Capitol."),
      { ...makeIncident(1, 2, "11:34 AM", "Libjo", "Low", "CAM-008", "Near miss", "A near miss was detected in the eastern area across the Calumpang River."), verdict: "false_alarm" },
      makeIncident(2, 2, "08:15 AM", "Balagtas", "Moderate", "CAM-002", "Vehicle collision", "A low-speed collision was detected in the northern gateway area."),
      makeIncident(1, 3, "09:02 PM", "Calicanto", "High", "CAM-004", "Vehicle collision", "A collision was detected during heavy rain near the city center. The roadway has since been cleared."),
      makeIncident(2, 3, "01:26 PM", "Alangilan", "Low", "CAM-001", "Stopped vehicle", "A vehicle paused along the northern urban corridor while traffic continued normally."),
      makeIncident(1, 4, "05:41 PM", "Cuta", "Moderate", "CAM-005", "Traffic obstruction", "Traffic slowed in the coastal area after a lane obstruction was detected.")
    ],
    activity: [
      { time: "10:34 AM", text: `AI detection relayed to nearest responder · ${currentIncidentId}`, kind: "incident" },
      { time: "10:21 AM", text: "CAM-004 signal restored", kind: "camera" },
      { time: "09:47 AM", text: "Balagtas incident auto-relayed", kind: "relayed" },
      { time: "09:12 AM", text: "Camera network check completed", kind: "system" }
    ],
    notifications: [
      { id: "N-001", title: "AI incident auto-relayed", text: `Nearest responder relay recorded · ${currentIncidentId}`, time: "10:34 AM", unread: true, icon: "alert" },
      { id: "N-002", title: "Camera signal restored", text: "CAM-004 is streaming again", time: "10:21 AM", unread: true, icon: "camera" },
      { id: "N-003", title: "Incident auto-relayed", text: "Balagtas · Moderate", time: "09:47 AM", unread: false, icon: "check" }
    ],
    users: [
      { name: "Operations lead", email: "operations.lead@example.invalid", role: "Administrator", initials: "OL" },
      { name: "Shift operator", email: "shift.operator@example.invalid", role: "Operator", initials: "SO" },
      { name: "Traffic analyst", email: "traffic.analyst@example.invalid", role: "Analyst", initials: "TA" }
    ]
  };

  // Sample sjroad_v2 detector output (shape: data-adapter.js `detection`) for the first incidents, so the detail
  // drawer, CSV export and detection runs show what live Supabase rows will carry.
  const sampleDetections = [
    { confidence: 0.86, alertConfidence: 0.76, detectorSeverity: "SEVERE", medical: "IMMEDIATE", medicalWhy: "high-speed impact or heavy damage",
      visibleDamage: "SEVERE", impactLevel: "SEVERE", vehiclesInvolved: 2, debris: true, kind: "collision", vru: false, evidence: 2,
      impact: 3.1, vehicles: [3, 7], box: [212, 188, 498, 402], soundDb: 6.2, degraded: false, source: "rtsp://cam-001/stream", tEvent: 38.4,
      reasons: ["vehicles #3 and #7 made contact at 3.1 vehicle-lengths/s", "both stopped within 1 s", "orientation changed 34°", "debris on the road"] },
    { confidence: 0.63, alertConfidence: 0.63, detectorSeverity: "MODERATE", medical: "URGENT", medicalWhy: "moderate impact or damage, injuries likely",
      visibleDamage: "NONE", impactLevel: "MODERATE", vehiclesInvolved: 1, debris: false, kind: "crash scene", vru: false, evidence: 1,
      impact: 1.77, vehicles: [4], box: [144, 304, 427, 497], soundDb: 0.9, degraded: false, source: "rtsp://cam-002/stream", tEvent: 3.17,
      reasons: ["crash scene recognised (6 of 9 looks by the trained model)", "it was driving at 1.8 vehicle-lengths/s just before", "now at rest"] },
    { confidence: 0.58, alertConfidence: 0.58, detectorSeverity: "MINOR", medical: "IMMEDIATE", medicalWhy: "motorcycle or bicycle rider involved (unprotected)",
      visibleDamage: "NONE", impactLevel: "MINOR", vehiclesInvolved: 2, debris: false, kind: "collision", vru: true, evidence: 1,
      impact: 1.2, vehicles: [11, 12], box: [330, 210, 470, 330], soundDb: null, degraded: true, source: "rtsp://cam-003/stream", tEvent: 512.9,
      reasons: ["vehicles #11 and #12 made contact", "motorcycle stopped hard", "low light: stricter thresholds"] }
  ];
  window.ACCISENSE_MOCKS.incidents.slice(0, sampleDetections.length).forEach((incident, index) => { incident.detection = sampleDetections[index]; });
  window.ACCISENSE_MOCKS.detectorRuns = [
    { source: "rtsp://cam-001/stream", finished: `${dateAt(0)}T10:40:00`, frames: 54210, videoSeconds: 2168.4, avgVehiclesPerFrame: 6.2, maxVehiclesPerFrame: 19,
      framesNoVehicle: 120, tracksCreated: 812, relinks: 14, trackResets: 3, shakeFrames: 0, lowLightFrames: 0, lowVisibilityFrames: 0, sceneCuts: 0,
      touchingFrames: 3920, bestPairScore: 0.91, candidates: 6, verified: 1, rejected: 5, solo: 0, damageModelHits: 1, alerts: 1, hints: [] },
    { source: "rtsp://cam-003/stream", finished: `${dateAt(0)}T08:30:00`, frames: 31800, videoSeconds: 1272, avgVehiclesPerFrame: 1.1, maxVehiclesPerFrame: 6,
      framesNoVehicle: 9100, tracksCreated: 140, relinks: 2, trackResets: 11, shakeFrames: 0, lowLightFrames: 31800, lowVisibilityFrames: 0, sceneCuts: 0,
      touchingFrames: 210, bestPairScore: 0.64, candidates: 2, verified: 1, rejected: 1, solo: 0, damageModelHits: 0, alerts: 1,
      hints: ["very few vehicles were detected per frame. Try --conf 0.15, --imgsz 960, or a bigger model (yolo26m.pt)."] }
  ];
  window.ACCISENSE_MOCKS.detectorEvents = [
    { source: "rtsp://cam-001/stream", event: "rejected", t: 12.6, detail: "vehicles (2, 5): vehicles carried on normally after contact" },
    { source: "rtsp://cam-001/stream", event: "verified", t: 38.4, detail: "vehicles (3, 7): stopped, orientation changed 34°" },
    { source: "rtsp://cam-002/stream", event: "damage", t: 3.17, detail: "crash scene recognised (6 of 9 looks by the trained model); now at rest" },
    { source: "rtsp://cam-003/stream", event: "merged", t: 514.1, detail: "vehicles (12, 14): same area as an accident already reported" }
  ];
})();
