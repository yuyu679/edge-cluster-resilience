const state = {
  snapshot: null,
  faults: [],
  events: [],
  incidents: [],
  report: null,
  scenarios: [],
  deviceFleet: null,
  selectedDeviceId: "device-001",
  deviceChart: null,
  metricsChart: null,
  faultChart: null,
  socket: null,
};

const titles = {
  overview: "集群总览",
  devices: "设备态势",
  experiments: "故障实验台",
  incidents: "告警与自愈",
  analytics: "实验分析",
};

document.addEventListener("DOMContentLoaded", async () => {
  lucide.createIcons();
  bindNavigation();
  bindControls();
  const initialView = new URLSearchParams(location.search).get("view");
  if (titles[initialView]) switchView(initialView);
  updateClock();
  setInterval(updateClock, 1000);
  connectWebSocket();
  loadFaultsWithRetry();
  refreshAll();
  setInterval(refreshAll, 10000);
  setInterval(refreshDevices, 2500);
});

async function loadFaultsWithRetry() {
  try {
    await loadFaults();
  } catch {
    setTimeout(loadFaultsWithRetry, 2000);
  }
}

function bindNavigation() {
  document.querySelectorAll("[data-view]").forEach((button) => {
    button.addEventListener("click", () => switchView(button.dataset.view));
  });
  document.querySelectorAll("[data-view-jump]").forEach((button) => {
    button.addEventListener("click", () => switchView(button.dataset.viewJump));
  });
}

function switchView(view) {
  document.querySelectorAll(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.view === view));
  document.querySelectorAll(".view").forEach((section) => section.classList.toggle("active", section.id === `view-${view}`));
  document.querySelector("#view-title").textContent = titles[view];
  if (view === "analytics") renderAnalytics();
  if (view === "devices") refreshDevices();
}

function bindControls() {
  document.querySelector("#refresh-button").addEventListener("click", refreshAll);
  document.querySelector("#fault-intensity").addEventListener("input", (event) => {
    document.querySelector("#intensity-value").value = `${event.target.value}%`;
  });
  document.querySelector("#fault-type").addEventListener("change", updateFaultDescription);
  document.querySelector("#chart-node").addEventListener("change", loadHistory);
  document.querySelector("#fault-form").addEventListener("submit", submitFault);
  document.querySelector("#batch-button").addEventListener("click", runBatch);
  document.querySelector("#export-csv").addEventListener("click", () => {
    window.location.href = "/api/exports/incidents.csv";
  });
  document.querySelector("#export-report").addEventListener("click", exportReport);
  document.querySelector("#device-type-filter").addEventListener("change", renderDeviceFleet);
  document.querySelector("#device-zone-filter").addEventListener("change", renderDeviceFleet);
  document.querySelector("#device-toggle").addEventListener("click", toggleSelectedDevice);
  document.querySelectorAll("[data-profile]").forEach((button) => button.addEventListener("click", () => {
    sendDeviceCommand({ action: "set_profile", profile: button.dataset.profile });
  }));
  document.querySelectorAll("[data-anomaly]").forEach((button) => button.addEventListener("click", () => {
    sendDeviceCommand({ action: "inject_anomaly", anomalyType: button.dataset.anomaly, durationMs: 20000 });
  }));
}

async function refreshAll() {
  try {
    const [snapshot, events, incidents, report, scenarios] = await Promise.all([
      api("/api/snapshot"), api("/api/events?limit=100"), api("/api/incidents?limit=60"), api("/api/report"), api("/api/scenarios"),
    ]);
    state.snapshot = snapshot;
    state.events = events;
    state.incidents = incidents;
    state.report = report;
    state.scenarios = scenarios;
    renderAll();
  } catch (error) {
    toast(`无法连接管理服务：${error.message}`);
  }
}

async function loadFaults() {
  state.faults = await api("/api/faults");
  const select = document.querySelector("#fault-type");
  select.innerHTML = state.faults.map((fault) => `<option value="${fault.id}">${fault.category} · ${fault.name}</option>`).join("");
  updateFaultDescription();
  renderFaultLibrary();
}

