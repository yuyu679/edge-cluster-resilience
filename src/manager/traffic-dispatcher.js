import { topics } from "../shared/topics.js";

export class TrafficDispatcher {
  constructor({ mqttClient, nodes, heartbeatTimeoutMs = 8000 }) {
    this.mqtt = mqttClient;
    this.nodes = nodes;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.cursor = 0;
    this.routedTotal = 0;
    this.unroutedTotal = 0;
    this.byNode = {};
    this.pending = [];
    this.maxPending = 5000;
  }

  activeWorkers(now = Date.now()) {
    return [...this.nodes.values()]
      .filter((node) => node.online
        && node.role === "worker"
        && node.lastHeartbeat > 0
        && now - node.lastHeartbeat <= this.heartbeatTimeoutMs)
      .sort((left, right) => left.nodeId.localeCompare(right.nodeId));
  }

  route(payload, allowQueue = true) {
    const workers = this.activeWorkers();
    if (workers.length === 0) {
      if (allowQueue && this.pending.length < this.maxPending) this.pending.push(payload);
      else this.unroutedTotal += 1;
      return null;
    }

    const target = workers[this.cursor % workers.length];
    this.cursor = (this.cursor + 1) % Number.MAX_SAFE_INTEGER;
    this.mqtt.publish(topics.work(target.nodeId), payload, { qos: 1 });
    this.routedTotal += 1;
    this.byNode[target.nodeId] = (this.byNode[target.nodeId] ?? 0) + 1;
    return target.nodeId;
  }

  flush() {
    if (this.activeWorkers().length === 0 || this.pending.length === 0) return 0;
    const queued = this.pending.splice(0);
    for (const payload of queued) this.route(payload, false);
    return queued.length;
  }

  snapshot() {
    return {
      activeWorkers: this.activeWorkers().map((node) => node.nodeId),
      routedTotal: this.routedTotal,
      unroutedTotal: this.unroutedTotal,
      queuedMessages: this.pending.length,
      routedByNode: { ...this.byNode },
    };
  }
}
