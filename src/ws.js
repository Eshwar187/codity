import { WebSocketServer, WebSocket } from 'ws';
import { pool } from './db.js';

let wss = null;
let pgListenerClient = null;

// Sets up the PostgreSQL LISTEN/NOTIFY client with automatic reconnection logic
const startPgListener = async () => {
  try {
    if (pgListenerClient) {
      pgListenerClient.removeAllListeners();
      try {
        await pgListenerClient.end();
      } catch (err) {}
    }

    pgListenerClient = await pool.connect();
    
    pgListenerClient.on('error', (err) => {
      console.error('💥 PostgreSQL listener client error:', err);
      reconnectPgListener();
    });

    pgListenerClient.on('notification', (msg) => {
      if (msg.channel === 'job_updates') {
        broadcast(msg.payload);
      }
    });

    await pgListenerClient.query('LISTEN job_updates');
    console.log('🔗 WebSocket server listening to PostgreSQL NOTIFY events on channel [job_updates]');
  } catch (err) {
    console.error('❌ Failed to start PostgreSQL notification listener:', err);
    reconnectPgListener();
  }
};

const reconnectPgListener = () => {
  console.log('🔄 Reconnecting PostgreSQL notification listener in 5 seconds...');
  setTimeout(startPgListener, 5000);
};

// Broadcast payload to all open WebSocket connections
const broadcast = (data) => {
  if (!wss) return;

  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      try {
        client.send(data);
      } catch (err) {
        console.error('Failed to send message to WS client:', err);
      }
    }
  });
};

export const initWebSocketServer = (httpServer) => {
  wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url, `http://${request.headers.host}`).pathname;

    if (pathname === '/ws/live') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  wss.on('connection', (ws) => {
    console.log('🔌 New dashboard WebSocket client connected');

    ws.on('close', () => {
      console.log('🔌 Dashboard WebSocket client disconnected');
    });

    // Send a welcome payload
    ws.send(JSON.stringify({
      event: 'welcome',
      message: 'Connected to live updates socket'
    }));
  });

  startPgListener();
};
