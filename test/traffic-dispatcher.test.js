import assert from "node:assert/strict";
import test from "node:test";
import { TrafficDispatcher } from "../src/manager/traffic-dispatcher.js";

function node(nodeId, role = "worker", online = true) {
  return { nodeId, role, online, lastHeartbeat: Date.now() };
}

test("dispatcher balances messages between active workers", () => {
  const published = [];
  const mqttClient = { publish: (...args) => published.push(args) };
  const nodes = new Map([
    ["edge-a", node("edge-a")],
    ["edge-b", node("edge-b")],
    ["edge-c", node("edge-c", "standby")],
  ]);
  const dispatcher = new TrafficDispatcher({ mqttClient, nodes });

  for (let index = 0; index < 6; index += 1) dispatcher.route(Buffer.from(`message-${index}`));

  assert.deepEqual(published.map(([topic]) => topic), [
    "campus/work/edge-a/telemetry",
    "campus/work/edge-b/telemetry",
    "campus/work/edge-a/telemetry",
    "campus/work/edge-b/telemetry",
    "campus/work/edge-a/telemetry",
    "campus/work/edge-b/telemetry",
  ]);
  assert.deepEqual(dispatcher.snapshot().routedByNode, { "edge-a": 3, "edge-b": 3 });
});

test("dispatcher removes stale nodes and admits an activated standby", () => {
  const published = [];
  const mqttClient = { publish: (topic) => published.push(topic) };
  const nodes = new Map([
    ["edge-a", { ...node("edge-a"), lastHeartbeat: Date.now() - 9000 }],
    ["edge-b", node("edge-b")],
    ["edge-c", node("edge-c", "worker")],
  ]);
  const dispatcher = new TrafficDispatcher({ mqttClient, nodes, heartbeatTimeoutMs: 8000 });

  dispatcher.route(Buffer.from("one"));
  dispatcher.route(Buffer.from("two"));

  assert.deepEqual(published, [
    "campus/work/edge-b/telemetry",
    "campus/work/edge-c/telemetry",
  ]);
  assert.deepEqual(dispatcher.snapshot().activeWorkers, ["edge-b", "edge-c"]);
});

test("dispatcher queues startup messages and flushes them when a worker appears", () => {
  const published = [];
  const standby = node("edge-c", "standby");
  const dispatcher = new TrafficDispatcher({
    mqttClient: { publish: (topic) => published.push(topic) },
    nodes: new Map([["edge-c", standby]]),
  });

  assert.equal(dispatcher.route(Buffer.from("message")), null);
  assert.equal(dispatcher.snapshot().queuedMessages, 1);
  standby.role = "worker";
  assert.equal(dispatcher.flush(), 1);
  assert.deepEqual(published, ["campus/work/edge-c/telemetry"]);
  assert.equal(dispatcher.snapshot().queuedMessages, 0);
  assert.equal(dispatcher.snapshot().unroutedTotal, 0);
});
