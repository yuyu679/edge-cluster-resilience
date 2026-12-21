export const scenarioCatalog = [
  {
    id: "class_peak",
    name: "实验课高峰流量",
    description: "36台设备切换为高频采样，同时对接入节点注入CPU过载，验证突发流量下的限流和备用分担。",
    durationMs: 30000,
    nodeFault: { nodeId: "edge-a", faultType: "cpu_overload", intensity: 88 },
    deviceOperation: { selector: "all", command: { action: "set_profile", profile: "turbo" } },
    recoveryOperation: { action: "set_profile", profile: "normal" },
  },
  {
    id: "cooling_failure",
    name: "机房制冷异常",
    description: "温湿度设备产生异常高温，同时计算节点模拟机柜过热，验证感知告警与服务迁移的跨层关联。",
    durationMs: 25000,
    nodeFault: { nodeId: "edge-b", faultType: "overheating", intensity: 90 },
    deviceOperation: { selector: "temperature", command: { action: "inject_anomaly", anomalyType: "temperature_spike", durationMs: 25000 } },
    recoveryOperation: { action: "clear_anomaly" },
  },
  {
    id: "gateway_degradation",
    name: "网关链路退化",
    description: "网关设备提高上报频率并叠加接入节点丢包，观察消息缺口、流量切换和业务连续性。",
    durationMs: 30000,
    nodeFault: { nodeId: "edge-a", faultType: "packet_loss", intensity: 82 },
    deviceOperation: { selector: "gateway", command: { action: "set_profile", profile: "turbo" } },
    recoveryOperation: { action: "set_profile", profile: "normal" },
  },
];

export const scenarioById = new Map(scenarioCatalog.map((scenario) => [scenario.id, scenario]));
