require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { body, validationResult } = require('express-validator');
const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const NodeCache = require('node-cache');
const qrcode = require('qrcode');
const pino = require('pino');

// ============================================
// LOGGER
// ============================================
const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: process.env.NODE_ENV === 'development' ? {
    target: 'pino-pretty',
    options: {
      colorize: true,
      translateTime: 'SYS:standard',
      ignore: 'pid,hostname'
    }
  } : undefined
});

// ============================================
// CUSTOM ERROR CLASS
// ============================================
class AppError extends Error {
  constructor(message, statusCode = 500, details = null) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

// ============================================
// WHATSAPP SERVICE
// ============================================
class WhatsAppService {
  constructor() {
    this.sock = null;
    this.qrCode = null;
    this.isConnected = false;
    this.isConnecting = false;
    this.messageCache = new NodeCache({ stdTTL: 600 });
    this.webhookUrl = process.env.WEBHOOK_URL || null;
  }

  async initialize() {
    if (this.isConnecting) {
      throw new AppError('WhatsApp sedang dalam proses koneksi', 409);
    }

    this.isConnecting = true;

    try {
      const { state, saveCreds } = await useMultiFileAuthState('./auth_info');
      const { version } = await fetchLatestBaileysVersion();

      this.sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
        },
        browser: ['Baileys-N8N', 'Chrome', '1.0.0'],
        getMessage: async (key) => {
          const cachedMsg = this.messageCache.get(key.id);
          return cachedMsg?.message || { conversation: '' };
        }
      });

      this.setupEventHandlers(saveCreds);
      
    } catch (error) {
      this.isConnecting = false;
      logger.error('Failed to initialize WhatsApp:', error);
      throw error;
    }
  }

  setupEventHandlers(saveCreds) {
    this.sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          this.qrCode = await qrcode.toDataURL(qr);
          logger.info('QR Code generated');
        } catch (error) {
          logger.error('Failed to generate QR code:', error);
        }
      }

      if (connection === 'close') {
        this.isConnected = false;
        this.isConnecting = false;
        const shouldReconnect = lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output.statusCode !== DisconnectReason.loggedOut
          : true;

        logger.warn('Connection closed', { 
          shouldReconnect, 
          reason: lastDisconnect?.error?.message 
        });

        if (shouldReconnect) {
          setTimeout(() => this.initialize(), 5000);
        } else {
          this.qrCode = null;
        }
      } else if (connection === 'open') {
        this.isConnected = true;
        this.isConnecting = false;
        this.qrCode = null;
        logger.info('WhatsApp connected successfully');
      }
    });

    this.sock.ev.on('creds.update', saveCreds);

    this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type === 'notify') {
        for (const msg of messages) {
          if (!msg.key.fromMe && msg.message) {
            this.messageCache.set(msg.key.id, msg);
            await this.handleIncomingMessage(msg);
          }
        }
      }
    });
  }

  async handleIncomingMessage(msg) {
    try {
      if (!this.webhookUrl) return;

      const messageData = this.extractMessageData(msg);
      
      const fetch = (await import('node-fetch')).default;
      await fetch(this.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(messageData)
      });

      logger.info('Message sent to webhook', { messageId: msg.key.id });
    } catch (error) {
      logger.error('Failed to send message to webhook:', error);
    }
  }

  extractMessageData(msg) {
    const { key, message, messageTimestamp, pushName } = msg;
    
    return {
      messageId: key.id,
      from: key.remoteJid,
      fromName: pushName || '',
      timestamp: messageTimestamp,
      message: message.conversation || 
               message.extendedTextMessage?.text || 
               message.imageMessage?.caption ||
               message.videoMessage?.caption ||
               '',
      messageType: Object.keys(message)[0],
      isGroup: key.remoteJid.endsWith('@g.us'),
      raw: msg
    };
  }

  async sendMessage(number, message) {
    if (!this.isConnected || !this.sock) {
      throw new AppError('WhatsApp tidak terhubung', 503);
    }

    if (!number || !message) {
      throw new AppError('Number dan message wajib diisi', 400);
    }

    try {
      const formattedNumber = this.formatPhoneNumber(number);
      
      const [result] = await this.sock.onWhatsApp(formattedNumber);
      if (!result?.exists) {
        throw new AppError('Nomor WhatsApp tidak terdaftar', 404);
      }

      const sent = await this.sock.sendMessage(formattedNumber, { text: message });
      
      logger.info('Message sent successfully', { to: formattedNumber });
      
      return {
        success: true,
        messageId: sent.key.id,
        timestamp: sent.messageTimestamp
      };
    } catch (error) {
      logger.error('Failed to send message:', error);
      throw error instanceof AppError ? error : new AppError(error.message, 500);
    }
  }

  async sendMedia(number, mediaUrl, options = {}) {
    if (!this.isConnected || !this.sock) {
      throw new AppError('WhatsApp tidak terhubung', 503);
    }

    if (!number || !mediaUrl) {
      throw new AppError('Number dan mediaUrl wajib diisi', 400);
    }

    try {
      const formattedNumber = this.formatPhoneNumber(number);
      const { caption, mediaType = 'image', fileName } = options;

      const [result] = await this.sock.onWhatsApp(formattedNumber);
      if (!result?.exists) {
        throw new AppError('Nomor WhatsApp tidak terdaftar', 404);
      }

      let messageContent = {};
      
      switch (mediaType) {
        case 'image':
          messageContent = { image: { url: mediaUrl } };
          if (caption) messageContent.caption = caption;
          break;
        case 'video':
          messageContent = { video: { url: mediaUrl } };
          if (caption) messageContent.caption = caption;
          break;
        case 'document':
          messageContent = { 
            document: { url: mediaUrl },
            fileName: fileName || 'document.pdf',
            mimetype: 'application/pdf'
          };
          break;
        case 'audio':
          messageContent = { audio: { url: mediaUrl }, mimetype: 'audio/mp4' };
          break;
        default:
          throw new AppError('Tipe media tidak valid', 400);
      }

      const sent = await this.sock.sendMessage(formattedNumber, messageContent);
      
      logger.info('Media sent successfully', { to: formattedNumber, type: mediaType });
      
      return {
        success: true,
        messageId: sent.key.id,
        timestamp: sent.messageTimestamp
      };
    } catch (error) {
      logger.error('Failed to send media:', error);
      throw error instanceof AppError ? error : new AppError(error.message, 500);
    }
  }

  formatPhoneNumber(number) {
    let formatted = number.replace(/\D/g, '');
    
    if (formatted.startsWith('0')) {
      formatted = '62' + formatted.substring(1);
    } else if (!formatted.startsWith('62')) {
      formatted = '62' + formatted;
    }
    
    return formatted + '@s.whatsapp.net';
  }

  getQRCode() {
    return this.qrCode;
  }

  getStatus() {
    return {
      connected: this.isConnected,
      connecting: this.isConnecting,
      hasQR: !!this.qrCode
    };
  }

  async disconnect() {
    if (this.sock) {
      await this.sock.logout();
      this.sock = null;
      this.isConnected = false;
      this.qrCode = null;
      logger.info('WhatsApp disconnected');
    }
  }
}

