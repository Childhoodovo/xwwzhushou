const mongoose = require('../storage/orm');

/**
 * 一次性配对码：管理员在后台生成 8 位数字，本地助手首次运行时输入，
 * 换回 agentToken。10 分钟有效、用完即废，比手输长 token 安全也好用。
 */
const localPairCodeSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true, index: true },
  scope: { type: String, enum: ['readonly', 'control', 'full'], default: 'control' },
  allowRoots: { type: [String], default: [] },
  note: { type: String, default: '' },
  createdBy: { type: String, default: '' },
  // 这张码是发给哪个员工的：配对成功后电脑就归属他
  targetUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  targetUserName: { type: String, default: '' },
  // 换绑用：这张码绑定成功后固定占用这个编号（0 = 新排一号）
  targetSeq: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
  usedAt: { type: Date, default: null },
  usedByAgentId: { type: String, default: '' },
  usedFromIp: { type: String, default: '' }
}, { timestamps: true, collection: 'localpaircodes' });

localPairCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('LocalPairCode', localPairCodeSchema);
