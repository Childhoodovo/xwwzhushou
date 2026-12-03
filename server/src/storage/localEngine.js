const crypto = require('crypto');
const { EncryptedStore } = require('./encryptedStore');

/**
 * 一个够用的「本地版 mongoose」。
 *
 * 只实现内核真正用到的那部分：Schema / model / save / find / findOne /
 * findById / findOneAndUpdate / updateOne / updateMany / deleteOne /
 * deleteMany / countDocuments / create / sort / limit / skip / select / lean。
 *
 * 数据放在内存，落盘交给 EncryptedStore（加密的单个文件）。
 */

const DATE_KEYS = new Set(['createdAt', 'updatedAt']);

function newObjectId() {
  return crypto.randomBytes(12).toString('hex');
}

class ObjectId {
  constructor(value) {
    this._id = value ? String(value) : newObjectId();
  }
  toString() { return this._id; }
  toJSON() { return this._id; }
  valueOf() { return this._id; }
  equals(other) { return this._id === toId(other); }
}

function toId(value) {
  if (value == null) return '';
  if (value instanceof ObjectId) return value._id;
  if (typeof value === 'object' && value._id) return String(value._id);
  return String(value);
}

function isValidObjectId(value) {
  if (value instanceof ObjectId) return true;
  return typeof value === 'string' && /^[0-9a-fA-F]{24}$/.test(value);
}

function clone(value) {
  if (value == null || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(clone);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key.startsWith('__')) continue;
    out[key] = clone(item);
  }
  return out;
}

function getPath(doc, path) {
  return String(path).split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), doc);
}

function setPath(doc, path, value) {
  const keys = String(path).split('.');
  let cursor = doc;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (cursor[keys[i]] == null || typeof cursor[keys[i]] !== 'object') cursor[keys[i]] = {};
    cursor = cursor[keys[i]];
  }
  cursor[keys[keys.length - 1]] = value;
}

function unsetPath(doc, path) {
  const keys = String(path).split('.');
  let cursor = doc;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (cursor[keys[i]] == null) return;
    cursor = cursor[keys[i]];
  }
  delete cursor[keys[keys.length - 1]];
}

function comparable(value) {
  if (value instanceof Date) return value.getTime();
  if (value instanceof ObjectId) return value._id;
  if (value && typeof value === 'object' && value._id) return String(value._id);
  return value;
}

function equal(a, b) {
  const left = comparable(a);
  const right = comparable(b);
  if (left == null || right == null) return left == null && right == null;
  if (typeof left === 'number' && typeof right === 'number') return left === right;
  return String(left) === String(right);
}

function compare(a, b) {
  const left = comparable(a);
  const right = comparable(b);
  if (left == null && right == null) return 0;
  if (left == null) return -1;
  if (right == null) return 1;
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  return String(left).localeCompare(String(right));
}

/** 支持 $or / $and / 字段相等 / $gt $gte $lt $lte $in $nin $ne $exists $regex */
function matches(doc, filter) {
  if (!filter || typeof filter !== 'object') return true;

  for (const [key, expected] of Object.entries(filter)) {
    if (key === '$or') {
      if (!Array.isArray(expected) || !expected.some((item) => matches(doc, item))) return false;
      continue;
    }
    if (key === '$and') {
      if (!Array.isArray(expected) || !expected.every((item) => matches(doc, item))) return false;
      continue;
    }
    if (key.startsWith('$')) continue;

    const actual = getPath(doc, key);
    if (expected instanceof Date || expected instanceof ObjectId || expected === null
      || typeof expected !== 'object' || Array.isArray(expected)) {
      if (!equal(actual, expected)) return false;
      continue;
    }

    for (const [op, value] of Object.entries(expected)) {
      if (op === '$gt' && !(compare(actual, value) > 0)) return false;
      else if (op === '$gte' && !(compare(actual, value) >= 0)) return false;
      else if (op === '$lt' && !(compare(actual, value) < 0)) return false;
      else if (op === '$lte' && !(compare(actual, value) <= 0)) return false;
      else if (op === '$ne' && equal(actual, value)) return false;
      else if (op === '$in' && !(Array.isArray(value) && value.some((item) => equal(actual, item)))) return false;
      else if (op === '$nin' && Array.isArray(value) && value.some((item) => equal(actual, item))) return false;
      else if (op === '$exists' && (actual !== undefined) !== Boolean(value)) return false;
      else if (op === '$regex') {
        const regex = value instanceof RegExp ? value : new RegExp(String(value), expected.$options || '');
        if (!regex.test(String(actual == null ? '' : actual))) return false;
      } else if (op === '$size' && !(Array.isArray(actual) && actual.length === Number(value))) return false;
      else if (!op.startsWith('$') && !equal(actual, value)) return false;
    }
  }
  return true;
}

