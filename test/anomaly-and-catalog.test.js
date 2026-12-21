import assert from "node:assert/strict";
import test from "node:test";
import { prioritizedViolations, ruleViolations } from "../src/manager/anomaly.js";
import { faultById, faultCatalog } from "../src/manager/fault-catalog.js";

function healthyMetric(overrides = {}) {
  return {
    cpu: 35,
    memory: 45,
    disk: 40,
    temperature: 48,
    latencyMs: 30,
    packetLoss: 0.01,
    status: "healthy",
    dependencyStatus: "healthy",
    configStatus: "valid",
    ...overrides,
  };
}

test("rule detector maps every metric fault to its catalogue id", () => {
  const cases = [
    [{ cpu: 95 }, "cpu_overload"],
    [{ memory: 94 }, "memory_leak"],
    [{ disk: 96 }, "disk_pressure"],
    [{ temperature: 82 }, "overheating"],
    [{ latencyMs: 1200 }, "network_latency"],
    [{ packetLoss: 0.5 }, "packet_loss"],
    [{ status: "hung" }, "service_hang"],
    [{ dependencyStatus: "unavailable" }, "dependency_failure"],
    [{ configStatus: "invalid" }, "config_corruption"],
  ];

  for (const [overrides, expected] of cases) {
    assert.ok(ruleViolations(healthyMetric(overrides)).includes(expected), expected);
  }
});

test("fault catalogue contains thirteen complete and unique experiments", () => {
  assert.equal(faultCatalog.length, 13);
  assert.equal(faultById.size, faultCatalog.length);
  for (const fault of faultCatalog) {
    assert.ok(fault.id && fault.name && fault.category);
    assert.ok(fault.description && fault.observable && fault.recovery);
    assert.ok(fault.defaultIntensity >= 40 && fault.defaultIntensity <= 100);
  }
});

test("explicit fault identity wins over correlated symptoms", () => {
  const dependency = healthyMetric({
    fault: "dependency_failure",
    latencyMs: 1800,
    dependencyStatus: "unavailable",
  });
  assert.deepEqual(prioritizedViolations(dependency), ["dependency_failure"]);

  const hung = healthyMetric({ fault: "service_hang", latencyMs: 3000, status: "hung" });
  assert.deepEqual(prioritizedViolations(hung), ["service_hang"]);
});
