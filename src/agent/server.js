import http from "node:http";
import mqtt from "mqtt";
import { topics } from "../shared/topics.js";
import { clamp, jitter, nowIso, safeJson, sleep } from "../shared/utils.js";

const config = {
  id: process.env.NODE_ID ?? "edge-a",
  name: process.env.NODE_NAME ?? "边缘节点",
  initialRole: process.env.NODE_ROLE ?? "worker",
  mqttUrl: process.env.MQTT_URL ?? "mqtt://localhost:1883",
  port: Number(process.env.HTTP_PORT ?? 9001),
  baseCpu: Number(process.env.BASE_CPU ?? 30),
  baseMemory: Number(process.env.BASE_MEMORY ?? 40),
  baseLatency: Number(process.env.BASE_LATENCY ?? 25),
};

const state = {
  role: config.initialRole === "standby" ? "standby" : "worker",
  fault: null,
  faultStartedAt: null,
  memoryLeak: 0,
  diskPressure: 0,
  processedTotal: 0,
  processedWindow: 0,
  droppedWindow: 0,
  acceptingTraffic: config.initialRole !== "standby",
  startedAt: Date.now(),
  lastCommand: null,
};

const client = mqtt.connect(config.mqttUrl, {
  clientId: `agent-${config.id}-${Math.random().toString(16).slice(2, 8)}`,
  clean: true,
  reconnectPeriod: 1000,
  will: {
    topic: `campus/edge/${config.id}/event`,
    payload: JSON.stringify({
      type: "unexpected_disconnect",
      nodeId: config.id,
      severity: "critical",
      timestamp: nowIso(),
    }),
    qos: 1,
    retain: false,
  },
});

const assignedWorkTopic = topics.work(config.id);

function publish(topic, payload, options = {}) {
  if (!client.connected) return;
  client.publish(topic, JSON.stringify(payload), { qos: 1, ...options });
}

function setTraffic(enabled) {
  if (enabled === state.acceptingTraffic) return;
  state.acceptingTraffic = enabled;
  if (enabled) {
    client.subscribe(assignedWorkTopic, { qos: 1 });
  } else {
    client.unsubscribe(assignedWorkTopic);
  }
}

function setRole(role) {
  state.role = role;
  setTraffic(role === "worker");
  publish(`campus/edge/${config.id}/event`, {
    type: "role_changed",
    nodeId: config.id,
    role,
    severity: "info",
    timestamp: nowIso(),
  });
}

client.on("connect", () => {
  client.subscribe([topics.command(config.id), topics.role(config.id)], { qos: 1 });
  if (state.role === "worker") client.subscribe(assignedWorkTopic, { qos: 1 });
  publish(`campus/edge/${config.id}/event`, {
    type: "node_started",
    nodeId: config.id,
    name: config.name,
    role: state.role,
    severity: "info",
    timestamp: nowIso(),
  });
});

client.on("message", async (topic, buffer) => {
  const payload = safeJson(buffer, {});

  if (topic === topics.command(config.id)) {
    await handleCommand(payload);
    return;
  }

  if (topic === topics.role(config.id)) {
    setRole(payload.role ?? "standby");
    return;
  }

  if (topic === assignedWorkTopic && state.role === "worker") {
    await processDeviceTelemetry(payload);
  }
});

async function processDeviceTelemetry(payload) {
  if (state.fault?.type === "network_latency" || state.fault?.type === "packet_loss") {
    await sleep(Math.max(100, state.fault.intensity * 8));
    const dropChance = state.fault.type === "packet_loss"
      ? Math.min(0.85, state.fault.intensity / 105)
      : Math.min(0.45, state.fault.intensity / 180);
    if (Math.random() < dropChance) {
      state.droppedWindow += 1;
      return;
    }
  }

  if (["service_crash", "service_hang", "dependency_failure"].includes(state.fault?.type)) {
    state.droppedWindow += 1;
    return;
  }

  const started = performance.now();
  const risk = Number(
    (payload.temperature * 0.35 + payload.power * 0.04 + payload.vibration * 4).toFixed(2),
  );
  state.processedTotal += 1;
  state.processedWindow += 1;

  publish(topics.processedTelemetry, {
    ...payload,
    processedBy: config.id,
    risk,
    processingMs: Number((performance.now() - started).toFixed(2)),
    timestamp: nowIso(),
  });
}

async function handleCommand(command) {
  state.lastCommand = { ...command, receivedAt: nowIso() };
  const action = command.action;

  if (action === "inject_fault") {
    state.fault = {
      type: command.faultType,
      intensity: Number(command.intensity ?? 70),
      durationMs: Number(command.durationMs ?? 45000),
    };
    state.faultStartedAt = Date.now();
    state.memoryLeak = 0;
    state.diskPressure = 0;
    publish(`campus/edge/${config.id}/event`, {
      type: "fault_injected",
      faultType: state.fault.type,
      intensity: state.fault.intensity,
      nodeId: config.id,
      severity: "warning",
      timestamp: nowIso(),
    });

    if (state.fault.type === "service_crash") {
      await sleep(600);
      process.exit(42);
    }

    if (state.fault.type === "mqtt_disconnect") {
      await sleep(600);
      client.options.reconnectPeriod = 0;
      client.end(true);
    }

    if (state.fault.durationMs > 0) {
      setTimeout(() => clearFault("duration_elapsed"), state.fault.durationMs).unref();
    }
  } else if (action === "clear_fault" || action === "restart_service") {
    clearFault(action);
  } else if (action === "throttle") {
    clearFault("throttled");
    config.baseCpu = Math.max(12, config.baseCpu - 10);
  } else if (action === "isolate") {
    clearFault("isolated");
    setRole("isolated");
  } else if (action === "activate") {
    clearFault("activated");
    setRole("worker");
  } else if (action === "standby") {
    clearFault("standby");
    setRole("standby");
  } else if (action === "cleanup_disk") {
    clearFault("disk_cleanup_completed");
  } else if (action === "rollback_config") {
    clearFault("config_rollback_completed");
  } else if (action === "reset_dependency") {
    clearFault("dependency_reset_completed");
  }

  publish(`campus/edge/${config.id}/result`, {
    nodeId: config.id,
    action,
    status: "accepted",
    timestamp: nowIso(),
  });
}