function connectWebSocket() {
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  state.socket = new WebSocket(`${protocol}://${location.host}/ws`);
  state.socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "snapshot") {
      state.snapshot = message.data;
      renderSnapshot();
    } else if (message.type === "event") {
      state.events.unshift(message.data);
      state.events = state.events.slice(0, 100);
      renderEvents();
      toast(message.data.message);
    }
  });
  state.socket.addEventListener("close", () => setTimeout(connectWebSocket, 2000));
}

function renderAll() {
  renderSnapshot();
  renderEvents();
  renderActiveIncidents();
  renderAnalytics();
  renderTopology();
  renderScenarios();
  loadHistory();
}

async function refreshDevices() {
  try {
    state.deviceFleet = await api("/api/devices");
    renderDeviceFleet();
  } catch { /* Device simulator or manager may still be starting. */ }
}

function renderDeviceFleet() {
  const fleet = state.deviceFleet;
  if (!fleet) return;
  text("device-total", fleet.summary.total);
  text("device-online", fleet.summary.online);
  text("device-disabled", fleet.summary.disabled);
  text("device-alert-count", fleet.summary.alerts);
  const type = document.querySelector("#device-type-filter").value;
  const zone = document.querySelector("#device-zone-filter").value;
  const devices = fleet.devices.filter((device) => (type === "all" || device.type === type) && (zone === "all" || device.zone === zone));
  document.querySelector("#device-table").innerHTML = devices.map((device) => `<tr class="${device.deviceId === state.selectedDeviceId ? "selected" : ""}" data-device-id="${device.deviceId}">
    <td><strong>${device.deviceId}</strong><small>${deviceTypeName(device.type)}</small></td>
    <td>${device.zone.replace("lab-", "实验室 ")}</td>
    <td>${profileName(device.profile)}</td>
    <td>${primaryReading(device)}</td>
    <td>${device.assignedNode ?? "--"}</td>
    <td><span class="device-status ${device.enabled ? device.online ? "online" : "offline" : "disabled"}">${device.enabled ? device.online ? "在线" : "离线" : "停用"}</span></td>
  </tr>`).join("") || `<tr><td colspan="6">没有符合筛选条件的设备</td></tr>`;
  document.querySelectorAll("[data-device-id]").forEach((row) => row.addEventListener("click", () => {
    state.selectedDeviceId = row.dataset.deviceId;
    renderDeviceFleet();
  }));
  renderSelectedDevice();
  renderDeviceAlerts();
}

function renderSelectedDevice() {
  const device = state.deviceFleet?.devices.find((item) => item.deviceId === state.selectedDeviceId);
  if (!device) return;
  const telemetry = device.telemetry ?? {};
  text("device-detail-name", device.deviceId);
  text("device-detail-meta", `${deviceTypeName(device.type)} · ${device.zone.replace("lab-", "实验室 ")} · ${device.assignedNode ?? "等待调度"}`);
  text("device-detail-state", device.enabled ? device.online ? "在线" : "离线" : "已停用");
  document.querySelector("#device-detail-state").className = `health-label ${device.online ? "healthy" : "offline"}`;
  document.querySelector("#device-reading-grid").innerHTML = [
    ["温度", `${number(telemetry.temperature)} °C`],
    ["湿度", `${number(telemetry.humidity)} %`],
    ["功率", `${number(telemetry.power)} W`],
    ["振动", `${number(telemetry.vibration)} g`],
  ].map(([label, value]) => `<div><span>${label}</span><strong>${value}</strong></div>`).join("");
  document.querySelectorAll("[data-profile]").forEach((button) => button.classList.toggle("active", button.dataset.profile === device.profile));
  document.querySelector("#device-toggle span").textContent = device.enabled ? "停用设备" : "启用设备";
  loadDeviceHistory(device);
}

async function loadDeviceHistory(device) {
  try {
    const rows = await api(`/api/devices/${device.deviceId}/history?limit=90`);
    let datasets;
    if (device.type === "power") {
      datasets = [deviceDataset("功率 W", rows, "power", "#2d6f9f"), deviceDataset("温度 °C", rows, "temperature", "#d28525")];
    } else if (device.type === "vibration") {
      datasets = [deviceDataset("振动 g", rows, "vibration", "#bb3c3c"), deviceDataset("温度 °C", rows, "temperature", "#d28525")];
    } else {
      datasets = [deviceDataset("温度 °C", rows, "temperature", "#d28525"), deviceDataset("湿度 %", rows, "humidity", "#2d6f9f")];
    }
    if (state.deviceChart) state.deviceChart.destroy();
    state.deviceChart = new Chart(document.querySelector("#device-chart"), {
      type: "line",
      data: { labels: rows.map((row) => formatChartTime(row.timestamp)), datasets },
      options: chartOptions(),
    });
  } catch { /* History is empty while the simulator starts. */ }
}