function sortDocs(docs, spec) {
  if (!spec) return docs;
  const entries = typeof spec === 'string'
    ? spec.trim().split(/\s+/).map((field) => [field, 1])
    : Object.entries(spec);
  return docs.slice().sort((a, b) => {
    for (const [field, dir] of entries) {
      const result = compare(getPath(a, field), getPath(b, field));
      if (result !== 0) return Number(dir) < 0 ? -result : result;
    }
    return 0;
  });
}

class Schema {
  constructor(definition = {}, options = {}) {
    this.definition = definition;
    this.options = options || {};
    this.methods = {};
    this.statics = {};
    this.virtuals = {};
    this.__preSave = [];
  }
  index() { return this; }
  pre(hook, fn) {
    if (hook === 'save' && typeof fn === 'function') this.__preSave.push(fn);
    return this;
  }
  post() { return this; }
  virtual(name) {
    const schema = this;
    return {
      get(fn) {
        schema.virtuals[name] = fn;
        return this;
      }
    };
  }
  path(name) {
    return this.definition[name] || { options: {} };
  }
  eachPath(fn) {
    Object.entries(this.definition).forEach(([name, def]) => fn(name, def || {}));
  }
  set() { return this; }
  plugin() { return this; }
}

function applyDefaults(schema, raw) {
  const out = Object.assign({}, raw);
  for (const [path, def] of Object.entries(schema.definition)) {
    if (!def || typeof def !== 'object') continue;
    if (out[path] !== undefined) continue;
    if (def.default !== undefined) out[path] = typeof def.default === 'function' ? def.default() : clone(def.default);
  }
  return out;
}

function project(doc, select, schema) {
  const text = String(select || '').trim();
  const hidden = new Set();
  for (const [path, def] of Object.entries(schema.definition)) {
    if (def && def.options && def.options.select === false) hidden.add(path);
  }

  if (!text) {
    const out = clone(doc);
    hidden.forEach((path) => { delete out[path]; });
    return out;
  }

  const tokens = text.split(/\s+/).filter(Boolean);
  const includes = tokens.filter((item) => !item.startsWith('-') && !item.startsWith('+'));
  const plus = tokens.filter((item) => item.startsWith('+')).map((item) => item.slice(1));
  const minus = tokens.filter((item) => item.startsWith('-')).map((item) => item.slice(1));

  if (includes.length) {
    const out = {};
    const keep = new Set(['_id', ...includes, ...plus]);
    for (const key of keep) {
      if (doc[key] !== undefined) out[key] = clone(doc[key]);
    }
    return out;
  }

  const out = clone(doc);
  hidden.forEach((path) => {
    if (!plus.includes(path)) delete out[path];
  });
  minus.forEach((path) => { delete out[path]; });
  return out;
}

function applyUpdate(doc, update, schema) {
  if (!update || typeof update !== 'object') return doc;
  for (const [key, value] of Object.entries(update)) {
    if (key === '$set') {
      for (const [path, val] of Object.entries(value || {})) setPath(doc, path, val);
    } else if (key === '$unset') {
      for (const path of Object.keys(value || {})) unsetPath(doc, path);
    } else if (key === '$inc') {
      for (const [path, val] of Object.entries(value || {})) {
        setPath(doc, path, (Number(getPath(doc, path)) || 0) + Number(val || 0));
      }
    } else if (key === '$push') {
      for (const [path, val] of Object.entries(value || {})) {
        const list = Array.isArray(getPath(doc, path)) ? getPath(doc, path) : [];
        if (val && typeof val === 'object' && Array.isArray(val.$each)) {
          val.$each.forEach((item) => list.push(item));
          const slice = Number(val.$slice);
          const trimmed = Number.isFinite(slice) && slice < 0 ? list.slice(slice) : list;
          setPath(doc, path, trimmed);
        } else {
          list.push(val);
          setPath(doc, path, list);
        }
      }
    } else if (key === '$addToSet') {
      for (const [path, val] of Object.entries(value || {})) {
        const list = Array.isArray(getPath(doc, path)) ? getPath(doc, path) : [];
        if (!list.some((item) => equal(item, val))) list.push(val);
        setPath(doc, path, list);
      }
    } else if (!key.startsWith('$')) {
      setPath(doc, key, value);
    }
  }
  if (schema.options.timestamps) doc.updatedAt = new Date();
  return doc;
}

class Engine {
  constructor() {
    this.db = {};
    this.models = new Map();
    this.store = null;
    this.connected = false;
  }

  async connect(options = {}) {
    const dataDir = options.dataDir || process.env.LOCAL_DATA_DIR
      || require('path').join(__dirname, '..', '..', 'data');
    this.store = new EncryptedStore(dataDir);
    this.db = this.store.load();
    this.connected = true;
    this.dataDir = this.store.dir;
    return this;
  }

