import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import mqtt from "mqtt";
import { WebSocketServer } from "ws";
import swaggerUiDist from "swagger-ui-dist";
import { topics, nodeIdFromTopic } from "../shared/topics.js";
import { nowIso, safeJson, sleep } from "../shared/utils.js";
import { AnomalyDetector, prioritizedViolations, ruleViolations } from "./anomaly.js";
import { ResilienceDatabase } from "./database.js";
import { faultById, faultCatalog } from "./fault-catalog.js";
import { RecoveryExecutor } from "./recovery.js";
import { TrafficDispatcher } from "./traffic-dispatcher.js";
import { openApiSpec } from "./openapi.js";
import { scenarioById, scenarioCatalog } from "./scenario-catalog.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "../..");
const port = Number(process.env.PORT ?? 8080);
const heartbeatTimeoutMs = Number(process.env.HEARTBEAT_TIMEOUT_MS ?? 8000);
const recoveryCooldownMs = Number(process.env.RECOVERY_COOLDOWN_MS ?? 15000);
const db = new ResilienceDatabase(process.env.DB_PATH ?? path.join(appRoot, "data", "resilience.db"));
const detector = new AnomalyDetector();
const mqttClient = mqtt.connect(process.env.MQTT_URL ?? "mqtt://localhost:1883", {
  clientId: `resilience-manager-${Math.random().toString(16).slice(2, 8)}`,
  reconnectPeriod: 1000,
});

const nodes = new Map();
const consecutive = new Map();
const activeIncidents = new Map();
const injections = new Map();
const deviceTwins = new Map();
const deviceAlerts = [];
const deviceAlertCooldown = new Map();
let activeScenario = null;
const processed = { total: 0, lastMinute: [], byNode: {} };
const containers = new Map(
  (process.env.NODE_CONTAINERS ?? "edge-a:iot-edge-a,edge-b:iot-edge-b,edge-c:iot-edge-c")
    .split(",")
    .map((entry) => entry.split(":")),
);
const dispatcher = new TrafficDispatcher({ mqttClient, nodes, heartbeatTimeoutMs });

const deviceTypes = ["temperature", "power", "vibration", "gateway"];
for (let index = 0; index < 36; index += 1) {
  const deviceId = `device-${String(index + 1).padStart(3, "0")}`;
  deviceTwins.set(deviceId, {
    deviceId,
    type: deviceTypes[index % deviceTypes.length],
    zone: `lab-${(index % 6) + 1}`,
    enabled: true,
    profile: "normal",
    online: false,
    lastSeen: 0,
    telemetry: null,
    assignedNode: null,
    messages: 0,
  });
}

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
const recovery = new RecoveryExecutor({
  mqttClient,
  containers,
  socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock",
  emitEvent,
});