function deviceDataset(label, rows, key, color) {
  return { label, data: rows.map((row) => row[key]), borderColor: color, backgroundColor: "transparent", tension: .25, pointRadius: 0 };
}

function renderDeviceAlerts() {
  const alerts = state.deviceFleet?.alerts ?? [];
  document.querySelector("#device-alerts").innerHTML = alerts.slice(0, 8).map((alert) => `<div class="device-alert">
    <i data-lucide="triangle-alert"></i><div><strong>${alert.deviceId} · ${alert.name}</strong><span>${alert.zone.replace("lab-", "实验室 ")} · ${alert.assignedNode ?? "未分配"}</span></div><time>${formatTime(alert.timestamp)}</time>
  </div>`).join("") || empty("暂无设备级告警");
  lucide.createIcons();
}

async function toggleSelectedDevice() {
  const device = state.deviceFleet?.devices.find((item) => item.deviceId === state.selectedDeviceId);
  if (!device) return;
  await sendDeviceCommand({ action: "set_enabled", enabled: !device.enabled });
}

async function sendDeviceCommand(command) {
  if (!state.selectedDeviceId) return;
  try {
    await api(`/api/devices/${state.selectedDeviceId}/command`, { method: "POST", body: JSON.stringify(command) });
    toast(`设备命令已下发：${state.selectedDeviceId}`);
    setTimeout(refreshDevices, 500);
  } catch (error) { toast(error.message); }
}

function deviceTypeName(type) { return ({ temperature: "温湿度传感器", power: "电力传感器", vibration: "振动传感器", gateway: "边缘网关" })[type] ?? type; }
function profileName(profile) { return ({ eco: "节能", normal: "标准", turbo: "高频" })[profile] ?? profile; }
function primaryReading(device) {
  const reading = device.telemetry ?? {};
  if (device.type === "power") return `${number(reading.power)} W`;
  if (device.type === "vibration") return `${number(reading.vibration)} g`;
  if (device.type === "gateway") return `${device.messages} 条`;
  return `${number(reading.temperature)} °C`;
}

function renderSnapshot() {
  if (!state.snapshot) return;
  const nodes = state.snapshot.nodes ?? [];
  const online = nodes.filter((node) => node.online).length;
  const healthy = nodes.filter((node) => node.health === "healthy").length;
  const stats = state.snapshot.statistics ?? {};
  const successRate = stats.total ? Math.round((stats.recovered / stats.total) * 100) : null;

  text("mqtt-status", state.snapshot.mqttConnected ? "已连接" : "已断开");
  document.querySelector("#mqtt-status .status-dot")?.classList.toggle("online", state.snapshot.mqttConnected);
  text("online-count", `${online} / 3`);
  text("throughput-side", `${state.snapshot.throughputPerMinute ?? 0} / min`);
  text("metric-online", online);
  text("metric-healthy", healthy);
  text("metric-throughput", state.snapshot.throughputPerMinute ?? 0);
  text("metric-success", successRate == null ? "--" : `${successRate}%`);
  text("metric-recovery", stats.avg_recovery_ms ? formatMs(stats.avg_recovery_ms) : "--");
  renderNodes(nodes);
  renderActiveIncidents();
  renderTopology();
  renderScenarios();
}

function renderScenarios() {
  const active = state.snapshot?.activeScenario;
  text("scenario-state", active ? `${active.name} · ${active.state === "RUNNING" ? "运行中" : "已完成"}` : "等待启动");
  document.querySelector("#scenario-state")?.classList.toggle("warning", Boolean(active));
  const icons = { class_peak: "gauge", cooling_failure: "thermometer-sun", gateway_degradation: "wifi-off" };
  document.querySelector("#scenario-grid").innerHTML = state.scenarios.map((scenario) => `<article class="scenario-card ${active?.id === scenario.id ? "running" : ""}">
    <div class="scenario-icon"><i data-lucide="${icons[scenario.id] ?? "workflow"}"></i></div>
    <div><h3>${scenario.name}</h3><p>${scenario.description}</p><small>${scenario.nodeFault.nodeId} · ${Math.round(scenario.durationMs / 1000)}秒</small></div>
    <button data-scenario="${scenario.id}" ${active ? "disabled" : ""} title="启动场景"><i data-lucide="play"></i></button>
  </article>`).join("");
  document.querySelectorAll("[data-scenario]").forEach((button) => button.addEventListener("click", () => runScenario(button.dataset.scenario)));
  lucide.createIcons();
}

