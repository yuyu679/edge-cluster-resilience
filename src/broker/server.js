import net from "node:net";
import http from "node:http";
import { Aedes } from "aedes";
import { WebSocketServer, createWebSocketStream } from "ws";

const mqttPort = Number(process.env.MQTT_PORT ?? 1883);
const wsPort = Number(process.env.MQTT_WS_PORT ?? 9000);
const aedes = await Aedes.createBroker({
  id: "campus-edge-broker",
  heartbeatInterval: 30000,
  connectTimeout: 30000,
});

const tcpServer = net.createServer(aedes.handle);
tcpServer.listen(mqttPort, "0.0.0.0", () => {
  console.log(`[broker] MQTT TCP listening on ${mqttPort}`);
});

const httpServer = http.createServer((request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ status: "ok", broker: aedes.id, clients: aedes.connectedClients }));
});
const wss = new WebSocketServer({ server: httpServer });
wss.on("connection", (socket) => aedes.handle(createWebSocketStream(socket)));
httpServer.listen(wsPort, "0.0.0.0", () => {
  console.log(`[broker] MQTT WebSocket listening on ${wsPort}`);
});

aedes.on("client", (client) => console.log(`[broker] connected ${client?.id ?? "unknown"}`));
aedes.on("clientDisconnect", (client) => console.log(`[broker] disconnected ${client?.id ?? "unknown"}`));
aedes.on("clientError", (client, error) => console.warn(`[broker] client error ${client?.id}: ${error.message}`));
aedes.on("connectionError", (_client, error) => console.warn(`[broker] connection error: ${error.message}`));

async function shutdown() {
  await aedes.close();
  tcpServer.close();
  httpServer.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
