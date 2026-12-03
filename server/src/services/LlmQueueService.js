// src/services/LlmQueueService.js
//
// 全局大模型调用队列 —— 所有 AI 入口共用一条闸门。
//
// 为什么必须排队：上游 dmx.xiaowawa.com 实测不支持并行。
//   单请求 1380ms，两个并发 2410ms，三个并发 3907ms —— 基本等于排三次队，
//   并发不但没提速，反而让每个请求都变慢，还会把上游压出超时。
//   所以这里默认并发度就是 1（严格串行），要放开只能改 LLM_QUEUE_CONCURRENCY。
//
// 优先级（数字小的先跑，同级按先来后到）：
//   high   售后会话 AI 总结、客服消息自动建单 —— 客服正等着用，卡住就是事故
//   normal 群聊 / 私聊小蛙蛙助手、客服自动回复 —— 用户在等，但慢一点能接受
//   low    Web 后台首页 AI 提问、管理端透传 —— 自己人用，可以等
//
// 用法二选一：
//   // 一次性执行，结束自动还槽位
//   await llmQueue.run({ name: 'kf-summary', priority: 'high' }, async () => { ... });
//
//   // 流式 / 长任务：手动持有槽位直到最后一片吐完
//   const lease = await llmQueue.acquire({ name: 'web-chat', priority: 'low' });
//   try { ... } finally { lease.release(); }
//
// 环境变量：
//   LLM_QUEUE_CONCURRENCY  并发度，默认 1（实测上游只能串行，不建议改）
//   LLM_QUEUE_MAX          队列上限，默认 200，超了直接拒绝，防止内存被堆爆
//   LLM_QUEUE_TIMEOUT_MS   排队最长等待，默认 180000（3 分钟），超时抛错让调用方降级

const logger = require('../utils/logger');

const PRIORITIES = { high: 0, normal: 1, low: 2 };
const PRIORITY_NAMES = { 0: 'high', 1: 'normal', 2: 'low' };