async function runScenario(scenarioId) {
  try {
    await api(`/api/scenarios/${scenarioId}/run`, { method: "POST", body: "{}" });
    toast("跨层场景已启动，设备与集群状态正在联动");
    switchView("incidents");
  } catch (error) { toast(error.message); }
}

function renderTopology() {
  const snapshot = state.snapshot;
  if (!snapshot) return;
  const nodeMap = new Map((snapshot.nodes ?? []).map((node) => [node.nodeId, node]));
  const activeIncident = snapshot.activeIncidents?.find((incident) => !["RECOVERED", "FAILED"].includes(incident.state));
  const takeover = (snapshot.routing?.activeWorkers ?? []).includes("edge-c");
  text("topology-mode", activeIncident ? `自愈中 · ${stateName(activeIncident.state)}` : takeover ? "备用接管" : "正常调度");
  const topologyMode = document.querySelector("#topology-mode");
  topologyMode.classList.toggle("warning", Boolean(activeIncident || takeover));
  const topologyNodes = ["edge-a", "edge-b", "edge-c"].map((nodeId) => {
    const node = nodeMap.get(nodeId) ?? { nodeId, online: false, health: "offline", role: "standby" };
    const receiving = snapshot.routing?.activeWorkers?.includes(nodeId);
    const routed = snapshot.routing?.routedByNode?.[nodeId] ?? 0;
    return `<div class="topology-node ${node.health} ${receiving ? "receiving" : ""}">
      <i data-lucide="server"></i><div><strong>${nodeId.toUpperCase()}</strong><span>${roleName(node.role)} · ${node.online ? "在线" : "离线"}</span></div><b>${routed.toLocaleString("zh-CN")}</b>
    </div>`;
  }).join("");
  document.querySelector("#topology-map").innerHTML = `
    <div class="topology-stage source-stage"><div class="topology-symbol"><i data-lucide="radio-tower"></i></div><strong>36台虚拟设备</strong><span>环境 / 电力 / 振动</span></div>
    <div class="flow-link"><i></i><span>MQTT QoS 1</span></div>
    <div class="topology-stage"><div class="topology-symbol broker"><i data-lucide="messages-square"></i></div><strong>消息总线</strong><span>${snapshot.mqttConnected ? "Broker 已连接" : "Broker 断开"}</span></div>
    <div class="flow-link"><i></i><span>遥测订阅</span></div>
    <div class="topology-stage"><div class="topology-symbol manager"><i data-lucide="route"></i></div><strong>自愈控制面</strong><span>检测 · 调度 · 验证</span></div>
    <div class="flow-link"><i></i><span>动态分流</span></div>
    <div class="topology-targets">${topologyNodes}</div>`;
  lucide.createIcons();
}

function renderNodes(nodes) {
  const order = ["edge-a", "edge-b", "edge-c"];
  const map = new Map(nodes.map((node) => [node.nodeId, node]));
  document.querySelector("#cluster-grid").innerHTML = order.map((nodeId) => {
    const node = map.get(nodeId) ?? { nodeId, name: nodeId, online: false, health: "offline", metric: {} };
    const metric = node.metric ?? {};
    const health = node.online ? node.health : "offline";
    const healthText = { healthy: "运行正常", warning: "检测异常", recovering: "正在恢复", offline: "节点离线", unknown: "等待上报" }[health] ?? health;
    return `<article class="node-card ${health}">
      <div class="node-head"><div class="node-title"><div class="node-icon"><i data-lucide="server"></i></div><div><h3>${escapeHtml(node.name)}</h3><p>${node.nodeId} · ${roleName(node.role)}</p></div></div><span class="health-label">${healthText}</span></div>
      <div class="node-metrics">
        ${metricBlock("CPU", metric.cpu, "%")}${metricBlock("内存", metric.memory, "%")}
        ${metricBlock("磁盘", metric.disk, "%")}${metricBlock("温度", metric.temperature, "°C", 100)}
      </div>
      <div class="node-foot"><span>延迟 ${number(metric.latencyMs)} ms</span><span>丢包 ${percent(metric.packetLoss)}</span><span>处理 ${metric.processedRate ?? 0}/s</span></div>
    </article>`;
  }).join("");
  lucide.createIcons();
}