// Initialize WhatsApp Service
const whatsappService = new WhatsAppService();

// ============================================
// EXPRESS APP SETUP
// ============================================
const app = express();

// Security middleware
app.use(helmet());
app.use(cors({
  origin: process.env.ALLOWED_ORIGINS?.split(',') || '*',
  credentials: true
}));

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { success: false, error: 'Terlalu banyak request dari IP ini' }
});
app.use('/api/', limiter);

// Body parser
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ============================================
// MIDDLEWARE - AUTHENTICATION
// ============================================
const authenticate = (req, res, next) => {
  if (!process.env.API_KEY) return next();
  
  const apiKey = req.headers['x-api-key'] || req.query.apiKey;
  
  if (!apiKey || apiKey !== process.env.API_KEY) {
    return res.status(401).json({ 
      success: false, 
      error: 'Invalid or missing API key' 
    });
  }
  
  next();
};

// ============================================
// MIDDLEWARE - VALIDATION
// ============================================
const validateSendMessage = [
  body('number').notEmpty().withMessage('Number wajib diisi')
    .matches(/^[0-9+\-() ]+$/).withMessage('Format nomor tidak valid'),
  body('message').notEmpty().withMessage('Message wajib diisi')
    .isString().withMessage('Message harus berupa string')
    .isLength({ max: 5000 }).withMessage('Message terlalu panjang'),
  (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        details: errors.array().map(e => e.msg).join(', ')
      });
    }
    next();
  }
];

const validateSendMedia = [
  body('number').notEmpty().withMessage('Number wajib diisi')
    .matches(/^[0-9+\-() ]+$/).withMessage('Format nomor tidak valid'),
  body('mediaUrl').notEmpty().withMessage('MediaUrl wajib diisi')
    .isURL().withMessage('MediaUrl harus URL valid'),
  body('mediaType').optional()
    .isIn(['image', 'video', 'document', 'audio']).withMessage('MediaType tidak valid'),
  (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        details: errors.array().map(e => e.msg).join(', ')
      });
    }
    next();
  }
];

