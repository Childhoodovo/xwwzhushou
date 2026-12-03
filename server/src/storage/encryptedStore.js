const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * 本地加密存储：整个数据库就是一个文件，AES-256-GCM 加密。
 *
 *   <数据目录>/.key      32 字节随机密钥（首次运行自动生成，权限尽量收紧）
 *   <数据目录>/data.enc  密文：iv(12) + tag(16) + ciphertext
 *
 * 没有数据库、不用装服务，拷走 .key 和数据文件就能迁移。
 */

const DATE_TAG = '$__date';

function encode(value) {
  return JSON.stringify(value, (key, val) => {
    if (val instanceof Date) return { [DATE_TAG]: val.getTime() };
    return val;
  });
}

function decode(text) {
  return JSON.parse(text, (key, val) => {
    if (val && typeof val === 'object' && typeof val[DATE_TAG] === 'number') return new Date(val[DATE_TAG]);
    return val;
  });
}

class EncryptedStore {
  constructor(dataDir) {
    this.dir = path.resolve(dataDir || path.join(__dirname, '..', '..', 'data'));
    this.dataFile = path.join(this.dir, 'data.enc');
    this.keyFile = path.join(this.dir, '.key');
    this.timer = null;
    this.snapshot = null;
  }

  ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  key() {
    this.ensureDir();
    if (this._key) return this._key;
    try {
      const raw = fs.readFileSync(this.keyFile, 'utf8').trim();
      if (raw.length >= 32) {
        this._key = Buffer.from(raw, 'hex');
        return this._key;
      }
    } catch {
      // 第一次运行，下面生成
    }
    const key = crypto.randomBytes(32);
    fs.writeFileSync(this.keyFile, key.toString('hex'), { mode: 0o600 });
    this._key = key;
    return key;
  }

  load() {
    this.ensureDir();
    const key = this.key();
    try {
      const raw = fs.readFileSync(this.dataFile);
      if (!raw.length) return {};
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const body = raw.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const text = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
      return decode(text) || {};
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      // 密钥不对或文件损坏：不覆盖原文件，直接报错，避免把数据写没
      throw new Error(`本地数据文件读取失败（${this.dataFile}）：${error.message}`);
    }
  }

  write(db) {
    this.ensureDir();
    const key = this.key();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(encode(db), 'utf8'), cipher.final()]);
    const payload = Buffer.concat([iv, cipher.getAuthTag(), body]);
    const tmp = `${this.dataFile}.tmp`;
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, this.dataFile);
  }

  /** 写盘合并：一秒内改十次也只写一次，命令回传不会把磁盘打满 */
  schedule(db) {
    this.snapshot = db;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.snapshot) {
        try {
          this.write(this.snapshot);
        } catch (error) {
          console.error('[本地存储] 写盘失败：', error.message);
        }
      }
    }, 150);
    if (this.timer.unref) this.timer.unref();
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.snapshot) this.write(this.snapshot);
  }
}

module.exports = { EncryptedStore };
