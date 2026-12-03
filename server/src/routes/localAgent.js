const express = require('express');
const rateLimit = require('express-rate-limit');
const auth = require('../middleware/auth');
const LocalAgentController = require('../controllers/LocalAgentController');

/**
 * 本地电脑助手（小蛙蛙助手的"手"）。
 *
 * agent 侧：pair / heartbeat / commands / commands/:id/result
 *   - pair 用一次性配对码，公开但限流（防暴力猜 8 位码）；
 *   - 其余三个用 x-agent-token 鉴权，不走用户登录态。
 * 管理侧：agents / pair-code / commands / test —— JWT + 超管。
 */

const router = express.Router();

// 配对码 8 位数字，10 分钟有效；限 10 分钟 20 次，防枚举
const pairLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: '配对尝试过于频繁，请稍后再试' }
});

router.post('/pair', pairLimiter, (req, res) => LocalAgentController.pair(req, res));
router.post('/heartbeat', LocalAgentController.requireAgent, (req, res) => LocalAgentController.heartbeat(req, res));
// 长轮询：本地代理挂着这个请求等命令，默认 20 秒
router.get('/commands', LocalAgentController.requireAgent, (req, res) => LocalAgentController.poll(req, res));
// 截图单独上传（图片太大，不能塞进 result 的 output）
router.post('/commands/:commandId/image', LocalAgentController.requireAgent, (req, res) => LocalAgentController.uploadCommandImage(req, res));
router.post('/commands/:commandId/result', LocalAgentController.requireAgent, (req, res) => LocalAgentController.reportResult(req, res));

// ---- 自助：任何登录用户只管自己名下的电脑（可以有多台，按编号区分） --------
router.get('/my-binding', auth.verifyToken, (req, res) => LocalAgentController.getMyBinding(req, res));
router.post('/my-pair-code', auth.verifyToken, (req, res) => LocalAgentController.createMyPairCode(req, res));
router.delete('/my-binding', auth.verifyToken, (req, res) => LocalAgentController.unbindMyAgent(req, res));
// 只解绑其中一台
router.delete('/my-binding/:agentId', auth.verifyToken, (req, res) => LocalAgentController.unbindMyAgent(req, res));
// 自己调自己电脑的权限
router.patch('/my-binding/:agentId', auth.verifyToken, (req, res) => LocalAgentController.updateMyAgent(req, res));
// 自己那台电脑的执行记录
router.get('/my-binding/:agentId/commands', auth.verifyToken, (req, res) => LocalAgentController.listMyCommands(req, res));

// ---- 管理端：只有超管能管"能控制哪台电脑" ---------------------------------
router.get('/agents', auth.verifyToken, auth.requireSuperAdmin, (req, res) => LocalAgentController.listAgents(req, res));
router.patch('/agents/:agentId', auth.verifyToken, auth.requireSuperAdmin, (req, res) => LocalAgentController.updateAgent(req, res));
// 执行记录：路径不能和 agent 侧的 /commands 长轮询撞车
router.get('/agents/commands', auth.verifyToken, auth.requireSuperAdmin, (req, res) => LocalAgentController.listCommands(req, res));
// 按员工管助手：查绑定 / 生成绑定码 / 解绑（一人只能绑一台电脑）
router.get('/agents/:userId/binding', auth.verifyToken, auth.requireSuperAdmin, (req, res) => LocalAgentController.getUserBinding(req, res));
router.post('/agents/:userId/pair-code', auth.verifyToken, auth.requireSuperAdmin, (req, res) => LocalAgentController.createPairCodeForUser(req, res));
router.post('/agents/:userId/claim', auth.verifyToken, auth.requireSuperAdmin, (req, res) => LocalAgentController.claimAgentForUser(req, res));
router.delete('/agents/:userId/binding', auth.verifyToken, auth.requireSuperAdmin, (req, res) => LocalAgentController.unbindUserAgent(req, res));
router.post('/pair-code', auth.verifyToken, auth.requireSuperAdmin, (req, res) => LocalAgentController.createPairCode(req, res));
router.post('/test', auth.verifyToken, auth.requireSuperAdmin, (req, res) => LocalAgentController.testCommand(req, res));

module.exports = router;
