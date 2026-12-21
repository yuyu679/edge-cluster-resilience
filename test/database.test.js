import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ResilienceDatabase } from "../src/manager/database.js";

test("database persists incident lifecycle and aggregates recovery statistics", (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "resilience-test-"));
  const database = new ResilienceDatabase(path.join(directory, "test.db"));
  context.after(() => {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const incident = {
    id: "incident-1",
    nodeId: "edge-a",
    faultType: "cpu_overload",
    detector: "rule",
    state: "DETECTED",
    severity: "warning",
    injectedAt: "2026-01-01T00:00:00.000Z",
    detectedAt: "2026-01-01T00:00:02.000Z",
    detectionMs: 2000,
    details: {},
  };
  database.createIncident(incident);
  Object.assign(incident, {
    state: "RECOVERED",
    recoveredAt: "2026-01-01T00:00:07.000Z",
    recoveryMs: 5000,
    action: "throttle_and_rebalance",
    success: true,
  });
  database.updateIncident(incident);

  const [saved] = database.recentIncidents(10);
  assert.equal(saved.state, "RECOVERED");
  assert.equal(saved.success, true);
  assert.equal(saved.action, "throttle_and_rebalance");
  assert.deepEqual(database.statistics(), {
    total: 1,
    recovered: 1,
    avg_recovery_ms: 5000,
    avg_detection_ms: 2000,
    byFault: [{ fault_type: "cpu_overload", total: 1, recovered: 1, avg_detection_ms: 2000, avg_recovery_ms: 5000 }],
  });

  database.saveDeviceTelemetry({
    deviceId: "device-001",
    timestamp: "2026-01-01T00:00:08.000Z",
    type: "temperature",
    zone: "lab-1",
    profile: "normal",
    temperature: 25.5,
    humidity: 48,
    power: 120,
    vibration: 0.8,
    anomaly: null,
  }, "edge-a");
  const [telemetry] = database.deviceHistory("device-001", 10);
  assert.equal(telemetry.device_id, "device-001");
  assert.equal(telemetry.assigned_node, "edge-a");
  assert.equal(telemetry.temperature, 25.5);
});