function toInt(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

/** 任务开始/结束时摘掉 abort 监听，避免 AbortSignal 活很久时监听器越堆越多 */
function detachAbortListener(job) {
  if (job.onAbort && job.signal) {
    try {
      job.signal.removeEventListener('abort', job.onAbort);
    } catch {}
  }
}

class LlmQueueService {
  constructor() {
    this.concurrency = Math.min(toInt(process.env.LLM_QUEUE_CONCURRENCY, 1), 8);
    this.maxQueue = toInt(process.env.LLM_QUEUE_MAX, 200);
    this.defaultQueueTimeoutMs = toInt(process.env.LLM_QUEUE_TIMEOUT_MS, 180000);

    this.running = 0;
    this.waiting = [];
    this.seq = 0;

    this.stats = {
      enqueued: 0,
      started: 0,
      finished: 0,
      failed: 0,
      rejected: 0,
      timedOut: 0,
      totalWaitMs: 0,
      totalRunMs: 0,
      lastWaitMs: 0
    };
  }

  /**
   * 申请一个槽位。返回 lease，必须 release（或让 run() 帮你释放）。
   *
   * @param {object} options
   * @param {string} [options.name]           任务名，只用于日志和统计
   * @param {'high'|'normal'|'low'} [options.priority]
   * @param {number} [options.queueTimeoutMs] 排队超时，超过就抛错
   * @param {AbortSignal} [options.signal]    外部中断（用户又发一句、客户端断开）
   */
  acquire(options = {}) {
    const name = String(options.name || 'llm');
    const priority = PRIORITIES[options.priority] === undefined ? PRIORITIES.normal : PRIORITIES[options.priority];
    const queueTimeoutMs = toInt(options.queueTimeoutMs, this.defaultQueueTimeoutMs);
    const signal = options.signal || null;

    if (this.waiting.length >= this.maxQueue) {
      this.stats.rejected += 1;
      return Promise.reject(new Error(`模型排队已满（${this.waiting.length}/${this.maxQueue}），请稍后再试`));
    }

    return new Promise((resolve, reject) => {
      const job = {
        id: ++this.seq,
        name,
        priority,
        enqueuedAt: Date.now(),
        startedAt: 0,
        resolve,
        reject,
        timer: null,
        cancelled: false,
        onAbort: null,
        signal
      };

      job.timer = setTimeout(() => {
        job.cancelled = true;
        this.removeFromQueue(job);
        this.stats.timedOut += 1;
        logger.warn('[模型队列] 排队超时', {
          name,
          priority: PRIORITY_NAMES[priority],
          waitedMs: Date.now() - job.enqueuedAt,
          running: this.running,
          waiting: this.waiting.length
        });
        reject(new Error(`模型排队超时（已等 ${Math.round((Date.now() - job.enqueuedAt) / 1000)} 秒）`));
      }, queueTimeoutMs);

      if (signal) {
        job.onAbort = () => {
          job.cancelled = true;
          this.removeFromQueue(job);
          clearTimeout(job.timer);
          reject(new Error('模型排队已取消'));
        };
        if (signal.aborted) {
          job.onAbort();
          return;
        }
        signal.addEventListener('abort', job.onAbort, { once: true });
      }

      this.insertByPriority(job);
      this.stats.enqueued += 1;
      this.pump();
    });
  }

  /** 一次性任务：拿到槽位跑完自动释放 */
  async run(options, fn) {
    const lease = await this.acquire(options);
    try {
      return await fn(lease);
    } finally {
      lease.release();
    }
  }

  /** 把任务按优先级插进等待队列，同级先来后到（不打断正在排的人） */
  insertByPriority(job) {
    let index = 0;
    while (index < this.waiting.length && this.waiting[index].priority <= job.priority) {
      index += 1;
    }
    this.waiting.splice(index, 0, job);
  }

  removeFromQueue(job) {
    const index = this.waiting.indexOf(job);
    if (index !== -1) this.waiting.splice(index, 1);
  }

  /** 有空位就放任务上去跑 */
  pump() {
    while (this.running < this.concurrency && this.waiting.length > 0) {
      const job = this.waiting.shift();
      if (job.cancelled) continue;

      clearTimeout(job.timer);
      detachAbortListener(job);

      job.startedAt = Date.now();
      const waitedMs = job.startedAt - job.enqueuedAt;

      this.running += 1;
      this.stats.started += 1;
      this.stats.totalWaitMs += waitedMs;
      this.stats.lastWaitMs = waitedMs;

      // 排太久的打个点，方便事后看是不是上游又卡了
      if (waitedMs > 5000) {
        logger.warn('[模型队列] 排队较久', {
          name: job.name,
          priority: PRIORITY_NAMES[job.priority],
          waitedMs,
          running: this.running,
          waiting: this.waiting.length
        });
      }

      job.resolve(this.buildLease(job, waitedMs));
    }
  }

  buildLease(job, waitedMs) {
    let released = false;
    const service = this;
    return {
      name: job.name,
      priority: PRIORITY_NAMES[job.priority],
      waitedMs,
      get released() {
        return released;
      },
      release() {
        if (released) return;
        released = true;
        const runMs = Date.now() - job.startedAt;
        service.running = Math.max(0, service.running - 1);
        service.stats.finished += 1;
        service.stats.totalRunMs += runMs;
        detachAbortListener(job);
        service.pump();
      }
    };
  }

  /** 供 /health 或后台看的实时状态 */
  snapshot() {
    const avgWait = this.stats.started ? Math.round(this.stats.totalWaitMs / this.stats.started) : 0;
    const avgRun = this.stats.finished ? Math.round(this.stats.totalRunMs / this.stats.finished) : 0;
    return {
      concurrency: this.concurrency,
      running: this.running,
      waiting: this.waiting.length,
      maxQueue: this.maxQueue,
      waitingByPriority: this.waiting.reduce((acc, job) => {
        const key = PRIORITY_NAMES[job.priority];
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      }, {}),
      queue: this.waiting.map((job) => ({
        name: job.name,
        priority: PRIORITY_NAMES[job.priority],
        waitedMs: Date.now() - job.enqueuedAt
      })),
      stats: {
        ...this.stats,
        avgWaitMs: avgWait,
        avgRunMs: avgRun
      }
    };
  }

  /** 测试用：清空等待队列 */
  reset() {
    this.waiting.forEach((job) => {
      clearTimeout(job.timer);
      try {
        job.reject(new Error('队列已重置'));
      } catch {}
    });
    this.waiting = [];
    this.running = 0;
  }
}

// 全局单例：同一个进程里所有 AI 入口共用
const instance = new LlmQueueService();

if (instance.concurrency > 1) {
  logger.warn('[模型队列] 并发度大于 1，实测上游并不支持并行，确认这是你要的', {
    concurrency: instance.concurrency
  });
}

module.exports = instance;
module.exports.LlmQueueService = LlmQueueService;
module.exports.PRIORITIES = PRIORITIES;