// ============================================
// MIDDLEWARE - ASYNC HANDLER
// ============================================
const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

// ============================================
// ROUTES
// ============================================

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Get QR Code
app.get('/api/qr', asyncHandler(async (req, res) => {
  const qr = whatsappService.getQRCode();
  const status = whatsappService.getStatus();

  if (qr) {
    res.send(`
      <!DOCTYPE html>
      <html lang="id">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>WhatsApp QR Code</title>
        <style>
          body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            display: flex;
            justify-content: center;
            align-items: center;
            min-height: 100vh;
            margin: 0;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
          }
          .container {
            background: white;
            padding: 2rem;
            border-radius: 1rem;
            box-shadow: 0 20px 60px rgba(0,0,0,0.3);
            text-align: center;
            max-width: 500px;
          }
          h2 { color: #333; margin-bottom: 1rem; }
          img { max-width: 100%; height: auto; border-radius: 0.5rem; }
          .btn {
            margin-top: 1rem;
            padding: 0.75rem 1.5rem;
            background: #667eea;
            color: white;
            border: none;
            border-radius: 0.5rem;
            cursor: pointer;
            font-size: 1rem;
          }
          .btn:hover { background: #5568d3; }
        </style>
      </head>
      <body>
        <div class="container">
          <h2>🔐 Scan QR Code dengan WhatsApp</h2>
          <img src="${qr}" alt="QR Code"/>
          <p style="color: #666;">QR Code akan expired dalam 60 detik</p>
          <button class="btn" onclick="location.reload()">🔄 Refresh</button>
        </div>
      </body>
      </html>
    `);
  } else if (status.connected) {
    res.send('<h2 style="text-align: center; margin-top: 50px;">✅ WhatsApp sudah terhubung!</h2>');
  } else {
    res.send('<h2 style="text-align: center; margin-top: 50px;">⏳ Menunggu QR Code...</h2><meta http-equiv="refresh" content="2">');
  }
}));

// Get Status
app.get('/api/status', authenticate, asyncHandler(async (req, res) => {
  const status = whatsappService.getStatus();
  res.json(status);
}));

// Send Message
app.post('/api/send-message', authenticate, validateSendMessage, asyncHandler(async (req, res) => {
  const { number, message } = req.body;
  const result = await whatsappService.sendMessage(number, message);
  res.json(result);
}));

// Send Media
app.post('/api/send-media', authenticate, validateSendMedia, asyncHandler(async (req, res) => {
  const { number, mediaUrl, caption, mediaType, fileName } = req.body;
  const result = await whatsappService.sendMedia(number, mediaUrl, {
    caption,
    mediaType,
    fileName
  });
  res.json(result);
}));

// Logout
app.post('/api/logout', authenticate, asyncHandler(async (req, res) => {
  await whatsappService.disconnect();
  res.json({ success: true, message: 'Logout berhasil' });
}));

// ============================================
// ERROR HANDLERS
// ============================================

// 404 Handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Endpoint tidak ditemukan'
  });
});

// Global Error Handler
app.use((err, req, res, next) => {
  logger.error('Error:', {
    message: err.message,
    stack: err.stack,
    path: req.path
  });

  const statusCode = err.statusCode || 500;
  const message = err.message || 'Internal Server Error';
  const details = err.details || null;

  res.status(statusCode).json({
    success: false,
    error: message,
    details,
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
});

// ============================================
// GRACEFUL SHUTDOWN
// ============================================
const gracefulShutdown = async (signal) => {
  logger.info(`${signal} signal received: closing HTTP server`);
  try {
    await whatsappService.disconnect();
    logger.info('WhatsApp disconnected');
    process.exit(0);
  } catch (error) {
    logger.error('Error during shutdown:', error);
    process.exit(1);
  }
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// ============================================
// START SERVER
// ============================================
const PORT = process.env.PORT || 3000;

app.listen(PORT, async () => {
  logger.info(`🚀 Server running on port ${PORT}`);
  logger.info(`📱 Environment: ${process.env.NODE_ENV || 'development'}`);
  logger.info(`🌐 QR Code: http://localhost:${PORT}/api/qr`);
  
  try {
    await whatsappService.initialize();
    logger.info('✅ WhatsApp service initialized');
  } catch (error) {
    logger.error('❌ Failed to initialize WhatsApp service:', error);
  }
});

module.exports = app;
