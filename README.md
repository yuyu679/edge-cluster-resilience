# 高校机房服务器集群故障注入与自愈仿真平台

本项目在一台安装 Docker Desktop 的电脑上，用 6 个容器模拟高校机房的物联网设备、MQTT 通信、边缘服务器集群、备用节点以及故障检测与自愈控制面。平台支持 36 个虚拟设备、13 类可重复故障、规则与 Isolation Forest 双检测、真实 Docker 故障动作、恢复验证和 SQLite 实验统计。

## 快速启动

### 环境要求

- Windows 10/11 与 Docker Desktop（Linux 容器模式）。
- Node.js 24 或更高版本及 npm，用于安装依赖和执行本地测试。
- 一份 Linux x64 Node.js 24 运行时，解压后的目录需包含 `package/bin/node`。Docker 构建通过 `NODE_RUNTIME_CONTEXT` 读取它，不依赖构建时访问 Docker Hub。

### 首次配置

```powershell
git clone https://github.com/yuy34314/edge-cluster-resilience.git
cd edge-cluster-resilience
npm ci
Copy-Item .env.example .env
```

编辑本地 `.env`，将 `NODE_RUNTIME_CONTEXT` 改为上述 Linux Node.js 运行时的绝对路径，例如：

```dotenv
NODE_RUNTIME_CONTEXT=D:/tools/node-linux-x64-24.11.1
```

随后启动全部 6 个容器：

```powershell
docker compose up -d --build
```

`.env`、`node_modules`、实验数据库和日志均被 Git 忽略，不会上传至仓库。

浏览器访问：<http://localhost:8080>

设备数字孪生：<http://localhost:8080/?view=devices>

交互式 API 文档：<http://localhost:8080/api-docs>

```powershell
# 查看容器
docker compose ps

# 查看日志
docker compose logs --tail 100

# 停止但保留实验数据
docker compose down
```

项目通过 `.env` 的 `NODE_RUNTIME_CONTEXT` 使用本机已有的 Linux Node.js 运行时。这样能在 Docker Hub 连接不稳定时保持构建可重复；更换电脑时只需重新设置该路径。基础 CUDA 镜像首次构建时仍需能够从镜像源获得，后续可使用本地缓存。

## 系统架构

```mermaid
flowchart LR
  D[36 个虚拟物联网设备] -->|MQTT 遥测| B[Aedes MQTT Broker]
  B --> M[管理与自愈服务]
  M -->|轮询调度| A[Edge-A 工作节点]
  M -->|轮询调度| C[Edge-B 工作节点]
  M -.故障接管.-> S[Edge-C 备用节点]
  A -->|处理结果与指标| B
  C -->|处理结果与指标| B
  S -->|处理结果与指标| B
  M --> DB[(SQLite)]
  M --> UI[Web 监控与实验台]
  M -->|Docker Socket| DE[容器启动/停止/暂停/恢复]
```

控制面订阅所有设备遥测，只向“在线且角色为 worker”的节点分发任务。正常时 Edge-A/Edge-B 轮询分担；故障时 Edge-C 被激活，故障节点恢复并通过健康验证后，集群自动回到 A/B 工作、C 待机的拓扑。

## 服务组成

| 容器 | 作用 | 关键技术 |
|---|---|---|
| `iot-mqtt-broker` | 遥测、指标、命令和事件消息总线 | Aedes、MQTT、WebSocket |
| `iot-resilience-manager` | 调度、检测、诊断、自愈、统计和 Web API | Express、SQLite、Isolation Forest、Dockerode |
| `iot-edge-a` | 主工作节点 A | MQTT、指标代理 |
| `iot-edge-b` | 主工作节点 B | MQTT、指标代理 |
| `iot-edge-c` | 热备用节点 C | MQTT、动态角色切换 |
| `iot-device-simulator` | 36 个温度/电力/振动/网关设备 | MQTT QoS 1 |

## 设备数字孪生与远程控制

36 台设备分为温湿度、电力、振动和边缘网关四类，均匀分布在 6 个实验室区域。每台设备通过 MQTT 发布遥测与状态，管理服务保存遥测历史，并记录消息实际分配到的边缘节点。

- 设备级实时温度、湿度、功率、振动和消息计数。
- 按设备类型和实验室区域筛选，查看单设备历史曲线。
- 通过 MQTT 远程启停设备。
- 节能、标准、高频三种采样策略，其中节能模式降低上报频率，高频模式产生突发遥测。
- 温度突升、功率浪涌和振动异常三种传感器级异常注入。
- 设备异常告警关联实验室区域、感知读数和实际处理节点。

## 跨层场景演练

故障实验台提供三套设备层与服务器层联动场景：

| 场景 | 设备侧行为 | 集群侧故障 | 验证目标 |
|---|---|---|---|
| 实验课高峰流量 | 36台设备切换高频采样 | Edge-A CPU过载 | 突发流量下限流和备用分担 |
| 机房制冷异常 | 9台温湿度设备产生高温数据 | Edge-B机柜过热 | 感知告警、根因关联和服务迁移 |
| 网关链路退化 | 9台网关提高上报频率 | Edge-A网络丢包 | 消息缺口、流量切换和业务连续性 |

场景结束后自动清除设备异常并恢复采样策略，集群恢复 A/B 工作、C 待机的稳定拓扑。