function metricBlock(label, value = 0, unit = "", max = 100) {
  const numeric = Number(value ?? 0);
  return `<div class="node-metric"><span>${label}<strong>${number(numeric)}${unit}</strong></span><div class="bar"><i style="width:${Math.min(100, numeric / max * 100)}%"></i></div></div>`;
}

function renderFaultLibrary() {
  document.querySelector("#fault-library").innerHTML = state.faults.map((fault) => `<article class="fault-item">
    <div class="fault-item-head"><h3>${fault.name}</h3><span class="category-label">${fault.category}</span></div>
    <p>${fault.description}</p><small>恢复：${fault.recovery}</small>
    <button class="select-fault" data-fault="${fault.id}">选择此故障</button>
  </article>`).join("");
  document.querySelectorAll("[data-fault]").forEach((button) => button.addEventListener("click", () => {
    document.querySelector("#fault-type").value = button.dataset.fault;
    updateFaultDescription();
    document.querySelector("#fault-form").scrollIntoView({ behavior: "smooth", block: "center" });
  }));
}

function updateFaultDescription() {
  const fault = state.faults.find((item) => item.id === document.querySelector("#fault-type").value);
  if (!fault) return;
  document.querySelector("#fault-intensity").value = fault.defaultIntensity;
  document.querySelector("#intensity-value").value = `${fault.defaultIntensity}%`;
  document.querySelector("#fault-description").innerHTML = `<strong>${fault.description}</strong><br>观测指标：${fault.observable}<br>预期恢复：${fault.recovery}`;
}

async function submitFault(event) {
  event.preventDefault();
  const payload = {
    nodeId: document.querySelector("#fault-node").value,
    faultType: document.querySelector("#fault-type").value,
    intensity: Number(document.querySelector("#fault-intensity").value),
    durationMs: Number(document.querySelector("#fault-duration").value),
  };
  try {
    await api("/api/faults/inject", { method: "POST", body: JSON.stringify(payload) });
    toast("故障实验已启动，系统开始观测和诊断");
    switchView("incidents");
  } catch (error) { toast(error.message); }
}

async function runBatch() {
  const plan = [
    { nodeId: "edge-a", faultType: "cpu_overload", intensity: 84 },
    { nodeId: "edge-b", faultType: "memory_leak", intensity: 90, durationMs: 60000 },
    { nodeId: "edge-a", faultType: "disk_pressure", intensity: 90, durationMs: 60000 },
    { nodeId: "edge-b", faultType: "service_crash", intensity: 100 },
    { nodeId: "edge-a", faultType: "service_hang", intensity: 90 },
    { nodeId: "edge-b", faultType: "network_latency", intensity: 85 },
    { nodeId: "edge-a", faultType: "packet_loss", intensity: 76 },
    { nodeId: "edge-b", faultType: "mqtt_disconnect", intensity: 100 },
    { nodeId: "edge-a", faultType: "node_offline", intensity: 100 },
    { nodeId: "edge-b", faultType: "container_pause", intensity: 100 },
    { nodeId: "edge-a", faultType: "overheating", intensity: 90 },
    { nodeId: "edge-b", faultType: "dependency_failure", intensity: 90 },
    { nodeId: "edge-a", faultType: "config_corruption", intensity: 90 },
  ];
  try {
    await api("/api/experiments/batch", { method: "POST", body: JSON.stringify({ plan }) });
    toast("13项完整实验已进入执行队列，预计约5至7分钟");
    switchView("incidents");
  } catch (error) { toast(error.message); }
}

function renderEvents() {
  const markup = state.events.slice(0, 100).map((event) => `<div class="timeline-item ${event.severity ?? "info"}"><strong>${event.node_id ? `${event.node_id} · ` : ""}${escapeHtml(event.type ?? "事件")}</strong><p>${escapeHtml(event.message ?? "")}</p><time>${formatTime(event.timestamp)}</time></div>`).join("");
  document.querySelector("#overview-events").innerHTML = markup || empty("暂无事件");
  document.querySelector("#full-events").innerHTML = markup || empty("暂无事件");
}

