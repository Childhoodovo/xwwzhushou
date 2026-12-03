// 权限模型（开源版）：只按角色区分
//
// super_admin / admin / staff / customer 四种角色，具体能做什么由路由层判断，
// 不再维护业务模块级别的权限位。
const { USER_ROLES } = require('./constants');

// 仅保留一个通用权限位：查看操作日志
const ALL_PERMISSION_KEYS = ['logs_view'];

const ROLE_PERMISSION_DEFAULTS = Object.values(USER_ROLES).reduce((accumulator, role) => {
  accumulator[role] = ALL_PERMISSION_KEYS.reduce((perms, key) => {
    perms[key] = role === USER_ROLES.SUPER_ADMIN;
    return perms;
  }, {});
  return accumulator;
}, {});

/** 新建用户时的空白权限表：null = 未单独设置 */
function buildNullCustomPermissions() {
  return ALL_PERMISSION_KEYS.reduce((accumulator, key) => {
    accumulator[key] = null;
    return accumulator;
  }, {});
}

/** 预留的联动钩子：开源版没有页面/动作两级权限，原样返回 */
function applyPageViewPermissionCoupling(permissions) {
  return permissions;
}

module.exports = {
  ALL_PERMISSION_KEYS,
  ROLE_PERMISSION_DEFAULTS,
  buildNullCustomPermissions,
  applyPageViewPermissionCoupling
};