app.use(express.json({ limit: "256kb" }));
app.use(express.static(path.join(appRoot, "public")));
app.use("/vendor/chart", express.static(path.join(appRoot, "node_modules/chart.js/dist")));
app.use("/vendor/lucide", express.static(path.join(appRoot, "node_modules/lucide/dist/umd")));
app.use("/api-docs/assets", express.static(swaggerUiDist.getAbsoluteFSPath()));
app.get("/api/openapi.json", (_request, response) => response.json(openApiSpec));
app.get("/api-docs", (_request, response) => response.type("html").send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>EdgeResilience API 文档</title><link rel="stylesheet" href="/api-docs/assets/swagger-ui.css"></head>
<body><div id="swagger-ui"></div><script src="/api-docs/assets/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:'/api/openapi.json',dom_id:'#swagger-ui',deepLinking:true,displayRequestDuration:true,filter:true,tryItOutEnabled:true});</script></body></html>`));

mqttClient.on("connect", () => {
  mqttClient.subscribe([
    topics.nodeMetrics,
    topics.nodeHeartbeat,
    topics.nodeEvent,
    topics.nodeResult,
    topics.processedTelemetry,
    topics.deviceTelemetry,
    topics.deviceStatus,
  ], { qos: 1 });
  emitEvent({ type: "manager_online", severity: "info", message: "管理与自愈服务已连接MQTT Broker" });
});

mqttClient.on("message", (topic, buffer) => {
  if (topic.startsWith("campus/devices/") && topic.endsWith("/telemetry")) {
    handleDeviceTelemetry(safeJson(buffer, {}), buffer);
    return;
  }
  const payload = safeJson(buffer, {});
  if (topic.endsWith("/metrics")) handleMetric(payload);
  else if (topic.endsWith("/heartbeat")) handleHeartbeat(payload);
  else if (topic.endsWith("/event")) handleAgentEvent(payload);
  else if (topic === topics.processedTelemetry) handleProcessedTelemetry(payload);
  else if (topic.startsWith("campus/devices/") && topic.endsWith("/status")) handleDeviceStatus(payload);
});

function ensureDevice(deviceId) {
  if (!deviceTwins.has(deviceId)) {
    deviceTwins.set(deviceId, {
      deviceId,
      type: "unknown",
      zone: "unknown",
      enabled: true,
      profile: "normal",
      online: false,
      lastSeen: 0,
      telemetry: null,
      assignedNode: null,
      messages: 0,
    });
  }
  return deviceTwins.get(deviceId);
}

function handleDeviceTelemetry(telemetry, rawPayload) {
  if (!telemetry?.deviceId) return;
  const assignedNode = dispatcher.route(rawPayload);
  const device = ensureDevice(telemetry.deviceId);
  Object.assign(device, {
    type: telemetry.type ?? device.type,
    zone: telemetry.zone ?? device.zone,
    profile: telemetry.profile ?? device.profile,
    online: true,
    lastSeen: Date.now(),
    telemetry,
    assignedNode,
    messages: device.messages + 1,
  });
  db.saveDeviceTelemetry(telemetry, assignedNode);
  detectDeviceAlert(telemetry, assignedNode);
}

function handleDeviceStatus(status) {
  if (!status?.deviceId) return;
  const device = ensureDevice(status.deviceId);
  Object.assign(device, {
    type: status.type ?? device.type,
    zone: status.zone ?? device.zone,
    enabled: status.enabled ?? device.enabled,
    profile: status.profile ?? device.profile,
    anomaly: status.anomaly ?? null,
    online: true,
    lastSeen: Date.now(),
  });
}

function detectDeviceAlert(telemetry, assignedNode) {
  if (!telemetry.anomaly) return;
  const key = `${telemetry.deviceId}:${telemetry.anomaly}`;
  const now = Date.now();
  if (now - (deviceAlertCooldown.get(key) ?? 0) < 8000) return;
  deviceAlertCooldown.set(key, now);
  const names = {
    temperature_spike: "温度突升",
    power_surge: "功率浪涌",
    vibration_spike: "振动异常",
  };
  const alert = {
    id: crypto.randomUUID(),
    deviceId: telemetry.deviceId,
    type: telemetry.anomaly,
    name: names[telemetry.anomaly] ?? telemetry.anomaly,
    zone: telemetry.zone,
    assignedNode,
    severity: "warning",
    timestamp: telemetry.timestamp ?? nowIso(),
    readings: {
      temperature: telemetry.temperature,
      power: telemetry.power,
      vibration: telemetry.vibration,
    },
  };
  deviceAlerts.unshift(alert);
  if (deviceAlerts.length > 100) deviceAlerts.length = 100;
  emitEvent({
    type: "device_sensor_alert",
    nodeId: assignedNode,
    severity: "warning",
    message: `${telemetry.deviceId} 检测到${alert.name}`,
    payload: alert,
  });
}

function ensureNode(nodeId) {
  if (!nodes.has(nodeId)) {
    nodes.set(nodeId, {
      nodeId,
      name: nodeId,
      desiredState: "online",
      health: "unknown",
      online: false,
      lastHeartbeat: 0,
      lastMetricAt: 0,
      metric: null,
      anomalyScore: null,
      violations: [],
    });
  }
  return nodes.get(nodeId);
}

function handleHeartbeat(payload) {
  const node = ensureNode(payload.nodeId);
  node.lastHeartbeat = Date.now();
  node.online = true;
  node.role = payload.role;
  if (node.health === "offline") node.health = "recovering";
  dispatcher.flush();
}

function handleMetric(metric) {
  if (!metric?.nodeId) return;
  const node = ensureNode(metric.nodeId);
  const anomaly = detector.evaluate(metric);
  const violations = ruleViolations(metric);
  node.name = metric.name;
  node.role = metric.role;
  node.online = true;
  node.lastHeartbeat = Date.now();
  node.lastMetricAt = Date.now();
  node.metric = metric;
  node.anomalyScore = anomaly.score;
  node.modelSamples = anomaly.trained;
  node.violations = violations;
  node.health = violations.length > 0 || anomaly.anomalous ? "warning" : "healthy";
  dispatcher.flush();
  db.saveMetric(metric, anomaly.score);

  for (const faultType of prioritizedViolations(metric, violations)) {
    observeViolation(metric.nodeId, faultType, "rule");
  }
  if (anomaly.anomalous && violations.length === 0) {
    observeViolation(metric.nodeId, metric.fault ?? "unknown_anomaly", "isolation_forest");
  }

  for (const fault of faultCatalog) {
    if (!violations.includes(fault.id) && metric.fault !== fault.id) {
      consecutive.set(`${metric.nodeId}:${fault.id}`, 0);
    }
  }

  broadcast({ type: "snapshot", data: publicSnapshot() });
}

function observeViolation(nodeId, faultType, source) {
  const key = `${nodeId}:${faultType}`;
  const count = (consecutive.get(key) ?? 0) + 1;
  consecutive.set(key, count);
  const threshold = source === "isolation_forest" ? 4 : 3;
  if (count >= threshold) detectIncident(nodeId, faultType, source);
}

function handleAgentEvent(payload) {
  if (!payload?.nodeId) return;
  emitEvent({
    nodeId: payload.nodeId,
    type: payload.type ?? "agent_event",
    severity: payload.severity ?? "info",
    message: agentEventMessage(payload),
    payload,
  });
}

function handleProcessedTelemetry(payload) {
  processed.total += 1;
  processed.byNode[payload.processedBy] = (processed.byNode[payload.processedBy] ?? 0) + 1;
  processed.lastMinute.push(Date.now());
  const cutoff = Date.now() - 60000;
  while (processed.lastMinute[0] < cutoff) processed.lastMinute.shift();
}

async function detectIncident(nodeId, faultType, detectorName) {
  if (activeIncidents.has(nodeId)) return;
  const injection = injections.get(nodeId);
  const detectedAtMs = Date.now();
  const detectedAt = nowIso();
  const incident = {
    id: crypto.randomUUID(),
    nodeId,
    faultType,
    detector: detectorName,
    state: "DETECTED",
    severity: ["service_crash", "container_pause", "mqtt_disconnect"].includes(faultType) ? "critical" : "warning",
    injectedAt: injection?.injectedAt ?? null,
    detectedAt,
    detectedAtMs,
    detectionMs: injection ? detectedAtMs - injection.injectedAtMs : null,
    details: { source: detectorName },
  };
  activeIncidents.set(nodeId, incident);
  db.createIncident(incident);
  await transition(incident, "DETECTED", `检测到${faultById.get(faultType)?.name ?? faultType}`);
  recoverIncident(incident).catch(async (error) => {
    incident.details.error = error.message;
    await finishIncident(incident, false, "恢复执行异常");
  });
}

async function recoverIncident(incident) {
  await transition(incident, "DIAGNOSING", "正在关联指标并选择恢复策略");
  await sleep(900);
  await transition(incident, "RECOVERING", "开始执行自动恢复动作");
  incident.recoveryStartedAt = Date.now();
  incident.action = await recovery.recover(incident);
  await transition(incident, "VERIFYING", "恢复动作已执行，正在验证心跳和关键指标");

  const verified = await waitForRecovery(incident, 18000);
  await finishIncident(incident, verified, verified ? "服务已恢复并通过验证" : "自动恢复未通过验证");
}

async function waitForRecovery(incident, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await sleep(1000);
    const node = nodes.get(incident.nodeId);
    if (!node?.online || Date.now() - node.lastHeartbeat > heartbeatTimeoutMs) continue;
    const metric = node.metric;
    if (!metric) continue;
    const healthy = ruleViolations(metric).length === 0 && metric.status === "healthy";
    if (healthy) return true;
  }
  return false;
}

