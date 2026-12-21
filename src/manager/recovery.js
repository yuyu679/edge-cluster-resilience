import Docker from "dockerode";
import { sleep } from "../shared/utils.js";

export class RecoveryExecutor {
  constructor({ mqttClient, containers, socketPath = "/var/run/docker.sock", emitEvent }) {
    this.mqtt = mqttClient;
    this.containers = containers;
    this.docker = new Docker({ socketPath });
    this.emitEvent = emitEvent;
  }

  publishCommand(nodeId, command) {
    this.mqtt.publish(
      `campus/edge/${nodeId}/command`,
      JSON.stringify(command),
      { qos: 1 },
    );
  }

  publishRole(nodeId, role) {
    this.mqtt.publish(
      `campus/edge/${nodeId}/role`,
      JSON.stringify({ role }),
      { qos: 1, retain: true },
    );
  }

  async container(nodeId) {
    const name = this.containers.get(nodeId);
    if (!name) throw new Error(`No container mapping for ${nodeId}`);
    return this.docker.getContainer(name);
  }

  async injectDockerFault(nodeId, faultType) {
    const container = await this.container(nodeId);
    if (faultType === "container_pause") {
      await container.pause();
      return;
    }
    if (faultType === "node_offline") {
      await container.stop({ t: 1 });
      return;
    }
    throw new Error(`Unsupported Docker fault: ${faultType}`);
  }

  async recover(incident) {
    const { nodeId, faultType } = incident;
    let action = "clear_fault";

    if (["service_crash", "mqtt_disconnect", "node_offline"].includes(faultType)) {
      action = "restart_container";
      await this.activateBackup(nodeId);
      const container = await this.container(nodeId);
      const info = await container.inspect();
      if (info.State.Running) await container.restart({ t: 2 });
      else await container.start();
    } else if (faultType === "container_pause") {
      action = "unpause_container";
      await this.activateBackup(nodeId);
      const container = await this.container(nodeId);
      const info = await container.inspect();
      if (info.State.Paused) await container.unpause();
    } else if (["memory_leak", "service_hang"].includes(faultType)) {
      action = "restart_container";
      await this.activateBackup(nodeId);
      const container = await this.container(nodeId);
      await container.restart({ t: 2 });
    } else if (faultType === "cpu_overload") {
      action = "throttle_and_rebalance";
      await this.activateBackup(nodeId);
      this.publishCommand(nodeId, { action: "throttle" });
    } else if (faultType === "overheating") {
      action = "thermal_throttle_and_rebalance";
      await this.activateBackup(nodeId);
      this.publishCommand(nodeId, { action: "throttle" });
    } else if (["network_latency", "packet_loss"].includes(faultType)) {
      action = "traffic_failover";
      await this.activateBackup(nodeId);
      this.publishCommand(nodeId, { action: "clear_fault" });
      this.publishRole(nodeId, "standby");
    } else if (faultType === "disk_pressure") {
      action = "cleanup_disk";
      this.publishCommand(nodeId, { action: "cleanup_disk" });
    } else if (faultType === "dependency_failure") {
      action = "reset_dependency";
      this.publishCommand(nodeId, { action: "reset_dependency" });
    } else if (faultType === "config_corruption") {
      action = "rollback_config";
      this.publishCommand(nodeId, { action: "rollback_config" });
    } else {
      this.publishCommand(nodeId, { action: "clear_fault" });
    }

    await this.emitEvent({
      nodeId,
      type: "recovery_action",
      severity: "warning",
      message: `已执行恢复动作：${action}`,
      payload: { incidentId: incident.id, faultType, action },
    });
    return action;
  }

  async activateBackup(failedNodeId) {
    if (failedNodeId === "edge-c") return;
    this.publishRole("edge-c", "worker");
    await sleep(800);
  }

  async restoreTopology(recoveredNodeId) {
    if (recoveredNodeId === "edge-c") return;
    this.publishRole(recoveredNodeId, "worker");
    this.publishRole("edge-c", "standby");
    await this.emitEvent({
      nodeId: recoveredNodeId,
      type: "topology_restored",
      severity: "success",
      message: "主节点已重新纳管，备用节点恢复待机",
      payload: { recoveredNodeId, standbyNodeId: "edge-c" },
    });
  }
}
