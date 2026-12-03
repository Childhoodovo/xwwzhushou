// ...existing code...
// src/models/User.js
const mongoose = require('../storage/orm');
const bcrypt = require('bcryptjs');
const { USER_ROLES } = require('../config/constants');
const {
  ALL_PERMISSION_KEYS,
  ROLE_PERMISSION_DEFAULTS,
  buildNullCustomPermissions,
  applyPageViewPermissionCoupling
} = require('../config/permissionConfig');

const userSchema = new mongoose.Schema({
  username: {
    type: String,
    required: [true, '用户名不能为空'],
    unique: true,
    trim: true,
    minlength: [2, '用户名至少2个字符'],
    maxlength: [30, '用户名最多30个字符']
  },
  
  email: {
    type: String,
    required: [true, '邮箱不能为空'],
    unique: true,
    trim: true,
    lowercase: true,
    match: [/^\S+@\S+\.\S+$/, '请输入有效的邮箱地址']
  },
  
  password: {
    type: String,
    required: [true, '密码不能为空'],
    minlength: [6, '密码至少6个字符'],
    select: false
  },
  
  role: {
    type: String,
    enum: Object.values(USER_ROLES),
    default: USER_ROLES.CUSTOMER
  },
  
  // 细分权限配置（可自由分配，覆盖角色的默认权限）
  customPermissions: ALL_PERMISSION_KEYS.reduce((accumulator, key) => {
    accumulator[key] = { type: Boolean, default: null };
    return accumulator;
  }, {}),

  // 状态
  isActive: {
    type: Boolean,
    default: true
  },

  // 系统登录权限（关闭后无法登录）
  canLogin: {
    type: Boolean,
    default: true
  },

  // 每次安全状态变化时递增，用于让旧JWT立即失效
  tokenVersion: {
    type: Number,
    default: 0
  },

  // 是否为默认超级管理员（不可删除）
  isDefaultSuperAdmin: {
    type: Boolean,
    default: false
  },
  
  // 邮箱验证相关
  emailVerified: {
    type: Boolean,
    default: false
  },
  emailVerificationToken: String,
  emailVerificationExpiry: Date,
  // 邮箱验证码输错次数
  emailVerificationAttempts: {
    type: Number,
    default: 0
  },
  
  // 密码修改验证
  passwordChangeVerified: {
    type: Boolean,
    default: false
  },
  passwordChangeToken: String,
  passwordChangeExpiry: Date,

  // 数据库备份/导入邮箱验证码
  backupOperationEmailCode: String,
  backupOperationEmailCodeExpires: Date,

  // 登录安全防护
  loginAttempts: {
    type: Number,
    default: 0
  },
  lockUntil: {
    type: Date,
    default: null
  },
  lastLogin: Date,
  loginCount: {
    type: Number,
    default: 0
  },
  
  // 微信绑定
  wechatOpenId: String,
  wechatUnionId: String,
  wecomUserId: String,

  // 头像（企业微信登录时同步）
  avatar: String,
  
  // 时间戳
  createdAt: {
    type: Date,
    default: Date.now
  },
  
  updatedAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});

// 索引
userSchema.index({ username: 1 });
userSchema.index({ email: 1 });
userSchema.index({ role: 1 });
userSchema.index({ isActive: 1 });
userSchema.index({ emailVerificationToken: 1 });
userSchema.index({ passwordChangeToken: 1 });

const ROLE_PERMISSIONS = ROLE_PERMISSION_DEFAULTS;

const SUPER_ADMIN_EFFECTIVE_PERMISSIONS = Object.keys(ROLE_PERMISSIONS[USER_ROLES.SUPER_ADMIN]).reduce((accumulator, key) => {
  accumulator[key] = true;
  return accumulator;
}, {});

// 权限与职位绑定的角色：仅 super_admin，其权限由 SUPER_ADMIN_EFFECTIVE_PERMISSIONS 决定，customPermissions 不生效
const ROLE_BOUND_PERMISSION_ROLES = new Set([USER_ROLES.SUPER_ADMIN]);

