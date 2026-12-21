import assert from "node:assert/strict";
import test from "node:test";
import { scenarioById, scenarioCatalog } from "../src/manager/scenario-catalog.js";
import { faultById } from "../src/manager/fault-catalog.js";

test("cross-layer scenarios are complete and reference valid cluster faults", () => {
  assert.equal(scenarioCatalog.length, 3);
  assert.equal(scenarioById.size, scenarioCatalog.length);
  for (const scenario of scenarioCatalog) {
    assert.ok(scenario.id && scenario.name && scenario.description);
    assert.ok(scenario.durationMs >= 10000);
    assert.ok(faultById.has(scenario.nodeFault.faultType));
    assert.ok(scenario.deviceOperation.command.action);
    assert.ok(scenario.recoveryOperation.action);
  }
});