  collection(name) {
    if (!Array.isArray(this.db[name])) this.db[name] = [];
    return this.db[name];
  }

  persist() {
    if (this.store) this.store.schedule(this.db);
  }

  flush() {
    if (this.store) this.store.flush();
  }

  isValidObjectId(value) { return isValidObjectId(value); }

  get connection() {
    const engine = this;
    return {
      name: 'local',
      readyState: engine.connected ? 1 : 0,
      close: async () => { engine.flush(); engine.connected = false; }
    };
  }

  model(name) { return this.models.get(name); }
}

const engine = new Engine();

function createModel(name, schema) {
  const collectionName = name.toLowerCase();

  function Model(data) {
    if (!(this instanceof Model)) return new Model(data);
    const initial = applyDefaults(schema, data || {});
    Object.assign(this, initial);
    if (!this._id) this._id = newObjectId();
    if (schema.options.timestamps) {
      const now = new Date();
      if (!this.createdAt) this.createdAt = now;
      if (!this.updatedAt) this.updatedAt = now;
    }
    Object.defineProperty(this, '__original', { value: clone(initial), enumerable: false, writable: true });
    Object.defineProperty(this, '__persisted', { value: false, enumerable: false, writable: true });
  }

  Model.modelName = name;
  Model.schema = schema;

  // 静态方法（SystemSettings.getWebAiChannel 这类）也要挂到模型上，
  // 否则本地模式下会报「xxx is not a function」
  Object.assign(Model, schema.statics || {});

  Object.assign(Model.prototype, schema.methods || {});

  Model.prototype.isModified = function isModified(path) {
    // 新建的文档一律算「改过」，否则密码哈希这类 pre-save 钩子会被跳过
    if (!this.__persisted) return true;
    if (!path) return true;
    if (DATE_KEYS.has(path)) return false;
    return !equal(this[path], this.__original ? this.__original[path] : undefined);
  };

  Model.prototype.toObject = function toObject() {
    return project(this, '', schema);
  };

  Model.prototype.toJSON = function toJSON() {
    return this.toObject();
  };

  Model.prototype.save = async function save() {
    for (const hook of schema.__preSave) {
      await new Promise((resolve, reject) => {
        let settled = false;
        const done = (error) => {
          if (settled) return;
          settled = true;
          if (error) reject(error);
          else resolve();
        };
        try {
          const out = hook.call(this, done);
          if (out && typeof out.then === 'function') out.then(() => done(), done);
          else if (hook.length < 2) done();
        } catch (error) {
          done(error);
        }
      });
    }
    if (schema.options.timestamps) this.updatedAt = new Date();

    const list = engine.collection(collectionName);
    const raw = clone(this);
    const index = list.findIndex((item) => String(item._id) === String(this._id));
    if (index >= 0) {
      // 用 select 查出来的文档是"部分字段"，保存时合并回原记录，别把没查的字段删掉
      list[index] = Object.assign({}, list[index], raw);
    } else {
      list.push(raw);
    }

    this.__persisted = true;
    this.__original = clone(raw);
    engine.persist();
    return this;
  };

  Model.hydrate = function hydrate(raw) {
    const doc = Object.create(Model.prototype);
    Object.assign(doc, clone(raw));
    Object.defineProperty(doc, '__original', { value: clone(raw), enumerable: false, writable: true });
    Object.defineProperty(doc, '__persisted', { value: true, enumerable: false, writable: true });
    return doc;
  };

  function runQuery(filter, kind) {
    const list = engine.collection(collectionName).filter((item) => matches(item, filter || {}));
    return kind === 'findOne' ? list.slice(0, 1) : list;
  }

  class Query {
    constructor(filter, kind) {
      this.filter = filter || {};
      this.kind = kind;
      this.sortSpec = null;
      this.limitValue = 0;
      this.skipValue = 0;
      this.selectText = '';
      this.leanResult = false;
    }
    sort(spec) { this.sortSpec = spec; return this; }
    limit(value) { this.limitValue = Number(value) || 0; return this; }
    skip(value) { this.skipValue = Number(value) || 0; return this; }
    select(text) { this.selectText = String(text || ''); return this; }
    lean() { this.leanResult = true; return this; }
    exec() {
      let rows = sortDocs(runQuery(this.filter, this.kind), this.sortSpec);
      if (this.skipValue) rows = rows.slice(this.skipValue);
      if (this.limitValue) rows = rows.slice(0, this.limitValue);
      const mapped = rows.map((raw) => {
        const doc = Model.hydrate(raw);
        return this.leanResult ? project(doc, this.selectText, schema) : wrapSelect(doc, this.selectText);
      });
      return Promise.resolve(this.kind === 'findOne' ? (mapped[0] || null) : mapped);
    }
    then(resolve, reject) { return this.exec().then(resolve, reject); }
    catch(reject) { return this.exec().catch(reject); }
    finally(fn) { return this.exec().finally(fn); }
  }

  // 非 lean 查询也要按 select 裁字段：直接改实例上的字段（不影响原数组，clone 过）
  function wrapSelect(doc, text) {
    if (!text) return doc;
    const picked = project(doc, text, schema);
    Object.keys(doc).forEach((key) => {
      if (!(key in picked) && !key.startsWith('__')) delete doc[key];
    });
    return doc;
  }

  Model.find = (filter = {}) => new Query(filter, 'find');
  Model.findOne = (filter = {}) => new Query(filter, 'findOne');
  Model.findById = (id) => new Query({ _id: toId(id) }, 'findOne');
  Model.countDocuments = async (filter = {}) => runQuery(filter, 'find').length;

  // distinct：个人版要靠它判断「是不是只有一个账号绑了电脑」
  Model.distinct = async (field, filter = {}) => {
    const out = [];
    runQuery(filter || {}, 'find').forEach((row) => {
      const value = getPath(row, field);
      if (value === undefined || value === null) return;
      if (!out.some((item) => equal(item, value))) out.push(value);
    });
    return out;
  };

  Model.create = async (data) => {
    if (Array.isArray(data)) {
      const docs = [];
      for (const item of data) docs.push(await Model.create(item));
      return docs;
    }
    const doc = new Model(data);
    await doc.save();
    return doc;
  };

  Model.updateOne = async (filter, update) => {
    const list = engine.collection(collectionName);
    const hit = list.find((item) => matches(item, filter || {}));
    if (!hit) return { acknowledged: true, modifiedCount: 0 };
    applyUpdate(hit, update, schema);
    engine.persist();
    return { acknowledged: true, modifiedCount: 1 };
  };

  Model.updateMany = async (filter, update) => {
    const list = engine.collection(collectionName);
    const hits = list.filter((item) => matches(item, filter || {}));
    hits.forEach((hit) => applyUpdate(hit, update, schema));
    if (hits.length) engine.persist();
    return { acknowledged: true, modifiedCount: hits.length };
  };

  Model.deleteOne = async (filter) => {
    const list = engine.collection(collectionName);
    const index = list.findIndex((item) => matches(item, filter || {}));
    if (index < 0) return { acknowledged: true, deletedCount: 0 };
    list.splice(index, 1);
    engine.persist();
    return { acknowledged: true, deletedCount: 1 };
  };

  Model.deleteMany = async (filter = {}) => {
    const list = engine.collection(collectionName);
    const keep = list.filter((item) => !matches(item, filter));
    const removed = list.length - keep.length;
    if (removed) {
      engine.db[collectionName] = keep;
      engine.persist();
    }
    return { acknowledged: true, deletedCount: removed };
  };

  Model.findOneAndUpdate = async (filter, update, options = {}) => {
    const list = engine.collection(collectionName);
    let hit = list.find((item) => matches(item, filter || {}));

    if (!hit && options.upsert) {
      const base = Object.assign({}, filter);
      // upsert 时忽略操作符，只留等值条件当初始值
      Object.keys(base).forEach((key) => { if (key.startsWith('$')) delete base[key]; });
      hit = applyDefaults(schema, base);
      hit._id = newObjectId();
      if (schema.options.timestamps) {
        hit.createdAt = new Date();
        hit.updatedAt = new Date();
      }
      applyUpdate(hit, update, schema);
      list.push(hit);
      engine.persist();
      const created = Model.hydrate(hit);
      return options.new ? created : created;
    }

    if (!hit) return null;
    applyUpdate(hit, update, schema);
    engine.persist();
    return Model.hydrate(hit);
  };

  Model.init = async () => {};
  Model.ensureIndexes = async () => {};
  Model.syncIndexes = async () => {};

  engine.models.set(name, Model);
  return Model;
}

// 模仿 mongoose 的顶层 API
function SchemaFactory(definition, options) {
  return new Schema(definition, options);
}
SchemaFactory.Types = {
  ObjectId,
  String: String,
  Number: Number,
  Boolean: Boolean,
  Date: Date,
  Mixed: Object,
  Array: Array
};

const ormFacade = {
  Schema: SchemaFactory,
  model(name, schema) {
    if (schema) return createModel(name, schema);
    return engine.model(name);
  },
  connect: (options) => engine.connect(options),
  isValidObjectId,
  Types: { ObjectId },
  get connection() { return engine.connection; },
  engine
};

module.exports = ormFacade;