async function finishIncident(incident, success, message) {
  incident.state = success ? "RECOVERED" : "FAILED";
  incident.success = success;
  incident.recoveredAt = nowIso();
  incident.recoveryMs = incident.recoveryStartedAt ? Date.now() - incident.recoveryStartedAt : null;
  db.updateIncident(incident);
  await transition(incident, incident.state, message);
  if (success) await recovery.restoreTopology(incident.nodeId);
  injections.delete(incident.nodeId);
  setTimeout(() => activeIncidents.delete(incident.nodeId), recoveryCooldownMs).unref();
}

async function transition(incident, state, message) {
  incident.state = state;
  if (state !== "DETECTED") db.updateIncident(incident);
  await emitEvent({
    nodeId: incident.nodeId,
    type: "incident_transition",
    severity: state === "FAILED" ? "critical" : state === "RECOVERED" ? "success" : incident.severity,
    message,
    payload: { incidentId: incident.id, faultType: incident.faultType, state, action: incident.action },
  });
}

async function emitEvent(event) {
  const normalized = { timestamp: nowIso(), ...event };
  db.addEvent(normalized);
  broadcast({ type: "event", data: normalized });
  return normalized;
}

function agentEventMessage(payload) {
  const names = {
    node_started: "节点代理已启动并接入集群",
    unexpected_disconnect: "节点与MQTT Broker意外断连",
    fault_injected: `已注入故障：${faultById.get(payload.faultType)?.name ?? payload.faultType}`,
    fault_cleared: "节点故障状态已清除",
    role_changed: `节点角色已切换为 ${payload.role}`,
  };
  return names[payload.type] ?? payload.type;
}

