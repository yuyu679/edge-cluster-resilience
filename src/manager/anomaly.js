import { IsolationForest } from "isolation-forest";

const featureNames = [
  "cpu", "memory", "disk", "temperature", "latencyMs",
  "packetLoss", "queueDepth", "errorRate", "droppedRate",
];

export class AnomalyDetector {
  constructor() {
    this.samples = new Map();
    this.models = new Map();
  }

  evaluate(metric) {
    const vector = this.vector(metric);
    const nodeSamples = this.samples.get(metric.nodeId) ?? [];

    if (!metric.fault && metric.status === "healthy") {
      nodeSamples.push(vector);
      if (nodeSamples.length > 300) nodeSamples.shift();
      this.samples.set(metric.nodeId, nodeSamples);
      if (nodeSamples.length >= 60 && nodeSamples.length % 20 === 0) {
        const model = new IsolationForest(80, Math.min(128, nodeSamples.length));
        model.fit(nodeSamples);
        this.models.set(metric.nodeId, model);
      }
    }

    const model = this.models.get(metric.nodeId);
    if (!model) return { score: null, anomalous: false, trained: nodeSamples.length };
    const score = model.predict([vector])[0];
    return { score, anomalous: score >= 0.64, trained: nodeSamples.length };
  }

  vector(metric) {
    return Object.fromEntries(featureNames.map((name) => [name, Number(metric[name] ?? 0)]));
  }
}

export function ruleViolations(metric) {
  const violations = [];
  if (metric.cpu >= 90) violations.push("cpu_overload");
  if (metric.memory >= 92) violations.push("memory_leak");
  if (metric.disk >= 94) violations.push("disk_pressure");
  if (metric.temperature >= 75) violations.push("overheating");
  if (metric.latencyMs >= 600 && metric.packetLoss < 0.35) violations.push("network_latency");
  if (metric.packetLoss >= 0.35) violations.push("packet_loss");
  if (metric.status === "hung") violations.push("service_hang");
  if (metric.dependencyStatus === "unavailable") violations.push("dependency_failure");
  if (metric.configStatus === "invalid") violations.push("config_corruption");
  return violations;
}

const diagnosticPriority = [
  "service_hang",
  "dependency_failure",
  "config_corruption",
  "packet_loss",
  "network_latency",
  "disk_pressure",
  "memory_leak",
  "overheating",
  "cpu_overload",
];

export function prioritizedViolations(metric, violations = ruleViolations(metric)) {
  if (metric.fault && violations.includes(metric.fault)) return [metric.fault];
  return [...violations].sort(
    (left, right) => diagnosticPriority.indexOf(left) - diagnosticPriority.indexOf(right),
  );
}