function clearFault(reason) {
  const previous = state.fault?.type ?? null;
  state.fault = null;
  state.faultStartedAt = null;
  state.memoryLeak = 0;
  state.diskPressure = 0;
  publish(`campus/edge/${config.id}/event`, {
    type: "fault_cleared",
    previousFault: previous,
    reason,
    nodeId: config.id,
    severity: "info",
    timestamp: nowIso(),
  });
}

function currentMetrics() {
  let cpu = jitter(config.baseCpu, 7);
  let memory = jitter(config.baseMemory, 4);
  let latency = jitter(config.baseLatency, 7);
  let temperature = 35 + cpu * 0.28 + jitter(0, 2);
  let packetLoss = Math.max(0, jitter(0.008, 0.008));
  let disk = jitter(42, 3);
  let queueDepth = Math.max(0, Math.round(jitter(4, 3)));
  let errorRate = Math.max(0, jitter(0.008, 0.006));
  let dependencyStatus = "healthy";
  let configStatus = "valid";
  let serviceStatus = "healthy";

  if (state.fault) {
    const level = state.fault.intensity;
    if (state.fault.type === "cpu_overload") {
      cpu = jitter(Math.min(99, 72 + level * 0.27), 3);
      latency += level * 5;
      temperature += level * 0.18;
    } else if (state.fault.type === "memory_leak") {
      state.memoryLeak = Math.min(58, state.memoryLeak + 1.4);
      memory = Math.min(99, config.baseMemory + state.memoryLeak);
      latency += state.memoryLeak * 4;
    } else if (state.fault.type === "network_latency") {
      latency += level * 10;
      packetLoss = Math.min(0.25, level / 400);
      queueDepth += Math.round(level * 1.8);
    } else if (state.fault.type === "packet_loss") {
      packetLoss = Math.min(0.9, level / 105);
      latency += level * 4;
      queueDepth += Math.round(level * 1.3);
    } else if (state.fault.type === "overheating") {
      temperature = jitter(70 + level * 0.25, 2);
      cpu += level * 0.12;
    } else if (state.fault.type === "disk_pressure") {
      state.diskPressure = Math.min(58, state.diskPressure + 1.8);
      disk = Math.min(99.8, 48 + state.diskPressure);
      latency += state.diskPressure * 6;
      errorRate += state.diskPressure / 300;
    } else if (state.fault.type === "service_hang") {
      latency = Math.max(2500, level * 35);
      queueDepth = Math.round(level * 3.5);
      errorRate = Math.min(1, level / 100);
      serviceStatus = "hung";
    } else if (state.fault.type === "dependency_failure") {
      dependencyStatus = "unavailable";
      latency = Math.max(1500, level * 22);
      errorRate = Math.min(1, 0.35 + level / 150);
      queueDepth = Math.round(level * 2.2);
      serviceStatus = "degraded";
    } else if (state.fault.type === "config_corruption") {
      configStatus = "invalid";
      errorRate = Math.min(1, 0.45 + level / 180);
      serviceStatus = "degraded";
    }
  }

  if (latency > 900 || memory > 96 || disk > 95 || errorRate > 0.2) {
    if (serviceStatus === "healthy") serviceStatus = "degraded";
  }

  const metrics = {
    nodeId: config.id,
    name: config.name,
    role: state.role,
    status: serviceStatus,
    cpu: Number(clamp(cpu, 0, 100).toFixed(2)),
    memory: Number(clamp(memory, 0, 100).toFixed(2)),
    disk: Number(clamp(disk, 0, 100).toFixed(2)),
    temperature: Number(clamp(temperature, 10, 110).toFixed(2)),
    latencyMs: Number(clamp(latency, 1, 5000).toFixed(2)),
    packetLoss: Number(clamp(packetLoss, 0, 1).toFixed(4)),
    queueDepth,
    errorRate: Number(clamp(errorRate, 0, 1).toFixed(4)),
    dependencyStatus,
    configStatus,
    processedRate: state.processedWindow,
    droppedRate: state.droppedWindow,
    processedTotal: state.processedTotal,
    fault: state.fault?.type ?? null,
    uptimeSec: Math.floor((Date.now() - state.startedAt) / 1000),
    timestamp: nowIso(),
  };

  state.processedWindow = 0;
  state.droppedWindow = 0;
  return metrics;
}

setInterval(() => {
  publish(`campus/edge/${config.id}/heartbeat`, {
    nodeId: config.id,
    role: state.role,
    timestamp: nowIso(),
  });
  publish(`campus/edge/${config.id}/metrics`, currentMetrics());
}, 1000).unref();

const httpServer = http.createServer((request, response) => {
  if (request.url === "/health") {
    const hung = state.fault?.type === "service_hang";
    response.writeHead(hung ? 503 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      status: hung ? "unhealthy" : "healthy",
      nodeId: config.id,
      role: state.role,
      fault: state.fault?.type ?? null,
    }));
    return;
  }

  response.writeHead(404);
  response.end("Not found");
});

httpServer.listen(config.port, "0.0.0.0", () => {
  console.log(`[agent:${config.id}] health endpoint on ${config.port}`);
});

function shutdown() {
  client.end(true, () => httpServer.close(() => process.exit(0)));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