setInterval(() => {
  const now = Date.now();
  for (const nodeId of containers.keys()) {
    const node = ensureNode(nodeId);
    const stale = node.lastHeartbeat === 0 || now - node.lastHeartbeat > heartbeatTimeoutMs;
    if (!stale) continue;
    node.online = false;
    node.health = "offline";
    const known = injections.get(nodeId)?.faultType;
    if (known) {
      detectIncident(nodeId, known, "heartbeat");
    } else if (node.lastHeartbeat > 0) {
      detectIncident(nodeId, "node_offline", "heartbeat");
    }
  }
  broadcast({ type: "snapshot", data: publicSnapshot() });
}, 1000).unref();

setInterval(() => db.prune(), 30 * 60 * 1000).unref();

app.get("/api/health", (_request, response) => {
  response.json({ status: "ok", mqtt: mqttClient.connected, nodes: nodes.size, timestamp: nowIso() });
});

app.get("/api/snapshot", (_request, response) => response.json(publicSnapshot()));
app.get("/api/faults", (_request, response) => response.json(faultCatalog));
app.get("/api/scenarios", (_request, response) => response.json(scenarioCatalog));
app.get("/api/devices", (_request, response) => response.json(deviceFleetSnapshot()));
app.get("/api/devices/:deviceId/history", (request, response) => {
  if (!deviceTwins.has(request.params.deviceId)) return response.status(404).json({ error: "Unknown device" });
  return response.json(db.deviceHistory(request.params.deviceId, Number(request.query.limit ?? 120)));
});
app.get("/api/events", (request, response) => response.json(db.recentEvents(Number(request.query.limit ?? 80))));
app.get("/api/incidents", (request, response) => response.json(db.recentIncidents(Number(request.query.limit ?? 50))));
app.get("/api/statistics", (_request, response) => response.json(db.statistics()));
app.get("/api/report", (_request, response) => response.json(buildExperimentReport()));
app.get("/api/exports/incidents.csv", (_request, response) => {
  const rows = db.recentIncidents(1000);
  const header = ["实验时间", "节点", "故障类型", "检测器", "恢复动作", "检测时间(ms)", "恢复时间(ms)", "结果"];
  const csvRows = rows.map((row) => [
    row.detected_at,
    row.node_id,
    faultById.get(row.fault_type)?.name ?? row.fault_type,
    row.detector,
    row.action ?? "",
    row.detection_ms ?? "",
    row.recovery_ms ?? "",
    row.success ? "成功" : row.state === "FAILED" ? "失败" : "进行中",
  ]);
  const csv = `\uFEFF${[header, ...csvRows].map((row) => row.map(csvCell).join(",")).join("\r\n")}`;
  response.setHeader("content-type", "text/csv; charset=utf-8");
  response.setHeader("content-disposition", `attachment; filename="resilience-experiments-${Date.now()}.csv"`);
  response.send(csv);
});
app.get("/api/nodes/:nodeId/history", (request, response) => {
  response.json(db.history(request.params.nodeId, Number(request.query.limit ?? 120)));
});