// 获取用户有效权限
// - super_admin：始终全部权限（包括未来新增的），不受任何配置影响
// - admin / 其他职位：customPermissions 即为最终权限，null/未设置 = false，无角色默认兜底
// - 「系统菜单开关」=「模块查看权限」：page_* 与 *_view 任一为 true 即两者都算 true（见 permissionConfig）
userSchema.methods.getPermissions = function() {
  // super_admin：全部权限
  if (this.role === USER_ROLES.SUPER_ADMIN) {
    return { ...SUPER_ADMIN_EFFECTIVE_PERMISSIONS };
  }

  // admin 及其他职位统一逻辑：customPermissions 决定一切，无默认值兜底
  const perms = {};
  ALL_PERMISSION_KEYS.forEach(key => {
    const customValue = this.customPermissions?.[key];
    perms[key] = customValue === true;
  });
  // 系统菜单开关 ⇄ 该模块查看权限：勾了任一个就算拥有查看权限
  return applyPageViewPermissionCoupling(perms);
};

userSchema.methods.getEmptyCustomPermissions = function() {
  return buildNullCustomPermissions();
};

// 检查用户是否拥有某个权限
userSchema.methods.hasPermission = function(permissionName) {
  const perms = this.getPermissions();
  return perms[permissionName] === true;
};

// 检查用户是否拥有多个权限（AND条件）
userSchema.methods.hasPermissions = function(permissionNames) {
  if (!Array.isArray(permissionNames)) {
    return this.hasPermission(permissionNames);
  }
  return permissionNames.every(perm => this.hasPermission(perm));
};

// 检查用户是否拥有任一权限（OR条件）
userSchema.methods.hasAnyPermission = function(permissionNames) {
  if (!Array.isArray(permissionNames)) {
    return this.hasPermission(permissionNames);
  }
  return permissionNames.some(perm => this.hasPermission(perm));
};

// 获取操作日志视图权限
// - super_admin：全部日志（路由层 requireSuperAdmin 已拦截）
// - admin + logs_view=true：DANGER 级别
// - 其他角色 + logs_view=true：全部级别（DANGER/WARNING/INFO）
// - 无 logs_view：无日志权限
userSchema.methods.getLogViewLevel = function() {
  if (this.role === USER_ROLES.SUPER_ADMIN) {
    return ['DANGER', 'WARNING', 'INFO'];
  }
  if (this.hasPermission('logs_view')) {
    if (this.role === USER_ROLES.ADMIN) {
      return ['DANGER']; // 管理员即使有 logs_view，也只能看 DANGER 级别
    }
    return ['DANGER', 'WARNING', 'INFO'];
  }
  return [];
};

// 密码加密中间件
userSchema.pre('save', async function(next) {
  if (!this.isModified('password')) return next();
  
  try {
    const salt = await bcrypt.genSalt(12);
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (error) {
    next(error);
  }
});

// 密码验证方法
userSchema.methods.comparePassword = async function(candidatePassword) {
  return await bcrypt.compare(candidatePassword, this.password);
};

// 更新登录信息
userSchema.methods.updateLoginInfo = async function() {
  this.lastLogin = new Date();
  this.loginCount += 1;
  await this.save({ validateBeforeSave: false });
};

// 虚拟字段：用户显示名称
userSchema.virtual('displayName').get(function() {
  return this.username;
});

// 虚拟字段：是否为管理员 (允许登录后台的角色)
userSchema.virtual('isAdmin').get(function() {
  const allowedRoles = [
    USER_ROLES.ADMIN,
    USER_ROLES.SUPER_ADMIN,
    USER_ROLES.STAFF
  ];
  return allowedRoles.includes(this.role);
});

// 虚拟字段：是否为超级管理员
userSchema.virtual('isSuperAdmin').get(function() {
  return this.role === USER_ROLES.SUPER_ADMIN;
});

module.exports = mongoose.model('User', userSchema);