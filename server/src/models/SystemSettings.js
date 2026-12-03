// 新增：APP登录开关默认true
// 在初始化或文档注释中说明

// src/models/SystemSettings.js
const mongoose = require('../storage/orm');

const systemSettingsSchema = new mongoose.Schema({
  // 设置键（唯一标识）
  key: {
    type: String,
    required: true,
    unique: true,
    index: true
  },
  
  // 设置值
  value: {
    type: mongoose.Schema.Types.Mixed,
    required: true
  },
  
  // 设置描述
  description: String,
  
  // 设置类型
  type: {
    type: String,
    enum: ['number', 'string', 'boolean', 'object', 'array'],
    default: 'string'
  },
  
  // 最后更新者
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }
}, {
  timestamps: true
});

// 静态方法：获取设置值
systemSettingsSchema.statics.getSetting = async function(key, defaultValue = null) {
  const setting = await this.findOne({ key });
  return setting ? setting.value : defaultValue;
};

// 静态方法：设置值
systemSettingsSchema.statics.setSetting = async function(key, value, description = '', type = 'string', userId = null) {
  const setting = await this.findOneAndUpdate(
    { key },
    { 
      value, 
      description, 
      type,
      updatedBy: userId 
    },
    { 
      upsert: true, 
      new: true 
    }
  );
  return setting;
};

// ===== 调试相关系统参数 =====

// 是否允许 localhost / 127.0.0.1 跨域调试（默认关闭：只能通过正式域名访问）
systemSettingsSchema.statics.getAllowLocalhostDebug = async function() {
  const value = await this.getSetting('allow_localhost_debug', false);
  return value === true || value === 'true' || value === 1 || value === '1';
};

systemSettingsSchema.statics.setAllowLocalhostDebug = async function(enabled, userId = null) {
  return this.setSetting(
    'allow_localhost_debug',
    enabled === true,
    '允许 localhost 调试（开启后 http://localhost:5173 / 5174 可跨域调用接口；关闭后只允许正式域名）',
    'boolean',
    userId
  );
};

// ===== web 首页 AI 通道（对话助手）=====
// 结构：{ mode, local: { baseUrl, model }, online: { baseUrl, model, apiKey } }
// 存 null 表示「没配过」，由服务层回落环境变量 LLM_PROXY_TARGET_ENDPOINT / AIBOT_MODEL。
const WEB_AI_MODES = ['local', 'online', 'auto'];

function normalizeChannelEndpoint(input) {
  const source = input && typeof input === 'object' ? input : {};
  const baseUrl = String(source.baseUrl || '').trim();
  const model = String(source.model || '').trim();
  const apiKey = String(source.apiKey || '').trim();
  return { baseUrl, model, apiKey };
}

function normalizeWebAiChannel(input) {
  const source = input && typeof input === 'object' ? input : {};
  const mode = String(source.mode || '').trim().toLowerCase();
  return {
    mode: WEB_AI_MODES.includes(mode) ? mode : 'local',
    local: normalizeChannelEndpoint(source.local),
    online: normalizeChannelEndpoint(source.online)
  };
}

systemSettingsSchema.statics.normalizeWebAiChannel = normalizeWebAiChannel;

systemSettingsSchema.statics.getWebAiChannel = async function() {
  const raw = await this.getSetting('web_ai_channel', null);
  if (!raw || typeof raw !== 'object') return null;
  return normalizeWebAiChannel(raw);
};

systemSettingsSchema.statics.setWebAiChannel = async function(channel, userId = null) {
  const value = normalizeWebAiChannel(channel);
  return this.setSetting(
    'web_ai_channel',
    value,
    'web 首页 AI 通道（local=本地/内网模型；online=线上 API；auto=本地优先，失败落线上）',
    'object',
    userId
  );
};

const SystemSettings = mongoose.model('SystemSettings', systemSettingsSchema);

module.exports = SystemSettings;
