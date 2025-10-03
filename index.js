// server.js
require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { createServer } = require('http');
const WhatsAppService = require('./services/whatsapp.service');
const routes = require('./routes');
const { errorHandler, notFoundHandler } = require('./middlewares/error.middleware');
const logger = require('./utils/logger');

const app = express();
const server = createServer(app);

// Security middleware
app.use(helmet());
app.use(cors({
  origin: process.env.ALLOWED_ORIGINS?.split(',') || '*',
  credentials: true
}));

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 menit
  max: 100, // limit 100 request per windowMs
  message: 'Terlalu banyak request dari IP ini'
});
app.use('/api/', limiter);

// Body parser
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Routes
app.use('/api', routes);

// Error handlers
app.use(notFoundHandler);
app.use(errorHandler);

// Graceful shutdown
process.on('SIGTERM', async () => {
  logger.info('SIGTERM signal received: closing HTTP server');
  server.close(async () => {
    await WhatsAppService.disconnect();
    logger.info('HTTP server closed');
    process.exit(0);
  });
});

process.on('SIGINT', async () => {
  logger.info('SIGINT signal received: closing HTTP server');
  server.close(async () => {
    await WhatsAppService.disconnect();
    logger.info('HTTP server closed');
    process.exit(0);
  });
});

// Start server
const PORT = process.env.PORT || 3000;

server.listen(PORT, async () => {
  logger.info(`Server running on port ${PORT}`);
  logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
  
  // Initialize WhatsApp connection
  try {
    await WhatsAppService.initialize();
    logger.info('WhatsApp service initialized');
  } catch (error) {
    logger.error('Failed to initialize WhatsApp service:', error);
  }
});

module.exports = { app, server };

// ============================================
// services/whatsapp.service.js
// ============================================
const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const NodeCache = require('node-cache');
const qrcode = require('qrcode');
const logger = require('../utils/logger');
const { AppError } = require('../utils/errors');