app.post("/api/devices/:deviceId/command", async (request, response) => {
  const deviceId = request.params.deviceId;
  if (!deviceTwins.has(deviceId)) return response.status(404).json({ error: "Unknown device" });
  const command = request.body ?? {};
  const valid = command.action === "set_enabled"
    || (command.action === "set_profile" && ["eco", "normal", "turbo"].includes(command.profile))
    || (command.action === "inject_anomaly" && ["temperature_spike", "power_surge", "vibration_spike"].includes(command.anomalyType))
    || command.action === "clear_anomaly";
  if (!valid) return response.status(400).json({ error: "Unsupported device command" });
  mqttClient.publish(topics.deviceCommand(deviceId), JSON.stringify(command), { qos: 1 });
  await emitEvent({
    type: "device_command",
    severity: "info",
    message: `已向 ${deviceId} 下发命令：${command.action}`,
    payload: { deviceId, ...command },
  });
  return response.status(202).json({ status: "accepted", deviceId, command });
});

app.post("/api/faults/inject", async (request, response, next) => {
  try {
    const { nodeId, faultType, intensity = 80, durationMs = 45000 } = request.body;
    if (!containers.has(nodeId)) return response.status(400).json({ error: "Unknown node" });
    if (!faultById.has(faultType)) return response.status(400).json({ error: "Unknown fault type" });
    if (activeIncidents.has(nodeId) || injections.has(nodeId)) {
      return response.status(409).json({ error: "Node already has an active experiment" });
    }

    const injection = await startFaultInjection({ nodeId, faultType, intensity, durationMs });
    response.status(202).json({ status: "accepted", injection });
  } catch (error) {
    next(error);
  }
});

app.post("/api/scenarios/:scenarioId/run", async (request, response) => {
  const scenario = scenarioById.get(request.params.scenarioId);
  if (!scenario) return response.status(404).json({ error: "Unknown scenario" });
  if (activeScenario) return response.status(409).json({ error: "Another scenario is already running" });
  const nodeId = scenario.nodeFault.nodeId;
  if (injections.has(nodeId) || activeIncidents.has(nodeId)) {
    return response.status(409).json({ error: "Scenario target node is busy" });
  }
  activeScenario = { id: scenario.id, name: scenario.name, state: "RUNNING", startedAt: nowIso() };
  response.status(202).json({ status: "accepted", scenario: activeScenario });
  runScenario(scenario).catch((error) => emitEvent({
    type: "scenario_failed", severity: "critical", message: `${scenario.name}执行失败：${error.message}`,
  })).finally(() => { activeScenario = null; });
});

app.post("/api/nodes/:nodeId/recover", async (request, response) => {
  const nodeId = request.params.nodeId;
  recovery.publishCommand(nodeId, { action: "clear_fault" });
  response.json({ status: "accepted", nodeId });
});