function renderActiveIncidents() {
  const incidents = state.snapshot?.activeIncidents ?? [];
  if (incidents.length === 0) {
    document.querySelector("#active-incidents").innerHTML = `<div class="empty-state"><div><i data-lucide="shield-check"></i><p>当前没有活动故障<br>可在故障实验台启动一次实验</p></div></div>`;
    lucide.createIcons();
    return;
  }
  const steps = ["DETECTED", "DIAGNOSING", "RECOVERING", "VERIFYING", "RECOVERED"];
  document.querySelector("#active-incidents").innerHTML = incidents.map((incident) => {
    const current = steps.indexOf(incident.state);
    const fault = state.faults.find((item) => item.id === incident.faultType);
    return `<article class="incident-card"><h4>${incident.nodeId} · ${fault?.name ?? incident.faultType}</h4><p>检测器：${detectorName(incident.detector)} ${incident.action ? `· 动作：${incident.action}` : ""}</p><div class="state-flow">${steps.map((step, index) => `<span class="state-step ${index < current ? "complete" : index === current ? "current" : ""}">${stateName(step)}</span>`).join("")}</div></article>`;
  }).join("");
}

async function loadHistory() {
  const nodeId = document.querySelector("#chart-node").value;
  try {
    const rows = await api(`/api/nodes/${nodeId}/history?limit=120`);
    const data = {
      labels: rows.map((row) => formatChartTime(row.timestamp)),
      datasets: [
        { label: "CPU %", data: rows.map((row) => row.cpu), borderColor: "#2d6f9f", backgroundColor: "transparent", tension: .25, pointRadius: 0 },
        { label: "内存 %", data: rows.map((row) => row.memory), borderColor: "#168a62", backgroundColor: "transparent", tension: .25, pointRadius: 0 },
        { label: "温度 °C", data: rows.map((row) => row.temperature), borderColor: "#d28525", backgroundColor: "transparent", tension: .25, pointRadius: 0 },
      ],
    };
    if (state.metricsChart) state.metricsChart.destroy();
    state.metricsChart = new Chart(document.querySelector("#metrics-chart"), { type: "line", data, options: chartOptions() });
  } catch { /* Manager may still be starting. */ }
}

function renderAnalytics() {
  const stats = state.snapshot?.statistics ?? {};
  text("analysis-total", stats.total ?? 0);
  text("analysis-recovered", stats.recovered ?? 0);
  text("analysis-detection", stats.avg_detection_ms ? formatMs(stats.avg_detection_ms) : "--");
  text("analysis-recovery", stats.avg_recovery_ms ? formatMs(stats.avg_recovery_ms) : "--");
  renderFaultChart(stats.byFault ?? []);
  renderAssessment();
  renderIncidentTable();
}

function renderAssessment() {
  const report = state.report;
  if (!report) return;
  text("resilience-score", report.score);
  text("resilience-grade", report.grade);
  const ring = document.querySelector("#score-ring");
  ring.style.setProperty("--score", `${report.score * 3.6}deg`);
  const labels = {
    recoverySuccess: "恢复成功",
    faultCoverage: "故障覆盖",
    recoverySpeed: "恢复速度",
    messageContinuity: "消息连续",
  };
  const maxima = { recoverySuccess: 40, faultCoverage: 25, recoverySpeed: 20, messageContinuity: 15 };
  document.querySelector("#score-components").innerHTML = Object.entries(report.components).map(([key, value]) => `
    <div><span>${labels[key]}<b>${value} / ${maxima[key]}</b></span><i><em style="width:${value / maxima[key] * 100}%"></em></i></div>`).join("");
  text("coverage-summary", `已验证 ${report.metrics.coveredFaults} / ${report.metrics.totalFaults} 类 · 覆盖率 ${Math.round(report.metrics.coverageRate * 100)}%`);
  document.querySelector("#coverage-matrix").innerHTML = report.faultCoverage.map((fault) => `
    <div class="coverage-cell ${fault.tested ? "tested" : "untested"}" title="${fault.tested ? `${fault.experiments}次实验，平均恢复${formatMs(fault.avgRecoveryMs)}` : "尚未验证"}">
      <i data-lucide="${fault.tested ? "circle-check" : "circle-dashed"}"></i><span>${fault.name}</span><small>${fault.category}</small>
    </div>`).join("");
  lucide.createIcons();
}

