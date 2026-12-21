import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export class ResilienceDatabase {
  constructor(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.migrate();
    this.statements = {
      insertMetric: this.db.prepare(`
        INSERT INTO metrics (
          node_id, timestamp, cpu, memory, disk, temperature, latency_ms,
          packet_loss, queue_depth, error_rate, processed_rate, dropped_rate,
          role, status, fault, anomaly_score
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertEvent: this.db.prepare(`
        INSERT INTO events (timestamp, node_id, type, severity, message, payload)
        VALUES (?, ?, ?, ?, ?, ?)
      `),
      insertIncident: this.db.prepare(`
        INSERT INTO incidents (
          id, node_id, fault_type, detector, state, severity, injected_at,
          detected_at, recovered_at, detection_ms, recovery_ms, action, success, details
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updateIncident: this.db.prepare(`
        UPDATE incidents SET state=?, recovered_at=?, recovery_ms=?, action=?, success=?, details=?
        WHERE id=?
      `),
      insertDeviceTelemetry: this.db.prepare(`
        INSERT INTO device_telemetry (
          device_id, timestamp, type, zone, profile, temperature, humidity,
          power, vibration, anomaly, assigned_node
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
    };
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        cpu REAL, memory REAL, disk REAL, temperature REAL, latency_ms REAL,
        packet_loss REAL, queue_depth INTEGER, error_rate REAL,
        processed_rate INTEGER, dropped_rate INTEGER,
        role TEXT, status TEXT, fault TEXT, anomaly_score REAL
      );
      CREATE INDEX IF NOT EXISTS idx_metrics_node_time ON metrics(node_id, timestamp DESC);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        node_id TEXT,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        message TEXT NOT NULL,
        payload TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_time ON events(timestamp DESC);

      CREATE TABLE IF NOT EXISTS incidents (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        fault_type TEXT NOT NULL,
        detector TEXT NOT NULL,
        state TEXT NOT NULL,
        severity TEXT NOT NULL,
        injected_at TEXT,
        detected_at TEXT NOT NULL,
        recovered_at TEXT,
        detection_ms INTEGER,
        recovery_ms INTEGER,
        action TEXT,
        success INTEGER,
        details TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_incidents_detected ON incidents(detected_at DESC);

      CREATE TABLE IF NOT EXISTS device_telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        type TEXT, zone TEXT, profile TEXT,
        temperature REAL, humidity REAL, power REAL, vibration REAL,
        anomaly TEXT, assigned_node TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_device_telemetry_device_time
        ON device_telemetry(device_id, id DESC);
    `);
  }

  saveMetric(metric, anomalyScore = null) {
    this.statements.insertMetric.run(
      metric.nodeId, metric.timestamp, metric.cpu, metric.memory, metric.disk,
      metric.temperature, metric.latencyMs, metric.packetLoss, metric.queueDepth,
      metric.errorRate, metric.processedRate, metric.droppedRate, metric.role,
      metric.status, metric.fault, anomalyScore,
    );
  }

  addEvent(event) {
    this.statements.insertEvent.run(
      event.timestamp, event.nodeId ?? null, event.type, event.severity ?? "info",
      event.message, JSON.stringify(event.payload ?? {}),
    );
  }

  createIncident(incident) {
    this.statements.insertIncident.run(
      incident.id, incident.nodeId, incident.faultType, incident.detector,
      incident.state, incident.severity, incident.injectedAt ?? null,
      incident.detectedAt, incident.recoveredAt ?? null, incident.detectionMs ?? null,
      incident.recoveryMs ?? null, incident.action ?? null,
      incident.success == null ? null : Number(incident.success),
      JSON.stringify(incident.details ?? {}),
    );
  }

  updateIncident(incident) {
    this.statements.updateIncident.run(
      incident.state, incident.recoveredAt ?? null, incident.recoveryMs ?? null,
      incident.action ?? null, incident.success == null ? null : Number(incident.success),
      JSON.stringify(incident.details ?? {}), incident.id,
    );
  }

  saveDeviceTelemetry(telemetry, assignedNode = null) {
    this.statements.insertDeviceTelemetry.run(
      telemetry.deviceId, telemetry.timestamp, telemetry.type, telemetry.zone,
      telemetry.profile ?? "normal", telemetry.temperature, telemetry.humidity,
      telemetry.power, telemetry.vibration, telemetry.anomaly ?? null, assignedNode,
    );
  }

  deviceHistory(deviceId, limit = 120) {
    return this.db.prepare(`
      SELECT * FROM device_telemetry WHERE device_id=? ORDER BY id DESC LIMIT ?
    `).all(deviceId, limit).reverse().map((row) => ({ ...row }));
  }

  recentEvents(limit = 80) {
    return this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit).map(parsePayload);
  }

  recentIncidents(limit = 50) {
    return this.db.prepare("SELECT * FROM incidents ORDER BY detected_at DESC LIMIT ?").all(limit).map(parseDetails);
  }

  history(nodeId, limit = 120) {
    return this.db.prepare(`
      SELECT * FROM metrics WHERE node_id=? ORDER BY id DESC LIMIT ?
    `).all(nodeId, limit).reverse();
  }

  statistics() {
    const totals = { ...this.db.prepare(`
      SELECT COUNT(*) AS total,
        SUM(CASE WHEN success=1 THEN 1 ELSE 0 END) AS recovered,
        AVG(CASE WHEN success=1 THEN recovery_ms END) AS avg_recovery_ms,
        AVG(detection_ms) AS avg_detection_ms
      FROM incidents
    `).get() };
    const byFault = this.db.prepare(`
      SELECT fault_type, COUNT(*) AS total,
        SUM(CASE WHEN success=1 THEN 1 ELSE 0 END) AS recovered,
        AVG(detection_ms) AS avg_detection_ms,
        AVG(CASE WHEN success=1 THEN recovery_ms END) AS avg_recovery_ms
      FROM incidents GROUP BY fault_type ORDER BY total DESC
    `).all().map((row) => ({ ...row }));
    return { ...totals, byFault };
  }

  prune() {
    this.db.exec(`
      DELETE FROM metrics WHERE id NOT IN (SELECT id FROM metrics ORDER BY id DESC LIMIT 50000);
      DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 5000);
      DELETE FROM device_telemetry WHERE id NOT IN (
        SELECT id FROM device_telemetry ORDER BY id DESC LIMIT 100000
      );
    `);
  }

  close() {
    this.db.close();
  }
}

function parsePayload(row) {
  return { ...row, payload: JSON.parse(row.payload || "{}") };
}

function parseDetails(row) {
  return { ...row, success: row.success == null ? null : Boolean(row.success), details: JSON.parse(row.details || "{}") };
}
