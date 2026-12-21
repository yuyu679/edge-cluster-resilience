export const topics = {
  deviceTelemetry: "campus/devices/+/telemetry",
  deviceStatus: "campus/devices/+/status",
  nodeMetrics: "campus/edge/+/metrics",
  nodeHeartbeat: "campus/edge/+/heartbeat",
  nodeEvent: "campus/edge/+/event",
  nodeResult: "campus/edge/+/result",
  processedTelemetry: "campus/processed/telemetry",
  work: (nodeId) => `campus/work/${nodeId}/telemetry`,
  deviceCommand: (deviceId) => `campus/devices/${deviceId}/command`,
  command: (nodeId) => `campus/edge/${nodeId}/command`,
  role: (nodeId) => `campus/edge/${nodeId}/role`,
};

export function nodeIdFromTopic(topic) {
  return topic.split("/")[2] ?? "unknown";
}
