const nodeParameter = { name: "nodeId", in: "path", required: true, schema: { type: "string", enum: ["edge-a", "edge-b", "edge-c"] } };
const deviceParameter = { name: "deviceId", in: "path", required: true, schema: { type: "string", example: "device-001" } };
const limitParameter = { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 1000, default: 120 } };

export const openApiSpec = {
  openapi: "3.0.3",
  info: {
    title: "EdgeResilience API",
    version: "1.1.0",
    description: "高校机房服务器集群故障注入、自愈控制、设备数字孪生与实验分析接口。",
  },
  servers: [{ url: "/", description: "当前运行实例" }],
  tags: [
    { name: "集群状态" },
    { name: "设备数字孪生" },
    { name: "故障实验" },
    { name: "实验分析" },
  ],
  paths: {
    "/api/health": {
      get: { tags: ["集群状态"], summary: "检查管理服务与 MQTT 连接", responses: { 200: { description: "服务健康" } } },
    },
    "/api/snapshot": {
      get: { tags: ["集群状态"], summary: "获取集群实时快照", responses: { 200: { description: "节点、吞吐、调度与活动故障" } } },
    },
    "/api/nodes/{nodeId}/history": {
      get: {
        tags: ["集群状态"], summary: "查询节点性能历史",
        parameters: [nodeParameter, limitParameter], responses: { 200: { description: "节点时序指标" } },
      },
    },
    "/api/devices": {
      get: { tags: ["设备数字孪生"], summary: "获取36台设备状态与最新遥测", responses: { 200: { description: "设备孪生和设备告警" } } },
    },
    "/api/devices/{deviceId}/history": {
      get: {
        tags: ["设备数字孪生"], summary: "查询设备遥测历史",
        parameters: [deviceParameter, limitParameter], responses: { 200: { description: "设备时序遥测" }, 404: { description: "设备不存在" } },
      },
    },
    "/api/devices/{deviceId}/command": {
      post: {
        tags: ["设备数字孪生"], summary: "通过 MQTT 下发设备控制命令",
        parameters: [deviceParameter],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/DeviceCommand" }, examples: {
          sampling: { summary: "切换高频采样", value: { action: "set_profile", profile: "turbo" } },
          anomaly: { summary: "注入温度异常", value: { action: "inject_anomaly", anomalyType: "temperature_spike", durationMs: 20000 } },
        } } } },
        responses: { 202: { description: "命令已进入 MQTT 消息总线" }, 400: { description: "命令参数无效" }, 404: { description: "设备不存在" } },
      },
    },
    "/api/faults": {
      get: { tags: ["故障实验"], summary: "获取13类集群故障目录", responses: { 200: { description: "故障定义、观测指标与恢复策略" } } },
    },
    "/api/scenarios": {
      get: { tags: ["故障实验"], summary: "获取跨层场景演练目录", responses: { 200: { description: "设备操作与节点故障联动方案" } } },
    },
    "/api/scenarios/{scenarioId}/run": {
      post: {
        tags: ["故障实验"], summary: "启动设备与服务器联动场景",
        parameters: [{ name: "scenarioId", in: "path", required: true, schema: { type: "string", enum: ["class_peak", "cooling_failure", "gateway_degradation"] } }],
        responses: { 202: { description: "场景已启动" }, 404: { description: "场景不存在" }, 409: { description: "已有场景运行或目标节点忙" } },
      },
    },
    "/api/faults/inject": {
      post: {
        tags: ["故障实验"], summary: "启动单项故障注入实验",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/FaultInjection" }, example: { nodeId: "edge-a", faultType: "cpu_overload", intensity: 85, durationMs: 45000 } } } },
        responses: { 202: { description: "实验已启动" }, 409: { description: "节点已有活动实验" } },
      },
    },
    "/api/experiments/batch": {
      post: {
        tags: ["故障实验"], summary: "提交1至13项批量实验计划",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["plan"], properties: { plan: { type: "array", minItems: 1, maxItems: 13, items: { $ref: "#/components/schemas/FaultInjection" } } } } } } },
        responses: { 202: { description: "批量计划已进入执行队列" }, 400: { description: "计划无效" } },
      },
    },
    "/api/incidents": {
      get: { tags: ["实验分析"], summary: "查询故障处置记录", parameters: [limitParameter], responses: { 200: { description: "检测和恢复生命周期" } } },
    },
    "/api/statistics": {
      get: { tags: ["实验分析"], summary: "获取 MTTD 与 MTTR 统计", responses: { 200: { description: "总体和分故障统计" } } },
    },
    "/api/report": {
      get: { tags: ["实验分析"], summary: "生成完整韧性实验报告", responses: { 200: { description: "评分、P95指标、覆盖矩阵和原始记录" } } },
    },
    "/api/exports/incidents.csv": {
      get: { tags: ["实验分析"], summary: "导出故障实验 CSV", responses: { 200: { description: "UTF-8 CSV 文件", content: { "text/csv": {} } } } },
    },
  },
  components: {
    schemas: {
      DeviceCommand: {
        type: "object", required: ["action"],
        properties: {
          action: { type: "string", enum: ["set_enabled", "set_profile", "inject_anomaly", "clear_anomaly"] },
          enabled: { type: "boolean" },
          profile: { type: "string", enum: ["eco", "normal", "turbo"] },
          anomalyType: { type: "string", enum: ["temperature_spike", "power_surge", "vibration_spike"] },
          durationMs: { type: "integer", minimum: 1000 },
        },
      },
      FaultInjection: {
        type: "object", required: ["nodeId", "faultType"],
        properties: {
          nodeId: { type: "string", enum: ["edge-a", "edge-b", "edge-c"] },
          faultType: { type: "string", example: "cpu_overload" },
          intensity: { type: "integer", minimum: 40, maximum: 100, default: 80 },
          durationMs: { type: "integer", minimum: 1000, default: 45000 },
        },
      },
    },
  },
};