function renderFaultChart(rows) {
  const labels = rows.map((row) => state.faults.find((fault) => fault.id === row.fault_type)?.name ?? row.fault_type);
  const data = { labels, datasets: [
    { label: "平均检测 MTTD", data: rows.map((row) => Number((row.avg_detection_ms / 1000).toFixed(2))), backgroundColor: "#4a86a8" },
    { label: "平均恢复 MTTR", data: rows.map((row) => Number((row.avg_recovery_ms / 1000).toFixed(2))), backgroundColor: "#2aa576" },
  ] };
  if (state.faultChart) state.faultChart.destroy();
  state.faultChart = new Chart(document.querySelector("#fault-chart"), { type: "bar", data, options: chartOptions(false) });
}

async function exportReport() {
  try {
    const report = await api("/api/report");
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `高校机房集群韧性实验报告-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
    toast("实验报告已生成，包含评分、覆盖矩阵和全部实验记录");
  } catch (error) { toast(`报告生成失败：${error.message}`); }
}

function renderIncidentTable() {
  document.querySelector("#incident-table").innerHTML = state.incidents.map((incident) => `<tr><td>${formatTime(incident.detected_at)}</td><td>${incident.node_id}</td><td>${state.faults.find((fault) => fault.id === incident.fault_type)?.name ?? incident.fault_type}</td><td>${detectorName(incident.detector)}</td><td>${incident.action ?? "--"}</td><td>${incident.recovery_ms ? formatMs(incident.recovery_ms) : "--"}</td><td><span class="result ${incident.success ? "success" : "failed"}">${incident.success ? "成功" : incident.state === "FAILED" ? "失败" : "进行中"}</span></td></tr>`).join("");
}

function chartOptions(stacked = false) {
  return { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { position: "bottom", labels: { boxWidth: 10, usePointStyle: true, font: { size: 10 } } } }, scales: { x: { stacked, grid: { display: false }, ticks: { maxTicksLimit: 8, font: { size: 9 } } }, y: { stacked, beginAtZero: true, grid: { color: "#edf0f2" }, ticks: { font: { size: 9 } } } } };
}

async function api(url, options = {}) {
  const response = await fetch(url, { headers: { "content-type": "application/json", ...(options.headers ?? {}) }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body;
}

function updateClock() { text("clock", new Date().toLocaleString("zh-CN", { hour12: false })); }
function text(id, value) {
  const element = document.getElementById(id);
  if (!element) return;
  const textNode = [...element.childNodes].findLast((node) => node.nodeType === Node.TEXT_NODE);
  if (textNode) textNode.textContent = value;
  else element.append(document.createTextNode(value));
}
function number(value) { return Number(value ?? 0).toFixed(1); }
function percent(value) { return `${(Number(value ?? 0) * 100).toFixed(1)}%`; }
function formatMs(value) { return value >= 1000 ? `${(value / 1000).toFixed(1)}秒` : `${Math.round(value)}毫秒`; }
function formatTime(value) { return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "--"; }
function formatChartTime(value) { return new Date(value).toLocaleTimeString("zh-CN", { hour12: false, minute: "2-digit", second: "2-digit" }); }
function roleName(role) { return ({ worker: "工作节点", standby: "备用节点", isolated: "已隔离" })[role] ?? "等待分配"; }
function detectorName(detector) { return ({ rule: "规则检测", isolation_forest: "Isolation Forest", heartbeat: "心跳检测" })[detector] ?? detector; }
function stateName(stateValue) { return ({ DETECTED: "检测", DIAGNOSING: "诊断", RECOVERING: "恢复", VERIFYING: "验证", RECOVERED: "完成" })[stateValue]; }
function empty(message) { return `<div class="empty-state"><p>${message}</p></div>`; }
function escapeHtml(value = "") { const element = document.createElement("div"); element.textContent = value; return element.innerHTML; }
let toastTimer;
function toast(message) { const element = document.querySelector("#toast"); element.textContent = message; element.classList.add("show"); clearTimeout(toastTimer); toastTimer = setTimeout(() => element.classList.remove("show"), 3500); }
