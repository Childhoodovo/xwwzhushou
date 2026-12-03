const mongoose = require('../storage/orm');

/**
 * 下发给本地助手的一条命令。
 *
 * status 流转：pending → running → done / failed；超时没人领是 timeout，管理员可 cancel。
 * 认领必须用 CAS（pending → running + leaseUntil），长轮询重投时才不会执行两次。
 */
const localCommandSchema = new mongoose.Schema({
  commandId: { type: String, required: true, unique: true, index: true },
  agentId: { type: String, required: true, index: true },
  action: { type: String, required: true },
  payload: { type: mongoose.Schema.Types.Mixed, default: {} },

  status: {
    type: String,
    enum: ['pending', 'running', 'done', 'failed', 'timeout', 'cancelled'],
    default: 'pending',
    index: true
  },
  output: { type: String, default: '' },
  error: { type: String, default: '' },
  exitCode: { type: Number, default: null },

  // 谁触发的：企微 userid / 后台管理员 _id
  requestedBy: { type: String, default: '' },
  requestedVia: { type: String, default: '' },
  // 触发时的原始问句，便于事后追因
  question: { type: String, default: '' },

  leaseUntil: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  finishedAt: { type: Date, default: null }
}, { timestamps: true, collection: 'localcommands' });

localCommandSchema.index({ agentId: 1, status: 1, createdAt: 1 });
// 命令留 14 天，避免审计表无限膨胀
localCommandSchema.index({ createdAt: 1 }, { expireAfterSeconds: 14 * 24 * 3600 });

module.exports = mongoose.model('LocalCommand', localCommandSchema);
