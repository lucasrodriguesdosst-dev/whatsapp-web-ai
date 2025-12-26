const express = require('express');
const { default: makeWASocket, DisconnectReason, useMultiFileAuthState } = require('@whiskeysockets/baileys');
const P = require('pino');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 8080;
const SECRET_KEY = process.env.SECRET_KEY || 'CHANGEME';

// Store active sessions
const sessions = new Map();

// Auth middleware
function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.replace('Bearer ', '');
  
  if (token !== SECRET_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// Create session directory
async function createSession(sessionId) {
  const authDir = path.join(__dirname, 'auth', sessionId);
  if (!fs.existsSync(authDir)) {
    fs.mkdirSync(authDir, { recursive: true });
  }
  
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  
  const sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
    logger: P({ level: 'silent' }),
    browser: ['WhatsApp API', 'Chrome', '1.0.0'],
  });

  sock.ev.on('creds.update', saveCreds);
  
  let qrCode = null;
  let isConnected = false;
  
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    
    if (qr) {
      qrCode = qr;
      console.log(`QR Code for ${sessionId}:`, qr);
    }
    
    if (connection === 'close') {
      const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      console.log(`Connection closed for ${sessionId}, reconnecting: ${shouldReconnect}`);
      
      if (shouldReconnect) {
        setTimeout(() => createSession(sessionId), 3000);
      } else {
        sessions.delete(sessionId);
      }
      isConnected = false;
    } else if (connection === 'open') {
      console.log(`Connected: ${sessionId}`);
      isConnected = true;
      qrCode = null;
    }
  });
  
  sessions.set(sessionId, { sock, qrCode: () => qrCode, isConnected: () => isConnected });
  
  return { sock, qrCode: () => qrCode, isConnected: () => isConnected };
}

// Routes

app.get('/health', (req, res) => {
  res.json({ status: 'ok', sessions: sessions.size });
});

// Start session
app.post('/api/:sessionId/start-session', authMiddleware, async (req, res) => {
  const { sessionId } = req.params;
  
  try {
    if (sessions.has(sessionId)) {
      const session = sessions.get(sessionId);
      const qr = session.qrCode();
      
      return res.json({
        status: session.isConnected() ? 'CONNECTED' : 'QRCODE',
        qrcode: qr,
        message: session.isConnected() ? 'Already connected' : 'Scan QR code'
      });
    }
    
    await createSession(sessionId);
    
    // Wait a bit for QR to generate
    await new Promise(resolve => setTimeout(resolve, 2000));
    
    const session = sessions.get(sessionId);
    const qr = session?.qrCode();
    
    res.json({
      status: 'QRCODE',
      qrcode: qr,
      message: 'Session started, scan QR code'
    });
  } catch (error) {
    console.error('Error starting session:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get QR Code
app.get('/api/:sessionId/qrcode', authMiddleware, (req, res) => {
  const { sessionId } = req.params;
  const session = sessions.get(sessionId);
  
  if (!session) {
    return res.status(404).json({ error: 'Session not found' });
  }
  
  const qr = session.qrCode();
  
  if (!qr) {
    return res.json({
      status: session.isConnected() ? 'CONNECTED' : 'INITIALIZING',
      qrcode: null
    });
  }
  
  res.json({
    status: 'QRCODE',
    qrcode: qr
  });
});

// Check status
app.get('/api/:sessionId/status', authMiddleware, (req, res) => {
  const { sessionId } = req.params;
  const session = sessions.get(sessionId);
  
  if (!session) {
    return res.status(404).json({ error: 'Session not found' });
  }
  
  res.json({
    status: session.isConnected() ? 'CONNECTED' : 'DISCONNECTED',
    hasQR: !!session.qrCode()
  });
});

// Send message
app.post('/api/:sessionId/send-message', authMiddleware, async (req, res) => {
  const { sessionId } = req.params;
  const { phone, message } = req.body;
  
  if (!phone || !message) {
    return res.status(400).json({ error: 'Phone and message are required' });
  }
  
  const session = sessions.get(sessionId);
  
  if (!session) {
    return res.status(404).json({ error: 'Session not found' });
  }
  
  if (!session.isConnected()) {
    return res.status(400).json({ error: 'Session not connected' });
  }
  
  try {
    // Format phone number
    let jid = phone.replace(/[^0-9]/g, '');
    if (!jid.includes('@')) {
      jid = jid + '@s.whatsapp.net';
    }
    
    await session.sock.sendMessage(jid, { text: message });
    
    res.json({
      status: 'success',
      message: 'Message sent',
      to: jid
    });
  } catch (error) {
    console.error('Error sending message:', error);
    res.status(500).json({ error: error.message });
  }
});

// Close session
app.delete('/api/:sessionId/close-session', authMiddleware, async (req, res) => {
  const { sessionId } = req.params;
  const session = sessions.get(sessionId);
  
  if (!session) {
    return res.status(404).json({ error: 'Session not found' });
  }
  
  try {
    await session.sock.logout();
    sessions.delete(sessionId);
    
    res.json({ status: 'success', message: 'Session closed' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// List sessions
app.get('/api/sessions', authMiddleware, (req, res) => {
  const sessionList = Array.from(sessions.keys()).map(sessionId => ({
    sessionId,
    connected: sessions.get(sessionId).isConnected()
  }));
  
  res.json({ sessions: sessionList });
});

app.listen(PORT, () => {
  console.log(`✅ Baileys WhatsApp API running on port ${PORT}`);
  console.log(`🔑 Use SECRET_KEY: ${SECRET_KEY}`);
});
