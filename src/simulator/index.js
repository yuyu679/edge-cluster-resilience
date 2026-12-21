import mqtt from "mqtt";
import { jitter, nowIso, safeJson } from "../shared/utils.js";

const mqttUrl = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const deviceCount = Number(process.env.DEVICE_COUNT ?? 36);
const intervalMs = Number(process.env.INTERVAL_MS ?? 1500);
const client = mqtt.connect(mqttUrl, {
  clientId: `device-simulator-${Math.random().toString(16).slice(2, 8)}`,
  reconnectPeriod: 1000,
});

const deviceTypes = ["temperature", "power", "vibration", "gateway"];
const devices = new Map();
let sequence = 0;

for (let index = 0; index < deviceCount; index += 1) {
  const id = `device-${String(index + 1).padStart(3, "0")}`;
  devices.set(id, {
    id,
    type: deviceTypes[index % deviceTypes.length],
    zone: `lab-${(index % 6) + 1}`,
    enabled: true,
    profile: "normal",
    anomaly: null,
    anomalyUntil: 0,
  });
}

client.on("connect", () => {
  client.subscribe("campus/devices/+/command", { qos: 1 });
  for (const device of devices.values()) publishStatus(device, "simulator_started");
  console.log(`[simulator] connected; ${deviceCount} virtual devices`);
});

client.on("message", (topic, buffer) => {
  if (!topic.endsWith("/command")) return;
  const deviceId = topic.split("/")[2];
  const device = devices.get(deviceId);
  if (!device) return;
  const command = safeJson(buffer, {});

  if (command.action === "set_enabled") device.enabled = Boolean(command.enabled);
  if (command.action === "set_profile" && ["eco", "normal", "turbo"].includes(command.profile)) {
    device.profile = command.profile;
  }
  if (command.action === "inject_anomaly"
    && ["temperature_spike", "power_surge", "vibration_spike"].includes(command.anomalyType)) {
    device.anomaly = command.anomalyType;
    device.anomalyUntil = Date.now() + Number(command.durationMs ?? 20000);
  }
  if (command.action === "clear_anomaly") {
    device.anomaly = null;
    device.anomalyUntil = 0;
  }
  publishStatus(device, command.action ?? "unknown_command");
});

function publishStatus(device, reason) {
  if (!client.connected) return;
  client.publish(`campus/devices/${device.id}/status`, JSON.stringify({
    deviceId: device.id,
    type: device.type,
    zone: device.zone,
    enabled: device.enabled,
    profile: device.profile,
    anomaly: device.anomalyUntil > Date.now() ? device.anomaly : null,
    reason,
    timestamp: nowIso(),
  }), { qos: 1, retain: true });
}

function publishBatch() {
  if (!client.connected) return;
  sequence += 1;

  for (const device of devices.values()) {
    if (!device.enabled || (device.profile === "eco" && sequence % 2 !== 0)) continue;
    if (device.anomalyUntil <= Date.now() && device.anomaly) {
      device.anomaly = null;
      device.anomalyUntil = 0;
      publishStatus(device, "anomaly_elapsed");
    }
    const index = Number(device.id.slice(-3)) - 1;
    let temperature = jitter(24 + (index % 3), 2.5);
    let power = jitter(110 + (index % 8) * 9, 12);
    let vibration = Math.max(0, jitter(0.9, 0.25));
    if (device.anomaly === "temperature_spike") temperature = jitter(48, 3);
    if (device.anomaly === "power_surge") power = jitter(275, 20);
    if (device.anomaly === "vibration_spike") vibration = Math.max(2.5, jitter(3.4, 0.4));
    const payload = {
      deviceId: device.id,
      type: device.type,
      zone: device.zone,
      profile: device.profile,
      temperature: Number(temperature.toFixed(2)),
      humidity: Number(jitter(48, 5).toFixed(2)),
      power: Number(power.toFixed(2)),
      vibration: Number(vibration.toFixed(3)),
      anomaly: device.anomaly,
      sequence,
      timestamp: nowIso(),
    };
    const repeats = device.profile === "turbo" ? 2 : 1;
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      client.publish(`campus/devices/${device.id}/telemetry`, JSON.stringify({ ...payload, burstIndex: repeat }), { qos: 1 });
    }
  }
}

setInterval(publishBatch, intervalMs).unref();
publishBatch();

function shutdown() {
  client.end(true, () => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