app.post("/api/experiments/batch", async (request, response) => {
  const plan = Array.isArray(request.body.plan) ? request.body.plan : [];
  if (plan.length === 0 || plan.length > 13) return response.status(400).json({ error: "Plan must contain 1-13 experiments" });
  if (plan.some((item) => !containers.has(item.nodeId ?? "edge-a") || !faultById.has(item.faultType))) {
    return response.status(400).json({ error: "Plan contains an unknown node or fault type" });
  }
  response.status(202).json({ status: "accepted", count: plan.length });
  runBatch(plan).catch((error) => emitEvent({ type: "batch_failed", severity: "critical", message: error.message }));
});

async function runBatch(plan) {
  for (const item of plan) {
    const nodeId = item.nodeId ?? "edge-a";
    while (activeIncidents.has(nodeId) || injections.has(nodeId)) await sleep(1000);
    await startFaultInjection(item, "批量实验");
    while (injections.has(nodeId) || activeIncidents.has(nodeId)) await sleep(1000);
    await sleep(3000);
  }
  await emitEvent({ type: "batch_completed", severity: "success", message: "批量故障实验已完成" });
}

async function startFaultInjection(item, prefix = "故障实验开始") {
  const nodeId = item.nodeId ?? "edge-a";
  const faultType = item.faultType;
  const intensity = Number(item.intensity ?? 80);
  const durationMs = Number(item.durationMs ?? 45000);
  const injection = { nodeId, faultType, intensity, durationMs, injectedAt: nowIso(), injectedAtMs: Date.now() };
  injections.set(nodeId, injection);
  await emitEvent({
    nodeId,
    type: "experiment_started",
    severity: "warning",
    message: `${prefix}：${faultById.get(faultType)?.name ?? faultType}`,
    payload: injection,
  });
  if (["container_pause", "node_offline"].includes(faultType)) await recovery.injectDockerFault(nodeId, faultType);
  else recovery.publishCommand(nodeId, { action: "inject_fault", faultType, intensity, durationMs });
  return injection;
}

async function runScenario(scenario) {
  const targets = [...deviceTwins.values()].filter((device) => scenario.deviceOperation.selector === "all"
    || device.type === scenario.deviceOperation.selector);
  for (const device of targets) {
    mqttClient.publish(topics.deviceCommand(device.deviceId), JSON.stringify(scenario.deviceOperation.command), { qos: 1 });
  }
  await emitEvent({
    type: "scenario_started",
    severity: "warning",
    message: `跨层场景启动：${scenario.name}`,
    payload: { scenarioId: scenario.id, devices: targets.length, nodeFault: scenario.nodeFault },
  });
  await startFaultInjection({ ...scenario.nodeFault, durationMs: scenario.durationMs }, `场景演练 ${scenario.name}`);
  await sleep(scenario.durationMs);
  for (const device of targets) {
    mqttClient.publish(topics.deviceCommand(device.deviceId), JSON.stringify(scenario.recoveryOperation), { qos: 1 });
  }
  activeScenario = { ...activeScenario, state: "COMPLETED", completedAt: nowIso() };
  await emitEvent({
    type: "scenario_completed",
    severity: "success",
    message: `跨层场景完成：${scenario.name}`,
    payload: { scenarioId: scenario.id, devices: targets.length },
  });
}

app.use((error, _request, response, _next) => {
  console.error(error);
  response.status(500).json({ error: error.message });
});

wss.on("connection", (socket) => {
  socket.send(JSON.stringify({ type: "snapshot", data: publicSnapshot() }));
});

function broadcast(message) {
  const encoded = JSON.stringify(message);
  for (const socket of wss.clients) {
    if (socket.readyState === 1) socket.send(encoded);
  }
}

function publicSnapshot() {
  return {
    timestamp: nowIso(),
    mqttConnected: mqttClient.connected,
    nodes: [...nodes.values()].map((node) => ({ ...node, lastHeartbeatAgoMs: node.lastHeartbeat ? Date.now() - node.lastHeartbeat : null })),
    activeIncidents: [...activeIncidents.values()],
    injections: [...injections.values()],
    throughputPerMinute: processed.lastMinute.length,
    processedTotal: processed.total,
    processedByNode: processed.byNode,
    routing: dispatcher.snapshot(),
    deviceFleet: deviceFleetSummary(),
    activeScenario,
    statistics: db.statistics(),
  };
}