class WhatsAppService {
  constructor() {
    this.sock = null;
    this.qrCode = null;
    this.isConnected = false;
    this.isConnecting = false;
    this.messageCache = new NodeCache({ stdTTL: 600 }); // 10 menit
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
        logger: logger.child({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger)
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
    // Connection updates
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

    // Save credentials
    this.sock.ev.on('creds.update', saveCreds);

    // Handle incoming messages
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

    // Handle message updates (read, delivered, etc)
    this.sock.ev.on('messages.update', (updates) => {
      for (const update of updates) {
        logger.debug('Message update:', update);
      }
    });
  }

  async handleIncomingMessage(msg) {
    try {
      if (!this.webhookUrl) return;

      const messageData = this.extractMessageData(msg);
      
      // Send to webhook (n8n)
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
      
      // Check if number exists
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

module.exports = new WhatsAppService();

// ============================================
// routes/index.js
// ============================================
const express = require('express');
const router = express.Router();
const whatsappController = require('../controllers/whatsapp.controller');
const { validateRequest } = require('../middlewares/validation.middleware');
const { authenticate } = require('../middlewares/auth.middleware');

// Apply authentication if API key is set
if (process.env.API_KEY) {
  router.use(authenticate);
}

router.get('/qr', whatsappController.getQRCode);
router.get('/status', whatsappController.getStatus);
router.post('/send-message', validateRequest('sendMessage'), whatsappController.sendMessage);
router.post('/send-media', validateRequest('sendMedia'), whatsappController.sendMedia);
router.post('/logout', whatsappController.logout);

module.exports = router;

// ============================================
// controllers/whatsapp.controller.js
// ============================================
const WhatsAppService = require('../services/whatsapp.service');
const { asyncHandler } = require('../utils/asyncHandler');

exports.getQRCode = asyncHandler(async (req, res) => {
  const qr = WhatsAppService.getQRCode();
  const status = WhatsAppService.getStatus();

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
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
            display: flex;
            justify-content: center;
            align-items: center;
            min-height: 100vh;
            margin: 0;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            flex-direction: column;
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
          .refresh-btn {
            margin-top: 1rem;
            padding: 0.75rem 1.5rem;
            background: #667eea;
            color: white;
            border: none;
            border-radius: 0.5rem;
            cursor: pointer;
            font-size: 1rem;
          }
          .refresh-btn:hover { background: #5568d3; }
        </style>
      </head>
      <body>
        <div class="container">
          <h2>Scan QR Code dengan WhatsApp</h2>
          <img src="${qr}" alt="QR Code"/>
          <p style="color: #666;">QR Code akan expired dalam 60 detik</p>
          <button class="refresh-btn" onclick="location.reload()">Refresh</button>
        </div>
      </body>
      </html>
    `);
  } else if (status.connected) {
    res.send('<h2 style="text-align: center;">✅ WhatsApp sudah terhubung!</h2>');
  } else {
    res.send('<h2 style="text-align: center;">⏳ QR Code sedang digenerate...</h2><meta http-equiv="refresh" content="2">');
  }
});

exports.getStatus = asyncHandler(async (req, res) => {
  const status = WhatsAppService.getStatus();
  res.json(status);
});

exports.sendMessage = asyncHandler(async (req, res) => {
  const { number, message } = req.body;
  const result = await WhatsAppService.sendMessage(number, message);
  res.json(result);
});

exports.sendMedia = asyncHandler(async (req, res) => {
  const { number, mediaUrl, caption, mediaType, fileName } = req.body;
  const result = await WhatsAppService.sendMedia(number, mediaUrl, {
    caption,
    mediaType,
    fileName
  });
  res.json(result);
});

exports.logout = asyncHandler(async (req, res) => {
  await WhatsAppService.disconnect();
  res.json({ success: true, message: 'Logout berhasil' });
});

// ============================================
// middlewares/validation.middleware.js
// ============================================
const { body, validationResult } = require('express-validator');
const { AppError } = require('../utils/errors');

const validationRules = {
  sendMessage: [
    body('number').notEmpty().withMessage('Number wajib diisi')
      .matches(/^[0-9+\-() ]+$/).withMessage('Format nomor tidak valid'),
    body('message').notEmpty().withMessage('Message wajib diisi')
      .isString().withMessage('Message harus berupa string')
      .isLength({ max: 5000 }).withMessage('Message terlalu panjang (max 5000 karakter)')
  ],
  sendMedia: [
    body('number').notEmpty().withMessage('Number wajib diisi')
      .matches(/^[0-9+\-() ]+$/).withMessage('Format nomor tidak valid'),
    body('mediaUrl').notEmpty().withMessage('MediaUrl wajib diisi')
      .isURL().withMessage('MediaUrl harus berupa URL yang valid'),
    body('mediaType').optional()
      .isIn(['image', 'video', 'document', 'audio']).withMessage('MediaType tidak valid')
  ]
};

exports.validateRequest = (type) => {
  return [
    ...validationRules[type],
    (req, res, next) => {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new AppError(
          'Validation error',
          400,
          errors.array().map(e => e.msg).join(', ')
        );
      }
      next();
    }
  ];
};

// ============================================
// middlewares/auth.middleware.js
// ============================================
const { AppError } = require('../utils/errors');

exports.authenticate = (req, res, next) => {
  const apiKey = req.headers['x-api-key'] || req.query.apiKey;
  
  if (!apiKey || apiKey !== process.env.API_KEY) {
    throw new AppError('Invalid or missing API key', 401);
  }
  
  next();
};

// ============================================
// middlewares/error.middleware.js
// ============================================
const logger = require('../utils/logger');

exports.errorHandler = (err, req, res, next) => {
  logger.error('Error handler:', {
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
};

exports.notFoundHandler = (req, res) => {
  res.status(404).json({
    success: false,
    error: 'Endpoint tidak ditemukan'
  });
};

// ============================================
// utils/logger.js
// ============================================
const pino = require('pino');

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

module.exports = logger;

// ============================================
// utils/errors.js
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

module.exports = { AppError };

// ============================================
// utils/asyncHandler.js
// ============================================
exports.asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

// ============================================
// .env.example
// ============================================
/*
NODE_ENV=development
PORT=3000
LOG_LEVEL=info

# API Security (optional)
API_KEY=your-secret-api-key-here

# CORS
ALLOWED_ORIGINS=http://localhost:5678,https://your-n8n-instance.com

# Webhook for incoming messages
WEBHOOK_URL=https://your-n8n-instance.com/webhook/whatsapp-incoming
*/

// ============================================
// package.json
// ============================================
/*
{
  "name": "baileys-whatsapp-api",
  "version": "1.0.0",
  "description": "WhatsApp API using Baileys for n8n integration",
  "main": "server.js",
  "scripts": {
    "start": "node server.js",
    "dev": "nodemon server.js",
    "lint": "eslint .",
    "test": "jest"
  },
  "dependencies": {
    "@whiskeysockets/baileys": "^6.7.0",
    "@hapi/boom": "^10.0.1",
    "express": "^4.18.2",
    "express-validator": "^7.0.1",
    "express-rate-limit": "^7.1.5",
    "helmet": "^7.1.0",
    "cors": "^2.8.5",
    "dotenv": "^16.3.1",
    "pino": "^8.17.2",
    "pino-pretty": "^10.3.1",
    "qrcode": "^1.5.3",
    "node-cache": "^5.1.2",
    "node-fetch": "^3.3.2"
  },
  "devDependencies": {
    "nodemon": "^3.0.2",
    "eslint": "^8.56.0"
  },
  "engines": {
    "node": ">=16.0.0"
  }
}
*/
