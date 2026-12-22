const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const clientsByStaffId = new Map();

function encodeWsFrame(opcode, dataBuf) {
  const len = dataBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, dataBuf]);
}

function sendWsJson(socket, obj) {
  if (!socket || socket.destroyed || !socket.writable) return;
  try {
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    socket.write(encodeWsFrame(0x1, buf));
  } catch (_) {}
}

function addClient(staffId, socket) {
  const key = String(staffId);
  if (!clientsByStaffId.has(key)) clientsByStaffId.set(key, new Set());
  clientsByStaffId.get(key).add(socket);
}

function removeClient(staffId, socket) {
  const key = String(staffId);
  const set = clientsByStaffId.get(key);
  if (set) {
    set.delete(socket);
    if (set.size === 0) clientsByStaffId.delete(key);
  }
}

function broadcastToStaffIds(staffIds, event, payload) {
  if (!Array.isArray(staffIds) || staffIds.length === 0) return;
  const msg = { event, type: event, data: payload, payload };
  const uniqueIds = new Set(staffIds.map((id) => String(id)));
  for (const id of uniqueIds) {
    const set = clientsByStaffId.get(id);
    if (!set) continue;
    for (const sock of set) {
      sendWsJson(sock, msg);
    }
  }
}

function attachChatWebSocket(httpServer) {
  httpServer.on('upgrade', (req, socket) => {
    try {
      const urlObj = new URL(req.url || '/', 'http://localhost');
      const pathname = urlObj.pathname.replace(/\/+$/, '');
      if (pathname !== '/api/v1/chat/ws' && pathname !== '/chat/ws') {
        return;
      }

      const token = String(urlObj.searchParams.get('token') || '').trim();
      if (!token) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      let decoded;
      try {
        decoded = jwt.verify(
          token,
          process.env.JWT_SECRET || 'lena_promoters_jwt_secret_key_2026_super_secure'
        );
      } catch (_) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const wsKey = req.headers['sec-websocket-key'];
      if (!wsKey) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }

      const acceptKey = crypto
        .createHash('sha1')
        .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');

      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
        '\r\n'
      );

      const staffId = decoded.id;
      addClient(staffId, socket);

      const pingTimer = setInterval(() => {
        if (socket.destroyed || !socket.writable) {
          clearInterval(pingTimer);
          return;
        }
        try {
          socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
        } catch (_) {}
      }, 25000);

      socket.on('data', (chunk) => {
        if (chunk.length < 2) return;
        const opcode = chunk[0] & 0x0f;
        if (opcode === 0x8) {
          try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch (_) {}
          socket.end();
        } else if (opcode === 0x9) {
          try { socket.write(encodeWsFrame(0xA, Buffer.alloc(0))); } catch (_) {}
        }
      });

      const cleanup = () => {
        clearInterval(pingTimer);
        removeClient(staffId, socket);
      };
      socket.on('close', cleanup);
      socket.on('error', cleanup);
    } catch (_) {
      try { socket.destroy(); } catch (__) {}
    }
  });
}

module.exports = {
  attachChatWebSocket,
  broadcastToStaffIds,
};
