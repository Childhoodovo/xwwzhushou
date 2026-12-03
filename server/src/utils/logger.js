// src/utils/logger.js
const fs = require('fs');
const path = require('path');
const { chinaLogTimestamp } = require('./timezone');

class Logger {
  constructor() {
    this.logDir = path.join(__dirname, '../../logs');
    this.ensureLogDir();
  }

  ensureLogDir() {
    if (!fs.existsSync(this.logDir)) {
      fs.mkdirSync(this.logDir, { recursive: true });
    }
  }

  formatMessage(level, message, meta = {}) {
    return JSON.stringify({
      timestamp: chinaLogTimestamp(),
      level,
      message,
      ...meta
    }) + '\n';
  }

  writeLog(filename, content) {
    const filepath = path.join(this.logDir, filename);
    fs.appendFileSync(filepath, content);
  }

  info(message, meta = {}) {
    const log = this.formatMessage('INFO', message, meta);
    console.log(log);
    this.writeLog('app.log', log);
  }

  error(message, meta = {}) {
    const log = this.formatMessage('ERROR', message, meta);
    console.error(log);
    this.writeLog('error.log', log);
  }

  warn(message, meta = {}) {
    const log = this.formatMessage('WARN', message, meta);
    console.warn(log);
    this.writeLog('app.log', log);
  }

  debug(message, meta = {}) {
    if (process.env.NODE_ENV === 'development') {
      const log = this.formatMessage('DEBUG', message, meta);
      console.debug(log);
    }
  }
}

module.exports = new Logger();