## 故障覆盖

| 类别 | 故障 | 关键观测 | 自动恢复 |
|---|---|---|---|
| 资源 | CPU 持续过载 | CPU、温度、延迟 | 限流、备用分流 |
| 资源 | 内存泄漏 | 内存趋势、延迟 | 重启容器 |
| 存储 | 磁盘空间压力 | 磁盘、写入延迟、错误率 | 清理临时数据 |
| 进程 | 服务进程崩溃 | 心跳中断、容器退出 | Docker 启动/重启 |
| 进程 | 服务假死 | 高延迟、积压、健康检查失败 | 重启容器 |
| 网络 | 网络高延迟 | 延迟、积压、吞吐 | 流量切换 |
| 网络 | 网络丢包 | 丢包率、处理缺口 | 流量切换 |
| 网络 | MQTT 连接中断 | 心跳和指标中断 | 重启并重新订阅 |
| 系统 | 节点意外离线 | 容器停止、心跳中断 | Docker 启动 |
| 系统 | 节点冻结 | Docker paused、无心跳 | Docker unpause |
| 温控 | 机柜过热 | 温度、CPU | 降载、备用分流 |
| 依赖 | 下游依赖不可用 | 依赖状态、错误率、积压 | 重置依赖连接 |
| 配置 | 配置损坏 | 配置状态、错误率 | 自动回滚 |

其中服务崩溃、节点离线和容器冻结会真实改变 Docker 容器状态，其余故障以可控、可重复的指标和消息行为模拟，便于在单机上完成对照实验。

这里的 Edge-A、Edge-B、Edge-C 是 3 个独立 Docker 边缘节点，不代表 3 个物理 CPU，也没有与宿主机 CPU 核进行一一绑定。36 台设备是模拟器维护的软件设备对象，它们通过 MQTT 产生独立遥测、状态和控制反馈，用于在一台电脑上复现多设备、多节点场景。

## 检测与自愈

- 规则检测：连续 3 个采样点超过阈值后报警，降低瞬时抖动误报。
- 异常检测：累计正常样本后训练 Isolation Forest，补充发现未知组合异常。
- 心跳检测：节点 8 秒无心跳即判定离线，适用于崩溃、断连、暂停和停止。
- 诊断优先级：明确注入的根因优先，防止服务假死被伴随的高延迟误分类。
- 状态机：`DETECTED -> DIAGNOSING -> RECOVERING -> VERIFYING -> RECOVERED/FAILED`。
- 恢复验证：心跳恢复、指标正常、服务状态健康三者同时满足才计为成功。

## 可视化与实验评估

- 实时消息拓扑：展示 36 台设备、MQTT Broker、自愈控制面和 A/B/C 节点之间的动态流向；故障期间会突出备用节点接管状态。
- 故障覆盖矩阵：13 类故障逐项显示是否已完成验证、实验次数和平均恢复时间。
- MTTD/MTTR 对比图：按故障类型比较平均检测时间和平均恢复时间。
- 集群韧性评分：总分 100，恢复成功率 40 分、故障覆盖 25 分、P95 恢复速度 20 分、消息连续性 15 分；评分公式和分项结果随 JSON 报告一同导出。
- 实验数据导出：分析页可下载 UTF-8 CSV 原始记录和完整 JSON 实验报告，便于制作课程报告中的表格与结论。

MTTR 统计的是恢复动作开始到验证通过的时间，不包含固定的诊断等待阶段；消息连续性表示故障期间成功路由的消息比例，不等同于承诺零丢包。

答辩时可直接打开分析页：<http://localhost:8080/?view=analytics>

## API

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/health` | 管理服务和 MQTT 健康状态 |
| GET | `/api/snapshot` | 集群、吞吐、调度和活动故障快照 |
| GET | `/api/faults` | 13 类故障目录 |
| GET | `/api/events` | 恢复时间线 |
| GET | `/api/incidents` | 实验记录 |
| GET | `/api/statistics` | 检测/恢复统计 |
| GET | `/api/report` | 韧性评分、P95指标、覆盖矩阵和完整实验报告 |
| GET | `/api/exports/incidents.csv` | 下载实验原始记录 CSV |
| GET | `/api/nodes/:nodeId/history` | 节点指标历史 |
| POST | `/api/faults/inject` | 注入单个故障 |
| POST | `/api/experiments/batch` | 执行 1 至 13 项批量实验 |
| POST | `/api/nodes/:nodeId/recover` | 手动清除节点故障 |

完整接口定义和在线调试见 `/api-docs`，OpenAPI 规范位于 `/api/openapi.json`。

## 测试

```powershell
npm run check
npm test
npm audit --omit=dev --cache .npm-cache
```

自动化测试覆盖规则映射、故障目录完整性、根因优先级、调度均衡、故障节点摘除、备用节点加入以及 SQLite 事件生命周期与统计。

## 使用边界与安全提示

本项目面向课程实验和可信局域网演示。管理服务通过 Docker Socket 控制实验容器，该接口具有较高主机权限；当前 Web/API 未实现账号认证，因此不要直接暴露到公网，也不要在生产服务器上以默认配置运行。生产化部署还需补充身份认证、权限隔离、TLS、审计、持久化备份和多主机编排。