function deviceFleetSummary() {
  const now = Date.now();
  const devices = [...deviceTwins.values()];
  return {
    total: devices.length,
    online: devices.filter((device) => device.enabled && now - device.lastSeen < 6000).length,
    disabled: devices.filter((device) => !device.enabled).length,
    anomalous: devices.filter((device) => Boolean(device.anomaly || device.telemetry?.anomaly)).length,
    alerts: deviceAlerts.length,
    byType: Object.fromEntries(deviceTypes.map((type) => [type, devices.filter((device) => device.type === type).length])),
  };
}

function deviceFleetSnapshot() {
  const now = Date.now();
  return {
    timestamp: nowIso(),
    summary: deviceFleetSummary(),
    devices: [...deviceTwins.values()].map((device) => ({
      ...device,
      online: device.enabled && now - device.lastSeen < 6000,
      lastSeenAgoMs: device.lastSeen ? now - device.lastSeen : null,
    })),
    alerts: deviceAlerts,
  };
}

function buildExperimentReport() {
  const incidents = db.recentIncidents(1000);
  const completed = incidents.filter((incident) => incident.success != null);
  const recovered = completed.filter((incident) => incident.success);
  const covered = new Set(completed.map((incident) => incident.fault_type));
  const detectionValues = completed.map((incident) => incident.detection_ms).filter(Number.isFinite);
  const recoveryValues = recovered.map((incident) => incident.recovery_ms).filter(Number.isFinite);
  const successRate = completed.length ? recovered.length / completed.length : 0;
  const coverageRate = covered.size / faultCatalog.length;
  const p95DetectionMs = percentile(detectionValues, 0.95);
  const p95RecoveryMs = percentile(recoveryValues, 0.95);
  const routing = dispatcher.snapshot();
  const continuityRate = routing.routedTotal + routing.unroutedTotal > 0
    ? routing.routedTotal / (routing.routedTotal + routing.unroutedTotal)
    : 1;
  const components = {
    recoverySuccess: Math.round(successRate * 40),
    faultCoverage: Math.round(coverageRate * 25),
    recoverySpeed: Math.round(Math.max(0, 1 - (p95RecoveryMs ?? 18000) / 18000) * 20),
    messageContinuity: Math.round(continuityRate * 15),
  };
  const score = Object.values(components).reduce((sum, value) => sum + value, 0);

  return {
    generatedAt: nowIso(),
    project: "高校机房服务器集群故障注入与自愈仿真平台",
    score,
    grade: score >= 90 ? "优秀" : score >= 80 ? "良好" : score >= 70 ? "合格" : "待改进",
    formula: "恢复成功40分 + 故障覆盖25分 + P95恢复速度20分 + 消息连续性15分",
    components,
    metrics: {
      total: completed.length,
      recovered: recovered.length,
      successRate,
      coveredFaults: covered.size,
      totalFaults: faultCatalog.length,
      coverageRate,
      p95DetectionMs,
      p95RecoveryMs,
      continuityRate,
      routedTotal: routing.routedTotal,
      unroutedTotal: routing.unroutedTotal,
    },
    faultCoverage: faultCatalog.map((fault) => {
      const rows = completed.filter((incident) => incident.fault_type === fault.id);
      return {
        id: fault.id,
        name: fault.name,
        category: fault.category,
        tested: rows.length > 0,
        experiments: rows.length,
        recovered: rows.filter((incident) => incident.success).length,
        avgDetectionMs: average(rows.map((incident) => incident.detection_ms)),
        avgRecoveryMs: average(rows.filter((incident) => incident.success).map((incident) => incident.recovery_ms)),
      };
    }),
    nodeDistribution: { ...processed.byNode },
    incidents,
  };
}

function average(values) {
  const valid = values.filter(Number.isFinite);
  return valid.length ? Math.round(valid.reduce((sum, value) => sum + value, 0) / valid.length) : null;
}

function percentile(values, ratio) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

server.listen(port, "0.0.0.0", () => {
  console.log(`[manager] http://0.0.0.0:${port}`);
});
