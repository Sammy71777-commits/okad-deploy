/* OKAD AFRICA app core — build 20261214e */

/* ===== LOCAL STORAGE 工具(消除重复样板) ===== */
var Store = {
  /* 读 JSON,失败/空时返回 fallback */
  get: function(key, fallback){
    try{
      var s = localStorage.getItem(key);
      if(s === null || s === '') return fallback;
      return JSON.parse(s);
    }catch(e){
      console.warn('[Store.get]', key, e);
      return fallback;
    }
  },
  /* 写 JSON,失败静默 */
  set: function(key, val){
    try{ localStorage.setItem(key, JSON.stringify(val)); }
    catch(e){ console.warn('[Store.set]', key, e); }
  },
  /* 删除 */
  remove: function(key){
    try{ localStorage.removeItem(key); }catch(e){}
  }
};

/* ===== SUPABASE 数据层(云端主存, localStorage 离线兜底) =====
 * 配置: Admin → Settings 或 localStorage.okad_db_config = {url, anon}
 * 未配置时所有方法静默返回 false(不影响 localStorage)
 */
/* ============================================================
 *   API BASE —— 全站唯一的 API 入口
 *   --------------------------------------------------------------
 *   为什么需要它:
 *   api.okadafrica.com 的 DNS 委派在注册商侧失效(父区 .com 返回 NOANSWER),
 *   公网完全解析不到该域名 → 所有 API 调用报 "Network error"(注册失败即由此而来)。
 *   现在改走 Pages 站自身的 /api/* 路径,由 Pages 的 _worker.js 反向代理到后端 Worker。
 *   该路径无论主域名 DNS 是否修好都可用(同域相对路径,不需要额外 DNS)。
 *
 *   优先级:localStorage 覆盖 > 后台配置的 workerUrl > 站点同源 /api
 * ============================================================ */
var OKAD_API_BASE_DEFAULT = '';   /* 空 = 同源相对路径 /api */

function apiBase(){
  var override = '';
  try{ override = (localStorage.getItem('okad_api_base') || '').trim(); }catch(e){}
  /* 死域 api.okadafrica.com 是历史调试残留，会导致验证码请求发到死地址 → Send failed。
     一律忽略并清除，强制同源 /api 代理。 */
  if(override){
    if(override.indexOf('api.okadafrica.com') === -1) return override.replace(/\/+$/,'');
    try{ localStorage.removeItem('okad_api_base'); }catch(e){}
  }
  /* 后台 AI Tab 里配置的 Worker URL(如果指向 api.okadafrica.com 则忽略,那是死域) */
  var cfg = {};
  try{ cfg = (typeof getAIConfig === 'function') ? getAIConfig() : {}; }catch(e){ cfg = {}; }
  var w = (cfg && cfg.workerUrl ? String(cfg.workerUrl) : '').trim();
  if(w && w.indexOf('api.okadafrica.com') === -1) return w.replace(/\/+$/,'');
  return OKAD_API_BASE_DEFAULT;
}
function apiUrl(path){
  var p = String(path || '');
  if(p.charAt(0) === '/') p = p.replace(/^\/+/, '');
  return apiBase() + '/' + p;
}

/* apiBase() 返回 '' 时代表「同源相对路径 /api」,这是正常可用状态,不是「未配置」。
   所以判断能否发请求必须用这个函数,不能直接 if(!apiBase()) —— 空字符串是 falsy,会误判。 */
function apiReady(){
  try{ return true; }catch(e){ return false; }
}

/* ============================================================
 *   DB module — Cloudflare D1 via Worker
 *   --------------------------------------------------------------
 *   前端不再直连 Supabase,统一通过 Worker /api/db/{table}
 *   配置: Admin → AI Tab 填 Worker URL → 自动存入 okad_db_config
 * ============================================================ */
var DB = {
  cfg: null,

  init: function(){
    try{
      var c = JSON.parse(localStorage.getItem('okad_db_config')||'null');
      /* 向后兼容: { url, anon } 或新格式 { workerUrl } 都支持
         api.okadafrica.com 是死域 → 忽略,回落到同源 /api 代理 */
      if(c && (c.workerUrl || (c.url && !c.anon))){
        var rawW = (c.workerUrl || c.url || '').trim();
        if(rawW && rawW.indexOf('api.okadafrica.com') === -1){
          this.cfg = { workerUrl: rawW };
        } else {
          this.cfg = { workerUrl: '' };
        }
      } else {
        /* fallback: 用 AI config 的 workerUrl (跟 AI 共用同一个 Worker) */
        var ai = null;
        try { ai = JSON.parse(localStorage.getItem('okad_ai_config')||'null'); } catch(e){}
        var fallbackUrl = (ai && ai.workerUrl && String(ai.workerUrl).indexOf('api.okadafrica.com') === -1) ? ai.workerUrl : '';
        this.cfg = { workerUrl: fallbackUrl.trim() };
      }
    }catch(e){ this.cfg = null; }
    return this.cfg;
  },

  saveConfig: function(workerUrl){
    var url = (workerUrl||'').trim();
    if(!url){
      /* 清空配置 → 回退 localStorage-only */
      localStorage.removeItem('okad_db_config');
      this.cfg = { workerUrl: '' };
      return true;
    }
    localStorage.setItem('okad_db_config', JSON.stringify({ workerUrl: url }));
    this.cfg = { workerUrl: url };
    return true;
  },

  /* 内部方法:把 Supabase 风格的查询串翻译成 Worker 风格
     'email=eq.foo&limit=10&order=reg_ts.desc' → {email:'foo',limit:10,order:'reg_ts.desc'} */
  _parseQuery: function(qs){
    var out = {};
    if(!qs) return out;
    qs.split('&').forEach(function(kv){
      if(!kv) return;
      var idx = kv.indexOf('=');
      if(idx < 0) return;
      var k = kv.slice(0, idx);
      var v = decodeURIComponent(kv.slice(idx+1));
      /* Supabase 风格的 eq. / neq. 等操作符 */
      var m = v.match(/^(eq|neq|gt|gte|lt|lte|like|ilike|in)\.(.+)$/);
      if(m) v = m[2];
      out[k] = v;
    });
    return out;
  },

  /* Worker REST 调用包装 */
  _rest: async function(method, table, query, body){
    /* base 优先用配置的 workerUrl,没有就回落到同源 /api 代理
       (api.okadafrica.com 是死域,DNS 委派在注册商侧失效) */
    var base = (this.cfg && this.cfg.workerUrl) ? this.cfg.workerUrl.replace(/\/$/, '') : apiBase();
    if(!apiReady()) return null;
    try{
      var baseUrl = base + '/api/db/' + table;
      var url = baseUrl;
      var opts = { method: method, headers: { 'Content-Type': 'application/json' } };
      /* 写操作带管理密钥。后端未配置 ADMIN_KEY 时是兼容模式,带不带都能用;
         一旦配置了 ADMIN_KEY,后台必须先在「今日待办 → 🔑 密钥」填一次。 */
      if(method !== 'GET'){
        var _ak = adminKeyHeader();
        for(var _k in _ak) if(Object.prototype.hasOwnProperty.call(_ak,_k)) opts.headers[_k] = _ak[_k];
      }

      if(method === 'GET'){
        var params = this._parseQuery(query);
        var search = Object.keys(params).map(function(k){
          return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
        }).join('&');
        if(search) url += '?' + search;
      } else {
        /* POST / PATCH / DELETE */
        var p = this._parseQuery(query);
        var s = Object.keys(p).map(function(k){
          return encodeURIComponent(k) + '=' + encodeURIComponent(p[k]);
        }).join('&');
        if(s) url += '?' + s;
        if(body){
          opts.body = JSON.stringify(body);
        }
      }

      var res = await fetch(url, opts);
      if(!res.ok){
        /* 记录错误体,供智能降级解析缺失列名 */
        try{ this._dbLastError = (await res.text()).substring(0, 300); }catch(e){ this._dbLastError = ''; }
        console.warn('[DB]', method, table, res.status, res.statusText, this._dbLastError);
        return null;
      }
      this._dbLastError = '';
      var text = await res.text();
      return text ? JSON.parse(text) : null;
    }catch(e){
      this._dbLastError = '';
      console.warn('[DB]', method, table, e);
      return null;
    }
  },

  /* ===== users ===== */
  getUser: async function(email){
    if(!email) return null;
    var em = email.toLowerCase();
    var arr = await this._rest('GET', 'users', 'email=eq.' + encodeURIComponent(em) + '&limit=1');
    if(!arr || !arr.rows || !arr.rows.length) return null;
    /* 新版 Worker 支持 WHERE,直接返回第一条;
       旧版 Worker 忽略查询参数返回整表 → 在前端自己按 email 匹配 */
    var exact = arr.rows.filter(function(r){ return (r.email||'').toLowerCase() === em; });
    if(exact.length) return exact[0];
    return arr.rows.length === 1 ? arr.rows[0] : null;
  },

  upsertUser: async function(u){
    if(!u || !u.email) return false;
    /* D1 的 id 列存储证件号码文本,不是 base64 图片。
       本地 localStorage 中 id 可能存的是 base64 图片数据,过滤掉 */
    var idVal = u.id||'';
    if(idVal && (idVal.indexOf('data:image') === 0 || idVal.indexOf('data:application') === 0 || idVal.length > 200)){
      idVal = '';
    }
    var data = {
      email: u.email.toLowerCase(),
      name: u.name||'',
      phone: u.phone||'',
      country: u.country||'',
      idType: u.idType||'national_id',
      id: idVal,
      ip: u.ip||'',
      kycStatus: u.kycStatus||'pending',
      kycReason: u.kycReason||'',
      kycTs: u.kycTs||0,
      kycBy: u.kycBy||'',
      regTs: u.regTs||Date.now(),
      lastLogin: Date.now()
    };
    /* Worker 的 POST 是 upsert by PK,直接发
       schema 版本不同 → 失败时自动去掉不存在的列后重试 */
    return this._postUsersAdaptive(data);
  },

    /* 智能降级 POST:遇到 "has no column named X" 就删掉 X 重试 */
    _postUsersAdaptive: async function(data){
      var payload = Object.assign({}, data);
      for(var attempt=0; attempt<6; attempt++){
        var res = await this._rest('POST', 'users', null, payload);
        if(res !== null) return true;
        /* 从错误信息解析缺失列名: "has no column named XXX" */
        var err = this._dbLastError || '';
        var m = err.match(/has no column named\s+([A-Za-z0-9_]+)/i);
        if(!m) return false;
        var missing = m[1];
        if(payload[missing] === undefined) return false;
        delete payload[missing];
      }
      return false;
    },

    /* ===== 通用 upsert(任意表) =====
       之前 submitOrder() 里调用了 DB.upsert('orders', order),
       但 DB 对象从来没定义过 upsert 方法 → 抛 TypeError,
       订单根本同步不到云端(客户在后台看不到、追踪也查不到)。

       写入姿势必须与 createOrder 一致:
         - D1 orders 表固定列只有 id/email/name/product/qty/total/status/
           route/method/createdTs/updatedTs/notes
         - 完整订单本体放 notes(JSON),固定列只放摘要字段
       直接把 order 平铺写入会被"缺列自适应"砍掉大部分字段,
       导致 waPhone / wt / vol / source 这些关键信息全丢。 */
    upsert: async function(table, data){
      if(!table || !data) return false;
      var o = data;
      var payload;
      if(table === 'orders'){
        var email = (o.email || '').toString();
        if(email && email.indexOf('@') > -1) email = email.toLowerCase();
        payload = {
          id: o.id,
          email: email,
          name: o.customer || o.name || '',
          product: o.title || o.product || '',
          qty: o.qty || 0,
          total: o.totalUSD || o.quote || o.cost || 0,
          status: o.status || 'Pending',
          route: o.route || '',
          method: o.method || '',
          createdTs: o.createdTs || o.createdAt || Date.now(),
          updatedTs: Date.now(),
          notes: JSON.stringify(o)      /* 完整订单本体(含 waPhone/source/wt/vol) */
        };
      } else {
        payload = Object.assign({}, o);
      }
      /* 缺列自适应重试 */
      for(var attempt=0; attempt<10; attempt++){
        var res = await this._rest('POST', table, null, payload);
        if(res !== null) return true;
        var err = this._dbLastError || '';
        var m = err.match(/has no column named\s+([A-Za-z0-9_]+)/i);
        if(!m) return false;
        var missing = m[1];
        if(payload[missing] === undefined) return false;
        delete payload[missing];
      }
      return false;
    },

    /* 记录最近一次 DB 错误(供智能降级解析) */
    _dbLastError: '',
    _lastDbError: async function(){
      return this._dbLastError;
    },

    updateKyc: async function(email, status, reason, operator){
      if(!email) return false;
      var em = email.toLowerCase();
      /* PATCH 部分更新 — Worker 用 ?email=xxx 定位行 */
      var res = await this._rest('PATCH', 'users',
        'email=eq.' + encodeURIComponent(em),
        { kycStatus: status, kycReason: reason||'', kycTs: Date.now(), kycBy: operator||'admin' }
      );
      /* 旧版 Worker 不支持 PATCH(405) → fallback: POST 整行 upsert */
      if(res === null){
        var existing = await this.getUser(em);
        if(existing){
          var full = {
            email: em,
            name: existing.name||'',
            phone: existing.phone||'',
            country: existing.country||'',
            idType: existing.idType||'national_id',
            id: existing.id||'',
            ip: existing.ip||'',
            kycStatus: status,
            kycReason: reason||'',
            kycTs: Date.now(),
            kycBy: operator||'admin',
            regTs: existing.regTs||Date.now(),
            lastLogin: Date.now()
          };
          res = await this._postUsersAdaptive(full) ? {} : null;
        }
      }
      /* Log the change — kyc_logs 表 */
      await this._rest('POST', 'kyc_logs', null, {
        id: (crypto && crypto.randomUUID) ? crypto.randomUUID() : ('k_' + Date.now() + '_' + Math.random().toString(36).slice(2,8)),
        email: em,
        status: status,
        reason: reason||'',
        operator: operator||'admin',
        ts: Date.now()
      });
      return res !== null;
    },

    listAllUsers: async function(){
      /* 后台专用:需要管理密钥(服务器 ADMIN_KEY)。公开流程请用 emailExists()。 */
      var r = await this._rest('GET', 'users', 'order=regTs.desc&limit=500');
      return (r && r.rows) ? r.rows : [];
    },

    /* 公开流程用:只问"这个邮箱注册过没有",服务端不回任何档案字段。
       替代以前"拉 500 条 users 再 find"的写法 —— 那等于把客户全表公开。 */
    emailExists: async function(email){
      var em = String(email || '').trim().toLowerCase();
      if(!em) return false;
      try{
        var base = (this.cfg && this.cfg.workerUrl) ? this.cfg.workerUrl.replace(/\/$/,'') : apiBase();
        var res = await fetch(base + '/api/user/exists?email=' + encodeURIComponent(em));
        if(!res.ok) return false;
        var d = await res.json();
        return !!(d && d.ok && d.exists);
      }catch(e){ return false; }
    },

    /* 只回自己的 KYC 审核状态(按邮箱/手机过滤),用于客户侧回拉审核结果。
       以前这里是拉全表再 find —— 现在服务端只回这一条,不回别人。 */
    getKycStatus: async function(email, phone){
      var q = [];
      if(email) q.push('email=' + encodeURIComponent(String(email).trim().toLowerCase()));
      if(phone) q.push('phone=' + encodeURIComponent(String(phone).trim()));
      if(!q.length) return null;
      try{
        var base = (this.cfg && this.cfg.workerUrl) ? this.cfg.workerUrl.replace(/\/$/,'') : apiBase();
        var res = await fetch(base + '/api/user/kyc-status?' + q.join('&'));
        if(!res.ok) return null;
        var d = await res.json();
        return (d && d.ok) ? d : null;
      }catch(e){ return null; }
    },

    /* ===== orders ===== */
    createOrder: async function(o){
      if(!o || !o.id) return false;
      /* D1 orders 表列: id, email, name, product, qty, total, status, route, method, createdTs, updatedTs, notes */
      var email = (o.email || (currentUser && currentUser.email) || '').toString();
      if(email && email.indexOf('@')>-1) email = email.toLowerCase();
      var data = {
        id: o.id,
        email: email,
        name: o.customer || o.name || (currentUser && currentUser.name) || '',
        product: o.title || o.route || '',
        qty: o.qty || 0,
        total: o.totalUSD || o.quote || 0,
        status: o.status || 'review_pending',
        route: o.route || '',
        method: o.method || '',
        createdTs: o.createdAt || Date.now(),
        updatedTs: Date.now(),
        notes: JSON.stringify(o)
      };
      /* 智能降级: 遇到 "has no column named X" 自动删 X 重试 */
      var payload = Object.assign({}, data);
      for(var attempt=0; attempt<6; attempt++){
        var res = await this._rest('POST', 'orders', null, payload);
        if(res !== null) return true;
        var err = this._dbLastError || '';
        var m = err.match(/has no column named\s+([A-Za-z0-9_]+)/i);
        if(!m) return false;
        var missing = m[1];
        if(payload[missing] === undefined) return false;
        delete payload[missing];
      }
      return false;
    },

    updateOrderStatus: async function(orderId, status, paymentProof){
      if(!orderId) return false;
      var patch = { status: status, updated_at: Date.now() };
      if(paymentProof){
        /* 合并已有 data + 新支付凭证 */
        patch.data = { payment_proof: paymentProof };
      }
      var res = await this._rest('PATCH', 'orders', 'id=eq.' + encodeURIComponent(orderId), patch);
      return res !== null;
    },

    getOrders: async function(email){
      if(!email) return [];
      var r = await this._rest('GET', 'orders',
        'user_email=eq.' + encodeURIComponent(email.toLowerCase()) + '&order=created_at.desc&limit=100');
      return (r && r.rows) ? r.rows : [];
    },

    /* 拉全部订单(后台用,老 Worker GET 忽略 filter 返回全表) */
    listAllOrders: async function(){
      var r = await this._rest('GET', 'orders', 'order=created_at.desc&limit=500');
      return (r && r.rows) ? r.rows : [];
    },

    /* 按订单号查单 — 跨设备追踪用（不依赖登录邮箱） */
    getOrderById: async function(orderId){
      if(!orderId) return null;
      var r = await this._rest('GET', 'orders',
        'id=eq.' + encodeURIComponent(orderId) + '&limit=1');
      var row = (r && r.rows && r.rows[0]) ? r.rows[0] : null;
      if(!row) return null;
      /* createOrder 的落库姿势 = 完整订单 JSON 存 notes 列（动态字段 trackLog /
         lastLocation / receipts 靠它跨设备存活）。不解析就只能读到固定列，
         客户查单会丢掉"现在到哪了"和回执图。 */
      if(row.notes && typeof row.notes === 'string'){
        try{
          var nd = JSON.parse(row.notes);
          if(nd && typeof nd === 'object'){
            var no = JSON.parse(JSON.stringify(nd));
            if(!no.id) no.id = row.id;
            if(!no.status) no.status = row.status;
            if(!no.route) no.route = row.route || '';
            if(!no.method) no.method = row.method || '';
            no._fromCloud = true;
            return no;
          }
        }catch(e){}
      }
      /* 行结构: { id, status, data:{...订单本体}, ... } — 统一还原成订单本体 */
      if(row.data && typeof row.data === 'object'){
        var o = JSON.parse(JSON.stringify(row.data));
        if(!o.id) o.id = row.id;
        if(!o.status) o.status = row.status;
        o._fromCloud = true;
        return o;
      }
      row._fromCloud = true;
      return row;
    },

    /* 取订单对象：云端优先（跨设备真相源），本机兜底 */
    /* 刚写回云端的整单缓存：D1 写入后立刻读可能仍返回旧版本（最终一致），
       连续点「接单→处理→收款→完成」时会基于旧行覆盖，把上一次动作的记录冲掉。
       写完缓存一份，下次优先用它，保证连续操作不丢数据。 */
    _orderCache: {},

    _loadOrderObj: async function(orderId){
      try{
        var c = this._orderCache[String(orderId)];
        if(c && String(c.id) === String(orderId)) return JSON.parse(JSON.stringify(c));
      }catch(e){}
      try{
        var r = await this.getOrderById(orderId);
        /* 必须校验 id 一致：旧的 Worker GET 不过滤，返回的是全表第一行，
           拿错行整行写回会把别人的订单覆盖掉。 */
        if(r && String(r.id) === String(orderId)) return r;
      }catch(e){}
      try{
        var arr = (typeof getOrders === 'function' ? getOrders() : []) || [];
        for(var i=0;i<arr.length;i++){
          if(arr[i] && String(arr[i].id) === String(orderId)) return arr[i];
        }
      }catch(e){}
      return null;
    },

    /* 局部更新订单字段（trackLog 里程碑 / receipts 回执 / lastLocation / status …）
       为什么不用 PATCH：
         1) Worker 的 /api/db 只实现 GET/POST/DELETE，PATCH 直接 405；
         2) D1 orders 表只有固定列，trackLog/receipts 这类动态字段 PATCH 会报
            "has no column named X"。
       正确姿势 = 取出整单 → 合并字段 → 走 createOrder 整行 INSERT OR REPLACE
       （摘要进固定列，完整 JSON 进 notes）。此前 PATCH 全部静默失败，导致后台
       推进里程碑/改状态/审批支付只写 localStorage，客户永远查不到更新。 */
    updateOrderFields: async function(orderId, fields){
      if(!orderId || !fields) return false;
      var o = await this._loadOrderObj(orderId);
      if(!o) return false;
      Object.keys(fields).forEach(function(k){ o[k] = fields[k]; });
      o.updatedTs = Date.now();
      return await this.createOrder(o);
    },

    /* 函数式改单：取回整单 → 交给回调做"追加/合并"类改动 → 整行写回。
       trackLog 补齐、receipts 追加这类必须先读后写的场景用它，
       一次往返只写一次，且和本机走的是同一个改动函数。 */
    mutateOrder: async function(orderId, fn){
      if(!orderId || typeof fn !== 'function') return false;
      var o = await this._loadOrderObj(orderId);
      if(!o || String(o.id) !== String(orderId)) return false;
      try{ fn(o); }catch(e){ console.warn('[mutateOrder]', e); return false; }
      o.updatedTs = Date.now();
      var ok = await this.createOrder(o);
      if(ok){
        try{ this._orderCache[String(orderId)] = JSON.parse(JSON.stringify(o)); }catch(e){}
      }
      return ok;
    },

    /* ===== cooperation ===== */
    createInquiry: async function(entry){
      if(!entry || !entry.id) return false;
      var res = await this._rest('POST', 'cooperation', null, {
        id: entry.id,
        data: entry,
        status: 'new'
      });
      return res !== null;
    },

    listInquiries: async function(){
      var r = await this._rest('GET', 'cooperation', 'order=created_at.desc&limit=500');
      return (r && r.rows) ? r.rows : [];
    }
  };

  /* 启动时初始化配置 */
  try{ DB.init(); }catch(e){ console.warn('[DB.init]', e); }

/* ===== PRICE DATA LAYER (localStorage, not hardcoded) ===== */
/* 结构: 每条航线一组 — 客户看到的报价率(rate) + 你的成本(cost) + 利润自动算 */
var DEFAULT_PRICES = {
  'Shenzhen-Lagos':     {seaRate:100, seaCost:62, airRate:5.5, airCost:3.6, fclRate:1750, fclCost:1150, seaDays:'30-38', airDays:'3-7'},
  'Shenzhen-Mombasa':   {seaRate:95,  seaCost:58, airRate:5.2, airCost:3.4, fclRate:1650, fclCost:1080, seaDays:'26-32', airDays:'3-6'},
  'Shenzhen-Durban':    {seaRate:110, seaCost:70, airRate:6.0, airCost:3.9, fclRate:1850, fclCost:1220, seaDays:'25-30', airDays:'4-7'},
  'Shenzhen-Tema':      {seaRate:105, seaCost:66, airRate:5.8, airCost:3.7, fclRate:1800, fclCost:1180, seaDays:'28-35', airDays:'3-7'},
  'Shenzhen-Alexandria':{seaRate:90,  seaCost:55, airRate:4.8, airCost:3.2, fclRate:1550, fclCost:1020, seaDays:'22-28', airDays:'3-5'},
  'Guangzhou-Lagos':    {seaRate:100, seaCost:62, airRate:5.5, airCost:3.6, fclRate:1750, fclCost:1150, seaDays:'30-38', airDays:'3-7'},
  'Guangzhou-Mombasa':  {seaRate:95,  seaCost:58, airRate:5.2, airCost:3.4, fclRate:1650, fclCost:1080, seaDays:'26-32', airDays:'3-6'},
  'Guangzhou-Durban':   {seaRate:110, seaCost:70, airRate:6.0, airCost:3.9, fclRate:1850, fclCost:1220, seaDays:'25-30', airDays:'4-7'},
  'Guangzhou-Tema':     {seaRate:105, seaCost:66, airRate:5.8, airCost:3.7, fclRate:1800, fclCost:1180, seaDays:'28-35', airDays:'3-7'},
  'Guangzhou-Alexandria':{seaRate:90, seaCost:55, airRate:4.8, airCost:3.2, fclRate:1550, fclCost:1020, seaDays:'22-28', airDays:'3-5'},
  'Shanghai-Lagos':     {seaRate:105, seaCost:65, airRate:5.8, airCost:3.8, fclRate:1800, fclCost:1180, seaDays:'30-38', airDays:'3-7'},
  'Shanghai-Mombasa':   {seaRate:100, seaCost:62, airRate:5.5, airCost:3.6, fclRate:1700, fclCost:1120, seaDays:'26-32', airDays:'3-6'},
  'Shanghai-Durban':    {seaRate:115, seaCost:73, airRate:6.3, airCost:4.1, fclRate:1900, fclCost:1250, seaDays:'25-30', airDays:'4-7'},
  'Shanghai-Tema':      {seaRate:110, seaCost:68, airRate:6.0, airCost:3.9, fclRate:1850, fclCost:1220, seaDays:'28-35', airDays:'3-7'},
  'Shanghai-Alexandria':{seaRate:95,  seaCost:58, airRate:5.0, airCost:3.3, fclRate:1600, fclCost:1050, seaDays:'22-28', airDays:'3-5'},
  'Ningbo-Lagos':       {seaRate:105, seaCost:65, airRate:5.8, airCost:3.8, fclRate:1800, fclCost:1180, seaDays:'30-38', airDays:'3-7'},
  'Ningbo-Mombasa':    {seaRate:100, seaCost:62, airRate:5.5, airCost:3.6, fclRate:1700, fclCost:1120, seaDays:'26-32', airDays:'3-6'},
  'Ningbo-Durban':     {seaRate:115, seaCost:73, airRate:6.3, airCost:4.1, fclRate:1900, fclCost:1250, seaDays:'25-30', airDays:'4-7'},
  'Ningbo-Tema':        {seaRate:110, seaCost:68, airRate:6.0, airCost:3.9, fclRate:1850, fclCost:1220, seaDays:'28-35', airDays:'3-7'},
  'Ningbo-Alexandria':  {seaRate:95,  seaCost:58, airRate:5.0, airCost:3.3, fclRate:1600, fclCost:1050, seaDays:'22-28', airDays:'3-5'},
  'Yiwu-Lagos':         {seaRate:110, seaCost:68, airRate:6.0, airCost:3.9, fclRate:1800, fclCost:1180, seaDays:'30-38', airDays:'3-7'},
  'Yiwu-Mombasa':       {seaRate:105, seaCost:65, airRate:5.8, airCost:3.8, fclRate:1700, fclCost:1120, seaDays:'26-32', airDays:'3-6'},
  'Yiwu-Durban':        {seaRate:120, seaCost:76, airRate:6.5, airCost:4.2, fclRate:1900, fclCost:1250, seaDays:'25-30', airDays:'4-7'},
  'Yiwu-Tema':          {seaRate:115, seaCost:72, airRate:6.3, airCost:4.1, fclRate:1850, fclCost:1220, seaDays:'28-35', airDays:'3-7'},
  'Yiwu-Alexandria':    {seaRate:100, seaCost:62, airRate:5.2, airCost:3.4, fclRate:1600, fclCost:1050, seaDays:'22-28', airDays:'3-5'}
};

var FROM_PORTS = ['Shenzhen','Guangzhou','Shanghai','Ningbo','Yiwu'];
var TO_PORTS = ['Lagos','Mombasa','Durban','Tema','Alexandria'];

function getPriceTable(){
  var r = Store.get('okad_routes', null);
  if(r && r.length) return routesToTable(r);
  var t = Store.get('okad_prices', null);
  if(t) return t;
  savePriceTable(DEFAULT_PRICES);
  return DEFAULT_PRICES;
}
function savePriceTable(tbl){ Store.set('okad_prices', tbl); }
function getRouteKey(from, to){ return from + '-' + to; }

/* ===== 运输方式归一化 =====
   前端内部用小写 sea / air（与 lastQuote.method、pendingDelivery.method 一致），
   但下单落库/后台统计用的是大写 Sea / Air / FCL。
   历史上两种大小写都进过库，直接 o.method === 'Air' 会漏掉小写订单
   → 空运单不进统计表、Me 区图标误显。统一在这里归一。 */
function normMethod(m){
  var s = String(m === undefined || m === null ? '' : m).trim().toLowerCase();
  if(s === 'air' || s === '空运' || s === 'air cargo' || s === 'aircargo') return 'Air';
  if(s === 'fcl' || s === 'full container' || s === '整柜' || s === '20ft') return 'FCL';
  if(s === 'sea' || s === '海运' || s === 'sea lcl' || s === 'sea cargo' || s === 'seacargo' || s === 'lcl') return 'Sea';
  return s ? (s.charAt(0).toUpperCase() + s.slice(1)) : 'Sea';
}
/* 是否空运（大小写/别名都认） */
function methodIsAir(m){ return normMethod(m) === 'Air'; }
/* 是否整柜 */
function methodIsFcl(m){ return normMethod(m) === 'FCL'; }
/* 是否海运 */
function methodIsSea(m){ return normMethod(m) === 'Sea'; }

/* ===== 路线配置(地点/价格/开关): 云端存 orders 表 CFG-PRICES 行 ===== */
var ROUTE_CFG_ID = 'CFG-PRICES';
var ROUTE_FIELDS = ['seaRate','seaCost','seaTonRate','airRate','airCost','fclRate','fclCost','seaDays','airDays'];
function defaultRoutes(){
  var open3 = ['Shenzhen-Tema','Shenzhen-Lagos','Shenzhen-Mombasa'];  /* 默认只开通 3 条 */
  var out = [];
  Object.keys(DEFAULT_PRICES).forEach(function(k){
    var p = DEFAULT_PRICES[k] || {}, seg = k.split('-');
    var o = { id:k, from:seg[0]||'', to:seg.slice(1).join('-')||'', on: open3.indexOf(k) > -1 };
    ROUTE_FIELDS.forEach(function(f){ o[f] = (f === 'seaDays' || f === 'airDays') ? (p[f]||'') : (p[f]||0); });
    out.push(o);
  });
  return out;
}
function getRoutes(){
  var r = Store.get('okad_routes', null);
  if(r && r.length) return r;
  var d = defaultRoutes(); saveRoutesLocal(d); return d;
}
/* ===== 前台航程卡片:完全由后台路线配置生成(名称/价格/时效都是管理员填的) ===== */
function portFlag(name){
  var n = String(name||'').toLowerCase();
  if(/shenzhen|guangzhou|shanghai|ningbo|yiwu|qingdao|xiamen|tianjin/.test(n)) return '🇨🇳';
  if(/lagos|tema|accra|abidjan|harlem|dakar| Tema/.test(n)) return '🇬🇭';
  if(/mombasa|durban|nairobi/.test(n)) return '🇰🇪';
  if(/alexandria|cairo|port said/.test(n)) return '🇪🇬';
  if(/apapa|houston|durban/.test(n)) return '🇳🇬';
  return '🌍';
}
function renderPublicRoutes(){
  var box = document.getElementById('routesScroll');
  if(!box) return;
  var list = getRoutes().filter(function(r){ return r.on; });   /* 只显示 OPEN 的路线 */
  if(!list.length){
    box.innerHTML = '<div style="flex:1;text-align:center;padding:22px 12px;font-size:13px;color:var(--mid)">No routes are open right now. Please check back soon.</div>';
    var dots = document.getElementById('routesDots');
    if(dots) dots.innerHTML = '';
    stopRoutesAuto();
    return;
  }
  box.innerHTML = list.map(function(r){
    var from = r.from || (String(r.id||'').split('-')[0]) || 'Origin';
    var to   = r.to   || (String(r.id||'').split('-').slice(1).join('-')) || 'Destination';
    var days = r.seaDays ? ('Sea: ' + r.seaDays + ' days') : (r.airDays ? ('Air: ' + r.airDays + ' days') : '');
    var price = '';
    if(r.seaRate) price = fmtMoney(r.seaRate) + '/CBM';
    else if(r.airRate) price = fmtMoney(r.airRate) + '/kg';
    var extra = '';
    if(r.airRate) extra += '<div>Air: ' + fmtMoney(r.airRate) + '/kg' + (r.airDays ? ' · ' + r.airDays + ' days' : '') + '</div>';
    if(r.fclRate) extra += '<div>FCL: ' + fmtMoney(r.fclRate) + (r.fclCost ? ' (cost ' + fmtMoney(r.fclCost) + ')' : '') + '</div>';
    return '<div class="route-card">'
      + '<div style="display:flex;align-items:center;gap:6px;font-size:15px;font-weight:700;margin-bottom:8px">'
        + '<span>' + portFlag(from) + '</span> ' + escapeHtml(from)
        + ' <span style="color:var(--orange)">→</span> ' + escapeHtml(to)
        + ' <span>' + portFlag(to) + '</span>'
      + '</div>'
      + '<div style="font-size:12px;color:var(--mid);line-height:1.6">'
        + (days ? '<div>' + escapeHtml(days) + '</div>' : '')
        + (price ? '<span style="color:var(--orange);font-weight:700">' + escapeHtml(price) + '</span>' : '')
        + extra
      + '</div>'
      + '</div>';
  }).join('') + '<div class="routes-tail" aria-hidden="true"></div>';
  startRoutesAuto();
}

/* ===== 热门航线自动轮播 =====
   需求:后台开了哪条线路,前台要能自动轮播展示,客户不用手动拖。
   实现要点:
   · 每 3.2 秒向右推进一张卡片,走到最后一张后回到第 1 张,循环播放;
   · 悬停 / 触摸 / 滚轮时暂停,客户手动看时不被自动滚动打断;
   · 左右箭头 + 底部圆点可手动跳转,圆点同步高亮;
   · 容器里只有 1 条线路时不做无意义的滚动。 */
var _routesAutoTimer = null, _routesAutoIdx = 0, _routesAutoPause = false;
function routesCardCount(){
  var box = document.getElementById('routesScroll');
  if(!box) return 0;
  return box.querySelectorAll('.route-card').length;
}
/* 末尾留白:让最后一张卡片也能滚到左对齐。
   不留的话 scrollWidth 不够,最后一张永远停不到左边,
   圆点走不到最后一个,自动轮播就会卡在末尾回不到开头。 */
function routesFitTail(){
  var box = document.getElementById('routesScroll');
  if(!box) return;
  var tail = box.querySelector('.routes-tail');
  var cards = box.querySelectorAll('.route-card');
  if(!tail || !cards.length) return;
  var padRight = parseFloat(getComputedStyle(box).paddingRight) || 0;
  var w = Math.max(0, box.clientWidth - cards[0].offsetWidth - padRight);
  tail.style.width = w + 'px';
}
function routesScrollTo(i, smooth){
  var box = document.getElementById('routesScroll');
  if(!box) return;
  var cards = box.querySelectorAll('.route-card');
  if(!cards.length) return;
  if(i < 0) i = cards.length - 1;
  if(i >= cards.length) i = 0;
  _routesAutoIdx = i;
  var card = cards[i];
  /* 目标位置:卡片左边缘对齐容器内容区左边缘(去掉容器 padding) */
  var padLeft = parseFloat(getComputedStyle(box).paddingLeft) || 0;
  var target = card.offsetLeft - box.offsetLeft - padLeft;
  try{
    box.scrollTo({ left: Math.max(0, target), behavior: (smooth === false ? 'auto' : 'smooth') });
  }catch(e){
    box.scrollLeft = Math.max(0, target);
  }
  routesSyncDots();
}
function routesSyncDots(){
  var dots = document.getElementById('routesDots');
  if(!dots) return;
  var box = document.getElementById('routesScroll');
  if(!box) return;
  var cards = box.querySelectorAll('.route-card');
  if(!cards.length){ dots.innerHTML = ''; return; }
  if(dots.children.length !== cards.length){
    var html = '';
    for(var i = 0; i < cards.length; i++) html += '<button class="routes-dot" type="button" data-i="' + i + '" aria-label="Route ' + (i + 1) + '"></button>';
    dots.innerHTML = html;
  }
  /* 当前最靠左可见的那张 = 高亮点 */
  var padLeft = parseFloat(getComputedStyle(box).paddingLeft) || 0;
  var cur = 0, minD = Infinity;
  for(var n = 0; n < cards.length; n++){
    var d = Math.abs(cards[n].offsetLeft - box.offsetLeft - padLeft - box.scrollLeft);
    if(d < minD){ minD = d; cur = n; }
  }
  _routesAutoIdx = cur;
  for(var k = 0; k < dots.children.length; k++){
    if(k === cur) dots.children[k].classList.add('on');
    else dots.children[k].classList.remove('on');
  }
}
function stopRoutesAuto(){
  if(_routesAutoTimer){ clearInterval(_routesAutoTimer); _routesAutoTimer = null; }
}
function startRoutesAuto(){
  stopRoutesAuto();
  var box = document.getElementById('routesScroll');
  if(!box) return;
  routesFitTail();                         /* 按当前屏宽重算末尾留白 */
  if(!window._routesResizeBound){
    window._routesResizeBound = 1;
    window.addEventListener('resize', function(){ routesFitTail(); }, { passive:true });
  }
  routesSyncDots();
  if(routesCardCount() < 2) return;      /* 只有一条就不轮播了 */

  _routesAutoTimer = setInterval(function(){
    if(_routesAutoPause) return;
    if(document.hidden) return;            /* 页面在后台时不浪费 CPU */
    var n = routesCardCount();
    if(n < 2) return;
    var b = document.getElementById('routesScroll');
    if(b){
      var maxLeft = Math.max(0, b.scrollWidth - b.clientWidth);
      /* 已经滑到最右端 → 直接回到第一张,形成真正的循环,不会卡在末尾 */
      if(maxLeft > 0 && b.scrollLeft >= maxLeft - 6){
        routesScrollTo(0, true);
        return;
      }
    }
    routesScrollTo((_routesAutoIdx + 1) % n, true);
  }, 3200);

  /* 只绑一次,避免每次重渲染都叠加监听 */
  if(!box.dataset.autoBound){
    box.dataset.autoBound = '1';
    var pause = function(){ _routesAutoPause = true; };
    var resume = function(){ _routesAutoPause = false; };
    box.addEventListener('mouseenter', pause);
    box.addEventListener('mouseleave', resume);
    box.addEventListener('touchstart', pause, { passive:true });
    box.addEventListener('touchend', function(){ setTimeout(resume, 1800); }, { passive:true });
    box.addEventListener('wheel', pause, { passive:true });
    box.addEventListener('scroll', function(){ if(!_routesAutoPause) routesSyncDots(); }, { passive:true });
  }
  var prev = document.getElementById('routesPrev');
  var next = document.getElementById('routesNext');
  if(prev && !prev.dataset.bound){
    prev.dataset.bound = '1';
    prev.addEventListener('click', function(){ routesScrollTo(_routesAutoIdx - 1, true); });
  }
  if(next && !next.dataset.bound){
    next.dataset.bound = '1';
    next.addEventListener('click', function(){ routesScrollTo(_routesAutoIdx + 1, true); });
  }
  var dots = document.getElementById('routesDots');
  if(dots && !dots.dataset.bound){
    dots.dataset.bound = '1';
    dots.addEventListener('click', function(e){
      var t = e.target.closest('.routes-dot');
      if(!t) return;
      routesScrollTo(parseInt(t.getAttribute('data-i'), 10) || 0, true);
    });
  }
}
function saveRoutesLocal(list){ Store.set('okad_routes', list); }

/* ===== 中国仓库地址(中国收货仓) =====
   客户把这个地址复制给中国供应商,供应商直接寄到我们的仓。
   地址写在后台可改(Admin → Price → Warehouse Address),云端同步,
   改一次全站(含分享给客户的文本)自动更新。 */
var WH_CFG_ID = 'CFG-WAREHOUSE';
var DEFAULT_WAREHOUSE = {
  cn:      '广东省佛山市南海区里水镇和顺官和路24号之3(泓远国际物流里水仓)',
  en:      'No.24 Heshun Guanhe Road, Lishui Town, Nanhai District, Foshan City, Guangdong Province, China (Hongyuan International Logistics Lishui Warehouse)',
  code:    'GN149',
  receiver:'陈 18038789357 Sam',
  hours:   '周一至周六 9:00 - 18:00,周日休息 / Mon - Sat 9:00 AM - 6:00 PM, closed Sunday',
  tel:     '+233 56 501 5533',
  wa:      '+233 56 501 5533',
  on:      true
};
function getWarehouse(){
  var w = Store.get('okad_warehouse', null);
  var d = JSON.parse(JSON.stringify(DEFAULT_WAREHOUSE));
  if(w && typeof w === 'object'){
    Object.keys(d).forEach(function(k){ if(w[k] !== undefined && w[k] !== null) d[k] = w[k]; });
  }
  return d;
}
function saveWarehouseLocal(w){ Store.set('okad_warehouse', w); }
async function pushWarehouseCloud(){
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(!DB || !DB.cfg) return false;
    var w = getWarehouse();
    return await DB.createOrder({
      id: WH_CFG_ID, type:'cfg_warehouse', status:'cfg', title:'warehouse',
      customer:'system', qty:1, createdAt:Date.now(),
      notes: JSON.stringify(w), updatedAt:Date.now()
    });
  }catch(e){ console.warn('[push warehouse]', e); return false; }
}
async function pullWarehouseCloud(){
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(!DB || !DB.cfg) return false;
    var rows = await DB.listAllOrders();
    var row = (rows||[]).filter(function(x){ return x && x.id === WH_CFG_ID; })[0];
    if(!row) return false;
    var d = {}; try{ d = row.notes ? JSON.parse(row.notes) : {}; }catch(e){}
    if(d && (d.cn || d.code)){
      var cur = getWarehouse();
      Object.keys(cur).forEach(function(k){ if(d[k] !== undefined) cur[k] = d[k]; });
      saveWarehouseLocal(cur);
      return true;
    }
    return false;
  }catch(e){ console.warn('[pull warehouse]', e); return false; }
}

/* 复制到剪贴板(带降级:非 HTTPS / 旧浏览器用 execCommand) */
function copyText(text, btn){
  text = String(text == null ? '' : text);
  var done = function(){
    if(btn){
      var old = btn.getAttribute('data-old') || btn.innerHTML;
      btn.setAttribute('data-old', old);
      btn.innerHTML = '✓ Copied';
      btn.classList.add('done');
      setTimeout(function(){
        btn.innerHTML = old;
        btn.classList.remove('done');
      }, 1600);
    }
    try{ toast('✓ Copied to clipboard', 'var(--green)', 1800); }catch(e){}
  };
  var fail = function(){
    try{ toast('❌ Copy failed — please select the text and copy manually', '#ef4444', 4000); }catch(e){}
  };
  if(navigator.clipboard && window.isSecureContext){
    navigator.clipboard.writeText(text).then(done).catch(function(){
      try{
        var ta = document.createElement('textarea');
        ta.value = text; ta.style.position='fixed'; ta.style.opacity='0';
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        ok ? done() : fail();
      }catch(e){ fail(); }
    });
  } else {
    try{
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position='fixed'; ta.style.opacity='0';
      document.body.appendChild(ta); ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      ok ? done() : fail();
    }catch(e){ fail(); }
  }
}
/* 给供应商的一段话:直接粘到微信/邮件给工厂 */
function warehouseForwardText(){
  var w = getWarehouse();
  return '您好,我们是 OKAD AFRICA(加纳)的客户,请把货物寄到下面这个中国仓库地址:\n\n'
    + '收货仓库: ' + w.cn + '\n'
    + 'Warehouse: ' + w.en + '\n'
    + '入仓号 / Warehouse Code: ' + w.code + '\n'
    + '收货人 / Receiver: ' + w.receiver + '\n'
    + '上班时间 / Working hours: ' + w.hours + '\n\n'
    + '请把仓库号 ' + w.code + ' 写在每件货物外包装上,谢谢!\n'
    + 'Please write the warehouse code ' + w.code + ' on every item/package. Thank you.';
}

/* 唯一的「复制全部」:一段可直接粘给中国供应商的完整消息。
   页面不再有中文/英文/入仓号/收货人等分散复制按钮,所以这一份必须包含
   全部字段:客人入仓号 + 完整中文地址 + 完整英文地址 + 收货人 + 上班时间
   + 电话 + WhatsApp,并带上「每件货写码」的提示。 */
function warehouseAllText(){
  var w = getWarehouse();
  /* 客户的 OKAD 平台追踪码:一票货一个,方便客户以后查件。
     明确标注「只写在包裹上的是入仓号」,避免供应商把两个码写混。 */
  var shipCode = ensureShipmentCode();
  var trackLine = shipCode
    ? 'OKAD 追踪码 / Your OKAD Tracking Code: ' + shipCode + '\n'
      + '(客户在 OKAD 平台查询用,无需写在包裹上 / For platform tracking only, do NOT write on package)\n'
    : '';
  return '您好,请把货物寄到以下 OKAD AFRICA 中国仓库 / '
       + 'Please ship the goods to our OKAD AFRICA China warehouse below:\n\n'
    + '入仓号 / Warehouse Code: ' + w.code + '\n'
    + trackLine
    + '仓库地址(中) / Address (CN): ' + w.cn + '\n'
    + 'Warehouse Address (EN): ' + w.en + '\n'
    + '收货人 / Receiver: ' + w.receiver + '\n'
    + '上班时间 / Working hours: ' + w.hours + '\n'
    + '电话 / Tel: ' + (w.tel||'') + '\n'
    + 'WhatsApp: ' + (w.wa||'') + '\n\n'
    + '请把入仓号 ' + w.code + ' 写在每件货物外包装上,谢谢!\n'
    + 'Please write the warehouse code ' + w.code + ' on every item / package. Thank you.';
}

/* ══════════════════════════════════════════════════════════════════════════
   下载仓库地址图片 —— 给发货人员/仓库现场核对用
   纯 Canvas 绘制,2 倍分辨率导出 PNG。
   版面:① 顶部薄品牌条 ② 入仓号(客人代码)橙色大区置顶最醒目 ③ 中英地址
        ④ 收货人/时间/电话/WhatsApp ⑤ 底部写码提示。
   不显示任何网站地址。高度用「先画后裁剪」计算,避免底部内容被切掉。 */
function downloadWarehouseImage(){
  var w = getWarehouse();
  var shipCode = ensureShipmentCode();   /* 客户的 OKAD 平台追踪码(有上下文才有) */
  var W = 760, PAD = 44;
  var CN = '"PingFang SC","Microsoft YaHei","Hiragino Sans GB","Noto Sans CJK SC",sans-serif';
  var EN = '-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';
  var MONO = 'ui-monospace,Menlo,Consolas,"Courier New",monospace';

  var TOP_H   = 46;    /* 顶部品牌条高 */
  var CODE_H  = 158;   /* 入仓号橙色区高 */
  var MAX_H   = 1600;  /* 绘制画布上限(最后裁剪) */

  var meas = document.createElement('canvas');
  var mctx = meas.getContext('2d');

  function wrapText(ctx, text, x, y, maxW, lh, maxLines){
    var chars = String(text||'').split('');
    var line = '', lines = [];
    for(var i=0;i<chars.length;i++){
      var test = line + chars[i];
      if(ctx.measureText(test).width > maxW && line){
        lines.push(line); line = chars[i];
        if(lines.length >= maxLines){ break; }
      } else { line = test; }
    }
    if(lines.length < maxLines && line) lines.push(line);
    for(var j=0;j<lines.length;j++) ctx.fillText(lines[j], x, y + j*lh);
    return y + lines.length*lh;
  }

  var cv = document.createElement('canvas');
  var scale = 2;
  cv.width = W*scale; cv.height = MAX_H*scale;
  var ctx = cv.getContext('2d');
  ctx.scale(scale, scale);

  /* 背景 */
  ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0,0,W,MAX_H);

  /* ── ① 顶部薄品牌条(不含网站地址) ───────────────────────────── */
  var grdTop = ctx.createLinearGradient(0,0,W,TOP_H);
  grdTop.addColorStop(0,'#0B1F3A'); grdTop.addColorStop(1,'#16355C');
  ctx.fillStyle = grdTop; ctx.fillRect(0,0,W,TOP_H);

  ctx.fillStyle = '#FF6B2C';
  ctx.beginPath(); ctx.arc(PAD+9, TOP_H/2, 11, 0, Math.PI*2); ctx.fill();
  ctx.fillStyle = '#0B1F3A';
  ctx.font = '900 13px ' + EN;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('OK', PAD+9, TOP_H/2+1);
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '900 18px ' + EN;
  ctx.fillText('OKAD AFRICA', PAD+26, TOP_H/2+6);
  ctx.fillStyle = 'rgba(255,255,255,.62)';
  ctx.font = '500 12px ' + EN;
  ctx.textAlign = 'right';
  ctx.fillText('China → Ghana Logistics', W-PAD, TOP_H/2+5);
  ctx.textAlign = 'left';

  /* ── ② 入仓号(客人代码)—— 置顶、橙底、超大 ───────────────────── */
  var cy = TOP_H;
  var grd = ctx.createLinearGradient(0,cy,W,cy+CODE_H);
  grd.addColorStop(0,'#FF6B2C'); grd.addColorStop(1,'#FF8F4D');
  ctx.fillStyle = grd; ctx.fillRect(0,cy,W,CODE_H);

  ctx.fillStyle = 'rgba(255,255,255,.94)';
  ctx.font = '900 14px ' + EN;
  ctx.fillText('入仓号 / WAREHOUSE CODE', PAD, cy+36);

  /* 代码字号自适应,保证不溢出 */
  var codeStr = String(w.code || '');
  var codeSize = 74;
  ctx.font = '900 ' + codeSize + 'px ' + MONO;
  var cw = ctx.measureText(codeStr).width;
  var maxCodeW = W - PAD*2 - 200;   /* 右侧留给提示文字 */
  while(codeSize > 30 && cw > maxCodeW){
    codeSize -= 4;
    ctx.font = '900 ' + codeSize + 'px ' + MONO;
    cw = ctx.measureText(codeStr).width;
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(codeStr, PAD, cy+120);

  ctx.fillStyle = 'rgba(255,255,255,.95)';
  ctx.font = '700 14px ' + EN;
  ctx.textAlign = 'right';
  ctx.fillText('Write this code on', W-PAD, cy+72);
  ctx.fillText('every package', W-PAD, cy+94);
  ctx.fillStyle = 'rgba(255,255,255,.82)';
  ctx.font = '600 12px ' + CN;
  ctx.fillText('请写在外包装上', W-PAD, cy+116);
  ctx.textAlign = 'left';

  var y = cy + CODE_H;

  /* ── ②b OKAD 追踪码(客户平台查件用)—— 深蓝条,和橙色入仓号明确区分 ──
     只有真的有发货上下文才画,没下单的直接访客不显示,避免孤立号码。 */
  if(shipCode){
    var TRACK_H = 74;
    var tgrd = ctx.createLinearGradient(0,y,W,y+TRACK_H);
    tgrd.addColorStop(0,'#0B1F3A'); tgrd.addColorStop(1,'#16355C');
    ctx.fillStyle = tgrd; ctx.fillRect(0,y,W,TRACK_H);
    ctx.fillStyle = 'rgba(255,255,255,.62)';
    ctx.font = '800 11px ' + EN;
    ctx.fillText('OKAD 追踪码 / YOUR OKAD TRACKING CODE  ·  平台查件用', PAD, y+26);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '900 27px ' + MONO;
    ctx.fillText(shipCode, PAD, y+59);
    ctx.fillStyle = 'rgba(255,255,255,.55)';
    ctx.font = '600 11px ' + EN;
    ctx.textAlign = 'right';
    ctx.fillText('do NOT write on package', W-PAD, y+59);
    ctx.textAlign = 'left';
    y += TRACK_H;
  }

  /* ── ③ 地址 ─────────────────────────────────────────────────── */
  y += 38;
  ctx.fillStyle = '#0B1F3A';
  ctx.font = '900 15px ' + EN;
  ctx.fillText('仓库地址 / WAREHOUSE ADDRESS', PAD, y);
  y += 32;

  ctx.fillStyle = '#12263F';
  ctx.font = '600 19px ' + CN;
  y = wrapText(ctx, w.cn, PAD, y, W-PAD*2, 30, 4);
  y += 10;
  ctx.fillStyle = '#5A6B80';
  ctx.font = '400 16px ' + EN;
  y = wrapText(ctx, w.en, PAD, y, W-PAD*2, 24, 3);

  y += 24;

  /* ── ④ 收货人 / 上班时间 / 电话 / WhatsApp —— 紧凑排版(省掉 4 行大色块) ── */
  var CW = (W - PAD*2 - 8) / 2;   /* 两列宽度 */
  var CH = 58;
  function cell(cx, cy, cw, label, val, font, keep){
    ctx.fillStyle = '#F4F6F9';
    roundRect(ctx, cx, cy, cw, CH, 9); ctx.fill();
    ctx.fillStyle = '#8494A6';
    ctx.font = '800 11px ' + EN;
    ctx.fillText(label, cx+14, cy+19);
    ctx.fillStyle = '#0B1F3A';
    ctx.font = '700 15px ' + font;
    var t = String(val || '—');
    var maxW = cw - 28;
    while(ctx.measureText(t).width > maxW && t.length > (keep || 4)){ t = t.slice(0, -2); }
    if(t !== String(val || '—')) t += '…';
    ctx.fillText(t, cx+14, cy+43);
  }
  /* 第 1 行:收货人 | 电话 + WhatsApp */
  cell(PAD, y, CW, '收货人 / RECEIVER', w.receiver, CN, 4);
  ctx.fillStyle = '#F4F6F9';
  roundRect(ctx, PAD + CW + 8, y, CW, CH, 9); ctx.fill();
  ctx.fillStyle = '#8494A6';
  ctx.font = '800 11px ' + EN;
  ctx.fillText('电话 / TEL', PAD + CW + 8 + 14, y+19);
  ctx.fillStyle = '#0B1F3A';
  ctx.font = '700 15px ' + EN;
  ctx.fillText(String(w.tel || '—'), PAD + CW + 8 + 14, y+40);
  ctx.fillStyle = '#3E5266';
  ctx.font = '600 13px ' + EN;
  ctx.fillText('WhatsApp ' + String(w.wa || '—'), PAD + CW + 8 + 14, y+56);
  y += CH + 8;
  /* 第 2 行:上班时间(通栏,文字长) */
  cell(PAD, y, W - PAD*2, '上班时间 / HOURS', w.hours, CN, 6);
  y += CH + 14;

  /* ── ⑤ 底部写码提示 ─────────────────────────────────────────── */
  y += 10;
  ctx.fillStyle = '#FFF4EC';
  roundRect(ctx, PAD, y, W-PAD*2, 58, 10); ctx.fill();
  ctx.fillStyle = '#B45309';
  ctx.font = '700 14px ' + CN;
  ctx.fillText('请把入仓号 ' + codeStr + ' 写在每件货物外包装上', PAD+16, y+26);
  ctx.fillStyle = '#C2410C';
  ctx.font = '600 12px ' + EN;
  ctx.fillText('Write the code on every package', PAD+16, y+46);
  y += 58;

  /* ── 页脚(不含网站地址) ─────────────────────────────────────── */
  y += 30;
  ctx.fillStyle = '#8494A6';
  ctx.font = '500 12px ' + EN;
  ctx.fillText('OKAD AFRICA · ' + new Date().toISOString().slice(0,10), PAD, y);

  /* 裁剪到实际内容高度 */
  var H = Math.ceil(y + 18);
  var out = document.createElement('canvas');
  out.width = W*scale; out.height = H*scale;
  var octx = out.getContext('2d');
  octx.drawImage(cv, 0, 0, W*scale, H*scale, 0, 0, W*scale, H*scale);

  /* 导出 PNG */
  var url = out.toDataURL('image/png');
  var prev = document.getElementById('whImgPreview');
  if(prev){
    prev.classList.add('show');
    prev.innerHTML = '<img src="' + url + '" alt="OKAD China Warehouse Address">' +
      '<div style="padding:9px 11px;font-size:10.5px;color:var(--mid);text-align:center;border-top:1px solid var(--border)">' +
      T('wh_dl_img_preview') + '</div>';
  }
  var a = document.createElement('a');
  a.href = url;
  a.download = 'OKAD-' + codeStr + (shipCode ? '-' + shipCode : '') + '.png';
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  toast('✅ ' + T('wh_dl_img_done'), 'var(--green)', 3000);
}

/* 圆角矩形(旧浏览器没有 roundRect) */
function roundRect(ctx, x, y, w, h, r){
  ctx.beginPath();
  ctx.moveTo(x+r, y);
  ctx.lineTo(x+w-r, y); ctx.quadraticCurveTo(x+w, y, x+w, y+r);
  ctx.lineTo(x+w, y+h-r); ctx.quadraticCurveTo(x+w, y+h, x+w-r, y+h);
  ctx.lineTo(x+r, y+h); ctx.quadraticCurveTo(x, y+h, x, y+h-r);
  ctx.lineTo(x, y+r); ctx.quadraticCurveTo(x, y, x+r, y);
  ctx.closePath();
}
function routesToTable(list){
  var t = {};
  (list||[]).forEach(function(r){
    t[r.id] = { seaRate:r.seaRate, seaCost:r.seaCost, seaTonRate:r.seaTonRate, airRate:r.airRate, airCost:r.airCost, fclRate:r.fclRate, fclCost:r.fclCost, seaDays:r.seaDays, airDays:r.airDays };
  });
  return t;
}
/* 推送路线配置到云端。
   关键:必须把失败原因带回界面。之前这里只 return true/false,
   上层直接弹 "✓ Saved",于是后台明明 403/写失败,界面照样显示保存成功,
   客户在前台看到的还是老路线 —— 这正是"后台改了前台没有"的原因。
   现在返回 {ok, msg},并把 Worker 的错误原文带出来。 */
async function pushRoutesCloud(){
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(!DB || !DB.cfg) return { ok:false, msg:'DB not configured' };
    var list = getRoutes();
    var ok = await DB.createOrder({ id:ROUTE_CFG_ID, type:'cfg_routes', status:'cfg', title:'routes', customer:'system', qty:list.length, createdAt:Date.now(), routes:list, updatedAt:Date.now() });
    if(!ok){
      var err = (DB._dbLastError || '').slice(0, 160);
      return { ok:false, msg: err || 'Write rejected by server' };
    }
    return { ok:true, msg:'' };
  }catch(e){
    console.warn('[push routes]', e);
    return { ok:false, msg: String(e && e.message || e).slice(0, 160) };
  }
}
/* 推送后回读云端校验:确认后台改的那条线路真的落到云端了。
   避免"界面说成功、实际没写进去"这种静默失败再次发生。 */
async function verifyRoutesCloud(list){
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(!DB || !DB.cfg) return { ok:false, msg:'DB not configured' };
    var res = await DB._rest('GET','orders','id=eq.' + encodeURIComponent(ROUTE_CFG_ID) + '&limit=1');
    var row = (res && res.rows && res.rows[0]) ? res.rows[0] : null;
    if(!row) return { ok:false, msg:'Config row not found in cloud' };
    var d = {}; try{ d = row.notes ? JSON.parse(row.notes) : {}; }catch(e){}
    var cloud = d.routes || [];
    var openLocal = (list||[]).filter(function(r){ return r.on; }).map(function(r){ return r.id; }).sort();
    var openCloud = cloud.filter(function(r){ return r.on; }).map(function(r){ return r.id; }).sort();
    var same = openLocal.length === openCloud.length && openLocal.every(function(v, i){ return v === openCloud[i]; });
    return { ok:same, msg: same ? '' : ('open routes differ: local=' + openLocal.join(',') + ' cloud=' + openCloud.join(',')), count: cloud.length };
  }catch(e){
    return { ok:false, msg: String(e && e.message || e).slice(0, 120) };
  }
}
async function pullRoutesCloud(){
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(!DB || !DB.cfg) return false;
    /* 直接按 id 取这一行,不要 listAllOrders() 扫全表:
       那里是 order=created_at.desc&limit=500,而 orders 表列名其实是 createdTs,
       排序必然失败 → Worker 降级成无序取前 500 行。订单一多,配置行就被挤出这 500 行,
       前台于是拿不到后台刚改的路线,一直显示旧的那几条。 */
    var res = await DB._rest('GET','orders','id=eq.' + encodeURIComponent(ROUTE_CFG_ID) + '&limit=1');
    var row = (res && res.rows && res.rows[0]) ? res.rows[0] : null;
    if(!row) return false;
    var d = {}; try{ d = row.notes ? JSON.parse(row.notes) : {}; }catch(e){}
    if(d && d.routes && d.routes.length){ saveRoutesLocal(d.routes); try{ renderPublicRoutes(); }catch(e){} return true; }
    return false;
  }catch(e){ console.warn('[pull routes]', e); return false; }
}
/* 前端下拉: 只列已开通路线涉及的地点 */
function renderRouteSelects(){
  var list = (getRoutes()||[]).filter(function(r){ return r.on && r.from && r.to; });
  var fs = [], fEl = document.getElementById('cmpFrom'), tEl = document.getElementById('cmpTo');
  list.forEach(function(r){ if(fs.indexOf(r.from)<0) fs.push(r.from); });
  var curFrom = fEl ? fEl.value : '';
  if(!curFrom || fs.indexOf(curFrom) < 0) curFrom = fs[0] || '';
  if(fEl && fs.length){ fEl.innerHTML = fs.map(function(k){ return '<option value="'+k+'">'+k+'</option>'; }).join(''); fEl.value = curFrom; }
  /* 目的地只列该起运地真实开通的, 避免选出不存在的组合 */
  var ts = [];
  list.forEach(function(r){ if(r.from === curFrom && ts.indexOf(r.to)<0) ts.push(r.to); });
  if(tEl && ts.length){ var tv = tEl.value; tEl.innerHTML = ts.map(function(k){ return '<option value="'+k+'">'+k+'</option>'; }).join(''); if(ts.indexOf(tv)>-1) tEl.value = tv; }
}
/* 启动: 拉云端配置并刷新下拉 + 前台航程卡片 */
setTimeout(function(){
  try{
    renderRouteSelects();
    renderPublicRoutes();
    pullRoutesCloud().then(function(){ renderRouteSelects(); renderPublicRoutes(); });
    /* 仓库地址:先渲染本地默认值,再从云端拉最新(后台改过地址立刻生效) */
    renderWarehousePage();
    renderWizWarehouse();
    pullWarehouseCloud().then(function(ok){
      if(ok){ renderWarehousePage(); renderWizWarehouse(); }
    });
  }catch(e){}
}, 1500);

/* ===== 拼箱(LCL)计费规则：后台可改，无需改代码 ===== */
var DEFAULT_QUOTE_RULES = {
  seaMinCbm:    0.5,     /* 拼箱最低计费体积 0.5 m³ —— 低于此按 0.5 算 */
  seaTonRate:   180,     /* 海运重量模式 $/ton —— 用于 max(按体积, 按重量) */
  seaMin:       25,      /* 拼箱最低收费 GH₵290 */
  airMin:       15,      /* 空运最低收费 GH₵174 */
  volDensity:   167,     /* 体积重密度：1m³ 折 167kg（行业惯例 1:6000） */
  estDensity:   250      /* 用户只给一半信息时的估算密度 */
};
function getQuoteRules(){
  var r = Store.get('okad_quote_rules', null);
  if(!r) return JSON.parse(JSON.stringify(DEFAULT_QUOTE_RULES));
  var out = JSON.parse(JSON.stringify(DEFAULT_QUOTE_RULES));
  Object.keys(DEFAULT_QUOTE_RULES).forEach(function(k){
    if(r[k] !== undefined && isFinite(parseFloat(r[k]))) out[k] = parseFloat(r[k]);
  });
  return out;
}
function saveQuoteRules(){
  var g = getQuoteRules();
  ['seaMinCbm','seaTonRate','seaMin','airMin','volDensity','estDensity'].forEach(function(k){
    var el = document.getElementById('qr_' + k);
    if(el) g[k] = parseFloat(el.value) || 0;
  });
  Store.set('okad_quote_rules', g);
  toast('✅ LCL pricing rules saved', '#16a34a');
  if(typeof renderAdminTab === 'function') renderAdminTab();
}

/* ===== ORDER RECORDS (for profit tracking) ===== */
var lastQuote = null;
var currentReviewOrderId = null;
function getOrders(){
  var arr = Store.get('okad_orders', null);
  return arr || [];
}
function saveOrders(arr){ Store.set('okad_orders', arr); }
/* OKAD 代购服务费:7% of 货值, 最低 GH₵58 —— 改费率只改这里 */
var OKAD_SVC_PCT = 0.07, OKAD_SVC_MIN = 5;
function calcSvcFee(goods){ var g = Number(goods)||0; return g > 0 ? Math.max(g*OKAD_SVC_PCT, OKAD_SVC_MIN) : 0; }
function addOrder(o){
  var arr = getOrders();
  arr.unshift(o);
  if(arr.length > 500) arr = arr.slice(0,500); /* 最多500条 */
  saveOrders(arr);
  /* 云端双写 */
  if(DB && DB.cfg){ DB.createOrder(o).catch(function(){}); }
}
/* ===== I18N ===== */
var i18n = {
  "en": {
    "q_ok_title": "Your estimate is ready",
    "q_ok_body": "Recommended {method} · ${cost} · {days} days · {route}. Send it to us on WhatsApp to lock the price, or continue to order below.",
    "wiz_ok_title": "Enquiry submitted successfully",
    "wiz_ok_body": "We received your request and generated your OKAD code. Our team confirms the final price on WhatsApp.",
    "wiz_copy_code": "Copy OKAD code",
    "wiz_mycode_label": "🎫 YOUR OKAD CODE",
    "wiz_mycode_hint": "Save this code — it is your reference for this enquiry. Our team confirms details on WhatsApp.",
    "wiz_wa_title": "WhatsApp is ready",
    "wiz_wa_body": "We opened WhatsApp with your details pre-filled — press send to deliver it. If nothing opened, copy the message below and paste it into any chat.",
    "wiz_copy_msg": "Copy message",
    "wiz_open_wa": "Open WhatsApp",
    "wiz_wa_blocked": "Popup blocked — use the link below to open WhatsApp",
    "wiz_wh_btn": "Our China warehouse address",
    "wiz_deliver_now": "Deliver Now — get the warehouse address",
    "wiz_deliver_now_desc": "Price confirmed. Get our China address, copy it to your supplier, then upload the delivery note when shipped.",
    "wiz_wh_title": "Shipping to our China warehouse?",
    "wiz_wh_desc": "Copy our warehouse address and code, and send them to your Chinese supplier — that is where your goods will arrive.",
    "wiz_wh_open": "Full address",
    "wh_title": "China Warehouse Address",
    "wh_hint_title": "Copy this address to your supplier in China",
    "wh_hint_body": "Order from your Chinese supplier, then send them the address below. Your goods go straight into our China warehouse — we handle everything from there.",
    "wh_code_label": "入仓号 / Warehouse Code",
    "wh_code_note": "Please write this code on every item / package.",
    "wh_track_label": "你的 OKAD 追踪码 / Your OKAD Tracking Code",
    "wh_track_note": "Save this code — use it to look up and track this shipment on OKAD later. Your supplier only needs the warehouse code above.",
    "wh_track_pending": "Log in or register first — your personal OKAD tracking code will be generated here automatically, and you can use it to track this shipment.",
    "wh_addr_label": "仓库地址 / Warehouse Address",
    "wh_copy": "Copy",
    "wh_copy_cn": "Copy Chinese",
    "wh_copy_en": "Copy English",
    "wh_receiver_label": "收货人 / Receiver",
    "wh_hours_label": "上班时间 / Working Hours",
    "wh_contact_label": "联系我们 / Contact",
    "wh_forward_title": "Send everything to your supplier",
    "wh_forward_body": "One tap copies a ready-to-send message with the address, code and receiver. Paste it to your factory on WeChat or email.",
    "wh_forward_btn": "Copy full message for supplier",
    "wh_notice_title": "Important — read before shipping",
    "wh_cta_quote": "Get a shipping estimate →",
    "q_deliver_now": "Deliver Now — send it to our warehouse",
    "q_deliver_now_desc": "Price locked. Get our China warehouse address and ship to your supplier.",
    "wh_ctx_sub": "Shipment details from your estimate",
    "wh_ctx_qty": "Pieces",
    "wh_ctx_weight": "Weight",
    "wh_ctx_price": "Est. price",
    "wh_ctx_days": "days",
    "wh_shipped_title": "Already shipped to our warehouse?",
    "wh_shipped_body": "Your tracking code is already at the top of this page. Follow the steps below — tell us when you ship, upload the delivery note, then confirm.",
    "wh_shipped_btn": "Step 2 — I have shipped it, notify OKAD",
    "wh_shipped_ok": "Shipment registered",
    "wh_shipped_ok_body": "Your tracking code is ready. Keep it — every update is logged under it.",
    "wh_shipped_localonly": "Saved on this device only — it will sync shortly.",
    "wh_shipped_code": "Your tracking code",
    "wh_shipped_code_hint": "Send this to us on WhatsApp so we can match your parcel.",
    "wh_shipped_track": "Track my shipment",
    "wh_shipped_nodata": "No shipment details — run a quote first.",
    "wh_st1_t": "Step 1 — Copy our warehouse address",
    "wh_st1_d": "Send the address, warehouse code and receiver to your supplier in China.",
    "wh_st2_t": "Step 2 — Tell us you shipped",
    "wh_st2_d": "Tap the button below — we log this shipment right away, and every update is recorded under your code.",
    "wh_st3_t": "Step 3 — Upload your delivery note",
    "wh_st3_d": "Photo of the waybill from your supplier or freight forwarder. This unlocks the Complete button.",
    "wh_st4_t": "Step 4 — Complete",
    "wh_st4_d": "Once uploaded, confirm the shipment. Our warehouse team then verifies receipt and updates your location.",
    "wh_up_title": "Upload your delivery note",
    "wh_up_body": "Take a photo of the waybill / delivery note your supplier or freight forwarder gave you. Upload it to unlock the Complete button.",
    "wh_up_btn": "Upload delivery note",
    "wh_up_uploading": "Uploading…",
    "wh_up_done": "✓ Uploaded",
    "wh_up_ok": "Delivery note uploaded",
    "wh_up_localonly": "Saved on this device only",
    "wh_up_nofile": "Please choose a photo first.",
    "wh_up_badfile": "Cannot read that image.",
    "wh_up_ready": "Ready to upload",
    "wh_up_entrynote": "Delivery note uploaded by customer",
    "wh_finish_btn": "Step 4 — Complete and confirm shipment",
    "wh_finish_done": "✓ Shipment confirmed",
    "wh_finish_locked": "Upload your delivery note first to unlock this button.",
    "wh_finish_need_note": "Please upload your delivery note first.",
    "wh_finish_ok": "Shipment confirmed",
    "wh_finish_ok_body": "Thank you — our warehouse team will verify the goods and update your location. Track it anytime with your code.",
    "wh_finish_note": "Customer confirmed shipment and uploaded delivery note",
    "wh_copy_all": "Copy address for your supplier",
    "wh_img_note": "📸 Or simply screenshot / photograph this image and send it straight to your supplier.",
    "wh_dl_img": "Download address image",
    "wh_dl_img_preview": "Preview — the PNG was also downloaded to your device.",
    "wh_dl_img_done": "Address image downloaded",
    "cargo_title": "My Cargo",
    "cargo_head_title": "Your shipments",
    "cargo_head_body": "Every cargo you sent us — quantity, payment status, expected arrival and where it is right now.",
    "cargo_stat_ship": "Shipped",
    "cargo_stat_pcs": "Pieces",
    "cargo_stat_unpaid": "Unpaid",
    "cargo_refresh": "Refresh from cloud",
    "cargo_wh": "China warehouse",
    "cargo_empty_title": "No cargo yet",
    "cargo_empty_body": "Get an estimate, then send your goods to our China warehouse. Once they arrive we log every step for you.",
    "cargo_empty_btn": "Get a shipping estimate →",
    "cargo_waiting": "Waiting for our warehouse",
    "cargo_paid": "Paid",
    "cargo_unpaid": "Unpaid",
    "cargo_not_ordered": "Not ordered yet",
    "cargo_b_awaiting": "Awaiting shipment",
    "cargo_await_note": "Delivery note pending — upload it to complete your registration.",
    "cargo_b_shipped": "Shipped",
    "cargo_b_in_transit": "In transit",
    "cargo_b_delivered": "Delivered",
    "cargo_b_cancelled": "Cancelled",
    "cargo_qty": "Quantity",
    "cargo_weight": "Weight",
    "cargo_volume": "Volume",
    "cargo_now_here": "current location",
    "cargo_eta": "Estimated arrival:",
    "cargo_eta_note": "subject to customs clearance",
    "cargo_all_done": "Complete",
    "cargo_track": "Track",
    "cargo_pay_now": "Pay now",
    "cargo_unnamed": "Cargo",
    "me_cargo_title": "My Cargo",
    "me_cargo_all": "View all →",
    "pwa_install_btn": "Install App",
    "pwa_bar_title": "Add OKAD to your home screen",
    "pwa_bar_desc": "Faster access, works offline, no app store needed",
    "pwa_bar_btn": "Install",
    "pwa_done": "App installed successfully",
    "pwa_already": "OKAD is already installed on this device",
    "pwa_cancel": "Install cancelled — you can install any time from the top bar",
    "pwa_fail": "Install failed. Please try from your browser menu instead.",
    "pwa_edge": "Click the ⋯ menu at top-right → Apps → Install this site as an app",
    "pwa_chrome": "Click the ⋮ menu at top-right → Install app / Add to Home Screen",
    "pwa_firefox": "Click the ⋮ menu at top-right → Install (or Add to Home Screen)",
    "pwa_manual": "Open your browser menu and choose \"Add to Home Screen\" / \"Install app\"",
    "pwa_ios_title": "Install OKAD on your iPhone",
    "pwa_ios_desc": "Just 2 steps — your phone saves it for you",
    "pwa_step1": "Tap Download — your phone's own system panel opens and saves OKAD to the home screen.",
    "pwa_step1_btn": "Download",
    "pwa_step2": "Tap Confirm to finish — OKAD then opens from your home screen like a normal app.",
    "pwa_step2_btn": "Confirm",
    "pwa_share_text": "Install OKAD AFRICA to your home screen",
    "pwa_hint_shared": "System panel opened — tap 「Add to Home Screen」 in it, then Add.",
    "pwa_hint_fallback": "Your browser can't save automatically. Tap the Share button in the toolbar, then 「Add to Home Screen」.",
    "pwa_step1_cancel": "Install cancelled — tap Download again any time.",
    "pwa_confirm_saved": "Saved! You can open OKAD from your home screen.",
    "hw_title": "China to Ghana in 7 Steps",
    "hw_sub": "",
    "hw_wh_btn": "Get our China warehouse address",
    "hw_start_btn": "Start a shipping enquiry",
    "hw_s1_t": "Order your cargo in China",
    "hw_s1_d": "Buy from your Chinese supplier as usual. Once paid, ask them to ship to our China warehouse address.",
    "hw_s1_tag": "STEP 1 · YOU ORDER",
    "hw_s2_t": "We give you our logistics company address in China",
    "hw_s2_d": "Copy the warehouse address and code below, send them to your supplier — that is where your goods will arrive.",
    "hw_s2_tag": "STEP 2 · OUR WAREHOUSE",
    "hw_s3_t": "After sending, give us the delivery information",
    "hw_s3_d": "Send us the forwarder's name, tracking number and delivery details as soon as the cargo leaves your supplier.",
    "hw_s3_tag": "STEP 3 · DELIVERY INFO",
    "hw_s4_t": "We confirm your cargo details and the payment",
    "hw_s4_d": "We verify the cargo against your quote and confirm the final freight, customs duty and any local charges.",
    "hw_s4_tag": "STEP 4 · CONFIRMATION",
    "hw_s5_t": "Once it reaches Accra, our office updates you",
    "hw_s5_d": "Your cargo arrives at our Accra office. We update your tracking code and let you know it is ready.",
    "hw_s5_tag": "STEP 5 · ACCRA OFFICE",
    "hw_s6_t": "Pay in cash or by bank deposit and send us the receipt",
    "hw_s6_d": "Pay at our office or by bank transfer. Send the payment confirmation back to us and we release the cargo.",
    "hw_s6_tag": "STEP 6 · PAYMENT",
    "hw_s7_t": "Pick it up, or we deliver it by public transport",
    "hw_s7_d": "Collect your cargo from our Accra office, or let us deliver it to you by public transport.",
    "hw_s7_tag": "STEP 7 · DELIVERY",
    "hero_tag": "2025 H1 exports +21.6% YoY",
    "hero_title": "Ship from China to <span class='hl'>Africa</span>.<br>Start with <span class='hl'>1 KG</span>.",
    "hero_sub": "AI-powered sourcing, shipping & tracking — all in one app.",
    "login": "Log In",
    "ai_search_label": "Search Chinese suppliers",
    "ai_search_ph": "e.g. Toyota Spare Parts",
    "qa_ship": "Ship",
    "qa_ship_s": "Get quote",
    "qa_track": "Track",
    "qa_track_s": "Auto update",
    "qa_pay": "Pay",
    "qa_pay_s": "Mobile money",
    "qa_join": "Join",
    "qa_join_s": "Partner",
    "compare_title": "Compare shipping options",
    "compare_sub": "Enter your cargo details — AI finds the best route & price.",
    "f_weight": "Weight (kg)",
    "f_volume": "Volume (CBM)",
    "f_from": "From",
    "f_to": "To",
    "compare_btn": "Compare with AI",
    "ai_best": "BEST VALUE",
    "ai_recommends": "AI recommends:",
    "track_title": "Track your cargo",
    "track_sub": "Enter tracking number — real-time auto-updating status.",
    "track_ph": "e.g. OKAD2025001",
    "track_btn": "Track",
    "tk_checking": "Checking order status...",
    "tk_notfound_title": "Order not found",
    "tk_notfound_msg": "No order matches this tracking code.",
    "tk_notfound_step": "Order not confirmed - code not found in system",
    "tk_notfound_tip": "Please double-check the code, or contact support if you believe this is a mistake.",
    "tk_invalid_title": "Invalid tracking code",
    "tk_invalid_msg": "Tracking codes look like OKAD203222.",
    "tk_invalid_step": "Order not confirmed - invalid code format",
    "tk_invalid_tip": "Codes start with OKAD followed by the order number.",
    "tk_progress": "{done} of {total} steps completed",
    "tk_s_confirmed": "Order Confirmed",
    "tk_s_warehouse": "Warehouse received",
    "tk_s_packed": "Loaded on vessel",
    "tk_s_transit": "In transit to Ghana",
    "tk_s_payment": "Payment received",
    "tk_s_arrived": "Arrived at Tema Port",
    "tk_s_customs": "Customs clearance",
    "tk_s_pickup": "Out for delivery",
    "tk_pending": "Pending",
    "tk_current": "Current",
    "tk_st_pending": "Awaiting review",
    "tk_st_review_pending": "Under review",
    "tk_st_quoted": "Quote ready",
    "tk_st_confirmed": "Order confirmed",
    "tk_st_paid": "Payment received",
    "tk_st_shipped": "In transit",
    "tk_st_delivered": "Delivered",
    "tk_st_cancelled": "Cancelled",
    "tk_sample_title": "Sample Demo",
    "tk_sample_badge": "SAMPLE",
    "tk_sample_note": "Demo data only - not a real order.",
    "tk_view_sample": "View a sample",
    "tk_your_orders": "Your recent orders:",
    "tk_no_orders": "No orders on this device yet. Place a quote to test tracking.",
    "tk_eta": "Est. arrival",
    "tk_contact": "Contact support",
    "tk_push_ms": "+ Push milestone",
    "tk_ms_reset": "reset milestones",
    "tk_order_meta": "{route} - {method} - {wt}kg / {vol}CBM",
    "pay_title": "Pay your shipment",
    "pay_sub": "Mobile money, bank transfer — all supported.",
    "pay_route": "Route",
    "pay_service": "Service",
    "pay_total": "Total",
    "pay_momo": "Mobile Money",
    "pay_bank": "Bank Transfer",
    "pay_card": "Bank Card",
    "pay_btn": "Confirm Payment",
    "pay_note": "🔒 Payment reviewed by OKAD before release. No auto-shipping.",
    "pay_step2_title": "📷 Step 2 · Upload payment proof",
    "pay_step2_desc": "Take a screenshot of your transfer confirmation and add the reference number.",
    "pay_step2_note": "⏱ Review takes up to 2 hours during business hours.",
    "pay_proof": "Screenshot",
    "pay_ref": "Transfer Reference / TxID",
    "pay_submit": "Submit Proof",
    "pay_awaiting": "🟡 Awaiting Finance Review",
    "pay_awaiting_d": "Your proof was received. Finance team will verify and approve within 2 hours.",
    "pay_approved": "✅ Payment Approved",
    "pay_back_home": "Back to Home / 返回首页",
    "pay_go_cargo": "My Cargo / 我的货物",
    "pay_resubmit": "🔄 Finance asked to resubmit",
    "pay_resubmit_d": "Please upload a clearer screenshot or contact us on WhatsApp.",
    "pay_reupload": "📷 Re-upload Proof",
    "connect_title": "Join the platform",
    "connect_sub": "Suppliers & partners — apply to join OKAD network.",
    "role_supplier": "Supplier",
    "role_supplier_d": "Sell to Africa",
    "role_partner": "Service Partner",
    "role_partner_d": "Logistics · Clearance · Warehouse",
    "role_clear": "Clearance Co.",
    "role_clear_d": "Local customs",
    "role_warehouse": "Warehouse",
    "role_warehouse_d": "Storage / consolidation",
    "role_logi": "Logistics",
    "role_logi_d": "Air / Sea / FCL",
    "join_hot": "HOT",
    "join_expand": "Show 3 service types ↓",
    "join_collapse": "Hide service types ↑",
    "bc_card_title": "Business Cooperation",
    "bc_card_desc": "Supplier · Logistics · Clearance · Warehouse",
    "bc_note_human": "All partnerships are handled personally by our team — no automated approval",
    "vn_title": "Privacy Protection · Virtual Numbers",
    "vn_customer": "Customer ↔ Supplier",
    "vn_status": "Status",
    "vn_calls": "Calls routed",
    "vn_note": "Real numbers hidden. Platform mediates all contact.",
    "routes_title": "Popular routes",
    "routes_sub": "Real shipping data · 2026",
    "svc_title": "What we do",
    "svc_sub": "Pick what you need — no forced bundles.",
    "svc_ai": "AI Procurement",
    "svc_ai_d": "Find & compare Chinese suppliers",
    "svc_ai_body": "Search by product name, image, or model. AI compares price, MOQ, reviews, sales & delivery time across suppliers. You choose: self-purchase or OKAD-assisted.",
    "svc_logi": "Logistics",
    "svc_logi_d": "Air · Sea · Container",
    "svc_logi_body": "Air cargo 3-7 days, sea cargo 22-38 days, FCL 20ft/40ft containers. Get instant quotes with AI comparison. Door-to-door available.",
    "svc_wh": "China Warehouse",
    "svc_wh_d": "Consolidation & storage",
    "svc_wh_body": "Receive goods, inspect, photograph, weigh. Choose consolidation (LCL) or full container (FCL). Or skip warehouse and ship direct.",
    "svc_clear": "Clearance",
    "svc_clear_d": "Self · OKAD · Partner",
    "svc_clear_body": "Clear customs yourself, let OKAD handle it, or pick a local partner from our verified network. Your choice — no lock-in.",
    "svc_del": "Last-mile Delivery",
    "svc_del_d": "Pickup or local delivery",
    "svc_del_body": "Self-pickup at port, or local delivery via OKAD / partner logistics / your own courier. Flexible to your needs.",
    "svc_muse": "AI Product Marketing Image",
    "svc_muse_d": "Generate stunning marketing photos · Meta Muse",
    "modal_muse_title": "🎨 AI Product Marketing Image",
    "modal_muse_sub": "Describe your product — get a marketing photo for African markets (GH₵0.12/image).",
    "modal_muse_prod": "What are you selling? *",
    "modal_muse_scene": "Marketing scene",
    "modal_muse_style": "Extra details (optional)",
    "modal_muse_btn": "Generate Image",
    "stat_trade": "CHINA→AFRICA 2024",
    "stat_ecom": "AFRICA E-COMMERCE",
    "stat_growth": "ANNUAL GROWTH",
    "tab_home": "Home",
    "tab_ship": "Ship",
    "tab_track": "Track",
    "tab_pay": "Pay",
    "tab_me": "Me",
    "modal_login_title": "Welcome to OKAD",
    "modal_login_sub": "Log in to track orders, manage shipments & pay online.",
    "modal_phone": "Phone Number (optional)",
    "modal_email": "Email Address *",
    "modal_code": "Verification Code",
    "modal_send": "Send Code",
    "modal_login_btn": "Log In",
    "modal_code_hint": "Tap Send Code to receive a 6-digit code by email. Check inbox & spam.",
    "modal_code_demo": "🟡 DEMO mode: 888888 (configure Worker RESEND_API_KEY for real emails)",
    "modal_code_sent": "✓ Verification code sent to your email",
    "modal_code_sent_sms": "✓ SMS sent to your phone (10s)",
    "modal_code_again": "Please wait 5 minutes before requesting another code",
    "modal_email_invalid": "Invalid email format",
    "qr_title": "Get your OKAD code",
    "qr_sub": "Just email + WhatsApp number. Real-name &amp; payment can be done later.",
    "qr_email": "Email * (for verification code)",
    "qr_phone": "WhatsApp number * (we contact you here)",
    "qr_code": "Verification code *",
    "qr_submit": "Register &amp; continue",
    "qr_note": "No ID photo or password needed now — complete real-name verification and payment later in your account.",
    "qr_haveacct": "Already have an account?",
    "qr_login": "Log in",
    "qr_phone_bad": "Enter a valid WhatsApp number",
    "qr_code_bad": "Enter the 6-digit code",
    "qr_code_wrong": "Wrong or expired code",
    "st_sending": "📤 Sending verification code to {email} …",
    "st_code_sent": "✅ Code sent to {email} · valid 15 minutes. Enter the 6-digit code below. Check inbox & spam — no need to request again.",
    "btn_code_sent": "✅ Sent · {left} · valid 15 min",
    "btn_code_resend": "Didn't get it? Resend",
    "st_send_fail": "❌ {err} — please check the email address or try again in a moment.",
    "st_net_err": "❌ Network error — could not reach the server. Please retry.",
    "st_not_reg": "📧 This email is not registered — opening the registration page…",
    "st_not_reg2": "📧 {email} is not registered yet — finish this form to create your account.",
    "st_check_dev": "⏳ Checking this device…",
    "st_signing_in": "⏳ Signing you in…",
    "st_verifying": "⏳ Verifying your code…",
    "st_verify_reset": "⏳ Verifying your code and resetting the password…",
    "st_reset_signin": "✅ Password reset — signing you in…",
    "st_reset_manual": "✅ Password reset, but auto sign-in failed. Please log in with your new password.",
    "st_need_code": "Enter the 6-digit code we emailed you",
    "st_pwd6": "Password must be exactly 6 digits",
    "st_newpwd6": "New password must be exactly 6 digits",
    "st_pwd_diff": "The two passwords do not match",
    "st_email_bad": "Please enter a valid email address",
    "st_reset_fail": "Reset failed — the code may be wrong or expired. Please resend a new code.",
    "st_login_fail": "Login failed — wrong password. Tap 'Forgot password?' to reset it.",
    "st_need_pwd": "Please enter your 6-digit password",
    "st_code_bad": "Wrong or expired code. Please request a new one and try again.",
    "st_wa_gen": "⏳ Generating your one-time sign-in link…",
    "st_wa_ok": "✅ Sign-in link created — we also emailed it to you.",
    "st_wa_email": "Please enter your registered email first",
    "st_wa_phone": "Please enter a valid WhatsApp number",
    "st_wa_fail": "Could not generate the link",
    "st_reg_creating": "⏳ Verifying your code and creating your account…",
    "st_reg_dup": "⚠ This email is already registered. Opening password login…",
    "st_reg_ok": "✅ Account created — welcome {name}!",
    "st_name_req": "Full name required (min 2 characters)",
    "st_idphoto": "Please upload your ID photo",
    "st_reg_pwd6": "Login password must be exactly 6 digits (or leave it blank)",
    "modal_phone_optional": "📱 Phone (optional, for SMS verification)",
    "modal_phone_hint": "Phone (optional). Your verification code is sent by email.",
    "modal_sup_title": "Apply as Supplier",
    "modal_sup_sub": "Join OKAD — sell to African buyers. Virtual number protects your privacy.",
    "modal_pt_title": "Apply as Logistics Partner",
    "modal_pt_sub": "Offer shipping, warehousing or delivery services on OKAD.",
    "modal_cl_title": "Apply as Clearance Company",
    "modal_cl_sub": "Provide local customs clearance for OKAD clients.",
    "modal_wh_title": "Apply as Warehouse",
    "modal_wh_sub": "Offer storage, consolidation or inspection services.",
    "modal_bc_title": "🤝 Business Cooperation",
    "modal_bc_sub": "Tell us about your business — our team will personally reach out within 48 hours.",
    "modal_bc_phone": "Contact (WhatsApp / Phone) *",
    "modal_bc_type": "Cooperation Type *",
    "modal_bc_country": "Country / Region *",
    "modal_bc_note": "Notes (optional)",
    "modal_bc_btn": "Submit Inquiry →",
    "f_company": "Company Name",
    "f_country": "Country / City",
    "f_products": "Main Products",
    "f_contact": "Contact (kept private)",
    "f_service": "Service Type",
    "f_exp": "Experience (years)",
    "f_capacity": "Capacity (sqm)",
    "modal_apply_btn": "Submit Application",
    "tl_1": "Order Confirmed",
    "tl_2": "Goods Received at Warehouse",
    "tl_3": "Container Loaded",
    "tl_4": "Departed China",
    "tl_5": "Ocean Transit",
    "tl_6": "Arrived at Destination",
    "tl_7": "Customs Clearance",
    "tl_8": "Ready for Pickup",
    "cmp_sea": "Sea Cargo (LCL)",
    "cmp_air": "Air Cargo",
    "cmp_fcl": "Full Container (FCL)",
    "cmp_best": "BEST VALUE",
    "cmp_days": "days",
    "cmp_est": "Estimated",
    "pay_success": "Payment submitted! Under review by OKAD.",
    "apply_success": "Application submitted! We'll review and contact you via virtual number.",
    "sr_results": "results",
    "sr_updated": "Updated",
    "sr_sort_best": "AI Pick",
    "sr_sort_price": "Price",
    "sr_sort_rate": "Rating",
    "sr_sold": "sold",
    "sr_disclaimer": "Example prices are for reference only. Supplier details and final quotes must be verified before purchase.",
    "sr_ai_title": "Smart Analysis",
    "sr_ai_cheapest": "Cheapest",
    "sr_ai_bestrated": "Best Rated",
    "sr_ai_recommend": "AI Pick",
    "sr_ai_pick": "View below →",
    "order_title": "Place Order",
    "order_sub": "Review and confirm your purchase",
    "order_qty": "Quantity (MOQ applies)",
    "order_service": "Purchase Service",
    "order_total": "Product Total",
    "order_note": "After ordering, OKAD team confirms with supplier and arranges shipping. You can also self-purchase and just use OKAD for logistics.",
    "order_btn": "Confirm Order → Ship with OKAD",
    "order_success": "✅ Order submitted! OKAD team will confirm with supplier within 24h. Scroll down to arrange shipping.",
    "svc_okad": "OKAD Assisted",
    "svc_okad_d": "We handle everything",
    "svc_self": "Self Purchase",
    "svc_self_d": "You contact supplier",
    "svc_included": "Included",
    "svc_free": "Free",
    "cs_online": "Online · replies in 5 min",
    "cs_welcome": "👋 Hi! I'm the OKAD AI assistant. I can help with quotes, tracking, sourcing, payments, customs, and partnerships. What do you need?",
    "cs_q1": "Get a shipping quote",
    "cs_q2": "Where is my cargo?",
    "cs_q3": "Help me find a supplier",
    "cs_q4": "Customs clearance help",
    "cs_q5": "Place or modify an order",
    "cs_q6": "Payment & invoice",
    "cs_q7": "Become a partner / driver",
    "cs_input_ph": "Type your message...",
    "cs_topics": "Quick topics",
    "cs_human": "Talk to a human",
    "cs_human_btn": "Chat on WhatsApp",
    "cs_unknown": "I'm not sure I understood that. Could you rephrase? If you'd like to speak with our team, tap below:",
    "cs_send_aria": "Send message",
    "cs_a1": "💰 Sure! Go to the Ship tab above and enter your weight and volume — our AI will instantly compare sea, air, and container options with live 2025 rates. Try it now!",
    "cs_a2": "🔍 Head to the Track tab and enter your tracking number (e.g. OKAD2025001). You'll see real-time status from purchase → shipping → delivery. Want me to help with anything else?",
    "cs_a3": "🏭 Use the search bar at the top! Type any product and we'll search Amazon US/Europe and Chinese suppliers (Alibaba, 1688) for you. You can compare prices and order directly.",
    "cs_a4": "📋 We offer 3 clearance options: self-clearance, OKAD-assisted, or local partner clearance. Check the Services section for details. Need help choosing?",
    "cs_a5": "📦 To place an order: Ship tab → enter weight & CBM → tap a quote card → fill cargo details (description, qty, receiver) → proceed to Pay. Need more help?",
    "cs_a6": "💳 We accept MTN/Airtel Mobile Money, M-Pesa, bank transfer (SWIFT), and Visa/Mastercard. Tap the Pay tab to choose your method. Questions about a specific payment?",
    "cs_a7": "🤝 Drivers, logistics, and clearance companies: tap the Connect tab → pick your role → submit your application. We review within 48 hours!",
    "cs_auto_reply": "Thanks for your message! If you need immediate assistance, tap the WhatsApp button above to chat with our team.",
    "trend_title": "Trending Orders",
    "trend_sub": "See what others are buying",
    "trend_more": "Ship yours →",
    "trend_just": "JUST NOW",
    "trend_2h": "2H AGO",
    "trend_5h": "5H AGO",
    "trend_1d": "1D AGO",
    "trend_2d": "2D AGO",
    "trend_confirmed": "Order Confirmed",
    "trend_shipping": "Shipping",
    "trend_purchasing": "Purchasing",
    "trend_transit": "Sea Transit",
    "share_tag": "REFERRAL REWARD",
    "share_title": "Share OKAD & earn GH₵50",
    "share_desc": "Invite friends — they get GH₵50 off first order, you earn GH₵50 credit.",
    "coupon_desc": "Use at checkout · Procurement discount",
    "coupon_off": "OFF",
    "share_copy": "Copy Code",
    "share_btn": "Share Link",
    "coupon_copied": "Code copied! Apply at checkout for GH₵50 off.",
    "share_text": "Ship from China to Africa with OKAD! Get GH₵50 off your first order: ",
    "share_copied": "Share link copied! Send it to your friends.",
    "modal_name": "Full Name (Real Name) *",
    "modal_id": "ID Number *",
    "modal_country": "Country / Region *",
    "modal_id_type": "ID Type *",
    "modal_ip": "IP Address (auto)",
    "modal_privacy": "Your data is encrypted and only used for shipping verification. We never share with third parties.",
    "geo_label": "Detected region",
    "geo_change": "Not your country?",
    "geo_confirm": "Use this country",
    "geo_city": "City",
    "order_coupon": "Coupon Code",
    "order_apply": "Apply",
    "coupon_applied_msg": "GH₵50 discount applied!",
    "coupon_invalid": "Invalid code. Try OKAD-NEW10",
    "ref_your_code": "Your referral code",
    "ref_share_link": "Share link",
    "ref_tier": "Tier",
    "ref_progress": "Progress",
    "ref_next": "Next reward",
    "ref_t1": "Friend",
    "ref_t1_d": "3 friends ship their 1st order",
    "ref_t1_r": "+GH₵100 credit",
    "ref_t2": "Connector",
    "ref_t2_d": "5 friends ship their 1st order",
    "ref_t2_r": "+GH₵300 credit",
    "ref_t3": "Ambassador",
    "ref_t3_d": "10 friends ship their 1st order",
    "ref_t3_r": "+GH₵500 credit + 1kg sea free",
    "ref_t4": "Legend",
    "ref_t4_d": "20 friends ship their 1st order",
    "ref_t4_r": "+GH₵1,000 credit + 3kg sea free",
    "gift_tag": "GIFT TO NEW CUSTOMER",
    "gift_desc": "This coupon can be gifted — but only first-time customers can redeem it.",
    "gift_btn": "Gift this coupon",
    "gift_recipient": "Recipient phone (new customer)",
    "gift_send": "Send gift",
    "gift_sent": "Gift sent! Recipient must be a new customer to redeem.",
    "gift_invalid": "Gifts only valid for new customers. This recipient is already registered.",
    "valid_until": "Valid until",
    "valid_from": "Valid from",
    "valid_period": "Validity period",
    "expires_in": "Expires in",
    "expires_days": "days",
    "expires_hours": "hours",
    "expires_min": "min",
    "new_only": "New customers only",
    "me_title": "My Profile",
    "me_sub": "Orders, coupons, referral progress.",
    "me_signin_title": "Sign in to view your profile",
    "me_signin_desc": "Real-name registration unlocks order tracking, exclusive coupons, and referral rewards.",
    "me_signin_btn": "Register / Log In",
    "me_dark": "Dark Mode",
    "me_dark_on": "ON",
    "me_dark_off": "OFF",
    "me_dark_auto": "Auto",
    "me_verified": "Real-name verified",
    "me_orders": "Orders",
    "me_credit": "Credit",
    "me_invites": "Invites",
    "kyc_approved": "ID Approved",
    "kyc_pending": "⏳ Identity review in progress\n\nYour ID is being reviewed — usually 2-12 hours.\nYou can order once approved.",
    "kyc_rejected": "ID Rejected",
    "kyc_resubmit": "Resubmit Required",
    "kyc_rejected_label": "Review failed",
    "kyc_resubmit_label": "Resubmit required",
    "kyc_btn_resubmit": "Resubmit Info",
    "me_tier_title": "Referral Tier",
    "me_my_coupons": "My Coupons",
    "me_order_history": "Order History",
    "me_lang": "Language",
    "me_my_ref_link": "My referral link",
    "me_copy": "Copy →",
    "me_logout": "Log out",
    "me_no_orders": "No orders yet — place your first order!",
    "me_no_coupons": "No coupons available right now",
    "me_total_spent": "Total spent",
    "me_remaining": "remaining",
    "me_perks": "Perks",
    "me_credit_use": "Use credit at checkout (auto-applied when balance > 0)",
    "me_tier_meta": "",
    "me_tier_locked": "Friend",
    "me_tier_locked_tag": "locked",
    "cpn_okad_new10": "New customer GH₵50 off your first order",
    "cpn_welcome20": "20% off when you spend GH₵2,320 or more (limit 100)",
    "cpn_ngonly5": "Nigeria customers exclusive GH₵58 off (3 per customer)",
    "cpn_blackfriday": "Black Friday 50% off (limit 50)",
    "cpn_gift_friend": "Gift coupon — for new customers, valid 7 days after claim",
    "cpn_available": "available",
    "ref_points": "pontos",
    "ref_invites": "invites",
    "ref_gifters": "gifters",
    "ref_unlock_to": "to unlock",
    "ref_or": "or",
    "inq_guest_received": "✓ Received! ID: {id}\nWe'll contact you within 24-48h via {contact}.",
    "inq_user_received": "✓ Assisted purchase request submitted! ID: {id}. OKAD will reply within 24-48h.",
    "inq_need_name": "❌ Please enter your name so we can address you properly",
    "inq_need_contact": "❌ Please leave a WhatsApp number or email so OKAD can send you the quote",
    "ip_detected": "✓ IP detected: ",
    "ip_again": " — please click register again",
    "ip_fail": "❌ Could not detect your network address. Check your connection and retry, or continue as Guest to browse.",
    "kyc_resubmitted": "✓ Resubmitted — usually takes 2-12 hours",
    "kyc_need_login": "OKAD Assisted involves real money and fulfillment.\nPlease sign in to continue — or choose Self Purchase (free, no account).",
    "kyc_rejected_toast": "⚠️ Identity not approved\n\nReason: {reason}\n\nPlease resubmit your documents",
    "id_national": "🆔 National ID",
    "id_passport": "📘 Passport",
    "id_drivers": "🪪 Driver's License",
    "id_voter": "🗳️ Voter ID",
    "id_national_ph": "🇨🇳 China National ID (18 digits)",
    "id_passport_ph": "🇨🇳 China Passport (E + 7 digits)",
    "id_drivers_ph": "🇨🇳 China Driver's License",
    "id_voter_ph": "🇨🇳 China Voter ID",
    "st_kyc_ok": "Identity verified",
    "st_kyc_pend": "Under review",
    "st_kyc_rej": "Not approved",
    "st_kyc_resub": "Resubmit needed",
    "ad_rej": "Review rejected",
    "ad_need": "More documents needed",
    "ad_resub": "Resubmit documents",
    "cpn_not_exist": "Coupon does not exist",
    "cpn_disabled": "This coupon is disabled",
    "cpn_not_start": "Promo hasn't started yet",
    "cpn_expired": "This coupon has expired",
    "cpn_my_expired": "Your copy of this coupon has expired",
    "cpn_used_up": "Coupon fully redeemed",
    "cpn_already_used": "You have already used this coupon",
    "cpn_country": "Not valid in your country",
    "cpn_ship": "Not valid for this shipping method",
    "cpn_new_only": "New customers only",
    "cpn_min": "❌ Order must be at least $",
    "thiscode_to_use": "to use this code",
    "kyc_pending_short": "⏳ ID under review (usually 2-12h)",
    "cty_gh": "🇬🇭 Ghana",
    "q_product": "What are you shipping? *",
    "q_product_ph": "e.g. iPhone 15 Pro Max",
    "q_s0": "How do you want to ship?",
    "q_m_sea": "Sea LCL",
    "q_m_air": "Air Cargo",
    "q_method_hint": "We price the method you pick — switch between sea and air any time and re-check your estimate.",
    "q_selected_label": "YOUR SELECTION",
    "q_switch_btn": "Switch",
    "q_s1": "How are you counting?",
    "q_u_pcs": "🔹 Single items (pcs)",
    "q_u_carton": "📦 Full cartons",
    "q_s1_hint": "Tell us <b>exactly</b> what you have. &quot;1 carton&quot; and &quot;500 pcs&quot; are priced very differently.",
    "q_qty_pcs": "How many pieces?",
    "q_qty_pcs_ph": "e.g. 500",
    "q_qty_ctn": "How many cartons?",
    "q_pcs_per_ctn": "Pieces per carton",
    "q_pcs_per_ctn_ph": "e.g. 50",
    "q_s2": "What size info do you have?",
    "q_m_kg": "Weight",
    "q_m_cbm": "Volume",
    "q_m_dim": "L × W × H",
    "q_kg_per_pcs": "Weight per piece (kg)",
    "q_kg_per_ctn": "Weight per carton (kg)",
    "q_cbm_per_pcs": "Volume per piece (m³)",
    "q_cbm_per_ctn": "Volume per carton (m³)",
    "q_density_note": "Weight (optional — estimated by industry density if blank)",
    "q_len": "Length (cm)",
    "q_wid": "Width (cm)",
    "q_hgt": "Height (cm)",
    "q_dim_note": "Measure the <b>packed</b> box. For cartons, measure the outer carton — not one item.",
    "q_ex_kg": "💡 <b>Example:</b> 500 pcs · 0.5 kg each → <b>250 kg total</b>. Volume is estimated from industry density.",
    "q_ex_cbm": "💡 <b>Example:</b> 500 pcs · 0.001 m³ each → <b>0.5 m³ total</b>. 1 m³ = 1,000,000 cm³.",
    "q_ex_dim": "💡 <b>Example:</b> 25 × 18 × 10 cm → 0.0045 m³ each · 500 pcs → <b>2.25 m³ total</b>.",
    "q_s3": "Your cargo totals",
    "q_t_pcs": "PIECES",
    "q_t_ctn": "CARTONS",
    "q_t_kg": "WEIGHT",
    "q_t_cbm": "VOLUME",
    "q_adv": "⚙️ Advanced — route &amp; port",
    "q_from": "Load port",
    "q_to": "Destination port",
    "q_btn": "Get Estimate →",
    "q_unit_pcs_short": "pcs",
    "q_unit_ctn_short": "cartons",
    "q_unnamed": "Unnamed product",
    "q_need_product": "⚠️ Please tell us what product you are shipping",
    "q_need_measure": "⚠️ Please fill in weight, volume, or dimensions",
    "q_need_input": "Fill in step 1 & 2 to see your totals",
    "q_note_ok": "✅ Ready to calculate — this is exactly what the forwarder bills on.",
    "q_note_kg_est": "Weight estimated from volume at industry density ~250 kg/m³. Add your real weight above for an exact figure.",
    "q_note_vol_est": "Volume estimated from weight at industry density ~250 kg/m³. Add your real volume above for an exact figure.",
    "q_calc_title": "📐 How we calculated this",
    "q_calc_sea": "🚢 Sea LCL = max({billVol} m³ × ${rate}/m³, {ton} ton × ${tonRate}/ton) · minimum ${min}",
    "q_calc_air": "✈️ Air = chargeable weight {useWt} kg × ${rate}/kg · chargeable = max(actual {actual} kg, volumetric {volWt} kg) · minimum ${min}",
    "q_sea_min_hit": "Below the LCL minimum of ${min} — charged at the minimum regardless of volume.",
    "q_air_min_hit": "Below the air minimum of ${min} — charged at the minimum regardless of weight.",
    "q_disclaimer": "⚠️ Reference price only. Final cost is based on <b>actual cargo received</b> by our warehouse.",
    "q_small_title": "This is a small shipment",
    "q_small_body": "Under 20 pieces is cheaper by <b>express or air</b> than sea LCL — sea carries a minimum charge. Tip: ask us to <b>consolidate</b> with other buyers bound for the same port, which cuts your cost a lot."
  },
  "zh": {
    "hero_tag": "2025上半年出口同比增长21.6%",
    "sec_our_services": "我们的服务",
    "sec_what_we_do": "我们能做什么",
    "sec_what_we_do_sub": "从询价到交付，你需要的一切",
    "card1_name": "发货咨询",
    "card1_desc": "4步快速下单 → 即时报价 + WhatsApp 追踪码",
    "card2_name": "获取报价",
    "card2_desc": "货物运费即时估算",
    "card3_name": "能力匹配中心",
    "card3_desc": "找到适合你资源和技能的商业路径",
    "card4_name": "合作对接",
    "card4_desc": "与我们合作——供应商、物流、清关",
    "q_ok_title": "报价已生成",
    "q_ok_body": "推荐 {method} · ${cost} · {days} 天 · {route}。在 WhatsApp 上发给我们即可锁定价格,也可以直接继续下单。",
    "wiz_ok_title": "询价提交成功",
    "wiz_ok_body": "我们已收到你的请求并生成了你的 OKAD 识别码。客服会在 WhatsApp 上确认最终价格。",
    "wiz_copy_code": "复制 OKAD 码",
    "wiz_mycode_label": "🎫 你的 OKAD 识别码 / YOUR OKAD CODE",
    "wiz_mycode_hint": "保存这个码 —— 这是本次咨询的识别码，客服会通过 WhatsApp 跟你确认详情。",
    "wiz_wa_title": "WhatsApp 已准备好",
    "wiz_wa_body": "已打开 WhatsApp 并预填好内容,点发送即可。如果没弹出窗口,把下面的消息复制到任意聊天窗口粘贴。",
    "wiz_copy_msg": "复制消息",
    "wiz_open_wa": "打开 WhatsApp",
    "wiz_wa_blocked": "弹窗被拦截 —— 请用下方链接打开 WhatsApp",
    "wiz_wh_btn": "我们的中国仓库地址",
    "wiz_deliver_now": "立即发货 —— 获取仓库地址",
    "wiz_deliver_now_desc": "价格已确定。取仓库地址发给供应商,发货后上传送货单即可。",
    "wiz_wh_title": "货物要寄到我们的中国仓库?",
    "wiz_wh_desc": "把我们的仓库地址和入仓号复制给你的中国供应商 —— 货物会运到这里。",
    "wiz_wh_open": "完整地址",
    "wh_title": "中国仓库地址",
    "wh_hint_title": "把这个地址复制给你的中国供应商",
    "wh_hint_body": "在中国供应商那边正常下单,把下面的地址发给他们,货物直接到我们的中国仓库,后面交给我们处理。",
    "wh_code_label": "入仓号 / Warehouse Code",
    "wh_code_note": "请把入仓号写在每一件货物 / 包裹上。",
    "wh_track_label": "你的 OKAD 追踪码 / Your OKAD Tracking Code",
    "wh_track_note": "请保存好这个码 —— 以后在 OKAD 平台用它查询、追踪这一票货。供应商只需要上面的入仓号。",
    "wh_track_pending": "先登录/注册,系统会自动在这里生成你的专属 OKAD 追踪码,用它就能查询这一票货。",
    "wh_addr_label": "仓库地址 / Warehouse Address",
    "wh_copy": "复制",
    "wh_copy_cn": "复制中文",
    "wh_copy_en": "复制英文",
    "wh_receiver_label": "收货人 / Receiver",
    "wh_hours_label": "上班时间 / Working Hours",
    "wh_contact_label": "联系我们 / Contact",
    "wh_forward_title": "一次性发给供应商",
    "wh_forward_body": "一键复制一段现成的消息,包含地址、入仓号和收货人,直接粘到微信或邮件发给工厂。",
    "wh_forward_btn": "复制完整消息给供应商",
    "wh_notice_title": "重要 —— 发货前必读",
    "wh_cta_quote": "获取运费预估 →",
    "q_deliver_now": "立即发货 —— 送到我们的仓库",
    "q_deliver_now_desc": "价格已定。获取中国仓库地址,发给你的供应商发货。",
    "wh_ctx_sub": "来自你刚才的报价信息",
    "wh_ctx_qty": "件数",
    "wh_ctx_weight": "重量",
    "wh_ctx_price": "预估费用",
    "wh_ctx_days": "天",
    "wh_shipped_title": "已经发到我们仓库了?",
    "wh_shipped_body": "你的追踪码已经在本页顶部。跟着下面几步走:告诉我们已发货 → 上传送货单 → 完成确认。",
    "wh_shipped_btn": "第 2 步 —— 我已发货,通知 OKAD",
    "wh_shipped_ok": "发货已登记",
    "wh_shipped_ok_body": "你的追踪码已生成,保存好,之后每个进度都会记录在这个码下面。",
    "wh_shipped_localonly": "目前只保存在本机,稍后会同步。",
    "wh_shipped_code": "你的追踪码",
    "wh_shipped_code_hint": "把它发到我们的 WhatsApp,我们好核对包裹。",
    "wh_shipped_track": "追踪我的货物",
    "wh_shipped_nodata": "没有发货信息 —— 请先算一次报价。",
    "wh_st1_t": "第 1 步 —— 复制我们的仓库地址",
    "wh_st1_d": "把地址、入仓号和收货人发给你在中国的供应商。",
    "wh_st2_t": "第 2 步 —— 告诉我们已发货",
    "wh_st2_d": "点下面的按钮通知 OKAD —— 我们立刻登记这一票货,之后每次进度都记录在这个码下面。",
    "wh_st3_t": "第 3 步 —— 上传送货单",
    "wh_st3_d": "拍下供应商或货代给你的运单照片,上传后才能点「完成」。",
    "wh_st4_t": "第 4 步 —— 完成",
    "wh_st4_d": "上传完成后确认发货,我们仓库团队核实收货后更新你的货物位置。",
    "wh_up_title": "上传你的送货单",
    "wh_up_body": "拍下供应商或货代给你的运单/送货单照片,上传后即可解锁「完成」按钮。",
    "wh_up_btn": "上传送货单",
    "wh_up_uploading": "上传中…",
    "wh_up_done": "✓ 已上传",
    "wh_up_ok": "送货单已上传",
    "wh_up_localonly": "目前只保存在本机",
    "wh_up_nofile": "请先选择一张照片。",
    "wh_up_badfile": "这张图片读不出来。",
    "wh_up_ready": "可以上传了",
    "wh_up_entrynote": "客户上传的送货单",
    "wh_finish_btn": "第 4 步 —— 完成并确认发货",
    "wh_finish_done": "✓ 已确认发货",
    "wh_finish_locked": "请先上传送货单,才能点这个按钮。",
    "wh_finish_need_note": "请先上传送货单。",
    "wh_finish_ok": "发货已确认",
    "wh_finish_ok_body": "谢谢 —— 我们仓库团队核实货物后会更新位置,随时可以用追踪码查看。",
    "wh_finish_note": "客户已确认发货并上传送货单",
    "wh_copy_all": "复制地址发给供应商",
    "wh_img_note": "📸 也可以直接截图 / 拍下这张图,原图发给供应商即可。",
    "wh_dl_img": "下载地址图片",
    "wh_dl_img_preview": "预览 —— PNG 图片也已下载到你的设备。",
    "wh_dl_img_done": "地址图片已下载",
    "cargo_title": "我的货物",
    "cargo_head_title": "你的发货记录",
    "cargo_head_body": "你发来的每一批货 —— 数量、付款状态、预计到达时间,以及现在在哪里。",
    "cargo_stat_ship": "已发货",
    "cargo_stat_pcs": "总件数",
    "cargo_stat_unpaid": "未付款",
    "cargo_refresh": "从云端刷新",
    "cargo_wh": "中国仓库地址",
    "cargo_empty_title": "还没有发货记录",
    "cargo_empty_body": "先算一次运费,再把货发到我们的中国仓库。到货后每个环节我们都会帮你记录。",
    "cargo_empty_btn": "获取运费预估 →",
    "cargo_waiting": "等待仓库收货",
    "cargo_paid": "已付款",
    "cargo_unpaid": "未付款",
    "cargo_not_ordered": "尚未下单",
    "cargo_b_awaiting": "待发货",
    "cargo_await_note": "送货单待上传 —— 上传后才能完成发货登记。",
    "cargo_b_shipped": "已发货",
    "cargo_b_in_transit": "在途",
    "cargo_b_delivered": "已送达",
    "cargo_b_cancelled": "已取消",
    "cargo_qty": "数量",
    "cargo_weight": "重量",
    "cargo_volume": "体积",
    "cargo_now_here": "当前位置",
    "cargo_eta": "预计到达:",
    "cargo_eta_note": "以清关放行为准",
    "cargo_all_done": "已完成",
    "cargo_track": "追踪",
    "cargo_pay_now": "去付款",
    "cargo_unnamed": "货物",
    "me_cargo_title": "我的货物",
    "me_cargo_all": "查看全部 →",
    "pwa_install_btn": "安装 App",
    "pwa_bar_title": "把 OKAD 添加到桌面",
    "pwa_bar_desc": "打开更快,断网也能用,不需要应用商店",
    "pwa_bar_btn": "安装",
    "pwa_done": "App 安装成功",
    "pwa_already": "这台设备已经安装了 OKAD",
    "pwa_cancel": "已取消安装 —— 随时可以点顶部按钮再装",
    "pwa_fail": "安装失败,请改用浏览器菜单里的「添加到主屏幕」",
    "pwa_edge": "点右上角 ⋯ 菜单 → 应用 → 将此站点作为应用安装",
    "pwa_chrome": "点右上角 ⋮ 菜单 → 安装应用 / 添加到主屏幕",
    "pwa_firefox": "点右上角 ⋮ 菜单 → 安装(或添加到主屏幕)",
    "pwa_manual": "打开浏览器菜单,选择「添加到主屏幕」或「安装应用」",
    "pwa_ios_title": "在 iPhone 上安装 OKAD",
    "pwa_ios_desc": "只要 2 步 —— 手机直接帮你保存",
    "pwa_step1": "点「下载」—— 手机会调起系统面板，直接把 OKAD 保存到主屏幕。",
    "pwa_step1_btn": "下载",
    "pwa_step2": "点「确定」完成 —— 之后从主屏幕像普通 App 一样打开 OKAD。",
    "pwa_step2_btn": "确定",
    "pwa_share_text": "把 OKAD AFRICA 添加到主屏幕",
    "pwa_hint_shared": "系统面板已打开 —— 在里面点「添加到主屏幕」，再点「添加」。",
    "pwa_hint_fallback": "浏览器无法自动保存，请点工具栏的「分享」按钮，再选「添加到主屏幕」。",
    "pwa_step1_cancel": "已取消 —— 随时可以再点「下载」。",
    "pwa_confirm_saved": "已保存！之后可以从主屏幕打开 OKAD。",
    "hw_title": "中国到加纳 7步",
    "hw_sub": "",
    "hw_wh_btn": "获取中国仓库地址",
    "hw_start_btn": "开始询价",
    "hw_s1_t": "在中国向供应商下单",
    "hw_s1_d": "照常在中国供应商处采购。付款后,把我们的中国仓库地址发给供应商,货直接寄到我们的仓。",
    "hw_s1_tag": "第 1 步 · 你下单",
    "hw_s2_t": "我们给你中国物流公司的仓库地址",
    "hw_s2_d": "复制下面的仓库地址和入仓号发给供应商 —— 你的货会运到这里。",
    "hw_s2_tag": "第 2 步 · 我们的仓库",
    "hw_s3_t": "发货后,把物流信息发给我们",
    "hw_s3_d": "货物离开供应商后,立刻把货代名称、运单号和送货信息发给我们。",
    "hw_s3_tag": "第 3 步 · 物流信息",
    "hw_s4_t": "我们跟你确认货物明细和费用",
    "hw_s4_d": "我们按你的报价核对货物,确认最终运费、清关税费和本地杂费。",
    "hw_s4_tag": "第 4 步 · 确认",
    "hw_s5_t": "货到阿克拉后,我们的办公室通知你",
    "hw_s5_d": "货物到达我们阿克拉办公室后,我会更新你的追踪码,通知你货物已备好。",
    "hw_s5_tag": "第 5 步 · 阿克拉办公室",
    "hw_s6_t": "现金或银行转账付款,把凭证发回给我们",
    "hw_s6_d": "到我们办公室付现,或者银行转账。付款后把凭证发回给我们,我们放货。",
    "hw_s6_tag": "第 6 步 · 付款",
    "hw_s7_t": "可以自己来提,也可以我们用公共交通送货",
    "hw_s7_d": "到我们阿克拉办公室自提,或者交给我们用公共交通送到你手上。",
    "hw_s7_tag": "第 7 步 · 送货",
    "hero_title": "从中国发货到<span class='hl'>非洲</span>。<br>从<span class='hl'>1公斤</span>开始。",
    "hero_sub": "AI智能采购、发货、追踪——一个App全搞定。",
    "login": "登录",
    "ai_search_label": "搜索中国供应商",
    "ai_search_ph": "例如：丰田汽配",
    "qa_ship": "发货",
    "qa_ship_s": "在线报价",
    "qa_track": "追踪",
    "qa_track_s": "自动更新",
    "qa_pay": "付款",
    "qa_pay_s": "手机钱包",
    "qa_join": "入驻",
    "qa_join_s": "合作",
    "compare_title": "对比发货方案",
    "compare_sub": "输入货物信息——AI帮你找最优路线和价格。",
    "f_weight": "重量 (kg)",
    "f_volume": "体积 (CBM)",
    "f_from": "出发地",
    "f_to": "目的地",
    "compare_btn": "AI智能对比",
    "ai_best": "最划算",
    "ai_recommends": "AI推荐：",
    "track_title": "追踪你的货物",
    "track_sub": "输入追踪号——实时自动更新状态。",
    "track_ph": "例如：OKAD2025001",
    "track_btn": "追踪",
    "tk_checking": "正在查询订单状态…",
    "tk_notfound_title": "订单不存在",
    "tk_notfound_msg": "系统中查不到这个跟踪号对应的订单。",
    "tk_notfound_step": "订单未确认 — 系统内不存在此跟踪号",
    "tk_notfound_tip": "请核对跟踪号是否正确；若确认无误，请联系客服处理。",
    "tk_invalid_title": "跟踪号格式错误",
    "tk_invalid_msg": "跟踪号格式类似 OKAD203222。",
    "tk_invalid_step": "订单未确认 — 跟踪号格式不正确",
    "tk_invalid_tip": "跟踪号以 OKAD 开头，后接订单数字编号。",
    "tk_progress": "已完成 {done} / {total} 个环节",
    "tk_s_confirmed": "订单已确认",
    "tk_s_warehouse": "货物已入仓",
    "tk_s_packed": "已上船",
    "tk_s_transit": "海运/空运途中",
    "tk_s_payment": "已收款",
    "tk_s_arrived": "已抵达特马港",
    "tk_s_customs": "清关中",
    "tk_s_pickup": "送货上门",
    "tk_pending": "待完成",
    "tk_current": "当前环节",
    "tk_st_pending": "待审核",
    "tk_st_review_pending": "审核中",
    "tk_st_quoted": "已报价",
    "tk_st_confirmed": "订单已确认",
    "tk_st_paid": "已收到货款",
    "tk_st_shipped": "运输中",
    "tk_st_delivered": "已送达",
    "tk_st_cancelled": "已取消",
    "tk_sample_title": "示例演示",
    "tk_sample_badge": "示例",
    "tk_sample_note": "仅为演示数据，非真实订单。",
    "tk_view_sample": "查看示例",
    "tk_your_orders": "你最近的订单：",
    "tk_no_orders": "本机暂无订单，先在首页询价后即可测试追踪。",
    "tk_eta": "预计到达",
    "tk_contact": "联系客服",
    "tk_push_ms": "+ 推送环节",
    "tk_ms_reset": "重置环节",
    "tk_order_meta": "{route} · {method} · {wt}kg / {vol}CBM",
    "pay_title": "支付运费",
    "pay_sub": "手机钱包、银行转账——全部支持。",
    "pay_route": "路线",
    "pay_service": "服务",
    "pay_total": "总计",
    "pay_momo": "手机钱包",
    "pay_bank": "银行转账",
    "pay_card": "银行卡",
    "pay_btn": "确认付款",
    "pay_note": "🔒 付款需OKAD审核后才会发货，不会自动发货。",
    "pay_step2_title": "📷 第二步 · 上传付款凭证",
    "pay_step2_desc": "请上传转账成功截图，并填写转账参考号。",
    "pay_step2_note": "⏱ 审核通常在 2 小时内完成。",
    "pay_proof": "凭证截图",
    "pay_ref": "转账参考号 / TxID",
    "pay_submit": "提交凭证",
    "pay_awaiting": "🟡 等待财务审核",
    "pay_awaiting_d": "凭证已提交，财务团队将在 2 小时内核对并通过。",
    "pay_approved": "✅ 付款已通过",
    "pay_back_home": "返回首页 / Back to Home",
    "pay_go_cargo": "我的货物 / My Cargo",
    "pay_resubmit": "🔄 财务要求重新提交凭证",
    "pay_resubmit_d": "请上传更清晰的截图，或通过WhatsApp联系我们。",
    "pay_reupload": "📷 重新上传凭证",
    "connect_title": "加入平台",
    "connect_sub": "供应商和合作伙伴——申请加入OKAD网络。",
    "role_supplier": "供应商",
    "role_supplier_d": "卖到非洲",
    "role_partner": "服务合作",
    "role_partner_d": "物流 · 清关 · 仓库",
    "role_clear": "清关公司",
    "role_clear_d": "当地清关",
    "role_warehouse": "仓库",
    "role_warehouse_d": "仓储/集货",
    "role_logi": "物流",
    "role_logi_d": "空运/海运/整柜",
    "join_hot": "热门",
    "join_expand": "查看3种服务类型 ↓",
    "join_collapse": "收起服务类型 ↑",
    "bc_card_title": "商务合作",
    "bc_card_desc": "供应商 · 物流 · 清关 · 仓储",
    "bc_note_human": "所有合作由团队人工审核跟进,无自动入驻流程",
    "vn_title": "隐私保护 · 虚拟号码",
    "vn_customer": "客户 ↔ 供应商",
    "vn_status": "状态",
    "vn_calls": "已接通电话",
    "vn_note": "真实号码隐藏，平台中转所有联系。",
    "routes_title": "热门路线",
    "routes_sub": "真实海运数据 · 2025",
    "svc_title": "我们的服务",
    "svc_sub": "需要什么选什么——不强制捆绑。",
    "svc_ai": "AI采购",
    "svc_ai_d": "搜索对比中国供应商",
    "svc_ai_body": "按产品名称、图片或型号搜索。AI对比价格、起订量、评价、销量和交货时间。你选自己采购或OKAD协助。",
    "svc_logi": "物流",
    "svc_logi_d": "空运 · 海运 · 集装箱",
    "svc_logi_body": "空运3-7天，海运22-38天，20尺/40尺整柜。AI比价即时报价，门到门可选。",
    "svc_wh": "中国仓库",
    "svc_wh_d": "集货和仓储",
    "svc_wh_body": "收货、验货、拍照、称重。选拼箱(LCL)或整柜(FCL)，也可以不用仓库直接发货。",
    "svc_clear": "清关",
    "svc_clear_d": "自己 · OKAD · 合作方",
    "svc_clear_body": "自己清关、OKAD协助、或从认证网络选当地合作方。你的选择——不锁定。",
    "svc_del": "本地配送",
    "svc_del_d": "自提或送货",
    "svc_del_body": "港口自提，或OKAD/合作物流/自己的快递送货。灵活选择。",
    "svc_muse": "AI产品营销图",
    "svc_muse_d": "一键生成非洲市场宣传图 · Meta Muse",
    "modal_muse_title": "🎨 AI产品营销图",
    "modal_muse_sub": "描述你的产品——为非洲市场生成营销图(GH₵0.12/张)。",
    "modal_muse_prod": "你卖什么? *",
    "modal_muse_scene": "营销场景",
    "modal_muse_style": "补充细节 (可选)",
    "modal_muse_btn": "生成图片",
    "stat_trade": "中非贸易 2024",
    "stat_ecom": "非洲电商",
    "stat_growth": "年增长率",
    "tab_home": "首页",
    "tab_ship": "发货",
    "tab_track": "追踪",
    "tab_pay": "付款",
    "tab_me": "我的",
    "modal_login_title": "欢迎来到OKAD",
    "modal_login_sub": "登录后追踪订单、管理发货、在线付款。",
    "modal_phone": "手机号(可选)",
    "modal_email": "邮箱 *",
    "modal_code": "验证码",
    "modal_send": "发送",
    "modal_login_btn": "登录",
    "modal_code_hint": "点击发送,验证码将发到您的邮箱(请检查垃圾箱)。",
    "modal_code_demo": "🟡 DEMO模式:888888(配置Worker的RESEND_API_KEY启用真实邮件)",
    "modal_code_sent": "✓ 验证码已发送,请查收邮件",
    "modal_code_sent_sms": "✓ 短信已发送, 10 秒内到达",
    "modal_code_again": "请等待 5 分钟后再请求",
    "modal_email_invalid": "邮箱格式不正确",
    "qr_title": "领取你的 OKAD 专属码",
    "qr_sub": "只需邮箱 + WhatsApp 电话即可,实名和付款以后再补。",
    "qr_email": "邮箱 *(接收验证码)",
    "qr_phone": "WhatsApp 电话 *(客服联系你)",
    "qr_code": "验证码 *",
    "qr_submit": "注册并继续",
    "qr_note": "现在不用证件照和密码 —— 之后在账户里补实名和付款即可。",
    "qr_haveacct": "已有账号?",
    "qr_login": "登录",
    "qr_phone_bad": "请输入有效的 WhatsApp 电话",
    "qr_code_bad": "请输入 6 位验证码",
    "qr_code_wrong": "验证码错误或已过期",
    "st_sending": "📤 正在发送验证码到 {email} …",
    "st_code_sent": "✅ 已发送至 {email},15 分钟内有效。请在下方输入 6 位验证码;没收到请查收件箱与垃圾箱,无需重复获取。",
    "btn_code_sent": "✅ 已发送 · {left} · 15分钟内有效",
    "btn_code_resend": "没收到？重新发送",
    "st_send_fail": "❌ {err} —— 请检查邮箱地址是否正确,或稍后重试。",
    "st_net_err": "❌ 网络错误,无法连接服务器,请重试。",
    "st_not_reg": "📧 该邮箱尚未注册,正在打开注册页…",
    "st_not_reg2": "📧 {email} 尚未注册 —— 填写完本表单即可创建账号。",
    "st_check_dev": "⏳ 正在校验本机设备…",
    "st_signing_in": "⏳ 正在为您登录…",
    "st_verifying": "⏳ 正在校验验证码…",
    "st_verify_reset": "⏳ 正在校验验证码并重置密码…",
    "st_reset_signin": "✅ 密码已重置,正在为您登录…",
    "st_reset_manual": "✅ 密码已重置,但自动登录失败,请用新密码登录。",
    "st_need_code": "请输入我们发送到您邮箱的 6 位验证码",
    "st_pwd6": "密码必须是 6 位数字",
    "st_newpwd6": "新密码必须是 6 位数字",
    "st_pwd_diff": "两次输入的密码不一致",
    "st_email_bad": "请输入有效的邮箱地址",
    "st_reset_fail": "重置失败 —— 验证码可能错误或已过期,请重新获取验证码。",
    "st_login_fail": "登录失败 —— 密码错误。可点击「忘记密码?」重新设置。",
    "st_need_pwd": "请输入您的 6 位密码",
    "st_code_bad": "验证码错误或已过期,请重新获取后再试。",
    "st_wa_gen": "⏳ 正在生成一次性登录链接…",
    "st_wa_ok": "✅ 登录链接已生成,同时也已发送到您的邮箱。",
    "st_wa_email": "请先输入您注册时使用的邮箱",
    "st_wa_phone": "请输入有效的 WhatsApp 号码",
    "st_wa_fail": "无法生成登录链接",
    "st_reg_creating": "⏳ 正在校验验证码并创建账号…",
    "st_reg_dup": "⚠ 该邮箱已注册,正在打开密码登录…",
    "st_reg_ok": "✅ 账号创建成功 —— 欢迎 {name}!",
    "st_name_req": "请填写姓名(至少 2 个字符)",
    "st_idphoto": "请上传您的证件照片",
    "st_reg_pwd6": "登录密码必须是 6 位数字(或留空稍后再设)",
    "modal_phone_optional": "📱 手机号 (可选, 用于 SMS 验证)",
    "modal_phone_hint": "手机号(可选),验证码走邮箱。",
    "modal_sup_title": "申请成为供应商",
    "modal_sup_sub": "加入OKAD——卖给非洲买家。虚拟号码保护隐私。",
    "modal_pt_title": "申请成为物流合作",
    "modal_pt_sub": "在OKAD提供运输、仓储或配送服务。",
    "modal_cl_title": "申请成为清关公司",
    "modal_cl_sub": "为OKAD客户提供当地清关服务。",
    "modal_wh_title": "申请成为仓库",
    "modal_wh_sub": "提供仓储、集货或验货服务。",
    "modal_bc_title": "🤝 商务合作",
    "modal_bc_sub": "告诉我们您的业务,48小时内团队将亲自联系您。",
    "modal_bc_phone": "联系方式(WhatsApp / 电话)*",
    "modal_bc_type": "合作类型*",
    "modal_bc_country": "国家/地区*",
    "modal_bc_note": "备注(可选)",
    "modal_bc_btn": "提交咨询 →",
    "f_company": "公司名称",
    "f_country": "国家/城市",
    "f_products": "主营产品",
    "f_contact": "联系方式（保密）",
    "f_service": "服务类型",
    "f_exp": "经验（年）",
    "f_capacity": "仓库面积（平米）",
    "modal_apply_btn": "提交申请",
    "tl_1": "订单确认",
    "tl_2": "仓库收货",
    "tl_3": "装柜",
    "tl_4": "离开中国",
    "tl_5": "海上运输",
    "tl_6": "到达目的地",
    "tl_7": "清关中",
    "tl_8": "可提货",
    "cmp_sea": "海运拼箱(LCL)",
    "cmp_air": "空运",
    "cmp_fcl": "整柜(FCL)",
    "cmp_best": "最划算",
    "cmp_days": "天",
    "cmp_est": "预计",
    "pay_success": "付款已提交！OKAD审核中。",
    "apply_success": "申请已提交！我们会审核并通过虚拟号码联系您。",
    "sr_results": "条结果",
    "sr_updated": "更新",
    "sr_sort_best": "AI推荐",
    "sr_sort_price": "价格",
    "sr_sort_rate": "评分",
    "sr_sold": "已售",
    "sr_disclaimer": "价格为示例参考价，不代表实时供应商报价。供应商信息和最终价格需在采购前确认。",
    "sr_ai_title": "智能分析",
    "sr_ai_cheapest": "最低价",
    "sr_ai_bestrated": "最高评分",
    "sr_ai_recommend": "AI推荐",
    "sr_ai_pick": "见下方 →",
    "order_title": "确认下单",
    "order_sub": "确认采购信息",
    "order_qty": "数量（需满足起订量）",
    "order_service": "采购服务",
    "order_total": "商品总额",
    "order_note": "下单后OKAD团队在24小时内与供应商确认并安排发货。你也可以自己采购，只用OKAD发货。",
    "order_btn": "确认下单 → 用OKAD发货",
    "order_success": "✅ 订单已提交！OKAD团队将在24小时内与供应商确认。下滑安排发货。",
    "svc_okad": "OKAD协助采购",
    "svc_okad_d": "全程代办",
    "svc_self": "自己采购",
    "svc_self_d": "自己联系供应商",
    "svc_included": "已包含",
    "svc_free": "免费",
    "cs_online": "在线 · 5分钟内回复",
    "cs_welcome": "👋 您好！我是OKAD智能助手，可以帮您询价、追踪、采购、支付、清关、合作等问题。请问有什么可以帮您？",
    "cs_q1": "获取运费报价",
    "cs_q2": "我的货物到哪了？",
    "cs_q3": "帮我找供应商",
    "cs_q4": "清关帮助",
    "cs_q5": "下单或修改订单",
    "cs_q6": "支付和发票",
    "cs_q7": "成为合作司机/伙伴",
    "cs_input_ph": "输入您的消息...",
    "cs_topics": "常见问题",
    "cs_human": "转人工客服",
    "cs_human_btn": "WhatsApp 联系客服",
    "cs_unknown": "抱歉，我没有完全理解您的问题，能换个说法吗？如果需要人工帮助，请点击下方按钮：",
    "cs_send_aria": "发送消息",
    "cs_a1": "💰 没问题！在上方发货区输入重量和体积，AI会即时对比海运、空运、整柜方案，2025年实时运价。马上试试吧！",
    "cs_a2": "🔍 去追踪页面输入追踪号（如OKAD2025001），可以看到从采购→发货→签收的实时状态。还需要什么帮助？",
    "cs_a3": "🏭 用顶部搜索栏！输入任何产品名称，我们会搜亚马逊美国/欧洲和中国供应商（阿里巴巴、1688），可以比价下单。",
    "cs_a4": "📋 我们提供3种清关方式：自己清关、OKAD协助、当地合作方清关。查看服务板块了解详情。需要帮您选择吗？",
    "cs_a5": "📦 下单流程：Ship标签→输入重量和体积→点报价卡片→填货物详情（品名、数量、收件人）→去支付。还有问题吗？",
    "cs_a6": "💳 支持 MTN/Airtel 移动支付、M-Pesa、银行转账(SWIFT)、Visa/Mastercard。点 Pay 选方式。对某种支付有疑问？",
    "cs_a7": "🤝 司机/物流/清关公司：点 Connect → 选角色 → 提交申请。48小时内审核回复！",
    "cs_auto_reply": "收到您的消息！如需即时帮助，请点击上方WhatsApp按钮联系我们的团队。",
    "trend_title": "热门下单",
    "trend_sub": "看看大家在买什么",
    "trend_more": "也来发货 →",
    "trend_just": "刚刚",
    "trend_2h": "2小时前",
    "trend_5h": "5小时前",
    "trend_1d": "1天前",
    "trend_2d": "2天前",
    "trend_confirmed": "已确认",
    "trend_shipping": "运输中",
    "trend_purchasing": "采购中",
    "trend_transit": "海运中",
    "share_tag": "推荐奖励",
    "share_title": "分享OKAD 赚GH₵50",
    "share_desc": "邀请好友——对方首单减GH₵50，你得GH₵50抵扣。",
    "coupon_desc": "下单时使用 · 采购抵扣",
    "coupon_off": "减免",
    "share_copy": "复制码",
    "share_btn": "分享链接",
    "coupon_copied": "已复制！下单时使用可减GH₵50。",
    "share_text": "用OKAD从中国发货到非洲！首单立减GH₵50：",
    "share_copied": "分享链接已复制！发给你的朋友吧。",
    "modal_name": "姓名(实名)*",
    "modal_id": "证件号码 *",
    "modal_country": "国家/地区 *",
    "modal_id_type": "证件类型 *",
    "modal_ip": "IP地址(自动)",
    "modal_privacy": "您的数据已加密,仅用于发货核验。我们绝不与第三方共享。",
    "geo_label": "当前位置",
    "geo_change": "不是你的国家？",
    "geo_confirm": "使用此国家",
    "geo_city": "城市",
    "order_coupon": "优惠券码",
    "order_apply": "使用",
    "coupon_applied_msg": "已抵扣GH₵50！",
    "coupon_invalid": "无效码,试试OKAD-NEW10",
    "ref_your_code": "您的推荐码",
    "ref_share_link": "分享链接",
    "ref_tier": "等级",
    "ref_progress": "进度",
    "ref_next": "下一档权益",
    "ref_t1": "朋友",
    "ref_t1_d": "邀请3位好友首单发货",
    "ref_t1_r": "+GH₵100抵扣",
    "ref_t2": "连接者",
    "ref_t2_d": "邀请5位好友首单发货",
    "ref_t2_r": "+GH₵300抵扣",
    "ref_t3": "大使",
    "ref_t3_d": "邀请10位好友首单发货",
    "ref_t3_r": "+GH₵500抵扣+1kg海运免费",
    "ref_t4": "传奇",
    "ref_t4_d": "邀请20位好友首单发货",
    "ref_t4_r": "+GH₵1,000抵扣+3kg海运免费",
    "gift_tag": "赠送新客户",
    "gift_desc": "此券可赠送,但只有首次注册的新客户可以使用。",
    "gift_btn": "赠送此券",
    "gift_recipient": "接收人手机号(新客户)",
    "gift_send": "发送",
    "gift_sent": "已发送！接收人必须是新客户才能使用。",
    "gift_invalid": "赠送功能仅限新客户,该用户已注册。",
    "valid_until": "有效期至",
    "valid_from": "有效期从",
    "valid_period": "有效期",
    "expires_in": "剩余",
    "expires_days": "天",
    "expires_hours": "小时",
    "expires_min": "分钟",
    "new_only": "仅限新客户",
    "me_title": "我的中心",
    "me_sub": "订单、优惠券、推荐进度一站式管理。",
    "me_signin_title": "登录后查看您的个人中心",
    "me_signin_desc": "实名注册后可解锁订单追踪、专属优惠券、推荐奖励等功能。",
    "me_signin_btn": "注册 / 登录",
    "me_dark": "深色模式",
    "me_dark_on": "开",
    "me_dark_off": "关",
    "me_dark_auto": "自动",
    "me_verified": "已实名认证",
    "me_orders": "订单",
    "me_credit": "积分",
    "me_invites": "邀请",
    "kyc_approved": "身份已认证",
    "kyc_pending": "⏳ 身份审核中\n\n你的 ID 正在审核，通常 2-12 小时内完成。\n通过后即可下单。",
    "kyc_rejected": "身份未通过",
    "kyc_resubmit": "需补传材料",
    "kyc_rejected_label": "审核未通过",
    "kyc_resubmit_label": "需补充材料",
    "kyc_btn_resubmit": "重新提交资料",
    "me_tier_title": "推荐等级",
    "me_my_coupons": "我的优惠券",
    "me_order_history": "订单历史",
    "me_lang": "语言",
    "me_my_ref_link": "我的推荐链接",
    "me_copy": "复制 →",
    "me_logout": "退出登录",
    "me_no_orders": "还没有订单 — 下第一单吧!",
    "me_no_coupons": "暂无可领取的优惠券",
    "me_total_spent": "累计消费",
    "me_remaining": "剩余",
    "me_perks": "权益",
    "me_credit_use": "下单时自动抵扣积分(余额>0时)",
    "me_tier_meta": "",
    "me_tier_locked": "朋友",
    "me_tier_locked_tag": "未解锁",
    "cpn_okad_new10": "新客户首单立减GH₵50",
    "cpn_welcome20": "满GH₵2,320享8折,限100单",
    "cpn_ngonly5": "尼日利亚客户专享GH₵58优惠(每客户3次)",
    "cpn_blackfriday": "黑五5折(限50单)",
    "cpn_gift_friend": "赠送券 — 仅限新客户,领取后7天有效",
    "cpn_available": "可领取",
    "ref_points": "贡献分",
    "ref_invites": "邀请",
    "ref_gifters": "赠送数",
    "ref_unlock_to": "解锁",
    "ref_or": "或",
    "inq_guest_received": "✓ 已收到! 编号 {id}\n我们会在 24-48 小时内通过 {contact} 联系你。",
    "inq_user_received": "✓ 代购申请已提交！编号 {id}。OKAD 会在 24-48 小时内回复。",
    "inq_need_name": "❌ 请填写你的姓名，方便我们称呼你",
    "inq_need_contact": "❌ 请留一个WhatsApp 或邮箱，OKAD 才能把报价发给你",
    "ip_detected": "✓ IP 已检测到: ",
    "ip_again": " — 请再次点击注册",
    "ip_fail": "❌ 无法检测到你的网络地址。请检查网络后重试，或先以游客身份查询。",
    "kyc_resubmitted": "✓ 已重新提交审核，通常 2-12 小时内完成",
    "kyc_need_login": "OKAD 代购涉及真实资金与履约担保。\n请先登录继续 — 或选择自助采购（免费、无需账号）。",
    "kyc_rejected_toast": "⚠️ 身份审核未通过\n\n原因: {reason}\n\n请重新提交资料",
    "id_national": "🆔 国家身份证",
    "id_passport": "📘 护照",
    "id_drivers": "🪪 驾照",
    "id_voter": "🗳️ 选民证",
    "id_national_ph": "🇨🇳 中国身份证 18位",
    "id_passport_ph": "🇨🇳 中国护照 E + 7位",
    "id_drivers_ph": "🇨🇳 驾驶证 XXXXXX",
    "id_voter_ph": "🇨🇳 选民证",
    "st_kyc_ok": "身份已认证",
    "st_kyc_pend": "身份审核中",
    "st_kyc_rej": "身份未通过",
    "st_kyc_resub": "需补传材料",
    "ad_rej": "审核未通过",
    "ad_need": "需要补充材料",
    "ad_resub": "重新提交资料",
    "cpn_not_exist": "优惠码不存在",
    "cpn_disabled": "此优惠码已停用",
    "cpn_not_start": "活动尚未开始",
    "cpn_expired": "此优惠码已过期",
    "cpn_my_expired": "您的此张优惠码已过期",
    "cpn_used_up": "优惠码已被用完",
    "cpn_already_used": "此码您已使用过",
    "cpn_country": "此优惠码不适用于您的国家",
    "cpn_ship": "此优惠码不适用于此运输方式",
    "cpn_new_only": "此优惠码仅限新客户使用",
    "cpn_min": "❌ 订单需满$",
    "thiscode_to_use": "才可使用此码",
    "kyc_pending_short": "⏳ ID 待审核（通常 2-12 小时）",
    "cty_gh": "🇬🇭 加纳",
    "q_product": "你要寄什么货物？*",
    "q_product_ph": "例如：iPhone 15 Pro Max",
    "q_s0": "你打算怎么运？",
    "q_m_sea": "海运拼箱",
    "q_m_air": "空运",
    "q_method_hint": "我们按你选的方式计价，海运和空运随时可切换重算。",
    "q_selected_label": "您选择的运输方式",
    "q_switch_btn": "切换",
    "q_s1": "你按什么单位计算？",
    "q_u_pcs": "🔹 按单个（pcs）",
    "q_u_carton": "📦 按整箱",
    "q_s1_hint": "请<b>如实填写</b>。&quot;1 箱&quot;和&quot;500 个&quot;的报价完全不同，填错会直接影响价格。",
    "q_qty_pcs": "一共多少个？",
    "q_qty_pcs_ph": "例如：500",
    "q_qty_ctn": "一共多少箱？",
    "q_pcs_per_ctn": "每箱装多少个",
    "q_pcs_per_ctn_ph": "例如：50",
    "q_s2": "你手上有什么尺寸信息？",
    "q_m_kg": "重量",
    "q_m_cbm": "体积",
    "q_m_dim": "长×宽×高",
    "q_kg_per_pcs": "单个重量（kg）",
    "q_kg_per_ctn": "每箱重量（kg）",
    "q_cbm_per_pcs": "单个体积（m³）",
    "q_cbm_per_ctn": "每箱体积（m³）",
    "q_density_note": "重量（选填，留空按行业密度自动估算）",
    "q_len": "长（cm）",
    "q_wid": "宽（cm）",
    "q_hgt": "高（cm）",
    "q_dim_note": "请量<b>包装后</b>的尺寸。整箱请量<b>外箱</b>，不要量单个商品。",
    "q_ex_kg": "💡 <b>示例：</b>500 个 × 每个 0.5 kg → <b>共 250 kg</b>。体积按行业密度自动估算。",
    "q_ex_cbm": "💡 <b>示例：</b>500 个 × 每个 0.001 m³ → <b>共 0.5 m³</b>。1 m³ = 1,000,000 cm³。",
    "q_ex_dim": "💡 <b>示例：</b>25 × 18 × 10 cm → 每个 0.0045 m³ · 500 个 → <b>共 2.25 m³</b>。",
    "q_s3": "你的货物汇总",
    "q_t_pcs": "总件数",
    "q_t_ctn": "总箱数",
    "q_t_kg": "总重量",
    "q_t_cbm": "总体积",
    "q_adv": "⚙️ 高级设置 — 港口与路线",
    "q_from": "起运港",
    "q_to": "目的港",
    "q_btn": "获取报价 →",
    "q_unit_pcs_short": "个",
    "q_unit_ctn_short": "箱",
    "q_unnamed": "未填写货物名称",
    "q_need_product": "⚠️ 请先填写你要寄的货物",
    "q_need_measure": "⚠️ 请填写重量、体积或尺寸",
    "q_need_input": "填完第 1、2 步即可看到汇总",
    "q_note_ok": "✅ 数据齐全 —— 这正是货代向你要的计费数据。",
    "q_note_kg_est": "重量由体积按行业密度 ~250 kg/m³ 估算。如有实际重量请填上，价格更准。",
    "q_note_vol_est": "体积由重量按行业密度 ~250 kg/m³ 估算。如有实际体积请填上，价格更准。",
    "q_calc_title": "📐 价格是怎么算出来的",
    "q_calc_sea": "🚢 海运拼箱 = max({billVol} m³ × ${rate}/m³, {ton} 吨 × ${tonRate}/吨) · 最低 ${min}",
    "q_calc_air": "✈️ 空运 = 计费重 {useWt} kg × ${rate}/kg · 计费重 = max(实重 {actual} kg, 体积重 {volWt} kg) · 最低 ${min}",
    "q_sea_min_hit": "低于拼箱最低收费 ${min}，无论体积多少都按最低收费计。",
    "q_air_min_hit": "低于空运最低收费 ${min}，无论重量多少都按最低收费计。",
    "q_disclaimer": "⚠️ 仅供参考。最终费用以我司仓库<b>实际收到货物</b>的实测重量与体积为准。",
    "q_small_title": "你这批货量比较小",
    "q_small_body": "少于 20 件时，走<b>快递或空运</b>比海运拼箱便宜 —— 海运有最低收费。建议：<b>拼货</b>（和其他发往同一港口的买家合并），能明显压低成本。"
  },
  "fr": {
    "hero_tag": "Exportations H1 2025 +21.6% vs année précédente",
    "sec_our_services": "NOS SERVICES",
    "sec_what_we_do": "Ce Que Nous Faisons",
    "sec_what_we_do_sub": "Tout ce qu'il faut — du devis à la livraison",
    "card1_name": "Demande d'Envoi",
    "card1_desc": "4 étapes rapides → devis instantané + code de suivi sur WhatsApp",
    "card2_name": "Obtenir un Devis",
    "card2_desc": "Estimation instantanée du fret pour votre cargaison",
    "card3_name": "Centre d'Opportunités",
    "card3_desc": "Trouvez un parcours adapté à vos ressources et compétences",
    "card4_name": "Se Connecter",
    "card4_desc": "Devenez partenaire — fournisseur, logistique, dédouanement",
    "q_ok_title": "Votre estimation est prête",
    "q_ok_body": "Recommandé {method} · ${cost} · {days} jours · {route}. Envoyez-nous sur WhatsApp pour bloquer le prix, ou continuez la commande ci-dessous.",
    "wiz_ok_title": "Demande envoyée avec succès",
    "wiz_ok_body": "Nous avons reçu votre demande et généré votre code OKAD. Notre équipe confirme le prix final sur WhatsApp.",
    "wiz_copy_code": "Copier le code OKAD",
    "wiz_mycode_label": "🎫 VOTRE CODE OKAD",
    "wiz_mycode_hint": "Conservez ce code — c'est votre référence pour cette demande. Notre équipe confirme les détails sur WhatsApp.",
    "wiz_wa_title": "WhatsApp est prêt",
    "wiz_wa_body": "Nous avons ouvert WhatsApp avec vos informations préremplies — appuyez sur envoyer. Si rien ne s'ouvre, copiez le message ci-dessous.",
    "wiz_copy_msg": "Copier le message",
    "wiz_open_wa": "Ouvrir WhatsApp",
    "wiz_wa_blocked": "Pop-up bloqué — utilisez le lien ci-dessous pour ouvrir WhatsApp",
    "wiz_wh_btn": "Notre adresse d'entrepôt en Chine",
    "wiz_deliver_now": "Livrer maintenant — obtenir l'adresse d'entrepôt",
    "wiz_deliver_now_desc": "Prix confirmé. Obtenez notre adresse, copiez-la à votre fournisseur, puis téléversez le bon de livraison.",
    "wiz_wh_title": "Expédier vers notre entrepôt en Chine ?",
    "wiz_wh_desc": "Copiez notre adresse et le code d'entrepôt, puis envoyez-les à votre fournisseur chinois — vos marchandises y arriveront.",
    "wiz_wh_open": "Adresse complète",
    "wh_title": "Adresse de l'entrepôt en Chine",
    "wh_hint_title": "Copiez cette adresse à votre fournisseur en Chine",
    "wh_hint_body": "Commandez chez votre fournisseur chinois, puis envoyez-lui l'adresse ci-dessous. Vos marchandises arrivent directement dans notre entrepôt en Chine.",
    "wh_code_label": "入仓号 / Code d'entrepôt",
    "wh_code_note": "Merci d'écrire ce code sur chaque article / colis.",
    "wh_track_label": "你的 OKAD 追踪码 / Votre code de suivi OKAD",
    "wh_track_note": "Conservez ce code — il vous servira à retrouver et suivre cet envoi sur OKAD. Votre fournisseur n'a besoin que du code d'entrepôt ci-dessus.",
    "wh_track_pending": "Connectez-vous ou inscrivez-vous d'abord — votre code de suivi OKAD personnel sera généré ici automatiquement.",
    "wh_addr_label": "仓库地址 / Adresse de l'entrepôt",
    "wh_copy": "Copier",
    "wh_copy_cn": "Copier en chinois",
    "wh_copy_en": "Copier en anglais",
    "wh_receiver_label": "收货人 / Destinataire",
    "wh_hours_label": "上班时间 / Horaires",
    "wh_contact_label": "Contact / Contact",
    "wh_forward_title": "Envoyez tout à votre fournisseur",
    "wh_forward_body": "Un clic copie un message prêt à envoyer avec l'adresse, le code et le destinataire. Collez-le sur WeChat ou par e-mail.",
    "wh_forward_btn": "Copier le message complet pour le fournisseur",
    "wh_notice_title": "Important — à lire avant l'expédition",
    "wh_cta_quote": "Obtenir une estimation →",
    "q_deliver_now": "Livrer maintenant — envoyez à notre entrepôt",
    "q_deliver_now_desc": "Prix confirmé. Obtenez notre adresse d'entrepôt en Chine et expédiez chez votre fournisseur.",
    "wh_ctx_sub": "Détails de votre estimation",
    "wh_ctx_qty": "Pièces",
    "wh_ctx_weight": "Poids",
    "wh_ctx_price": "Prix estimé",
    "wh_ctx_days": "jours",
    "wh_shipped_title": "Déjà expédié vers notre entrepôt ?",
    "wh_shipped_body": "Votre code de suivi est déjà en haut de cette page. Suivez les étapes ci-dessous — prévenez-nous de l'expédition, téléversez le bon de livraison, puis confirmez.",
    "wh_shipped_btn": "Étape 2 — C'est expédié, prévenir OKAD",
    "wh_shipped_ok": "Expédition enregistrée",
    "wh_shipped_ok_body": "Votre code de suivi est prêt. Conservez-le — chaque mise à jour y est enregistrée.",
    "wh_shipped_localonly": "Enregistré sur cet appareil uniquement — synchronisation en cours.",
    "wh_shipped_code": "Votre code de suivi",
    "wh_shipped_code_hint": "Envoyez-le sur WhatsApp pour que nous puissions identifier votre colis.",
    "wh_shipped_track": "Suivre mon envoi",
    "wh_shipped_nodata": "Aucun détail d'envoi — faites d'abord une estimation.",
    "wh_st1_t": "Étape 1 — Copiez notre adresse d'entrepôt",
    "wh_st1_d": "Envoyez l'adresse, le code d'entrepôt et le réceptionneur à votre fournisseur en Chine.",
    "wh_st2_t": "Étape 2 — Dites-nous que c'est expédié",
    "wh_st2_d": "Appuyez sur le bouton ci-dessous — nous enregistrons cet envoi immédiatement, et chaque suivi est noté sous votre code.",
    "wh_st3_t": "Étape 3 — Téléversez votre bon de livraison",
    "wh_st3_d": "Photo du connaissement fourni par votre fournisseur ou votre transitaire. Cela déverrouille le bouton Terminer.",
    "wh_st4_t": "Étape 4 — Terminer",
    "wh_st4_d": "Une fois téléversé, confirmez l'envoi. Notre équipe d'entrepôt vérifie ensuite la réception et met à jour votre position.",
    "wh_up_title": "Téléversez votre bon de livraison",
    "wh_up_body": "Photographiez le connaissement / bon de livraison fourni par votre fournisseur ou transitaire. Le bouton Terminer se déverrouille ensuite.",
    "wh_up_btn": "Téléverser le bon de livraison",
    "wh_up_uploading": "Téléversement…",
    "wh_up_done": "✓ Téléversé",
    "wh_up_ok": "Bon de livraison téléversé",
    "wh_up_localonly": "Enregistré sur cet appareil uniquement",
    "wh_up_nofile": "Choisissez d'abord une photo.",
    "wh_up_badfile": "Impossible de lire cette image.",
    "wh_up_ready": "Prêt à téléverser",
    "wh_up_entrynote": "Bon de livraison téléversé par le client",
    "wh_finish_btn": "Étape 4 — Terminer et confirmer l'envoi",
    "wh_finish_done": "✓ Envoi confirmé",
    "wh_finish_locked": "Téléversez d'abord votre bon de livraison pour déverrouiller ce bouton.",
    "wh_finish_need_note": "Veuillez d'abord téléverser votre bon de livraison.",
    "wh_finish_ok": "Envoi confirmé",
    "wh_finish_ok_body": "Merci — notre équipe d'entrepôt vérifiera la marchandise et mettra à jour votre position. Suivez-la à tout moment avec votre code.",
    "wh_finish_note": "Client a confirmé l'envoi et téléversé le bon de livraison",
    "wh_copy_all": "Copier l'adresse pour le fournisseur",
    "wh_img_note": "📸 Ou faites simplement une capture / photo de cette image et envoyez-la directement à votre fournisseur.",
    "wh_dl_img": "Télécharger l'image de l'adresse",
    "wh_dl_img_preview": "Aperçu — le PNG a aussi été téléchargé.",
    "wh_dl_img_done": "Image de l'adresse téléchargée",
    "cargo_title": "Mes marchandises",
    "cargo_head_title": "Vos expéditions",
    "cargo_head_body": "Chaque colis que vous nous avez envoyé — quantité, état du paiement, arrivée prévue et position actuelle.",
    "cargo_stat_ship": "Expédiés",
    "cargo_stat_pcs": "Pièces",
    "cargo_stat_unpaid": "Non payés",
    "cargo_refresh": "Actualiser le cloud",
    "cargo_wh": "Entrepôt Chine",
    "cargo_empty_title": "Aucun colis pour l'instant",
    "cargo_empty_body": "Faites une estimation, puis envoyez vos marchandises à notre entrepôt en Chine. À l'arrivée, nous enregistrons chaque étape.",
    "cargo_empty_btn": "Obtenir une estimation →",
    "cargo_waiting": "En attente de notre entrepôt",
    "cargo_paid": "Payé",
    "cargo_unpaid": "Non payé",
    "cargo_not_ordered": "Pas encore commandé",
    "cargo_b_awaiting": "En attente d'expédition",
    "cargo_await_note": "Bon de livraison en attente — téléversez-le pour finaliser.",
    "cargo_b_shipped": "Expédié",
    "cargo_b_in_transit": "En transit",
    "cargo_b_delivered": "Livré",
    "cargo_b_cancelled": "Annulé",
    "cargo_qty": "Quantité",
    "cargo_weight": "Poids",
    "cargo_volume": "Volume",
    "cargo_now_here": "position actuelle",
    "cargo_eta": "Arrivée estimée :",
    "cargo_eta_note": "sous réserve de dédouanement",
    "cargo_all_done": "Terminé",
    "cargo_track": "Suivre",
    "cargo_pay_now": "Payer",
    "cargo_unnamed": "Marchandise",
    "me_cargo_title": "Mes marchandises",
    "me_cargo_all": "Voir tout →",
    "pwa_install_btn": "Installer l'app",
    "pwa_bar_title": "Ajoutez OKAD à votre écran d'accueil",
    "pwa_bar_desc": "Accès rapide, fonctionne hors ligne, sans app store",
    "pwa_bar_btn": "Installer",
    "pwa_done": "App installée avec succès",
    "pwa_already": "OKAD est déjà installé sur cet appareil",
    "pwa_cancel": "Installation annulée — vous pouvez l'installer à tout moment depuis la barre supérieure",
    "pwa_fail": "Échec de l'installation. Utilisez « Ajouter à l'écran d'accueil » dans le menu du navigateur.",
    "pwa_edge": "Menu ⋯ en haut à droite → Applications → Installer ce site comme une app",
    "pwa_chrome": "Menu ⋮ en haut à droite → Installer l'app / Ajouter à l'écran d'accueil",
    "pwa_firefox": "Menu ⋮ en haut à droite → Installer (ou Ajouter à l'écran d'accueil)",
    "pwa_manual": "Ouvrez le menu de votre navigateur et choisissez « Ajouter à l'écran d'accueil »",
    "pwa_ios_title": "Installer OKAD sur votre iPhone",
    "pwa_ios_desc": "Juste 2 étapes — votre téléphone l'enregistre pour vous",
    "pwa_step1": "Touchez Télécharger — le panneau système de votre téléphone s'ouvre et enregistre OKAD sur l'écran d'accueil.",
    "pwa_step1_btn": "Télécharger",
    "pwa_step2": "Touchez Confirmer — OKAD s'ouvre ensuite depuis votre écran d'accueil comme une app.",
    "pwa_step2_btn": "Confirmer",
    "pwa_share_text": "Ajouter OKAD AFRICA à votre écran d'accueil",
    "pwa_hint_shared": "Panneau système ouvert — touchez « Ajouter à l'écran d'accueil », puis Ajouter.",
    "pwa_hint_fallback": "Votre navigateur ne peut pas enregistrer automatiquement. Touchez Partager dans la barre, puis « Ajouter à l'écran d'accueil ».",
    "pwa_step1_cancel": "Installation annulée — touchez Télécharger à nouveau quand vous voulez.",
    "pwa_confirm_saved": "Enregistré ! Vous pouvez ouvrir OKAD depuis votre écran d'accueil.",
    "hw_title": "Chine vers Ghana en 7 étapes",
    "hw_sub": "",
    "hw_wh_btn": "Obtenir notre adresse d'entrepôt en Chine",
    "hw_start_btn": "Démarrer une demande",
    "hw_s1_t": "Commandez votre marchandise en Chine",
    "hw_s1_d": "Achetez chez votre fournisseur chinois comme d'habitude. Après paiement, donnez-lui notre adresse d'entrepôt en Chine.",
    "hw_s1_tag": "ÉTAPE 1 · VOUS COMMANDEZ",
    "hw_s2_t": "Nous vous donnons notre adresse d'entrepôt en Chine",
    "hw_s2_d": "Copiez l'adresse et le code ci-dessous et envoyez-les à votre fournisseur — vos marchandises y arriveront.",
    "hw_s2_tag": "ÉTAPE 2 · NOTRE ENTREPÔT",
    "hw_s3_t": "Après l'expédition, transmettez-nous les informations de livraison",
    "hw_s3_d": "Envoyez-nous le nom du transitaire, le numéro de suivi et les détails de livraison dès que la marchandise quitte votre fournisseur.",
    "hw_s3_tag": "ÉTAPE 3 · INFOS DE LIVRAISON",
    "hw_s4_t": "Nous confirmons les détails et le paiement",
    "hw_s4_d": "Nous vérifions la marchandise et confirmons le fret final, les droits de douane et les frais locaux.",
    "hw_s4_tag": "ÉTAPE 4 · CONFIRMATION",
    "hw_s5_t": "Une fois arrivée à Accra, notre bureau vous informe",
    "hw_s5_d": "Votre marchandise arrive à notre bureau d'Accra. Nous mettons à jour votre code de suivi.",
    "hw_s5_tag": "ÉTAPE 5 · BUREAU D'ACCRA",
    "hw_s6_t": "Payez en espèces ou par virement et renvoyez-nous le reçu",
    "hw_s6_d": "Payez à notre bureau ou par virement bancaire. Renvoyez-nous la confirmation et nous libérons la marchandise.",
    "hw_s6_tag": "ÉTAPE 6 · PAIEMENT",
    "hw_s7_t": "Récupérez-la, ou nous livrons par transport public",
    "hw_s7_d": "Retirez votre marchandise à notre bureau d'Accra, ou laissez-nous la livrer par transport public.",
    "hw_s7_tag": "ÉTAPE 7 · LIVRAISON",
    "hero_title": "Expédiez de la Chine vers l'<span class='hl'>Afrique</span>.<br>Commencez avec <span class='hl'>1 KG</span>.",
    "hero_sub": "Sourcing, expédition et suivi par IA — tout en une application.",
    "login": "Connexion",
    "ai_search_label": "Rechercher des fournisseurs chinois",
    "ai_search_ph": "ex: Piètes Toyota",
    "qa_ship": "Envoyer",
    "qa_ship_s": "Devis",
    "qa_track": "Suivre",
    "qa_track_s": "Auto",
    "qa_pay": "Payer",
    "qa_pay_s": "Argent mobile",
    "qa_join": "Rejoindre",
    "qa_join_s": "Partenaire",
    "compare_title": "Comparer les options d'envoi",
    "compare_sub": "Entrez les détails — l'IA trouve le meilleur itinéraire et prix.",
    "f_weight": "Poids (kg)",
    "f_volume": "Volume (MBC)",
    "f_from": "De",
    "f_to": "Vers",
    "compare_btn": "Comparer avec IA",
    "ai_best": "MEILLEURE VALEUR",
    "ai_recommends": "L'IA recommande:",
    "track_title": "Suivez votre cargo",
    "track_sub": "Entrez le numéro de suivi — statut mis à jour automatiquement.",
    "track_ph": "ex: OKAD2025001",
    "track_btn": "Suivre",
    "tk_checking": "Vérification du statut...",
    "tk_notfound_title": "Commande introuvable",
    "tk_notfound_msg": "Aucune commande ne correspond à ce code de suivi.",
    "tk_notfound_step": "Commande non confirmée - code introuvable",
    "tk_notfound_tip": "Veuillez vérifier le code, ou contactez le support si vous pensez qu'il s'agit d'une erreur.",
    "tk_invalid_title": "Code de suivi invalide",
    "tk_invalid_msg": "Les codes ressemblent à OKAD203222.",
    "tk_invalid_step": "Commande non confirmée - format invalide",
    "tk_invalid_tip": "Le code commence par OKAD suivi du numéro de commande.",
    "tk_progress": "{done} sur {total} étapes terminées",
    "tk_s_confirmed": "Commande confirmée",
    "tk_s_warehouse": "Reçue en entrepôt",
    "tk_s_packed": "Chargée à bord",
    "tk_s_transit": "En transit vers le Ghana",
    "tk_s_payment": "Paiement reçu",
    "tk_s_arrived": "Arrivée au port de Tema",
    "tk_s_customs": "Dédouanement",
    "tk_s_pickup": "En cours de livraison",
    "tk_pending": "En attente",
    "tk_current": "Étape actuelle",
    "tk_st_pending": "En attente d'examen",
    "tk_st_review_pending": "En cours d'examen",
    "tk_st_quoted": "Devis prêt",
    "tk_st_confirmed": "Commande confirmée",
    "tk_st_paid": "Paiement reçu",
    "tk_st_shipped": "En transit",
    "tk_st_delivered": "Livrée",
    "tk_st_cancelled": "Annulée",
    "tk_sample_title": "Démo",
    "tk_sample_badge": "DÉMO",
    "tk_sample_note": "Données de démonstration uniquement.",
    "tk_view_sample": "Voir un exemple",
    "tk_your_orders": "Vos commandes récentes :",
    "tk_no_orders": "Aucune commande sur cet appareil. Faites un devis pour tester le suivi.",
    "tk_eta": "Arrivée estimée",
    "tk_contact": "Contacter le support",
    "tk_push_ms": "+ Pousser une étape",
    "tk_ms_reset": "réinitialiser",
    "tk_order_meta": "{route} - {method} - {wt} kg / {vol} CBM",
    "pay_title": "Payez votre expédition",
    "pay_sub": "Mobile money, virement bancaire — tout est supporté.",
    "pay_route": "Itinéraire",
    "pay_service": "Service",
    "pay_total": "Total",
    "pay_momo": "Argent mobile",
    "pay_bank": "Virement bancaire",
    "pay_card": "Carte bancaire",
    "pay_btn": "Confirmer le paiement",
    "pay_note": "🔒 Paiement vérifié par OKAD avant expédition. Pas d'envoi automatique.",
    "pay_step2_title": "📷 Étape 2 · Téléverser la preuve",
    "pay_step2_desc": "Prenez une capture d'écran et la référence de transaction.",
    "pay_step2_note": "⏱ Examen en 2 heures pendant les heures ouvrables.",
    "pay_proof": "Capture",
    "pay_ref": "Référence / TxID",
    "pay_submit": "Envoyer",
    "pay_awaiting": "🟡 En attente de vérification",
    "pay_awaiting_d": "Votre preuve a été reçue. Vérification sous 2 heures.",
    "pay_approved": "✅ Paiement approuvé",
    "pay_back_home": "Accueil / 返回首页",
    "pay_go_cargo": "Mes marchandises / 我的货物",
    "pay_resubmit": "🔄 Le service financier demande de renvoyer",
    "pay_resubmit_d": "Veuillez envoyer une capture plus claire ou nous contacter sur WhatsApp.",
    "pay_reupload": "📷 Renvoyer la preuve",
    "connect_title": "Rejoindre la plateforme",
    "connect_sub": "Fournisseurs et partenaires — postulez pour rejoindre OKAD.",
    "role_supplier": "Fournisseur",
    "role_supplier_d": "Vendre en Afrique",
    "role_partner": "Partenaire Service",
    "role_partner_d": "Logistique · Dédouanement · Entrepôt",
    "role_clear": "Dédouanement",
    "role_clear_d": "Douanes locales",
    "role_warehouse": "Entrepôt",
    "role_warehouse_d": "Stockage / consolidation",
    "role_logi": "Logistique",
    "role_logi_d": "Air / Mer / FCL",
    "join_hot": "POPULAIRE",
    "join_expand": "Voir 3 types de services ↓",
    "join_collapse": "Masquer services ↑",
    "bc_card_title": "Coopération d'affaires",
    "bc_card_desc": "Fournisseur · Logistique · Dédouanement · Entrepôt",
    "bc_note_human": "Tous les partenariats sont gérés personnellement par notre équipe — pas d'approbation automatisée",
    "vn_title": "Protection de la vie privée · Numéros virtuels",
    "vn_customer": "Client ↔ Fournisseur",
    "vn_status": "Statut",
    "vn_calls": "Appels acheminés",
    "vn_note": "Vrais numéros cachés. La plateforme médie tous les contacts.",
    "routes_title": "Itinéraires populaires",
    "routes_sub": "Données réelles · 2025",
    "svc_title": "Nos services",
    "svc_sub": "Choisissez ce dont vous avez besoin — sans forfait imposé.",
    "svc_ai": "Approvisionnement IA",
    "svc_ai_d": "Trouver et comparer des fournisseurs",
    "svc_ai_body": "Recherchez par nom, image ou modèle. L'IA compare prix, MOQ, avis, ventes et délais. Choisissez: achat autonome ou assisté par OKAD.",
    "svc_logi": "Logistique",
    "svc_logi_d": "Air · Mer · Conteneur",
    "svc_logi_body": "Cargo aérien 3-7 jours, maritime 22-38 jours, conteneurs FCL 20/40 pieds. Devis instantanés avec IA. Door-to-door disponible.",
    "svc_wh": "Entrepôt en Chine",
    "svc_wh_d": "Consolidation et stockage",
    "svc_wh_body": "Réception, inspection, photos, pesage. Choisissez LCL ou FCL. Ou expédition directe sans entrepôt.",
    "svc_clear": "Dédouanement",
    "svc_clear_d": "Soi · OKAD · Partenaire",
    "svc_clear_body": "Dédouanez vous-même, laissez OKAD gérer, ou choisissez un partenaire local vérifié. Votre choix — sans engagement.",
    "svc_del": "Livraison dernier kilomètre",
    "svc_del_d": "Retrait ou livraison locale",
    "svc_del_body": "Retrait au port, ou livraison locale via OKAD / partenaire / votre propre service. Flexible.",
    "svc_muse": "Image marketing IA",
    "svc_muse_d": "Générer des photos marketing · Meta Muse",
    "modal_muse_title": "🎨 Image marketing IA",
    "modal_muse_sub": "Décrivez votre produit — obtenez une photo marketing (GH₵0.12/image).",
    "modal_muse_prod": "Que vendez-vous ? *",
    "modal_muse_scene": "Scène marketing",
    "modal_muse_style": "Détails supplémentaires (optionnel)",
    "modal_muse_btn": "Générer l'image",
    "stat_trade": "CHINE→AFRIQUE 2024",
    "stat_ecom": "E-COMMERCE AFRIQUE",
    "stat_growth": "CROISSANCE ANNUELLE",
    "tab_home": "Accueil",
    "tab_ship": "Envoyer",
    "tab_track": "Suivre",
    "tab_pay": "Payer",
    "tab_me": "Moi",
    "modal_login_title": "Bienvenue chez OKAD",
    "modal_login_sub": "Connectez-vous pour suivre, gérer et payer.",
    "modal_phone": "Téléphone (optionnel)",
    "modal_email": "Adresse e-mail *",
    "modal_code": "Code de vérification",
    "modal_send": "Envoyer",
    "modal_login_btn": "Connexion",
    "modal_code_hint": "Cliquez sur Envoyer pour recevoir un code à 6 chiffres par e-mail (vérifiez les spams).",
    "modal_code_demo": "🟡 Mode DEMO : 888888 (configurez RESEND_API_KEY pour les e-mails réels)",
    "modal_code_sent": "✓ Code envoyé, vérifiez votre boîte de réception",
    "modal_code_sent_sms": "✓ SMS envoyé (10s)",
    "modal_code_again": "Veuillez attendre 5 minutes avant une nouvelle demande",
    "modal_email_invalid": "Format d'e-mail invalide",
    "qr_title": "Obtenez votre code OKAD",
    "qr_sub": "E-mail + numéro WhatsApp suffisent. Identité et paiement plus tard.",
    "qr_email": "E-mail * (pour le code)",
    "qr_phone": "Numéro WhatsApp * (nous vous contactons ici)",
    "qr_code": "Code de vérification *",
    "qr_submit": "S'inscrire et continuer",
    "qr_note": "Pas de photo d'identité ni de mot de passe maintenant — complétez plus tard dans votre compte.",
    "qr_haveacct": "Déjà un compte ?",
    "qr_login": "Se connecter",
    "qr_phone_bad": "Saisissez un numéro WhatsApp valide",
    "qr_code_bad": "Saisissez le code à 6 chiffres",
    "qr_code_wrong": "Code erroné ou expiré",
    "st_sending": "📤 Envoi du code de vérification à {email} …",
    "st_code_sent": "✅ Envoyé à {email} · valable 15 minutes. Saisissez le code ci-dessous; vérifiez les spams, inutile de redemander.",
    "btn_code_sent": "✅ Envoyé · {left} · 15 min",
    "btn_code_resend": "Pas reçu ? Renvoyer",
    "st_send_fail": "❌ {err} — vérifiez l'adresse e-mail ou réessayez dans un instant.",
    "st_net_err": "❌ Erreur réseau — serveur injoignable. Veuillez réessayer.",
    "st_not_reg": "📧 Cet e-mail n'est pas enregistré — ouverture de la page d'inscription…",
    "st_not_reg2": "📧 {email} n'est pas encore enregistré — remplissez ce formulaire pour créer votre compte.",
    "st_check_dev": "⏳ Vérification de cet appareil…",
    "st_signing_in": "⏳ Connexion en cours…",
    "st_verifying": "⏳ Vérification de votre code…",
    "st_verify_reset": "⏳ Vérification du code et réinitialisation du mot de passe…",
    "st_reset_signin": "✅ Mot de passe réinitialisé — connexion en cours…",
    "st_reset_manual": "✅ Mot de passe réinitialisé, mais la connexion automatique a échoué. Connectez-vous avec votre nouveau mot de passe.",
    "st_need_code": "Saisissez le code à 6 chiffres envoyé par e-mail",
    "st_pwd6": "Le mot de passe doit comporter exactement 6 chiffres",
    "st_newpwd6": "Le nouveau mot de passe doit comporter exactement 6 chiffres",
    "st_pwd_diff": "Les deux mots de passe ne correspondent pas",
    "st_email_bad": "Veuillez saisir une adresse e-mail valide",
    "st_reset_fail": "Échec — le code est peut-être erroné ou expiré. Demandez un nouveau code.",
    "st_login_fail": "Échec de connexion — mot de passe incorrect. Utilisez « Mot de passe oublié ? » pour le réinitialiser.",
    "st_need_pwd": "Veuillez saisir votre mot de passe à 6 chiffres",
    "st_code_bad": "Code erroné ou expiré. Demandez un nouveau code et réessayez.",
    "st_wa_gen": "⏳ Génération de votre lien de connexion à usage unique…",
    "st_wa_ok": "✅ Lien de connexion créé — il vous a aussi été envoyé par e-mail.",
    "st_wa_email": "Veuillez d'abord saisir votre e-mail enregistré",
    "st_wa_phone": "Veuillez saisir un numéro WhatsApp valide",
    "st_wa_fail": "Impossible de générer le lien",
    "st_reg_creating": "⏳ Vérification du code et création de votre compte…",
    "st_reg_dup": "⚠ Cet e-mail est déjà enregistré. Ouverture de la connexion par mot de passe…",
    "st_reg_ok": "✅ Compte créé — bienvenue {name} !",
    "st_name_req": "Nom complet requis (2 caractères minimum)",
    "st_idphoto": "Veuillez téléverser la photo de votre pièce d'identité",
    "st_reg_pwd6": "Le mot de passe doit comporter exactement 6 chiffres (ou laisser vide)",
    "modal_phone_optional": "📱 Téléphone (optionnel, pour SMS)",
    "modal_phone_hint": "Téléphone (optionnel). Le code est envoyé par e-mail.",
    "modal_sup_title": "Postuler comme fournisseur",
    "modal_sup_sub": "Rejoignez OKAD — vendez aux acheteurs africains. Numéro virtuel pour la privacy.",
    "modal_pt_title": "Postuler comme partenaire logistique",
    "modal_pt_sub": "Offrez transport, stockage ou livraison sur OKAD.",
    "modal_cl_title": "Postuler comme société de dédouanement",
    "modal_cl_sub": "Fournissez des services de dédouanement locaux.",
    "modal_wh_title": "Postuler comme entrepôt",
    "modal_wh_sub": "Offrez stockage, consolidation ou inspection.",
    "modal_bc_title": "🤝 Coopération d'affaires",
    "modal_bc_sub": "Parlez-nous de votre activité — notre équipe vous contactera personnellement sous 48h.",
    "modal_bc_phone": "Contact (WhatsApp / Téléphone) *",
    "modal_bc_type": "Type de coopération *",
    "modal_bc_country": "Pays / Région *",
    "modal_bc_note": "Notes (facultatif)",
    "modal_bc_btn": "Envoyer la demande →",
    "f_company": "Nom de l'entreprise",
    "f_country": "Pays / Ville",
    "f_products": "Produits principaux",
    "f_contact": "Contact (privé)",
    "f_service": "Type de service",
    "f_exp": "Expérience (ans)",
    "f_capacity": "Capacité (m²)",
    "modal_apply_btn": "Soumettre",
    "tl_1": "Commande confirmée",
    "tl_2": "Reçu à l'entrepôt",
    "tl_3": "Conteneur chargé",
    "tl_4": "Quitté la Chine",
    "tl_5": "Transit maritime",
    "tl_6": "Arrivé à destination",
    "tl_7": "Dédouanement",
    "tl_8": "Prêt pour retrait",
    "cmp_sea": "Cargo Mer (LCL)",
    "cmp_air": "Cargo Air",
    "cmp_fcl": "Conteneur (FCL)",
    "cmp_best": "MEILLEURE VALEUR",
    "cmp_days": "jours",
    "cmp_est": "Estimé",
    "pay_success": "Paiement soumis! En cours de vérification par OKAD.",
    "apply_success": "Candidature soumise! Nous vous contacterons via numéro virtuel.",
    "sr_results": "résultats",
    "sr_updated": "Mis à jour",
    "sr_sort_best": "Choix IA",
    "sr_sort_price": "Prix",
    "sr_sort_rate": "Note",
    "sr_sold": "vendus",
    "sr_disclaimer": "Prix indicatifs uniquement. Vérifiez le fournisseur et le prix final avant l'achat.",
    "sr_ai_title": "Analyse intelligente",
    "sr_ai_cheapest": "Moins cher",
    "sr_ai_bestrated": "Mieux noté",
    "sr_ai_recommend": "Choix IA",
    "sr_ai_pick": "Voir ci-dessous →",
    "order_title": "Commander",
    "order_sub": "Confirmez votre achat",
    "order_qty": "Quantité (MOQ applicable)",
    "order_service": "Service d'achat",
    "order_total": "Total produit",
    "order_note": "Après commande, l'équipe OKAD confirme avec le fournisseur sous 24h. Vous pouvez aussi acheter vous-même.",
    "order_btn": "Confirmer → Expédier avec OKAD",
    "order_success": "✅ Commande soumise! L'équipe OKAD confirmera avec le fournisseur sous 24h.",
    "svc_okad": "Assistance OKAD",
    "svc_okad_d": "On s'occupe de tout",
    "svc_self": "Achat autonome",
    "svc_self_d": "Contactez le fournisseur",
    "svc_included": "Inclus",
    "svc_free": "Gratuit",
    "cs_online": "En ligne · répond en 5 min",
    "cs_welcome": "👋 Bonjour! Je suis l'assistant IA d'OKAD. Je peux vous aider avec les devis, le suivi, l'approvisionnement, les paiements, le dédouanement et les partenariats. Que souhaitez-vous?",
    "cs_q1": "Obtenir un devis",
    "cs_q2": "Où est mon cargo?",
    "cs_q3": "Aidez-moi à trouver un fournisseur",
    "cs_q4": "Aide dédouanement",
    "cs_q5": "Passer ou modifier commande",
    "cs_q6": "Paiement & facture",
    "cs_q7": "Devenir partenaire / chauffeur",
    "cs_input_ph": "Tapez votre message...",
    "cs_topics": "Sujets rapides",
    "cs_human": "Parler à un agent",
    "cs_human_btn": "WhatsApp",
    "cs_unknown": "Je n'ai pas bien compris. Pouvez-vous reformuler? Pour contacter notre équipe, cliquez ci-dessous:",
    "cs_send_aria": "Envoyer le message",
    "cs_a1": "💰 Bien sûr! Allez dans l'onglet Expédier et entrez le poids et le volume — l'IA comparera les options maritime, aérien et conteneur avec les tarifs 2025. Essayez!",
    "cs_a2": "🔍 Allez dans Suivre et entrez votre numéro (ex: OKAD2025001). Vous verrez le statut en temps réel, de l'achat à la livraison. Besoin d'autre chose?",
    "cs_a3": "🏭 Utilisez la barre de recherche! Tapez un produit et nous chercherons sur Amazon US/Europe et les fournisseurs chinois (Alibaba, 1688). Vous pouvez comparer et commander.",
    "cs_a4": "📋 3 options de dédouanement: autonome, assistée OKAD, ou partenaire local. Voir la section Services. Besoin d'aide pour choisir?",
    "cs_a5": "📦 Pour commander: onglet Expédier → poids & CBM → tapez une carte → détails (description, qté, destinataire) → payer. D'autres questions?",
    "cs_a6": "💳 MTN/Airtel Mobile Money, M-Pesa, virement (SWIFT), Visa/Mastercard. Onglet Payer pour choisir. Questions sur un paiement?",
    "cs_a7": "🤝 Chauffeurs/logistique/douane: onglet Connect → choisir rôle → postuler. Révision sous 48h!",
    "cs_auto_reply": "Message reçu! Pour une aide immédiate, cliquez sur le bouton WhatsApp ci-dessus pour contacter notre équipe.",
    "trend_title": "Commandes Tendance",
    "trend_sub": "Voyez ce que les autres achètent",
    "trend_more": "Expédiez le vôtre →",
    "trend_just": "À L'INSTANT",
    "trend_2h": "IL Y A 2H",
    "trend_5h": "IL Y A 5H",
    "trend_1d": "IL Y A 1J",
    "trend_2d": "IL Y A 2J",
    "trend_confirmed": "Commande confirmée",
    "trend_shipping": "En cours",
    "trend_purchasing": "En achat",
    "trend_transit": "Transit maritime",
    "share_tag": "RÉCOMPENSE PARRAINAGE",
    "share_title": "Partagez OKAD & gagnez GH₵50",
    "share_desc": "Invitez des amis — ils ont GH₵50 de réduction, vous gagnez GH₵50.",
    "coupon_desc": "À utiliser au paiement · Réduction d'achat",
    "coupon_off": "RÉDUCTION",
    "share_copy": "Copier le code",
    "share_btn": "Partager",
    "coupon_copied": "Code copié! Utilisez-le pour GH₵50 de réduction.",
    "share_text": "Expédiez de Chine vers l'Afrique avec OKAD! GH₵50 de réduction sur la première commande: ",
    "share_copied": "Lien de partage copié! Envoyez-le à vos amis.",
    "modal_name": "Nom complet (réel) *",
    "modal_id": "Numéro ID *",
    "modal_country": "Pays / Région *",
    "modal_id_type": "Type d'ID *",
    "modal_ip": "Adresse IP (auto)",
    "modal_privacy": "Vos données sont cryptées et utilisées uniquement pour la vérification d'expédition. Jamais partagées.",
    "geo_label": "Région détectée",
    "geo_change": "Pas votre pays?",
    "geo_confirm": "Utiliser ce pays",
    "geo_city": "Ville",
    "order_coupon": "Code promo",
    "order_apply": "Appliquer",
    "coupon_applied_msg": "Réduction de GH₵50 appliquée!",
    "coupon_invalid": "Code invalide. Essayez OKAD-NEW10",
    "ref_your_code": "Votre code de parrainage",
    "ref_share_link": "Lien de partage",
    "ref_tier": "Niveau",
    "ref_progress": "Progression",
    "ref_next": "Prochaine récompense",
    "ref_t1": "Ami",
    "ref_t1_d": "3 amis ont expédié",
    "ref_t1_r": "+GH₵100 crédit",
    "ref_t2": "Connecteur",
    "ref_t2_d": "5 amis ont expédié",
    "ref_t2_r": "+GH₵300 crédit",
    "ref_t3": "Ambassadeur",
    "ref_t3_d": "10 amis ont expédié",
    "ref_t3_r": "+GH₵500 + 1kg maritime gratuit",
    "ref_t4": "Légende",
    "ref_t4_d": "20 amis ont expédié",
    "ref_t4_r": "+GH₵1,000 + 3kg maritime gratuit",
    "gift_tag": "CADEAU NOUVEAU CLIENT",
    "gift_desc": "Ce coupon peut être offert, mais seuls les nouveaux clients peuvent l'utiliser.",
    "gift_btn": "Offrir ce coupon",
    "gift_recipient": "Téléphone du destinataire (nouveau client)",
    "gift_send": "Envoyer",
    "gift_sent": "Cadeau envoyé! Le destinataire doit être un nouveau client.",
    "gift_invalid": "Cadeau réservé aux nouveaux clients. Ce destinataire est déjà inscrit.",
    "valid_until": "Valable jusqu'à",
    "valid_from": "Valable à partir de",
    "valid_period": "Période de validité",
    "expires_in": "Expire dans",
    "expires_days": "jours",
    "expires_hours": "heures",
    "expires_min": "min",
    "new_only": "Nouveaux clients uniquement",
    "me_title": "Mon profil",
    "me_sub": "Commandes, coupons, progression parrainage.",
    "me_signin_title": "Connectez-vous pour voir votre profil",
    "me_signin_desc": "L'inscription réelle débloque le suivi, les coupons exclusifs et les récompenses.",
    "me_signin_btn": "S'inscrire / Connexion",
    "me_dark": "Mode sombre",
    "me_dark_on": "SUR",
    "me_dark_off": "DÉSACTIVÉ",
    "me_dark_auto": "Auto",
    "me_verified": "Identité vérifiée",
    "me_orders": "Commandes",
    "me_credit": "Crédit",
    "me_invites": "Invitations",
    "kyc_approved": "ID Approuvé",
    "kyc_pending": "⏳ Vérification d'identité en cours\n\nVotre pièce d'identité est en cours d'examen (2-12 h en général).\nVous pourrez commander une fois validée.",
    "kyc_rejected": "ID Rejeté",
    "kyc_resubmit": "Resoumission Requise",
    "kyc_rejected_label": "Vérification échouée",
    "kyc_resubmit_label": "Documents requis",
    "kyc_btn_resubmit": "Resoumettre",
    "me_tier_title": "Niveau parrainage",
    "me_my_coupons": "Mes coupons",
    "me_order_history": "Historique",
    "me_lang": "Langue",
    "me_my_ref_link": "Mon lien de parrainage",
    "me_copy": "Copier →",
    "me_logout": "Déconnexion",
    "me_no_orders": "Aucune commande — passez votre première!",
    "me_no_coupons": "Aucun coupon disponible",
    "me_total_spent": "Total dépensé",
    "me_remaining": "restant",
    "me_perks": "Avantages",
    "me_credit_use": "Crédit auto-appliqué au paiement (solde > 0)",
    "me_tier_meta": "",
    "me_tier_locked": "Ami",
    "me_tier_locked_tag": "verrouillé",
    "cpn_okad_new10": "Nouveau client — GH₵50 de réduction sur la 1ère commande",
    "cpn_welcome20": "20% de réduction à partir de GH₵2,320 (limite 100)",
    "cpn_ngonly5": "Nigeria exclusif — GH₵58 de réduction (3 par client)",
    "cpn_blackfriday": "Black Friday -50% (limite 50)",
    "cpn_gift_friend": "Coupon cadeau — nouveaux clients, valide 7 jours",
    "cpn_available": "disponibles",
    "ref_points": "points",
    "ref_invites": "parrainages",
    "ref_gifters": "cadeaux",
    "ref_unlock_to": "pour débloquer",
    "ref_or": "ou",
    "inq_guest_received": "✓ Reçu ! Réf : {id}\nNous vous contacterons sous 24-48h via {contact}.",
    "inq_user_received": "✓ Demande d'achat assistée envoyée ! Réf : {id}. OKAD répondra sous 24-48h.",
    "inq_need_name": "❌ Veuillez saisir votre nom pour que nous puissions vous appeler correctement",
    "inq_need_contact": "❌ Laissez un numéro WhatsApp ou un e-mail pour recevoir le devis d'OKAD",
    "ip_detected": "✓ IP détectée : ",
    "ip_again": " — veuillez cliquer à nouveau sur S'inscrire",
    "ip_fail": "❌ Impossible de détecter votre adresse réseau. Vérifiez votre connexion, ou continuez en Invité.",
    "kyc_resubmitted": "✓ Renvoyé — généralement 2-12 heures",
    "kyc_need_login": "L'achat assisté OKAD implique de l'argent réel et un engagement de livraison.\nConnectez-vous pour continuer — ou choisissez Achat autonome (gratuit, sans compte).",
    "kyc_rejected_toast": "⚠️ Identité non approuvée\n\nMotif: {reason}\n\nVeuillez renvoyer vos documents",
    "id_national": "🆔 Carte nationale d'identité",
    "id_passport": "📘 Passeport",
    "id_drivers": "🪪 Permis de conduire",
    "id_voter": "🗳️ Carte d'électeur",
    "id_national_ph": "🇨🇳 Carte d'identité chinoise (18 chiffres)",
    "id_passport_ph": "🇨🇳 Passeport chinois (E + 7 chiffres)",
    "id_drivers_ph": "🇨🇳 Permis de conduire chinois",
    "id_voter_ph": "🇨🇳 Carte d'électeur chinoise",
    "st_kyc_ok": "Identité vérifiée",
    "st_kyc_pend": "En cours de vérification",
    "st_kyc_rej": "Non approuvé",
    "st_kyc_resub": "Documents à renvoyer",
    "ad_rej": "Vérification refusée",
    "ad_need": "Documents supplémentaires requis",
    "ad_resub": "Renvoyer les documents",
    "cpn_not_exist": "Code promo inexistant",
    "cpn_disabled": "Ce code promo est désactivé",
    "cpn_not_start": "La promo n'a pas encore commencé",
    "cpn_expired": "Ce code promo a expiré",
    "cpn_my_expired": "Votre exemplaire de ce code a expiré",
    "cpn_used_up": "Code promo entièrement utilisé",
    "cpn_already_used": "Vous avez déjà utilisé ce code",
    "cpn_country": "Non valide dans votre pays",
    "cpn_ship": "Non valide pour ce mode d'expédition",
    "cpn_new_only": "Réservé aux nouveaux clients",
    "cpn_min": "❌ La commande doit être d'au moins $",
    "thiscode_to_use": "pour utiliser ce code",
    "kyc_pending_short": "⏳ En cours de vérification (2-12 h en général)",
    "cty_gh": "🇬🇭Ghana",
    "q_product": "Que souhaitez-vous expédier ? *",
    "q_product_ph": "ex. iPhone 15 Pro Max",
    "q_s0": "Comment voulez-vous expédier ?",
    "q_m_sea": "Maritime LCL",
    "q_m_air": "Aérien",
    "q_method_hint": "Nous tarifons le mode choisi — basculez entre maritime et aérien à tout moment.",
    "q_selected_label": "VOTRE CHOIX",
    "q_switch_btn": "Changer",
    "q_s1": "Comment comptez-vous ?",
    "q_u_pcs": "🔹 À la pièce (pcs)",
    "q_u_carton": "📦 Au carton complet",
    "q_s1_hint": "Dites-nous <b>exactement</b> ce que vous avez. &quot;1 carton&quot; et &quot;500 pièces&quot; n'ont pas le même prix.",
    "q_qty_pcs": "Combien de pièces ?",
    "q_qty_pcs_ph": "ex. 500",
    "q_qty_ctn": "Combien de cartons ?",
    "q_pcs_per_ctn": "Pièces par carton",
    "q_pcs_per_ctn_ph": "ex. 50",
    "q_s2": "Quelles infos de dimension avez-vous ?",
    "q_m_kg": "Poids",
    "q_m_cbm": "Volume",
    "q_m_dim": "L × l × H",
    "q_kg_per_pcs": "Poids par pièce (kg)",
    "q_kg_per_ctn": "Poids par carton (kg)",
    "q_cbm_per_pcs": "Volume par pièce (m³)",
    "q_cbm_per_ctn": "Volume par carton (m³)",
    "q_density_note": "Poids (facultatif — estimé par densité industrielle)",
    "q_len": "Longueur (cm)",
    "q_wid": "Largeur (cm)",
    "q_hgt": "Hauteur (cm)",
    "q_dim_note": "Mesurez la boîte <b>emballée</b>. Pour un carton, mesurez le carton extérieur.",
    "q_ex_kg": "💡 <b>Exemple :</b> 500 pcs × 0,5 kg = <b>250 kg</b> au total. Volume estimé par densité.",
    "q_ex_cbm": "💡 <b>Exemple :</b> 500 pcs × 0,001 m³ = <b>0,5 m³</b> au total.",
    "q_ex_dim": "💡 <b>Exemple :</b> 25 × 18 × 10 cm = 0,0045 m³ × 500 = <b>2,25 m³</b>.",
    "q_s3": "Récapitulatif de votre cargaison",
    "q_t_pcs": "PIÈCES",
    "q_t_ctn": "CARTONS",
    "q_t_kg": "POIDS",
    "q_t_cbm": "VOLUME",
    "q_adv": "⚙️ Avancé — port et route",
    "q_from": "Port de départ",
    "q_to": "Port de destination",
    "q_btn": "Obtenir le devis →",
    "q_unit_pcs_short": "pièces",
    "q_unit_ctn_short": "cartons",
    "q_unnamed": "Produit non renseigné",
    "q_need_product": "⚠️ Veuillez indiquer le produit à expédier",
    "q_need_measure": "⚠️ Veuillez renseigner poids, volume ou dimensions",
    "q_need_input": "Remplissez les étapes 1 et 2",
    "q_note_ok": "✅ Données complètes — c'est la base facturée par le transitaire.",
    "q_note_kg_est": "Poids estimé à partir du volume (densité ~250 kg/m³). Renseignez le poids réel pour plus de précision.",
    "q_note_vol_est": "Volume estimé à partir du poids (densité ~250 kg/m³). Renseignez le volume réel.",
    "q_calc_title": "📐 Comment ce prix est calculé",
    "q_calc_sea": "🚢 Maritime LCL = max({billVol} m³ × ${rate}/m³, {ton} tonne × ${tonRate}/tonne) · minimum ${min}",
    "q_calc_air": "✈️ Aérien = poids taxable {useWt} kg × ${rate}/kg · taxable = max(réel {actual} kg, volumétrique {volWt} kg) · minimum ${min}",
    "q_sea_min_hit": "Sous le minimum LCL de ${min} — facturé au minimum quel que soit le volume.",
    "q_air_min_hit": "Sous le minimum aérien de ${min} — facturé au minimum quel que soit le poids.",
    "q_disclaimer": "⚠️ Prix indicatif. Le coût final dépend de la <b>cargaison réellement reçue</b>.",
    "q_small_title": "C'est un petit envoi",
    "q_small_body": "Moins de 20 pièces : l'<b>express ou l'aérien</b> coûte moins cher que le maritime LCL (frais minimum). Astuce : demandez un <b>groupage</b> avec d'autres acheteurs vers le même port."
  },
  "pt": {
    "hero_tag": "Exportações 2025 H1 +21,6% YoY",
    "hero_title": "Envie da China para a <span class='hl'>África</span>.<br>Comece com <span class='hl'>1 KG</span>.",
    "hero_sub": "Sourcing com IA, frete e rastreamento — tudo em um só app.",
    "ai_search_label": "Buscar fornecedores chineses",
    "ai_search_ph": "Ex.: Peças Toyota",
    "sec_our_services": "NOSSOS SERVIÇOS",
    "sec_what_we_do": "O Que Fazemos",
    "sec_what_we_do_sub": "Tudo que você precisa — do orçamento à entrega",
    "card1_name": "Solicitação de Envio",
    "card1_desc": "4 passos rápidos → orçamento instantâneo + código de rastreio no WhatsApp",
    "card2_name": "Obter Orçamento",
    "card2_desc": "Estimativa instantânea de frete para sua carga",
    "card3_name": "Central de Oportunidades",
    "card3_desc": "Encontre um caminho de negócio que combine com seus recursos e habilidades",
    "card4_name": "Conectar",
    "card4_desc": "Seja nosso parceiro — fornecedor, logística, despacho",
    "hw_title": "China para Gana em 7 Passos",
    "hw_sub": "",
    "login": "Entrar",
    "pwa_install_btn": "Instalar App",
    "me_lang": "Idioma",
    "mission_kicker": "NOSSA MISSÃO",
    "mission_body": "Colocamos o indivíduo no centro — dando aos empreendedores locais as ferramentas para ganhar, crescer e abrir sua própria loja de bairro com a cadeia de suprimentos da China. Não são apenas produtos mais baratos. É uma renda real para todos.",
    "wiz_copy_code": "Copie o código OKAD",
    "wiz_copy_msg": "Copiar mensagem",
    "wiz_mycode_label": "🎫 SEU CÓDIGO OKAD",
    "wiz_ok_body": "Recebemos sua solicitação e geramos seu código OKAD. Nossa equipe confirma o preço final no WhatsApp.",
    "wiz_wa_title": "WhatsApp está pronto",
    "wiz_ok_title": "Consulta enviada com sucesso",
    "wiz_mycode_hint": "Salve este código – ele é sua referência para esta consulta. Nossa equipe confirma detalhes no WhatsApp.",
    "q_ok_body": "Recomendado {method} · ${cost} · {days} dias · {route} . Envie para nós no WhatsApp para bloquear o preço ou continue fazendo o pedido abaixo.",
    "q_ok_title": "Seu orçamento está pronto",
    "wiz_wa_body": "Abrimos o WhatsApp com seus dados pré-preenchidos – pressione enviar para entregá-lo. Se nada abrir, copie a mensagem abaixo e cole em qualquer chat.",
    "wiz_open_wa": "Abra o WhatsApp",
    "wiz_wh_title": "Envio para nosso armazém na China?",
    "wiz_wa_blocked": "Pop-up bloqueado – use o link abaixo para abrir o WhatsApp",
    "wiz_deliver_now": "Entregue agora – obtenha o endereço do armazém",
    "wh_hint_title": "Copie este endereço para o seu fornecedor na China",
    "wiz_wh_desc": "Copie o endereço e o código do nosso armazém e envie-os para o seu fornecedor chinês – é aí que a sua mercadoria chegará.",
    "wh_title": "Endereço do armazém na China",
    "wiz_wh_open": "Endereço completo",
    "wiz_deliver_now_desc": "Preço confirmado. Obtenha nosso endereço na China, copie-o para o seu fornecedor e carregue a nota de entrega quando for enviado.",
    "wh_code_label": "入仓号 / Código do armazém",
    "wh_hint_body": "Faça o pedido ao seu fornecedor chinês e envie-lhe o endereço abaixo. Suas mercadorias vão direto para nosso armazém na China – nós cuidamos de tudo a partir daí.",
    "wh_track_label": "你的 OKAD 追踪码 / Seu código de rastreamento OKAD",
    "wh_addr_label": "仓库地址 / Endereço do armazém",
    "wh_code_note": "Por favor, escreva este código em cada item/pacote.",
    "wiz_wh_btn": "Nosso endereço de armazém na China",
    "wh_receiver_label": "收货人 / Receptor",
    "wh_track_note": "Salve este código – use-o para procurar e rastrear esta remessa no OKAD mais tarde. Seu fornecedor só precisa do código do armazém acima.",
    "wh_track_pending": "Faça login ou registre-se primeiro – seu código de rastreamento OKAD pessoal será gerado aqui automaticamente e você poderá usá-lo para rastrear esta remessa.",
    "wh_copy_en": "Copiar inglês",
    "wh_copy": "Cópia",
    "wh_copy_cn": "Copiar chinês",
    "wh_contact_label": "Contato / Contato",
    "wh_forward_body": "Um toque copia uma mensagem pronta para enviar com endereço, código e destinatário. Cole-o em sua fábrica no WeChat ou por e-mail.",
    "wh_hours_label": "上班时间 / Horário de Trabalho",
    "wh_notice_title": "Importante – leia antes de enviar",
    "wh_forward_title": "Envie tudo para o seu fornecedor",
    "wh_forward_btn": "Copiar mensagem completa para fornecedor",
    "wh_cta_quote": "Obtenha uma estimativa de envio →",
    "q_deliver_now": "Entregue agora - envie para nosso armazém",
    "q_deliver_now_desc": "Preço bloqueado. Obtenha nosso endereço de armazém na China e envie para seu fornecedor.",
    "wh_ctx_qty": "Peças",
    "wh_ctx_price": "Husa. preço",
    "wh_ctx_sub": "Detalhes da remessa de sua estimativa",
    "wh_shipped_btn": "Passo 2 — Eu enviei, notifique o OKAD",
    "wh_ctx_weight": "Peso",
    "wh_shipped_title": "Já foi enviado para o nosso armazém?",
    "wh_shipped_body": "Seu código de rastreamento já está no topo desta página. Siga as etapas abaixo: informe-nos quando enviar, carregue a nota de entrega e confirme.",
    "wh_ctx_days": "dias",
    "wh_shipped_ok_body": "Seu código de rastreamento está pronto. Mantenha-o – todas as atualizações são registradas nele.",
    "wh_shipped_ok": "Remessa registrada",
    "wh_shipped_code": "Seu código de rastreamento",
    "wh_shipped_localonly": "Salvo apenas neste dispositivo. Ele será sincronizado em breve.",
    "wh_shipped_code_hint": "Envie-nos no WhatsApp para que possamos combinar o seu pacote.",
    "wh_shipped_track": "Rastrear minha remessa",
    "wh_shipped_nodata": "Sem detalhes de remessa – faça um orçamento primeiro.",
    "wh_st1_t": "Passo 1 — Copie o endereço do nosso armazém",
    "wh_st3_d": "Foto da carta de porte do seu fornecedor ou despachante. Isso desbloqueia o botão Concluir.",
    "wh_st2_t": "Passo 2 — Diga-nos que você enviou",
    "wh_st2_d": "Toque no botão abaixo – registramos esta remessa imediatamente e cada atualização é registrada em seu código.",
    "wh_st1_d": "Envie o endereço, código do armazém e destinatário ao seu fornecedor na China.",
    "wh_st3_t": "Passo 3 — Faça upload da sua nota de entrega",
    "wh_st4_d": "Depois de carregado, confirme o envio. Nossa equipe de armazém verifica o recebimento e atualiza sua localização.",
    "wh_st4_t": "Passo 4 – Concluir",
    "wh_up_body": "Tire uma foto da guia de remessa / nota de entrega que seu fornecedor ou despachante lhe forneceu. Faça upload para desbloquear o botão Concluir.",
    "wh_up_btn": "Carregar nota de entrega",
    "wh_up_title": "Carregue sua nota de entrega",
    "wh_up_uploading": "Fazendo upload…",
    "wh_up_nofile": "Escolha uma foto primeiro.",
    "wh_up_localonly": "Salvo apenas neste dispositivo",
    "wh_finish_btn": "Passo 4 — Concluir e confirmar o envio",
    "wh_up_badfile": "Não é possível ler essa imagem.",
    "wh_up_done": "✓ Carregado",
    "wh_up_ready": "Pronto para carregar",
    "wh_up_entrynote": "Nota de entrega enviada pelo cliente",
    "wh_finish_need_note": "Por favor, carregue sua nota de entrega primeiro.",
    "wh_copy_all": "Copie o endereço do seu fornecedor",
    "wh_up_ok": "Nota de entrega enviada",
    "wh_finish_ok": "Remessa confirmada",
    "wh_finish_done": "✓ Envio confirmado",
    "wh_img_note": "📸 Ou simplesmente capture/fotografe esta imagem e envie direto para o seu fornecedor.",
    "wh_finish_ok_body": "Obrigado – nossa equipe de depósito verificará as mercadorias e atualizará sua localização. Acompanhe-o a qualquer momento com seu código.",
    "wh_dl_img_preview": "Pré-visualização – o PNG também foi baixado para o seu dispositivo.",
    "wh_finish_locked": "Carregue sua nota de entrega primeiro para desbloquear este botão.",
    "wh_finish_note": "Envio confirmado pelo cliente e nota de entrega carregada",
    "cargo_stat_ship": "Enviado",
    "cargo_stat_pcs": "Peças",
    "cargo_stat_unpaid": "Não pago",
    "cargo_empty_btn": "Obtenha uma estimativa de envio →",
    "wh_dl_img": "Baixar imagem do endereço",
    "cargo_refresh": "Atualizar da nuvem",
    "cargo_empty_title": "Nenhuma carga ainda",
    "cargo_paid": "Pago",
    "cargo_unpaid": "Não pago",
    "cargo_b_awaiting": "Aguardando envio",
    "cargo_b_shipped": "Enviado",
    "cargo_head_body": "Cada carga que você nos enviou – quantidade, situação do pagamento, previsão de chegada e onde está no momento.",
    "cargo_b_in_transit": "Em trânsito",
    "cargo_b_delivered": "Entregue",
    "cargo_b_cancelled": "Cancelado",
    "cargo_qty": "Quantidade",
    "cargo_weight": "Peso",
    "cargo_volume": "Volume",
    "wh_dl_img_done": "Imagem de endereço baixada",
    "cargo_wh": "Armazém chinês",
    "cargo_title": "Minha carga",
    "cargo_head_title": "Suas remessas",
    "cargo_all_done": "Completo",
    "cargo_pay_now": "Pague agora",
    "cargo_track": "Acompanhar",
    "me_cargo_title": "Minha carga",
    "cargo_unnamed": "Carga",
    "cargo_empty_body": "Obtenha uma estimativa e envie sua mercadoria para nosso armazém na China. Assim que eles chegarem, registraremos cada etapa para você.",
    "cargo_waiting": "Esperando pelo nosso armazém",
    "pwa_bar_title": "Adicione OKAD à sua tela inicial",
    "cargo_await_note": "Nota de entrega pendente — carregue-a para concluir seu cadastro.",
    "cargo_eta_note": "sujeito a desembaraço aduaneiro",
    "pwa_bar_btn": "Instalar",
    "cargo_not_ordered": "Ainda não encomendado",
    "me_cargo_all": "Ver tudo →",
    "cargo_now_here": "localização atual",
    "cargo_eta": "Chegada estimada:",
    "pwa_ios_title": "Instale o OKAD no seu iPhone",
    "pwa_bar_desc": "Acesso mais rápido, funciona offline, sem necessidade de loja de aplicativos",
    "pwa_edge": "Clique no menu ⋯ no canto superior direito → Aplicativos → Instalar este site como um aplicativo",
    "pwa_cancel": "Instalação cancelada – você pode instalar a qualquer momento na barra superior",
    "pwa_step1_btn": "Download",
    "pwa_step2_btn": "Confirmar",
    "pwa_done": "Aplicativo instalado com sucesso",
    "pwa_fail": "Falha na instalação. Por favor, tente no menu do seu navegador.",
    "pwa_already": "OKAD já está instalado neste dispositivo",
    "pwa_step2": "Toque em Confirmar para terminar – o OKAD abre na tela inicial como um aplicativo normal.",
    "pwa_step1": "Toque em Download – o painel do sistema do seu telefone abre e salva o OKAD na tela inicial.",
    "pwa_firefox": "Clique no menu ⋮ no canto superior direito → Instalar (ou Adicionar à tela inicial)",
    "pwa_manual": "Abra o menu do seu navegador e escolha “Adicionar à tela inicial” / “Instalar aplicativo”",
    "pwa_chrome": "Clique no menu ⋮ no canto superior direito → Instalar aplicativo / Adicionar à tela inicial",
    "pwa_step1_cancel": "Instalação cancelada – toque em Baixar novamente a qualquer momento.",
    "pwa_hint_shared": "Painel do sistema aberto – toque em 「Adicionar à tela inicial」 e depois em Adicionar.",
    "hw_wh_btn": "Obtenha nosso endereço de armazém na China",
    "pwa_confirm_saved": "Salvo! Você pode abrir o OKAD na tela inicial.",
    "pwa_share_text": "Instale OKAD AFRICA na sua tela inicial",
    "pwa_ios_desc": "Apenas 2 passos – seu telefone salva para você",
    "pwa_hint_fallback": "Seu navegador não pode salvar automaticamente. Toque no botão Compartilhar na barra de ferramentas e em 「Adicionar à tela inicial」.",
    "hw_s2_t": "Damos-lhe o endereço da nossa empresa de logística na China",
    "hw_s3_t": "Após o envio, informe-nos os dados de entrega",
    "hw_s3_d": "Envie-nos o nome do despachante, número de rastreamento e detalhes da entrega assim que a carga sair do seu fornecedor.",
    "hw_s1_d": "Compre do seu fornecedor chinês como de costume. Uma vez pago, peça-lhes que enviem para o nosso endereço de armazém na China.",
    "hw_s1_t": "Encomende a sua carga na China",
    "hw_s2_tag": "PASSO 2 · NOSSO ARMAZÉM",
    "hw_start_btn": "Inicie uma consulta de envio",
    "hw_s1_tag": "PASSO 1 · VOCÊ ENCOMENDA",
    "hw_s4_t": "Confirmamos os dados da sua carga e o pagamento",
    "hw_s2_d": "Copie o endereço do armazém e o código abaixo, envie-os para o seu fornecedor - é aí que a sua mercadoria chegará.",
    "hw_s5_tag": "PASSO 5 · ESCRITÓRIO DE ACCRA",
    "hw_s4_tag": "PASSO 4 · CONFIRMAÇÃO",
    "hw_s3_tag": "PASSO 3 · INFORMAÇÕES DE ENTREGA",
    "qa_ship": "Enviar",
    "qa_ship_s": "Obter cotação",
    "qa_track": "Acompanhar",
    "qa_track_s": "Atualização automática",
    "qa_pay": "Pagar",
    "hw_s4_d": "Verificamos a carga em relação à sua cotação e confirmamos o frete final, taxas alfandegárias e quaisquer encargos locais.",
    "hw_s6_t": "Pague em dinheiro ou por depósito bancário e envie-nos o recibo",
    "qa_join": "Juntar",
    "qa_join_s": "Parceiro",
    "hw_s7_tag": "PASSO 7 · ENTREGA",
    "hw_s6_tag": "PASSO 6 · PAGAMENTO",
    "f_weight": "Peso (kg)",
    "f_from": "De",
    "f_to": "Para",
    "hw_s5_t": "Assim que chegar a Accra, nosso escritório o atualizará",
    "ai_best": "MELHOR VALOR",
    "compare_title": "Compare opções de envio",
    "qa_pay_s": "Dinheiro móvel",
    "hw_s5_d": "Sua carga chega ao nosso escritório em Accra. Atualizamos seu código de rastreamento e informamos que ele está pronto.",
    "compare_sub": "Insira os detalhes da sua carga – a IA encontra a melhor rota e preço.",
    "hw_s7_d": "Retire sua carga em nosso escritório em Accra ou deixe-nos entregá-la em transporte público.",
    "track_btn": "Acompanhar",
    "hw_s7_t": "Retire ou entregamos em transporte público",
    "hw_s6_d": "Pague em nosso escritório ou por transferência bancária. Envie-nos a confirmação do pagamento e liberaremos a carga.",
    "ai_recommends": "A IA recomenda:",
    "compare_btn": "Compare com IA",
    "track_ph": "por exemplo OKAD2025001",
    "tk_notfound_title": "Pedido não encontrado",
    "tk_checking": "Verificando o status do pedido...",
    "f_volume": "Volume (CBM)",
    "track_title": "Rastreie sua carga",
    "tk_notfound_step": "Pedido não confirmado – código não encontrado no sistema",
    "tk_invalid_title": "Código de rastreamento inválido",
    "track_sub": "Insira o número de rastreamento – status de atualização automática em tempo real.",
    "tk_notfound_msg": "Nenhum pedido corresponde a este código de rastreamento.",
    "tk_progress": "{done} de {total} etapas concluídas",
    "tk_invalid_msg": "Os códigos de rastreamento são semelhantes a OKAD203222.",
    "tk_invalid_step": "Pedido não confirmado – formato de código inválido",
    "tk_s_pickup": "Saiu para entrega",
    "tk_s_customs": "Desembaraço alfandegário",
    "tk_pending": "Pendente",
    "tk_current": "Atual",
    "tk_s_payment": "Pagamento recebido",
    "tk_s_confirmed": "Pedido confirmado",
    "tk_notfound_tip": "Verifique novamente o código ou entre em contato com o suporte se achar que isso é um erro.",
    "tk_invalid_tip": "Os códigos começam com OKAD seguido do número do pedido.",
    "tk_st_shipped": "Em trânsito",
    "tk_st_paid": "Pagamento recebido",
    "tk_s_packed": "Carregado no navio",
    "tk_s_arrived": "Chegou ao Porto de Tema",
    "tk_s_warehouse": "Armazém recebido",
    "tk_s_transit": "Em trânsito para Gana",
    "tk_st_cancelled": "Cancelado",
    "tk_st_delivered": "Entregue",
    "tk_sample_badge": "AMOSTRA",
    "tk_eta": "Husa. chegada",
    "tk_contact": "Contate o suporte",
    "tk_no_orders": "Ainda não há pedidos neste dispositivo. Faça uma cotação para testar o rastreamento.",
    "tk_sample_note": "Apenas dados de demonstração - não é um pedido real.",
    "tk_sample_title": "Exemplo de demonstração",
    "tk_your_orders": "Seus pedidos recentes:",
    "tk_st_pending": "Aguardando revisão",
    "tk_push_ms": "+ Empurrar marco",
    "tk_st_review_pending": "Em revisão",
    "tk_st_confirmed": "Pedido confirmado",
    "tk_st_quoted": "Orçamento pronto",
    "tk_view_sample": "Veja uma amostra",
    "tk_order_meta": "{route} - {method} - {wt} kg / {vol} CBM",
    "tk_ms_reset": "redefinir marcos",
    "pay_service": "Serviço",
    "pay_route": "Rota",
    "pay_total": "Total",
    "pay_sub": "Dinheiro móvel, transferência bancária – tudo suportado.",
    "pay_step2_title": "📷 Passo 2 · Carregar comprovante de pagamento",
    "pay_proof": "Captura de tela",
    "pay_step2_note": "⏱ A revisão leva até 2 horas durante o horário comercial.",
    "pay_submit": "Enviar prova",
    "pay_card": "Cartão bancário",
    "pay_title": "Pague sua remessa",
    "pay_momo": "Dinheiro Móvel",
    "pay_bank": "Transferência Bancária",
    "pay_btn": "Confirmar pagamento",
    "pay_note": "🔒 Pagamento revisado pelo OKAD antes da liberação. Sem envio automático.",
    "pay_step2_desc": "Faça uma captura de tela da confirmação da sua transferência e adicione o número de referência.",
    "pay_reupload": "📷 Reenviar prova",
    "pay_go_cargo": "Minha Carga / 我的货物",
    "pay_awaiting_d": "Sua prova foi recebida. A equipe financeira verificará e aprovará dentro de 2 horas.",
    "pay_resubmit_d": "Faça upload de uma captura de tela mais clara ou entre em contato conosco pelo WhatsApp.",
    "role_supplier": "Fornecedor",
    "pay_back_home": "Voltar para casa / 返回首页",
    "pay_ref": "Referência de transferência/TxID",
    "pay_approved": "✅ Pagamento aprovado",
    "connect_title": "Junte-se à plataforma",
    "pay_resubmit": "🔄 Finanças solicitadas a reenviar",
    "pay_awaiting": "🟡 Aguardando revisão financeira",
    "role_warehouse": "Armazém",
    "role_logi": "Logística",
    "join_hot": "QUENTE",
    "role_partner": "Parceiro de serviço",
    "role_clear_d": "Costumes locais",
    "role_clear": "Liquidação Co.",
    "role_supplier_d": "Vender para África",
    "join_expand": "Mostrar 3 tipos de serviço ↓",
    "role_warehouse_d": "Armazenamento/consolidação",
    "vn_status": "Status",
    "connect_sub": "Fornecedores e parceiros – inscreva-se para ingressar na rede OKAD.",
    "role_logi_d": "Aéreo / Marítimo / FCL",
    "bc_card_title": "Cooperação Empresarial",
    "role_partner_d": "Logística · Desembaraço · Armazém",
    "svc_title": "O que fazemos",
    "vn_title": "Proteção de privacidade · Números virtuais",
    "bc_card_desc": "Fornecedor · Logística · Desembaraço · Armazém",
    "bc_note_human": "Todas as parcerias são tratadas pessoalmente pela nossa equipe — sem aprovação automática",
    "vn_customer": "Cliente ↔ Fornecedor",
    "vn_calls": "Chamadas roteadas",
    "routes_title": "Rotas populares",
    "join_collapse": "Ocultar tipos de serviço ↑",
    "svc_logi": "Logística",
    "routes_sub": "Dados reais de envio · 2026",
    "svc_sub": "Escolha o que você precisa – sem pacotes forçados.",
    "svc_clear": "Liberação",
    "svc_ai_d": "Encontre e compare fornecedores chineses",
    "vn_note": "Números reais ocultos. A plataforma medeia todos os contatos.",
    "svc_logi_d": "Aéreo · Marítimo · Contêiner",
    "svc_ai": "Aquisição de IA",
    "svc_wh_d": "Consolidação e armazenamento",
    "svc_clear_d": "Próprio · OKAD · Parceiro",
    "svc_wh": "Armazém Chinês",
    "svc_logi_body": "Carga aérea de 3 a 7 dias, carga marítima de 22 a 38 dias, contêineres FCL de 20 pés/40 pés. Obtenha cotações instantâneas com comparação de IA. Disponível porta a porta.",
    "svc_ai_body": "Pesquise por nome do produto, imagem ou modelo. AI compara preço, MOQ, avaliações, vendas e prazo de entrega entre fornecedores. Você escolhe: compra própria ou assistida por OKAD.",
    "svc_clear_body": "Limpe a alfândega você mesmo, deixe a OKAD cuidar disso ou escolha um parceiro local de nossa rede verificada. Sua escolha – sem aprisionamento.",
    "svc_wh_body": "Receber mercadorias, inspecionar, fotografar, pesar. Escolha consolidação (LCL) ou contêiner completo (FCL). Ou pule o armazém e envie diretamente.",
    "svc_muse": "Imagem de marketing de produto de IA",
    "svc_muse_d": "Gere fotos de marketing impressionantes · Meta Muse",
    "modal_muse_title": "🎨 Imagem de marketing de produto de IA",
    "svc_del": "Entrega na última milha",
    "svc_del_body": "Auto-retirada no porto ou entrega local via OKAD / logística parceira / seu próprio correio. Flexível para suas necessidades.",
    "tab_home": "Lar",
    "tab_ship": "Enviar",
    "tab_track": "Acompanhar",
    "tab_pay": "Pagar",
    "tab_me": "Meu",
    "stat_ecom": "COMÉRCIO ELETRÔNICO ÁFRICA",
    "svc_del_d": "Retirada ou entrega local",
    "modal_muse_prod": "O que você está vendendo? *",
    "modal_email": "Endereço de email *",
    "modal_muse_sub": "Descreva o seu produto – obtenha uma foto de marketing para os mercados africanos (GH₵0,12/image).",
    "modal_muse_style": "Detalhes extras (opcional)",
    "modal_muse_btn": "Gerar imagem",
    "stat_trade": "CHINA→ÁFRICA 2024",
    "modal_muse_scene": "Cena de marketing",
    "stat_growth": "CRESCIMENTO ANUAL",
    "modal_phone": "Número de telefone (opcional)",
    "modal_code": "Código de verificação",
    "modal_login_title": "Bem-vindo ao OKAD",
    "modal_send": "Enviar código",
    "modal_login_btn": "Conecte-se",
    "modal_login_sub": "Faça login para rastrear pedidos, gerenciar remessas e pagar on-line.",
    "modal_code_sent": "✓ Código de verificação enviado para seu e-mail",
    "qr_email": "E-mail * (para código de verificação)",
    "qr_sub": "Basta enviar e-mail + número de WhatsApp. O pagamento com nome real &amp; pode ser feito posteriormente.",
    "modal_code_demo": "🟡 Modo DEMO: 888888 (configure Worker RESEND_API_KEY para emails reais)",
    "modal_code_again": "Aguarde 5 minutos antes de solicitar outro código",
    "modal_code_sent_sms": "✓ SMS enviado para o seu telefone (10s)",
    "qr_code": "Código de verificação *",
    "qr_haveacct": "Já tem uma conta?",
    "qr_login": "Conecte-se",
    "qr_code_wrong": "Código errado ou expirado",
    "modal_email_invalid": "Formato de e-mail inválido",
    "qr_code_bad": "Digite o código de 6 dígitos",
    "qr_phone": "Número do WhatsApp * (entraremos em contato aqui)",
    "modal_code_hint": "Toque em Enviar código para receber um código de 6 dígitos por e-mail. Verifique caixa de entrada e spam.",
    "qr_title": "Obtenha seu código OKAD",
    "st_code_sent": "✅ Código enviado para {email} · válido por 15 minutos. Digite o código de 6 dígitos abaixo. Verifique a caixa de entrada e o spam – não há necessidade de solicitar novamente.",
    "qr_submit": "Registrar &amp; continuar",
    "btn_code_sent": "✅ Enviado · {left} · válido 15 min",
    "qr_phone_bad": "Insira um número válido do WhatsApp",
    "st_sending": "📤 Enviando código de verificação para {email}…",
    "st_send_fail": "❌ {err} — verifique o endereço de e-mail ou tente novamente em alguns instantes.",
    "qr_note": "Nenhuma foto de identificação ou senha é necessária agora - conclua a verificação do nome real e o pagamento posteriormente em sua conta.",
    "st_not_reg": "📧 Este e-mail não está cadastrado — abrindo a página de cadastro…",
    "st_net_err": "❌ Erro de rede — não foi possível acessar o servidor. Por favor, tente novamente.",
    "btn_code_resend": "Não entendeu? Reenviar",
    "st_reset_signin": "✅ Redefinição de senha – fazendo login…",
    "st_verifying": "⏳ Verificando seu código…",
    "st_reset_manual": "✅ Redefinição de senha, mas falha no login automático. Faça login com sua nova senha.",
    "st_check_dev": "⏳ Verificando este dispositivo…",
    "st_pwd6": "A senha deve ter exatamente 6 dígitos",
    "st_need_code": "Digite o código de 6 dígitos que lhe enviamos por e-mail",
    "st_not_reg2": "📧 {email} ainda não está registrado — preencha este formulário para criar sua conta.",
    "st_pwd_diff": "As duas senhas não coincidem",
    "st_signing_in": "⏳ Fazendo login…",
    "st_verify_reset": "⏳ Verificando seu código e redefinindo a senha…",
    "st_wa_phone": "Por favor insira um número de WhatsApp válido",
    "st_need_pwd": "Por favor digite sua senha de 6 dígitos",
    "st_wa_gen": "⏳ Gerando seu link de login único…",
    "st_newpwd6": "A nova senha deve ter exatamente 6 dígitos",
    "st_email_bad": "Por favor insira um endereço de e-mail válido",
    "st_wa_email": "Por favor, insira seu e-mail cadastrado primeiro",
    "st_login_fail": "Falha no login – senha errada. Toque em 'Esqueceu a senha?' para redefini-lo.",
    "st_wa_ok": "✅ Link de login criado – também o enviamos por e-mail para você.",
    "st_reg_pwd6": "A senha de login deve ter exatamente 6 dígitos (ou deixe em branco)",
    "st_reset_fail": "Falha na redefinição — o código pode estar errado ou expirado. Por favor, reenvie um novo código.",
    "st_reg_creating": "⏳ Verificando seu código e criando sua conta…",
    "st_code_bad": "Código errado ou expirado. Solicite um novo e tente novamente.",
    "st_reg_dup": "⚠ Este e-mail já está cadastrado. Abrindo login com senha…",
    "st_idphoto": "Por favor, carregue sua foto de identificação",
    "modal_phone_optional": "📱 Telefone (opcional, para verificação por SMS)",
    "modal_cl_title": "Inscreva-se como empresa de liquidação",
    "modal_phone_hint": "Telefone (opcional). Seu código de verificação é enviado por email.",
    "st_name_req": "Nome completo obrigatório (mínimo 2 caracteres)",
    "modal_sup_sub": "Junte-se ao OKAD – venda para compradores africanos. O número virtual protege sua privacidade.",
    "modal_pt_title": "Candidate-se como parceiro logístico",
    "st_reg_ok": "✅ Conta criada — bem-vindo {name}!",
    "st_wa_fail": "Não foi possível gerar o link",
    "modal_pt_sub": "Ofereça serviços de remessa, armazenamento ou entrega no OKAD.",
    "modal_bc_note": "Notas (opcional)",
    "modal_sup_title": "Candidatar-se como fornecedor",
    "f_company": "nome da empresa",
    "modal_bc_country": "País/Região *",
    "modal_wh_title": "Aplicar como Armazém",
    "modal_bc_type": "Tipo de cooperação *",
    "f_products": "Principais Produtos",
    "f_service": "Tipo de serviço",
    "modal_wh_sub": "Oferecer serviços de armazenamento, consolidação ou inspeção.",
    "modal_cl_sub": "Fornece desembaraço aduaneiro local para clientes OKAD.",
    "modal_bc_title": "🤝 Cooperação Empresarial",
    "tl_1": "Pedido confirmado",
    "modal_bc_sub": "Conte-nos sobre sua empresa – nossa equipe entrará em contato pessoalmente em 48 horas.",
    "modal_apply_btn": "Enviar inscrição",
    "tl_3": "Contêiner carregado",
    "f_exp": "Experiência (anos)",
    "tl_4": "Partiu da China",
    "modal_bc_phone": "Contato (WhatsApp/Telefone) *",
    "f_contact": "Contato (mantido privado)",
    "modal_bc_btn": "Enviar consulta →",
    "f_capacity": "Capacidade (m²)",
    "f_country": "País / Cidade",
    "tl_2": "Mercadorias Recebidas no Armazém",
    "tl_7": "Desembaraço alfandegário",
    "cmp_days": "dias",
    "cmp_est": "Estimado",
    "cmp_best": "MELHOR VALOR",
    "sr_results": "resultados",
    "sr_updated": "Atualizado",
    "sr_sort_price": "Preço",
    "sr_sort_rate": "Avaliação",
    "sr_sold": "vendido",
    "tl_6": "Chegou ao destino",
    "tl_8": "Pronto para retirada",
    "sr_sort_best": "Escolha de IA",
    "tl_5": "Trânsito Oceânico",
    "cmp_air": "Carga Aérea",
    "pay_success": "Pagamento enviado! Em revisão pelo OKAD.",
    "sr_ai_recommend": "Escolha de IA",
    "apply_success": "Inscrição enviada! Analisaremos e entraremos em contato através do número virtual.",
    "cmp_sea": "Carga Marítima (LCL)",
    "sr_ai_cheapest": "Mais barato",
    "cmp_fcl": "Recipiente Completo (FCL)",
    "order_title": "Fazer pedido",
    "sr_disclaimer": "Os preços de exemplo são apenas para referência. Os detalhes do fornecedor e as cotações finais devem ser verificados antes da compra.",
    "sr_ai_pick": "Veja abaixo →",
    "sr_ai_bestrated": "Melhor avaliado",
    "sr_ai_title": "Análise Inteligente",
    "order_qty": "Quantidade (MOQ se aplica)",
    "order_sub": "Revise e confirme sua compra",
    "order_note": "Após o pedido, a equipe OKAD confirma com o fornecedor e organiza o envio. Você também pode comprar por conta própria e usar apenas o OKAD para logística.",
    "svc_free": "Livre",
    "svc_included": "Incluído",
    "order_total": "Total do produto",
    "svc_okad_d": "Nós cuidamos de tudo",
    "svc_self": "Auto-compra",
    "order_btn": "Confirmar pedido → Enviar com OKAD",
    "cs_q2": "Onde está minha carga?",
    "cs_q1": "Faça uma cotação de frete",
    "svc_okad": "OKAD assistido",
    "svc_self_d": "Você entra em contato com o fornecedor",
    "order_service": "Serviço de compra",
    "cs_q3": "Ajude-me a encontrar um fornecedor",
    "cs_q4": "Ajuda no desembaraço aduaneiro",
    "order_success": "✅ Pedido enviado! A equipe OKAD confirmará com o fornecedor dentro de 24h. Role para baixo para organizar o envio.",
    "cs_online": "On-line · respostas em 5 minutos",
    "cs_human_btn": "Converse no WhatsApp",
    "cs_input_ph": "Digite sua mensagem...",
    "cs_send_aria": "Enviar mensagem",
    "cs_welcome": "👋 Olá! Sou o assistente de IA do OKAD. Posso ajudar com cotações, rastreamento, fornecimento, pagamentos, alfândega e parcerias. O que você precisa?",
    "cs_a3": "🏭 Use a barra de pesquisa no topo! Digite qualquer produto e procuraremos fornecedores da Amazon nos EUA/Europa e chineses (Alibaba, 1688) para você. Você pode comparar preços e fazer pedidos diretamente.",
    "cs_a2": "🔍 Vá para a guia Rastrear e insira seu número de rastreamento (por exemplo, OKAD2025001). Você verá o status em tempo real desde a compra → envio → entrega. Quer que eu ajude com mais alguma coisa?",
    "cs_q5": "Faça ou modifique um pedido",
    "cs_human": "Fale com um humano",
    "cs_topics": "Tópicos rápidos",
    "cs_q7": "Torne-se um parceiro/motorista",
    "cs_a5": "📦 Para fazer um pedido: guia Enviar → insira o peso e CBM → toque em um cartão de cotação → preencha os detalhes da carga (descrição, quantidade, destinatário) → prossiga para Pagar. Precisa de mais ajuda?",
    "cs_a1": "💰 Claro! Vá para a guia Navio acima e insira seu peso e volume – nossa IA comparará instantaneamente as opções marítimas, aéreas e de contêineres com taxas em tempo real para 2025. Experimente agora!",
    "trend_just": "AGORA MESMO",
    "trend_title": "Pedidos populares",
    "cs_unknown": "Não tenho certeza se entendi isso. Você poderia reformular? Se quiser falar com nossa equipe, toque abaixo:",
    "cs_q6": "Pagamento e fatura",
    "cs_a4": "📋 Oferecemos 3 opções de liberação: autoliberação, assistência por OKAD ou liberação por parceiro local. Verifique a seção Serviços para obter detalhes. Precisa de ajuda para escolher?",
    "trend_confirmed": "Pedido confirmado",
    "trend_shipping": "Envio",
    "trend_purchasing": "Compras",
    "cs_auto_reply": "Obrigado pela sua mensagem! Se precisar de assistência imediata, toque no botão WhatsApp acima para conversar com nossa equipe.",
    "trend_sub": "Veja o que os outros estão comprando",
    "cs_a7": "🤝 Motoristas, empresas de logística e desembaraço: toque na guia Conectar → escolha sua função → envie sua inscrição. Avaliamos em até 48 horas!",
    "cs_a6": "💳 Aceitamos dinheiro móvel MTN/Airtel, M-Pesa, transferência bancária (SWIFT) e Visa/Mastercard. Toque na guia Pagar para escolher seu método. Dúvidas sobre um pagamento específico?",
    "trend_more": "Envie o seu →",
    "trend_1d": "1D ATRÁS",
    "trend_transit": "Trânsito Marítimo",
    "trend_2h": "2H ATRÁS",
    "trend_2d": "2D ATRÁS",
    "trend_5h": "5H ATRÁS",
    "share_desc": "Convide amigos - eles ganham GH₵50 no primeiro pedido, você ganha GH₵50 de crédito.",
    "coupon_off": "DESLIGADO",
    "share_copy": "Copiar código",
    "modal_country": "País/Região *",
    "share_tag": "RECOMPENSA DE REFERÊNCIA",
    "share_title": "Compartilhe OKAD e ganhe GH₵50",
    "coupon_desc": "Use na finalização da compra · Desconto na aquisição",
    "share_text": "Envie da China para a África com OKAD! Ganhe GH₵50 de desconto em seu primeiro pedido:",
    "coupon_copied": "Código copiado! Inscreva-se na finalização da compra com desconto de GH₵50.",
    "modal_privacy": "Seus dados são criptografados e usados ​​apenas para verificação de remessa. Nunca compartilhamos com terceiros.",
    "modal_id_type": "Tipo de identificação *",
    "share_copied": "Link de compartilhamento copiado! Envie para seus amigos.",
    "geo_change": "Não é o seu país?",
    "modal_name": "Nome Completo (Nome Real) *",
    "geo_city": "Cidade",
    "order_apply": "Aplicar",
    "ref_your_code": "Seu código de referência",
    "ref_share_link": "Compartilhar link",
    "ref_tier": "Nível",
    "ref_progress": "Progresso",
    "geo_confirm": "Usar este país",
    "share_btn": "Compartilhar link",
    "modal_id": "Número de identificação *",
    "geo_label": "Região detectada",
    "modal_ip": "Endereço IP (automático)",
    "ref_t1": "Amigo",
    "ref_t3": "Embaixador",
    "ref_t2": "Conector",
    "coupon_applied_msg": "Desconto de GH₵50 aplicado!",
    "ref_t3_d": "10 amigos enviam seu primeiro pedido",
    "ref_t1_d": "3 amigos enviam seu primeiro pedido",
    "ref_t4": "Lenda",
    "coupon_invalid": "Código inválido. Experimente OKAD-NEW10",
    "ref_t3_r": "+ GH₵500 crédito + 1kg grátis no mar",
    "ref_t2_d": "5 amigos enviam seu primeiro pedido",
    "ref_t4_r": "+GH₵1.000 créditos + 3kg grátis no mar",
    "gift_recipient": "Telefone do destinatário (novo cliente)",
    "gift_desc": "Este cupom pode ser oferecido – mas apenas clientes iniciantes podem resgatá-lo.",
    "ref_t1_r": "+GH₵100 crédito",
    "order_coupon": "Código de cupom",
    "ref_next": "Próxima recompensa",
    "ref_t2_r": "+GH₵300 crédito",
    "expires_in": "Expira em",
    "valid_until": "Válido até",
    "valid_period": "Período de validade",
    "expires_days": "dias",
    "expires_hours": "horas",
    "me_title": "Meu perfil",
    "ref_t4_d": "20 amigos enviam seu primeiro pedido",
    "gift_sent": "Presente enviado! O destinatário deve ser um novo cliente para resgatar.",
    "gift_btn": "Presenteie este cupom",
    "gift_tag": "PRESENTE PARA NOVO CLIENTE",
    "me_dark": "Modo escuro",
    "me_dark_on": "SOBRE",
    "me_dark_off": "DESLIGADO",
    "me_dark_auto": "Auto",
    "new_only": "Somente novos clientes",
    "valid_from": "Válido a partir de",
    "gift_send": "Enviar presente",
    "expires_min": "min",
    "me_signin_btn": "Cadastre-se / Faça login",
    "gift_invalid": "Presentes válidos apenas para novos clientes. Este destinatário já está registrado.",
    "me_credit": "Crédito",
    "me_invites": "Convites",
    "kyc_rejected_label": "Falha na revisão",
    "me_signin_title": "Faça login para ver seu perfil",
    "me_sub": "Pedidos, cupons, progresso de referência.",
    "kyc_rejected": "ID rejeitado",
    "me_orders": "Pedidos",
    "me_order_history": "Histórico de pedidos",
    "me_my_coupons": "Meus cupons",
    "me_signin_desc": "O registro com nome real desbloqueia rastreamento de pedidos, cupons exclusivos e recompensas por indicação.",
    "me_logout": "Sair",
    "kyc_resubmit": "Reenviar obrigatório",
    "me_copy": "Copiar →",
    "me_my_ref_link": "Meu link de indicação",
    "kyc_approved": "ID aprovado",
    "me_verified": "Nome real verificado",
    "me_total_spent": "Total gasto",
    "me_perks": "Vantagens",
    "me_remaining": "restante",
    "kyc_pending": "⏳ Revisão de identidade em andamento\n\nSua identidade está sendo revisada – geralmente de 2 a 12 horas.\nVocê pode fazer o pedido assim que aprovado.",
    "me_tier_locked": "Amigo",
    "me_tier_locked_tag": "bloqueado",
    "me_no_orders": "Nenhum pedido ainda – faça seu primeiro pedido!",
    "kyc_resubmit_label": "É necessário reenviar",
    "kyc_btn_resubmit": "Reenviar informações",
    "me_tier_title": "Nível de referência",
    "cpn_available": "disponível",
    "me_no_coupons": "Nenhum cupom disponível no momento",
    "cpn_okad_new10": "Novo cliente GH₵50 de desconto em seu primeiro pedido",
    "ref_or": "ou",
    "ref_invites": "convida",
    "ref_points": "pontos",
    "ref_unlock_to": "desbloquear",
    "ref_gifters": "presenteadores",
    "cpn_ngonly5": "Desconto exclusivo de GH₵58 para clientes da Nigéria (3 por cliente)",
    "cpn_welcome20": "20% de desconto ao gastar GH₵2.320 ou mais (limite de 100)",
    "me_credit_use": "Use crédito na finalização da compra (aplicado automaticamente quando saldo > 0)",
    "cpn_gift_friend": "Cupom de presente — para novos clientes, válido 7 dias após a reclamação",
    "cpn_blackfriday": "Black Friday com 50% de desconto (limite de 50)",
    "inq_guest_received": "✓ Recebido! ID: {id} \nEntraremos em contato com você dentro de 24 a 48 horas via {contact}.",
    "kyc_resubmitted": "✓ Reenviado — geralmente leva de 2 a 12 horas",
    "ip_fail": "❌ Não foi possível detectar seu endereço de rede. Verifique sua conexão e tente novamente ou continue como Convidado para navegar.",
    "inq_need_contact": "❌ Deixe um número de WhatsApp ou e-mail para que a OKAD possa lhe enviar o orçamento",
    "inq_need_name": "❌ Por favor, digite seu nome para que possamos abordá-lo adequadamente",
    "kyc_need_login": "OKAD Assisted envolve dinheiro real e realização.\nFaça login para continuar — ou escolha Compra própria (gratuita, sem conta).",
    "id_passport": "📘 Passaporte",
    "id_national": "🆔 Identificação Nacional",
    "ip_detected": "✓ IP detectado:",
    "ip_again": "- clique em registrar novamente",
    "kyc_rejected_toast": "⚠️ Identidade não aprovada\n\nMotivo: {reason} \n\nPor favor, reenvie seus documentos",
    "inq_user_received": "✓ Solicitação de compra assistida enviada! ID: {id}. OKAD responderá dentro de 24-48h.",
    "st_kyc_rej": "Não aprovado",
    "st_kyc_pend": "Em revisão",
    "id_voter": "🗳️ Título de eleitor",
    "id_drivers": "🪪 Carteira de motorista",
    "id_national_ph": "🇨🇳 Identificação Nacional da China (18 dígitos)",
    "id_passport_ph": "🇨🇳 Passaporte Chinês (E + 7 dígitos)",
    "id_drivers_ph": "🇨🇳 Carteira de motorista da China",
    "id_voter_ph": "🇨🇳 Título de eleitor da China",
    "ad_need": "Mais documentos necessários",
    "st_kyc_ok": "Identidade verificada",
    "ad_resub": "Reenviar documentos",
    "ad_rej": "Avaliação rejeitada",
    "cpn_ship": "Não é válido para este método de envio",
    "cpn_already_used": "Você já usou este cupom",
    "cpn_new_only": "Somente novos clientes",
    "cpn_not_exist": "Cupom não existe",
    "st_kyc_resub": "É necessário reenviar",
    "cpn_country": "Não é válido no seu país",
    "cpn_my_expired": "Sua cópia deste cupom expirou",
    "q_product_ph": "por exemplo iPhone 15 Pro Máx.",
    "cpn_expired": "Este cupom expirou",
    "cpn_disabled": "Este cupom está desativado",
    "thiscode_to_use": "para usar este código",
    "cpn_not_start": "A promoção ainda não começou",
    "cpn_used_up": "Cupom totalmente resgatado",
    "q_switch_btn": "Trocar",
    "q_m_air": "Carga Aérea",
    "q_s1": "Como você está contando?",
    "q_method_hint": "Nós precificamos o método que você escolher – alterne entre marítimo e aéreo a qualquer momento e verifique novamente sua estimativa.",
    "cpn_min": "❌ O pedido deve custar pelo menos $",
    "q_selected_label": "SUA SELEÇÃO",
    "q_u_carton": "📦 Caixas cheias",
    "cty_gh": "🇬🇭 Gana",
    "q_product": "O que você está enviando? *",
    "q_u_pcs": "🔹 Itens individuais (pcs)",
    "kyc_pending_short": "⏳ ID em revisão (normalmente 2-12h)",
    "q_qty_pcs_ph": "por exemplo 500",
    "q_pcs_per_ctn_ph": "por exemplo 50",
    "q_pcs_per_ctn": "Peças por caixa",
    "q_m_kg": "Peso",
    "q_m_cbm": "Volume",
    "q_s0": "Como você deseja enviar?",
    "q_m_sea": "Mar LCL",
    "q_s1_hint": "Diga-nos <b> exatamente </b> o que você tem.  &quot; 1 caixa &quot; e &quot; 500 unidades &quot; têm preços muito diferentes.",
    "q_len": "Comprimento (cm)",
    "q_density_note": "Peso (opcional — estimado pela densidade da indústria se estiver em branco)",
    "q_hgt": "Altura (cm)",
    "q_s2": "Quais informações de tamanho você tem?",
    "q_m_dim": "C × L × A",
    "q_wid": "Largura (cm)",
    "q_kg_per_pcs": "Peso por peça (kg)",
    "q_cbm_per_pcs": "Volume por peça (m³)",
    "q_kg_per_ctn": "Peso por caixa (kg)",
    "q_qty_ctn": "Quantas caixas?",
    "q_qty_pcs": "Quantas peças?",
    "q_cbm_per_ctn": "Volume por caixa (m³)",
    "q_t_kg": "PESO",
    "q_t_cbm": "VOLUME",
    "q_to": "Porta de destino",
    "q_t_ctn": "CAIXAS",
    "q_btn": "Obter estimativa →",
    "q_t_pcs": "PEÇAS",
    "q_ex_dim": "💡 <b> Exemplo: </b> 25 × 18 × 10 cm → 0,0045 m³ cada · 500 peças → <b> 2,25 m³ total </b> .",
    "q_adv": "⚙️ Avançado — porta &amp; da rota",
    "q_dim_note": "Meça a caixa </b> embalada com <b>. Para caixas, meça a caixa externa – não um item.",
    "q_unit_pcs_short": "peças",
    "q_from": "Porta de carga",
    "q_s3": "Seus totais de carga",
    "q_ex_cbm": "💡 <b> Exemplo: </b> 500 unidades · 0,001 m³ cada → <b> 0,5 m³ total </b> . 1 m³ = 1.000.000 cm³.",
    "q_ex_kg": "💡 <b> Exemplo: </b> 500 unidades · 0,5 kg cada → <b> 250 kg no total </b> . O volume é estimado a partir da densidade da indústria.",
    "q_note_ok": "✅ Pronto para calcular – é exatamente isso que o despachante fatura.",
    "q_unit_ctn_short": "caixas",
    "q_unnamed": "Produto sem nome",
    "q_need_product": "⚠️ Informe-nos qual produto você está enviando",
    "q_note_kg_est": "Peso estimado a partir do volume na densidade da indústria ~250 kg/m³. Adicione seu peso real acima para obter um valor exato.",
    "q_calc_sea": "🚢 Mar LCL = máximo ({billVol} m³ × ${rate} /m³, {ton} tonelada × ${tonRate} /ton) · mínimo ${min}",
    "q_need_measure": "⚠️ Preencha peso, volume ou dimensões",
    "q_note_vol_est": "Volume estimado a partir do peso na densidade da indústria ~250 kg/m³. Adicione seu volume real acima para obter um valor exato.",
    "q_calc_title": "📐 Como calculamos isso",
    "q_need_input": "Preencha as etapas 1 e 2 para ver seus totais",
    "q_calc_air": "✈️ Ar = peso carregável {useWt} kg × ${rate} /kg · carregável = máx (real {actual} kg, volumétrico {volWt} kg) · mínimo ${min}",
    "q_air_min_hit": "Abaixo do mínimo aéreo de ${min} – cobrado no mínimo, independentemente do peso.",
    "q_small_body": "Menos de 20 peças é mais barato por <b> expresso ou aéreo </b> do que LCL marítimo - o transporte marítimo tem uma taxa mínima. Dica: peça para <b> consolidar </b> com outros compradores com destino ao mesmo porto, o que reduz muito seu custo.",
    "q_sea_min_hit": "Abaixo do mínimo LCL de ${min} — cobrado no mínimo, independentemente do volume.",
    "q_disclaimer": "⚠️ Apenas preço de referência. O custo final é baseado em <b> carga real recebida </b> pelo nosso armazém.",
    "q_small_title": "Esta é uma remessa pequena"
  }
};

var curLang = 'en';
/* ===== 多语言 URL 初始化：?lang=en|zh|fr|pt ===== */
(function(){
  var SUPPORTED = {en:1, zh:1, fr:1, pt:1};
  var q = (typeof URLSearchParams !== 'undefined') ? new URLSearchParams(location.search) : null;
  var want = q ? (q.get('lang') || '') : '';
  want = String(want).toLowerCase();
  if(!SUPPORTED[want]) want = '';
  /* 无参数时也尝试从 localStorage 恢复上次选择 */
  if(!want){ try{ want = localStorage.getItem('okad_lang') || ''; }catch(e){} }
  if(SUPPORTED[want] && want !== 'en'){
    curLang = want;
    try{ document.documentElement.setAttribute('lang', want === 'zh' ? 'zh-CN' : want); }catch(e){}
    /* DOM 文案将在 DOMContentLoaded 后由 setLang 统一渲染（下方） */
  }
})();

/* 取当前语言文案；支持 {key} 占位符替换 */
function T(key, vars){
  var s = i18n[curLang] && i18n[curLang][key];
  if(s === undefined || s === null){
    /* 回退到英文，再回退到key 本身 */
    s = (i18n.en && i18n.en[key]) !== undefined ? i18n.en[key] : key;
  }
  s = String(s);
  if(vars){
    Object.keys(vars).forEach(function(k){
      s = s.split('{'+k+'}').join(vars[k]);
    });
  }
  return s;
}

/* 多段文案拼接（支持换行符 \n） */
function Tn(key, vars){
  return T(key, vars);
}

function setLang(l, el){
  curLang = l;
  try{ localStorage.setItem('okad_lang', l); }catch(e){}
  document.querySelectorAll('.lang-btn').forEach(function(b){b.classList.remove('on')});
  if(el) el.classList.add('on');
  var dict = i18n[l] || i18n.en;
  document.querySelectorAll('[data-i18n]').forEach(function(el){
    var k = el.getAttribute('data-i18n');
    if(dict && dict[k]) el.innerHTML = dict[k];
  });
  document.querySelectorAll('[data-i18n_ph]').forEach(function(el){
    var k = el.getAttribute('data-i18n_ph');
    if(dict && dict[k]) el.placeholder = dict[k];
  });
  document.querySelectorAll('[data-i18n_aria]').forEach(function(el){
    var k = el.getAttribute('data-i18n_aria');
    if(dict && dict[k]) el.setAttribute('aria-label', dict[k]);
  });
  /* Re-render customer service chat in the new language */
  if(typeof csRerender === 'function') csRerender();
  /* 7 步流程与仓库地址页是 JS 动态渲染的,切语言要重画 */
  if(typeof renderHowItWorks === 'function') renderHowItWorks();
  if(typeof renderWarehousePage === 'function') renderWarehousePage();
  /* 货物记录中心卡片也是动态渲染 */
  if(typeof renderCargoCenter === 'function') renderCargoCenter();
  /* 仓库页的「本次发货信息」也是动态渲染 */
  if(typeof renderDeliveryContext === 'function') renderDeliveryContext();
  if(typeof syncHeaderAuth === 'function') syncHeaderAuth();
  /* 发货登记步骤条 */
  if(typeof renderShipSteps === 'function') renderShipSteps();
  /* 使命横幅跟随全站语言：触发对应语言 tab */
}

/* ===== AI SEARCH (multi-source product discovery) ===== */
var searchRequestId = 0;
var searchProducts = [];
var SEARCH_SOURCE_META = {
  amazon_us: { label:'Amazon US', cls:'amazon' },
  amazon_eu: { label:'Amazon Europe', cls:'amazon' },
  alibaba: { label:'Alibaba', cls:'china' },
  '1688': { label:'1688', cls:'china' },
  made_in_china: { label:'Made-in-China', cls:'china' },
  aliexpress: { label:'AliExpress', cls:'china' },
  globalsources: { label:'Global Sources', cls:'china' },
  ebay_us: { label:'eBay US', cls:'amazon' },
  ebay_eu: { label:'eBay Europe', cls:'amazon' },
  walmart: { label:'Walmart', cls:'amazon' },
  china_supplier: { label:'China Supplier', cls:'china' },
  web: { label:'Web result', cls:'web' },
  demo: { label:'Demo source', cls:'demo' }
};

function quickSearch(term){
  document.getElementById('searchInput').value = term;
  doSearch();
}

/* Demo images are reference images only, not claimed marketplace photos. */
var DEMO_PRODUCT_IMAGES = [
  'https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=320&q=80',
  'https://images.unsplash.com/photo-1588508065123-287b28e013da?auto=format&fit=crop&w=320&q=80',
  'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=320&q=80',
  'https://images.unsplash.com/photo-1558618666-fcd25c85cd64?auto=format&fit=crop&w=320&q=80'
];

var mockDB = {
  'Phone Accessories': [
    {n:'USB-C Fast Charging Cable 3A Nylon Braided',p:0.85,u:'/ pcs',moq:500,sold:'12.3k',r:4.8,sup:'Shenzhen Baoan · 6yr Gold',ship:'48h',img:'phone_cable',imageUrl:DEMO_PRODUCT_IMAGES[2],usPrice:9.99,euPrice:10.99},
    {n:'Wireless Power Bank 10000mAh PD 20W',p:8.50,u:'/ pcs',moq:100,sold:'5.6k',r:4.7,sup:'Dongguan · 4yr Gold',ship:'72h',img:'powerbank',imageUrl:DEMO_PRODUCT_IMAGES[0],usPrice:19.99,euPrice:21.99},
    {n:'TWS Bluetooth Earbuds Pro Noise Cancel',p:3.20,u:'/ pcs',moq:200,sold:'8.9k',r:4.9,sup:'Shenzhen Huaqiang · 8yr Gold',ship:'48h',img:'earbuds',imageUrl:DEMO_PRODUCT_IMAGES[1],usPrice:24.99,euPrice:26.99},
    {n:'Phone Holder Car Mount Magnetic',p:1.10,u:'/ pcs',moq:300,sold:'3.2k',r:4.5,sup:'Yiwu · 3yr Gold',ship:'72h',img:'phoneholder',imageUrl:DEMO_PRODUCT_IMAGES[3],usPrice:12.99,euPrice:13.99}
  ],
  'Solar Panels': [
    {n:'Monocrystalline Solar Panel 100W 12V',p:42.00,u:'/ pcs',moq:50,sold:'2.1k',r:4.8,sup:'Zhejiang · 5yr Gold',ship:'7days',img:'solar100',imageUrl:DEMO_PRODUCT_IMAGES[0],usPrice:79.99,euPrice:84.99},
    {n:'Flexible Solar Panel 200W Bendable',p:78.00,u:'/ pcs',moq:20,sold:'890',r:4.6,sup:'Jiangsu · 7yr Gold',ship:'7days',img:'solar200',imageUrl:DEMO_PRODUCT_IMAGES[1],usPrice:149.99,euPrice:159.99},
    {n:'Solar Charge Controller 30A PWM',p:12.50,u:'/ pcs',moq:100,sold:'4.5k',r:4.7,sup:'Shenzhen · 4yr Gold',ship:'72h',img:'controller',imageUrl:DEMO_PRODUCT_IMAGES[2],usPrice:25.99,euPrice:27.99},
    {n:'Solar LED Street Light 60W All-in-One',p:35.00,u:'/ pcs',moq:30,sold:'1.8k',r:4.9,sup:'Guangdong · 6yr Gold',ship:'5days',img:'solarlight',imageUrl:DEMO_PRODUCT_IMAGES[3],usPrice:69.99,euPrice:74.99}
  ],
  'Fitness Equipment': [
    {n:'Adjustable Dumbbell Set 20kg Pair',p:45.00,u:'/ set',moq:50,sold:'1.2k',r:4.7,sup:'Shandong · 5yr Gold',ship:'7days',img:'dumbbell',imageUrl:DEMO_PRODUCT_IMAGES[0],usPrice:89.99,euPrice:94.99},
    {n:'Resistance Bands Set 5 Levels',p:3.80,u:'/ set',moq:200,sold:'6.7k',r:4.8,sup:'Zhejiang · 3yr Gold',ship:'48h',img:'bands',imageUrl:DEMO_PRODUCT_IMAGES[1],usPrice:14.99,euPrice:16.99},
    {n:'Treadmill Folding Motorized 2.5HP',p:280.00,u:'/ pcs',moq:10,sold:'340',r:4.6,sup:'Shanghai · 8yr Gold',ship:'15days',img:'treadmill',imageUrl:DEMO_PRODUCT_IMAGES[2],usPrice:599.99,euPrice:649.99},
    {n:'Yoga Mat TPE 6mm Anti-slip',p:4.20,u:'/ pcs',moq:100,sold:'9.1k',r:4.9,sup:'Jiangsu · 4yr Gold',ship:'72h',img:'yogamat',imageUrl:DEMO_PRODUCT_IMAGES[3],usPrice:19.99,euPrice:21.99}
  ],
  'Auto Parts': [
    {n:'Toyota Brake Pads Front Set Ceramic',p:12.00,u:'/ set',moq:100,sold:'4.3k',r:4.8,sup:'Guangzhou · 7yr Gold',ship:'5days',img:'brakepad',imageUrl:DEMO_PRODUCT_IMAGES[0],usPrice:35.99,euPrice:39.99},
    {n:'Toyota Air Filter Engine OEM Style',p:2.50,u:'/ pcs',moq:200,sold:'7.8k',r:4.7,sup:'Guangzhou · 6yr Gold',ship:'48h',img:'airfilter',imageUrl:DEMO_PRODUCT_IMAGES[1],usPrice:12.99,euPrice:14.99},
    {n:'Toyota Spark Plugs Iridium 4pcs Set',p:6.80,u:'/ set',moq:100,sold:'3.5k',r:4.6,sup:'Zhejiang · 5yr Gold',ship:'72h',img:'sparkplug',imageUrl:DEMO_PRODUCT_IMAGES[2],usPrice:22.99,euPrice:24.99},
    {n:'Toyota Shock Absorber Rear Pair',p:28.00,u:'/ pair',moq:50,sold:'1.1k',r:4.5,sup:'Hebei · 4yr Gold',ship:'7days',img:'shock',imageUrl:DEMO_PRODUCT_IMAGES[3],usPrice:69.99,euPrice:74.99}
  ]
};

function stableHash(s){
  var h = 0, text = String(s || '');
  for(var i=0;i<text.length;i++) h = ((h << 5) - h + text.charCodeAt(i)) | 0;
  return Math.abs(h);
}
function genProducts(q){
  if(mockDB[q]) return mockDB[q];
  var h = stableHash(q);
  var base = 1 + (h % 500) / 100;
  var names = [
    q+' — Factory Direct Wholesale Grade A',
    q+' Premium Quality OEM Available',
    q+' Best Price Free Sample MOQ Low',
    q+' Custom Logo Accept Fast Shipping'
  ];
  return names.map(function(n,i){
    var p = Number((base + i * 1.35).toFixed(2));
    return { n:n, p:p, u:'/ pcs', moq:[100,50,200,30][i], sold:['2.4k','1.8k','3.6k','980'][i], r:[4.7,4.8,4.6,4.9][i], sup:['Guangdong · Example supplier','Zhejiang · Example supplier','Shandong · Example supplier','Jiangsu · Example supplier'][i], ship:['48h','72h','5days','48h'][i], imageUrl:DEMO_PRODUCT_IMAGES[(h+i)%DEMO_PRODUCT_IMAGES.length], usPrice:Number((p*8.5).toFixed(2)), euPrice:Number((p*9.2).toFixed(2)) };
  });
}

function safeProductUrl(url){
  /* 空值/非字符串直接判定无效 —— new URL('', location.href) 会返回当前页地址,必须挡住 */
  if(!url || typeof url !== 'string') return '';
  url = url.trim();
  if(!url || url === 'undefined' || url === 'null') return '';
  try{
    var u = new URL(url, location.href);
    return /^https?:$/.test(u.protocol) ? u.href : '';
  }catch(e){ return ''; }
}
function getHostname(url){
  try{ return new URL(url).hostname.replace(/^www\./,'').toLowerCase(); }catch(e){ return ''; }
}
/* 售卖站白名单 —— Self Purchase 只能跳到真正在卖货的站。
   原来不限域名,搜索返回什么就跳什么,用户点"自己购买"被带到
   merriam-webster 词典页 / bestbuy 首页 / wikipedia —— 完全没法用。
   前端也做一道校验:不在名单里的链接,Self Purchase 直接拒绝并提示,
   不给用户"点了没反应"或"跳到垃圾站"的体验。 */
var SELLING_HOST_LIST = [
  /* 中国供应商 */
  'alibaba.com','1688.com','made-in-china.com','globalsources.com','aliexpress.com',
  'dhgate.com','chinagoods.com','yiwugo.com','hc360.com','ccteg.com','cngood.com',
  'gongchang.com','taobao.com','tmall.com','jd.com','pinduoduo.com','yangkeduo.com',
  /* 美国 */
  'amazon.com','ebay.com','walmart.com','etsy.com','homedepot.com','lowes.com',
  'target.com','costco.com','aliexpress.us','newegg.com','besthbuy.com','wayfair.com',
  'overstock.com','temu.com',
  /* 欧洲 */
  'amazon.co.uk','amazon.de','amazon.fr','amazon.it','amazon.es','amazon.nl','amazon.pl',
  'amazon.se','amazon.ie','amazon.com.be','ebay.co.uk','ebay.de','ebay.fr','ebay.it',
  'ebay.es','ebay.nl','allegro.pl','leboncoin.fr','marktplaats.nl','idealo.de','otto.de',
  'kaufland.de','cdiscount.fr','fnac.com','mediamarkt.de','bol.com','emag.ro',
  'aliexpress.pl','walmart.de','argos.co.uk','johnlewis.com','currys.co.uk','gumtree.com',
  'ebay.co.nz','ebay.com.au'
];
/* 明确不是售卖站的域名(词典/百科/社交/政府/论坛) */
var BLOCKED_HOST_RE = [
  /(^|\.)wikipedia\.org$/,/(^|\.)wikimedia\.org$/,/(^|\.)merriam-webster\.com$/,
  /(^|\.)dictionary\.com$/,/(^|\.)dict\.cn$/,/(^|\.)wikiwand\.com$/,
  /(^|\.)facebook\.com$/,/(^|\.)instagram\.com$/,/(^|\.)twitter\.com$/,
  /(^|\.)x\.com$/,/(^|\.)pinterest\./,/(^|\.)reddit\.com$/,/(^|\.)quora\.com$/,
  /(^|\.)youtube\.com$/,/(^|\.)linkedin\.com$/,/(^|\.)tiktok\.com$/,
  /(^|\.)medium\.com$/,/(^|\.)blogspot\./,/(^|\.)wordpress\.com$/,
  /(^|\.)apps\.apple\.com$/,/(^|\.)play\.google\.com$/,
  /(^|\.)google\.com$/,/(^|\.)bing\.com$/,/(^|\.)duckduckgo\.com$/,
  /(^|\.)gov$/,/(^|\.)gov\.[a-z]{2}$/,/(^|\.)edu$/,/(^|\.)ac\.uk$/,
  /(^|\.)stackoverflow\.com$/,/(^|\.)tradefairdates\.com$/,/(^|\.)diysolarforum\.com$/,
  /(^|\.)globalspec\.com$/,/(^|\.)alibaba\.com\/$/
];
/* URL 路径层面的"非商品页"过滤:登录页 / 百科页 / 购买指南页跳过去也买不到东西 */
var NON_PRODUCT_PATH_RE = [
  /\/login(\.html?|\/)?$/i, /\/signin(\.html?|\/)?$/i, /\/signin\b/i,
  /\/register(\.html?|\/)?$/i, /\/signup(\.html?|\/)?$/i, /\/join(\/)?$/i,
  /\/logout(\.html?|\/)?$/i,
  /\/cart(\/)?$/i, /\/checkout(\/)?$/i, /\/account(\/)?$/i, /\/my\/?$/i,
  /\/help(\/)?$/i, /\/contact(\-us)?(\.html?|\/)?$/i, /\/about(\-us)?(\.html?|\/)?$/i,
  /\/privacy(\.html?|\/)?$/i, /\/terms(\.html?|\/)?$/i, /\/policy(\/)?$/i,
  /\/blog(\/)?$/i, /\/news(\/)?$/i, /\/press(\/)?$/i,
  /-Definition-/i, /\/definition\//i, /\/wiki\//i,
  /\/buyingguides?\//i, /\/guide(\/)?$/i, /\/how-to-/i, /\/insights?\//i
];
function isProductLikeUrl(url){
  var u = safeProductUrl(url);
  if(!u) return false;
  var m = String(u).match(/^https?:\/\/[^/]+(\/[^?#]*)(\?[^#]*)?/i);
  var path = (m && m[1]) || '/';
  var search = (m && m[2]) || '';
  var segs = path.split('/').filter(Boolean);
  if(segs.length === 0) return false;                       /* 首页 */
  if(segs.length === 1 && path.charAt(path.length-1) === '/') return false;  /* 频道页 */
  /* Amazon 频道页:/b 结尾但没有 node=/k=/rh= 参数 = 空壳页。
     带 node= 的是真实类目页(能看到商品),放行。 */
  if(/(^|\/)(b|s|gp\/top-sellers)$/i.test(path) && !/(node|k|rh|me|field-keywords)=/i.test(search)) return false;
  for(var i=0;i<NON_PRODUCT_PATH_RE.length;i++){
    if(NON_PRODUCT_PATH_RE[i].test(path)) return false;
  }
  return true;
}
function isSellingUrl(url){
  var h = getHostname(url);
  if(!h) return false;
  for(var i=0;i<BLOCKED_HOST_RE.length;i++){
    if(BLOCKED_HOST_RE[i].test(h)) return false;
  }
  for(var j=0;j<SELLING_HOST_LIST.length;j++){
    var d = SELLING_HOST_LIST[j];
    if(h === d || h.slice(-(d.length+1)) === '.'+d) return true;
  }
  return false;
}
/* 完整准入:域名白名单 + 路径确实是商品/供应商页 */
function isSellingProductPage(url){
  return isSellingUrl(url) && isProductLikeUrl(url);
}
function classifyProductSource(url){
  var host = getHostname(url);
  if(host === 'amazon.com' || host.endsWith('.amazon.com')) return {key:'amazon_us', label:'Amazon US', cls:'amazon'};
  if(/^amazon\.(co\.uk|de|fr|it|es|nl|se|pl|ie)$/.test(host) || host.indexOf('.amazon.') >= 0) return {key:'amazon_eu', label:'Amazon Europe', cls:'amazon'};
  if(host === 'alibaba.com' || host.endsWith('.alibaba.com')) return {key:'alibaba', label:'Alibaba', cls:'china'};
  if(host === '1688.com' || host.endsWith('.1688.com')) return {key:'1688', label:'1688', cls:'china'};
  if(host === 'made-in-china.com' || host.endsWith('.made-in-china.com') || host === 'globalsources.com' || host.endsWith('.globalsources.com')) return {key:'china_supplier', label:'China Supplier', cls:'china'};
  if(host === 'aliexpress.com' || host.endsWith('.aliexpress.com')) return {key:'aliexpress', label:'AliExpress', cls:'china'};
  if(host === 'ebay.com' || host.endsWith('.ebay.com')) return {key:'ebay_us', label:'eBay US', cls:'amazon'};
  if(/^ebay\.(co\.uk|de|fr|it|es|nl)$/.test(host)) return {key:'ebay_eu', label:'eBay Europe', cls:'amazon'};
  if(host === 'walmart.com' || host.endsWith('.walmart.com')) return {key:'walmart', label:'Walmart', cls:'amazon'};
  return {key:'web', label:'Web result', cls:'web'};
}
function shortenProductDescription(text, max){
  var clean = String(text || '').replace(/\s+/g,' ').trim();
  if(!clean) return 'Supplier listing found. Open the source page for verified details.';
  var parts = clean.split(/(?<=[.!?。！？])\s+/).slice(0,2).join(' ');
  var out = parts || clean;
  max = max || 120;
  return out.length > max ? out.slice(0,max-1).trim() + '…' : out;
}
/* 图片策略:只用真实来源图。拿不到真实图就显示占位字母,
   绝不回落到无关的演示图(那会造成"图片和产品对不上"的错觉)。 */
function sourceImage(raw, fallbackIndex){
  var candidates = [raw && raw.imageUrl, raw && raw.image, raw && raw.thumbnail, raw && raw.metadata && raw.metadata.image];
  for(var i=0;i<candidates.length;i++) if(safeProductUrl(candidates[i])) return safeProductUrl(candidates[i]);
  return '';
}
function examplePrices(seed, raw){
  var h = stableHash(seed);
  var china = raw && raw.p != null ? Number(raw.p) : Number((0.85 + (h % 600) / 100).toFixed(2));
  return {
    china: Number(china.toFixed(2)),
    us: raw && raw.usPrice != null ? Number(raw.usPrice) : Number((china * (7.5 + (h % 30)/10)).toFixed(2)),
    eu: raw && raw.euPrice != null ? Number(raw.euPrice) : Number((china * (8.2 + (h % 25)/10)).toFixed(2))
  };
}
function mockSearchUrl(q, i){
  /* demo 数据没有真实商品页 → 指向 1688 / Alibaba / Made-in-China / AliExpress
     的关键词搜索结果页,这样 Self Purchase 跳出去是"相关商品列表"。
     ⚠️ 原来第 4 个目标是 google.com/search —— 那不是售卖站,
     点"自己购买"跳过去是搜索结果页,毫无意义,而且会被白名单拦掉。
     现在全部换成真正的 B2B 售卖站。 */
  var kw = encodeURIComponent(q + ' wholesale');
  var targets = [
    'https://s.1688.com/selloffer/offer_search.htm?keywords=' + kw,
    'https://www.alibaba.com/trade/search?SearchText=' + kw,
    'https://www.made-in-china.com/productdirectory.do?word=' + kw,
    'https://www.aliexpress.com/w/wholesale-' + encodeURIComponent(q.toLowerCase().replace(/\s+/g,'-')) + '.html'
  ];
  return targets[(i || 0) % targets.length];
}
function normalizeMockProduct(pr, q, index){
  /* demo 数据的 URL 由 mockSearchUrl 轮换生成(1688/Alibaba/Made-in-China/AliExpress),
     所以来源标签必须按实际 URL 判定,不能一律写 1688。 */
  var u = safeProductUrl(pr.url) || mockSearchUrl(q, index);
  var src = classifyProductSource(u);
  var prices = examplePrices(pr.n || q, pr);
  return {
    title:pr.n || q,
    shortDescription:shortenProductDescription(pr.description || (pr.n + ' from a China wholesale supplier. Verify specifications before purchase.'), 110),
    imageUrl:sourceImage(pr,index), imageAlt:pr.n || q, url:u, domain:getHostname(u) || '1688.com',
    sourceKey:src.key, sourceLabel:src.label, sourceClass:src.cls,
    supplierName:pr.sup || 'China supplier details available on the supplier page', supplierLocation:'China',
    chinaExamplePrice:prices.china, usExamplePrice:prices.us, euExamplePrice:prices.eu,
    unit:pr.u || '/ pcs', moq:pr.moq || null, rating:pr.r || null, score:1, isLiveResult:false, priceStatus:'example',
    raw:pr
  };
}
function normalizeLiveProduct(raw, index){
  /* Worker 已按域名分组并给出 sourceKey/sourceLabel,优先用它;
     老版本 Worker 没返回时才回退到前端自己的 classifyProductSource。 */
  var src = (raw.sourceKey && SEARCH_SOURCE_META[raw.sourceKey])
    ? {key:raw.sourceKey, label:raw.sourceLabel || SEARCH_SOURCE_META[raw.sourceKey].label, cls:raw.sourceClass || SEARCH_SOURCE_META[raw.sourceKey].cls}
    : classifyProductSource(raw.url);
  var prices = examplePrices(raw.title || raw.url, raw);
  var supplier = raw.supplier || raw.supplierName || '';
  if(!supplier) supplier = src.key === 'china_supplier' || src.key === 'alibaba' || src.key === '1688' ? 'China supplier details require verification' : 'China supplier info: check Alibaba / 1688';
  return {
    title:raw.title || 'Product listing',
    shortDescription:shortenProductDescription(raw.snippet || raw.text, 110),
    imageUrl:sourceImage(raw,index), imageAlt:raw.title || 'Product image', url:safeProductUrl(raw.url), domain:getHostname(raw.url),
    imageSource:raw.imageSource || '',
    sourceKey:src.key, sourceLabel:src.label, sourceClass:src.cls,
    supplierName:supplier, supplierLocation:raw.supplierLocation || 'Verify supplier location',
    chinaExamplePrice:prices.china, usExamplePrice:prices.us, euExamplePrice:prices.eu,
    unit:raw.unit || '/ pcs', moq:raw.moq || null, rating:raw.rating || null, score:raw.score || 0, isLiveResult:true, priceStatus:'example', raw:raw
  };
}
function parseExaResults(data){
  if(!data || !data.results || !data.results.length) return [];
  return data.results.map(function(r, index){
    return normalizeLiveProduct({
      title:r.title || 'Product', url:r.url || '', snippet:r.text || r.snippet || '', score:r.score || 0,
      imageUrl:r.imageUrl || r.image || r.thumbnail || '',
      thumbnail:r.thumbnail || '',
      imageSource:r.imageSource || '',
      /* source 在新 Worker 里是"站点分组名"(Alibaba/Amazon US…),
         不是供应商名 —— 别再塞进 supplier 字段,那会显示成
         "China supplier: Alibaba" 这种怪东西。 */
      sourceKey:r.sourceKey || '', sourceLabel:r.sourceLabel || '', sourceClass:r.sourceClass || '',
      supplier:'', rating:r.rating, moq:r.moq
    }, index);
  }).filter(function(r){ return !!r.url; });
}
function setSourceSummary(products, mode){
  var counts = {};
  products.forEach(function(p){ counts[p.sourceKey] = (counts[p.sourceKey] || 0) + 1; });
  var labels = Object.keys(counts).map(function(k){ return (SEARCH_SOURCE_META[k] || {label:k}).label + ' ' + counts[k]; });
  var el = document.getElementById('srSourceSummary');
  if(el) el.textContent = mode === 'demo' ? 'Demo sources' : (labels.length ? labels.join(' · ') : 'Web results');
}
function productAction(index, action){
  var p = searchProducts[index];
  if(!p) return;
  if(action === 'self') selfPurchase(p);
  else openExaInquiry(p);
}
function productInitial(title){
  var t = (title || '').replace(/^[^A-Za-z0-9\u4e00-\u9fff]+/,'');
  return t.charAt(0).toUpperCase() || '?';
}
/* 第三方商品图统一经 Worker 的 /api/img 代理:
   ① 站点防盗链检查 Referer → 代理会带上图片所在站的 Referer;
   ② https 页面加载 http 图片被浏览器按混合内容挡掉 → 代理后统一 https;
   ③ 部分 CDN 拒绝 no-referrer 请求 → 代理后由 Worker 正常发请求。 */
function proxyProductImage(url){
  if(!url) return '';
  if(/^data:/i.test(url) || url.indexOf('/api/img') > -1) return url;
  try{ if(new URL(url, location.href).hostname === location.hostname) return url; }catch(e){}
  return apiBase() + '/api/img?url=' + encodeURIComponent(url);
}
/* 图片失败:先退回原始地址再试一次(兼容尚未部署 /api/img 的旧 Worker),
   仍失败才显示首字母占位,避免出现一排空白方块。 */
function productImgError(img){
  var orig = img.getAttribute('data-orig-src') || '';
  if(orig && !img.getAttribute('data-retried')){
    img.setAttribute('data-retried','1');
    img.src = orig;
    return;
  }
  img.remove();
  var n = img.nextElementSibling;
  if(n) n.style.display = 'flex';
}
function productImageHtml(p){
  var original = safeProductUrl(p.imageUrl);
  var imageUrl = proxyProductImage(original);
  var listingUrl = safeProductUrl(p.url);
  var initial = productInitial(p.title);
  var fallbackHtml = '<div class="sr-image-fallback"><span style="font-size:28px;font-weight:800;color:var(--navy);opacity:.7">'+escapeHtml(initial)+'</span></div>';
  var media = imageUrl
    ? '<div class="sr-img-wrap"><img src="'+escapeHtml(imageUrl)+'" data-orig-src="'+escapeHtml(original)+'" loading="lazy" referrerpolicy="no-referrer" alt="'+escapeHtml(p.imageAlt || p.title)+'" onerror="productImgError(this)">'+fallbackHtml.replace('class="sr-image-fallback"','class="sr-image-fallback" style="display:none"')+'</div>'
    : fallbackHtml;
  return listingUrl
    ? '<a class="sr-product-image-link" href="'+escapeHtml(listingUrl)+'" target="_blank" rel="noopener noreferrer" aria-label="Open '+escapeHtml(p.title || 'product listing')+'">'+media+'</a>'
    : media;
}
function renderSourcePrice(p){
  return '<div class="sr-price-grid">'
    + '<span><b>China</b> example: ' + fmtMoney(p.chinaExamplePrice.toFixed(2))+' '+escapeHtml(p.unit)+'</span>'
    + '<span><b>US</b> example: ' + fmtMoney(p.usExamplePrice.toFixed(2))+' '+escapeHtml(p.unit)+'</span>'
    + '<span><b>EU</b> example: €'+p.euExamplePrice.toFixed(2)+' '+escapeHtml(p.unit)+'</span>'
    + '</div>';
}
function renderProductCard(p, index, isBest){
  var priceNote = p.priceStatus === 'example' ? '<span class="sr-example-badge">Example prices</span>' : '<span class="sr-example-badge">Quote required</span>';
  var supplier = p.supplierName || 'Supplier details unavailable';
  var safeTitle = escapeHtml(p.title);
  var listingUrl = safeProductUrl(p.url);
  var listingLink = listingUrl ? '<a class="sr-source-link" href="'+escapeHtml(listingUrl)+'" target="_blank" rel="noopener noreferrer">Open listing ↗</a>' : '';
  var titleHtml = listingUrl ? '<a href="'+escapeHtml(listingUrl)+'" target="_blank" rel="noopener noreferrer">'+safeTitle+'</a>' : safeTitle;
  /* 图片来源角标:让用户知道这张图来自哪个真实站点,可点击核实 */
  var imgCredit = p.imageSource ? '<a class="sr-img-credit" href="'+escapeHtml(listingUrl||('#'))+'" target="_blank" rel="noopener noreferrer" title="Image source">📷 '+escapeHtml(p.imageSource)+'</a>' : '';
  /* 只有真正的售卖站商品页才给"自己购买"按钮 —— 跳到词典/百科/登录页等于废了 */
  var canSelf = listingUrl && isSellingProductPage(listingUrl);
  var selfBtn = canSelf
    ? '<button class="sr-btn sr-btn-self" onclick="productAction('+index+',\'self\')">Self Purchase</button>'
    : '<button class="sr-btn sr-btn-self" disabled title="该来源不是售卖网站,请用 OKAD Assisted 报价" style="opacity:.45;cursor:not-allowed">Self Purchase</button>';
  return '<div class="sr-card'+(isBest ? ' sr-best' : '')+'">'
    + '<div class="sr-card-main">'
      + '<div class="sr-img">'+productImageHtml(p)+imgCredit+'</div>'
      + '<div class="sr-info">'
        + '<div class="si-name">'+titleHtml+'</div>'
        + '<div><span class="sr-source-pill '+escapeHtml(p.sourceClass || 'web')+'">'+escapeHtml(p.sourceLabel || 'Web result')+'</span>'+listingLink+'</div>'
        + '<div class="sr-desc">'+escapeHtml(p.shortDescription)+'</div>'
        + '<div class="sr-supplier"><b>China supplier:</b> '+escapeHtml(supplier)+'</div>'
        + renderSourcePrice(p) + priceNote
      + '</div>'
    + '</div>'
    + '<div class="sr-card-actions">'
      + selfBtn
      + '<button class="sr-btn sr-btn-okad" onclick="productAction('+index+',\'okad\')">OKAD Assisted</button>'
    + '</div>'
    + '<button class="sr-btn sr-btn-quote" onclick="wizFromProductByIndex('+index+')">💰 Get shipping quote for this</button>'
  + '</div>';
}
function renderSearchResults(products, q, options){
  var t = i18n[curLang];
  var body = document.getElementById('srBody');
  searchProducts = products || [];
  setSourceSummary(searchProducts, options.mode);
  var html = '<div class="sr-meta"><span>'+searchProducts.length+' '+t.sr_results+' · <span class="src '+(options.mode === 'demo' ? 'demo' : '')+'">● '+(options.mode === 'demo' ? 'Demo data' : 'Live web search')+'</span></span><span>'+t.sr_updated+': just now</span></div>';
  html += '<div class="sr-sort"><button class="on" onclick="srSort(this,\'best\')">'+t.sr_sort_best+'</button><button onclick="srSort(this,\'price\')">'+t.sr_sort_price+'</button><button onclick="srSort(this,\'rate\')">'+t.sr_sort_rate+'</button></div>';
  html += '<div class="sr-ai-summary"><div class="as-title"><span class="b">AI</span> '+t.sr_ai_title+'</div>';
  html += '<div class="as-row"><span>Sources found</span><b>'+searchProducts.length+'</b></div>';
  html += '<div class="as-row"><span>Price comparison</span><b style="color:var(--orange)">US · EU · China examples</b></div></div>';
  html += '<div class="sr-results-list">';
  searchProducts.forEach(function(p,i){ html += renderProductCard(p,i,i===0); });
  html += '</div>';
  html += '<div class="sr-disclaimer">'+escapeHtml(t.sr_disclaimer)+' </div>';
  body.innerHTML = html;
}
var homeSearchMode = 'products';
function setHomeSearchMode(mode){
  homeSearchMode = mode === 'track' ? 'track' : 'products';
  var tracking = homeSearchMode === 'track';
  var productsButton = document.getElementById('homeModeProducts');
  var trackButton = document.getElementById('homeModeTrack');
  var input = document.getElementById('searchInput');
  var label = document.getElementById('homeSearchLabel');
  if(productsButton) productsButton.setAttribute('aria-pressed', String(!tracking));
  if(trackButton) trackButton.setAttribute('aria-pressed', String(tracking));
  if(input){
    input.placeholder = tracking ? 'Enter tracking number' : 'e.g. Toyota Spare Parts';
    input.setAttribute('aria-label', tracking ? 'Enter tracking number' : 'Search Chinese suppliers');
  }
  if(label) label.textContent = tracking ? 'Track your shipment' : 'Search Chinese suppliers';
}
function runHomeSearch(){
  var input = document.getElementById('searchInput');
  var query = input ? input.value.trim() : '';
  if(!query) return;
  if(homeSearchMode !== 'track'){
    doSearch();
    return;
  }
  var trackInput = document.getElementById('trackInput');
  if(!trackInput) return;
  trackInput.value = query;
  showPage('trackPage');
  setTimeout(function(){
    if(trackInput.value.trim() === query) doTrack();
  }, 260);
}
var lastSearchProducts = [];
function doSearch(){
  var q = document.getElementById('searchInput').value.trim();
  if(!q) return;
  var requestId = ++searchRequestId;
  track('search', {query:q});
  document.getElementById('srPage').classList.add('show');
  document.getElementById('srQuery').textContent = q;
  var sourceEl = document.getElementById('srSourceSummary'); if(sourceEl) sourceEl.textContent = 'Searching sources...';
  document.getElementById('srBody').innerHTML = '<div class="empty-state" style="padding:30px 16px"><div style="width:60px;height:60px;margin:0 auto 12px;border:3px solid var(--orange-l);border-top-color:var(--orange);border-radius:50%;animation:spin 1s linear infinite"></div><div class="empty-title" style="color:var(--orange)">Searching Alibaba, 1688 and China suppliers…</div><div class="empty-sub">'+escapeHtml(q)+'</div></div>';
  /* prompt 只保留采购意图词。之前追加 "Amazon US Amazon Europe Alibaba 1688 China manufacturer"
     会让搜索引擎把 "Amazon Europe" 当成地名 → 结果标题变成 "Europe"、链接指向维基百科。
     这里改成不含地名的通用采购词,让搜索结果始终落在商品/供应商页上。
     ⚠️ "buy" 也去掉了:实测 "phone accessories ... buy" 会把
     merriam-webster.com/dictionary/buy(词典释义页)排到第一 ——
     那是"自己购买跳过去全是错网站"的直接来源。
     Worker 端会按站点分组并行查(产品词+站点名)并做域名白名单过滤。 */
  var searchPrompt = q + ' wholesale supplier manufacturer';
  fetch(apiBase() + '/api/search', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query:searchPrompt,numResults:12})})
    .then(function(r){if(!r.ok) throw new Error('proxy '+r.status);return r.json();})
    .then(function(data){
      if(requestId !== searchRequestId) return;
      var results = parseExaResults(data);
      /* 只接受真正的售卖站商品页链接;Worker 已过滤一遍,这里再兜一次,
         防止任何漏网结果把用户带到词典/百科/登录页 */
      results = results.filter(function(p){ return isSellingProductPage(p.url); });
      if(results.length) renderExaResults(results,q,true); else renderMockResults(q);
    })
    .catch(function(){ if(requestId === searchRequestId) renderMockResults(q); });
}
function renderExaResults(results, q, live){ renderSearchResults(results, q, {mode: live ? 'live' : 'demo'}); }
function renderMockResults(q){
  var products = genProducts(q).map(function(pr,i){ return normalizeMockProduct(pr,q,i); });
  renderSearchResults(products,q,{mode:'demo'});
}
function srSort(btn,type){
  document.querySelectorAll('.sr-sort button').forEach(function(b){b.classList.remove('on');});
  btn.classList.add('on');
  var sorted = searchProducts.slice();
  if(type === 'price') sorted.sort(function(a,b){return a.chinaExamplePrice-b.chinaExamplePrice;});
  else if(type === 'rate') sorted.sort(function(a,b){return (b.rating||0)-(a.rating||0);});
  else sorted.sort(function(a,b){return b.score-a.score;});
  searchProducts = sorted;
  var body = document.getElementById('srBody');
  var list = body.querySelector('.sr-results-list');
  if(list) list.innerHTML = sorted.map(function(p,i){return renderProductCard(p,i,i===0);}).join('');
}
function closeSearch(){ document.getElementById('srPage').classList.remove('show'); }

/* ===== 采购页(AI Find Goods)搜索 ——
   这两个函数之前只有 onclick 调用、没有实现,点"Search"或按回车会报
   "doProcureSearch is not defined"。这里接上主搜索的同一套逻辑:
   采购页输入 → 复用 doSearch → 结果显示在 srPage 浮层里。 */
function doProcureSearch(){
  var inp = document.getElementById('procureInput');
  var mainInp = document.getElementById('searchInput');
  var q = (inp && inp.value || '').trim();
  if(!q){ if(inp) inp.focus(); return; }
  /* 把关键词同步到主搜索框,再走统一搜索流程 */
  if(mainInp) mainInp.value = q;
  pushProcureHistory(q);
  /* 采购页是浮层,搜索结果浮层要盖在上面 → 先关掉采购页 */
  try{ hidePage('procurePage'); }catch(e){}
  doSearch();
}
/* 快捷标签(Phone / Solar / Fitness / Auto) */
function quickProcure(keyword){
  var inp = document.getElementById('procureInput');
  if(inp) inp.value = keyword;
  doProcureSearch();
}

/* 采购页最近搜索历史(之前只有 showPage('procurePage') 调用、没实现,
   打开采购页会在 100ms 后抛 "showProcureHistory is not defined") */
function showProcureHistory(){
  var container = document.getElementById('procureHistory');
  var list = document.getElementById('procureHistoryList');
  if(!container || !list) return;
  try{
    var history = JSON.parse(localStorage.getItem('okad_procure_history') || '[]');
    if(!history.length){ container.style.display = 'none'; return; }
    list.innerHTML = history.slice(0,8).map(function(k){
      return '<div onclick="document.getElementById(\'procureInput\').value=' + JSON.stringify(String(k)) + ';doProcureSearch()"'
        + ' style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:var(--bg);border:1px solid var(--border);border-radius:10px;cursor:pointer">'
        + '<span style="font-size:13px;font-weight:600;color:var(--navy)">🔍 ' + escapeHtml(String(k)) + '</span>'
        + '<span style="font-size:12px;color:var(--orange)">→</span>'
        + '</div>';
    }).join('');
    container.style.display = 'block';
  }catch(e){ container.style.display = 'none'; }
}
/* 记录采购页搜索词 */
function pushProcureHistory(q){
  try{
    var h = JSON.parse(localStorage.getItem('okad_procure_history') || '[]');
    h = h.filter(function(x){ return x !== q; });
    h.unshift(q);
    localStorage.setItem('okad_procure_history', JSON.stringify(h.slice(0,20)));
  }catch(e){}
}

/* Self Purchase — jump to source page, no OKAD service fee */
function selfPurchase(r){
  var url = safeProductUrl(r.url);
  /* 没有可跳转的源链接 → 直接退回代购表单,不要静默失败 */
  if(!url){
    toast('Supplier link unavailable. Please use OKAD Assisted for a quote.','#ef4444');
    return;
  }
  /* 白名单 + 路径校验:必须是"能直接看商品"的售卖站页面。
     之前不校验,搜索返回词典页/首页也会照跳,用户点"自己购买"
     落到 merriam-webster 这种页面上 —— 这是"跳过去全是错网站"的直接原因。 */
  if(!isSellingProductPage(url)){
    toast('该来源不是可购买商品的销售网站 — 请改用 OKAD Assisted 报价','#ef4444',4000);
    return;
  }
  track('self_purchase_click',{title:r.title,domain:r.domain,url:url,source:r.sourceLabel||''});
  var geo = null; try{geo=JSON.parse(localStorage.getItem('okad_geo')||'null');}catch(e){}
  var inquiries = JSON.parse(localStorage.getItem('okad_inquiries')||'[]');
  inquiries.push({id:'SELF-'+Date.now().toString(36).toUpperCase(),title:r.title,url:url,domain:r.domain||'',source:r.sourceLabel||'',supplier:r.supplierName||'',priceStatus:r.priceStatus||'example',imageUrl:r.imageUrl||'',note:'Customer chose Self Purchase (no service fee)',type:'self_purchase',status:'Redirected',date:new Date().toISOString(),customer:(currentUser&&currentUser.name)||'Guest',email:(currentUser&&currentUser.email)||'',phone:(currentUser&&currentUser.phone)||'',isGuest:!currentUser,ip:(geo&&geo.ip)||'',geo:(geo&&geo.country)||''});
  try{ localStorage.setItem('okad_inquiries',JSON.stringify(inquiries)); }catch(e){}
  /* 用 location.href 而非 window.open:
     window.open 在异步回调里会被浏览器弹窗拦截,导致点击后停在首页 */
  try{ location.href = url; }
  catch(e){ window.location.assign(url); }
}

/* OKAD Assisted — quote request with source, product image and example prices */
function openExaInquiry(r){
  var sheet=document.getElementById('orderSheet'), t=i18n[curLang];
  var title=escapeHtml(r.title||'Product'), url=safeProductUrl(r.url), source=escapeHtml(r.sourceLabel||r.domain||'Web result');
  var html='<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px"><h2>OKAD Assisted Purchase</h2><button class="modal-close" onclick="closeOrder()">×</button></div>';
  html+='<div class="os-sub">We verify China suppliers, compare market examples, negotiate and arrange shipping.</div>';
  html+='<div class="os-prod"><div class="op-img">'+productImageHtml(r)+'</div><div class="op-info"><div class="op-name">'+title+'</div><div class="op-price" style="font-size:12px;color:var(--mid)">'+source+'</div></div></div>';
  html+='<div style="padding:12px;background:var(--bg);border-radius:10px;margin-bottom:12px;font-size:12px;color:var(--mid);line-height:1.5">'+escapeHtml(r.shortDescription||'Supplier listing found.')+'<br><b>China supplier:</b> '+escapeHtml(r.supplierName||'Details require verification')+'<br>'+renderSourcePrice(r)+(url?'<a href="'+escapeHtml(url)+'" target="_blank" rel="noopener" style="color:var(--blue);text-decoration:underline;font-size:11px">View source page →</a>':'')+'</div>';
  html+='<div style="padding:10px 12px;background:rgba(245,158,11,.08);border-radius:10px;margin-bottom:12px;font-size:12px;color:var(--navy);line-height:1.5"><b>Example prices only:</b> final supplier price and availability must be confirmed. OKAD service fee is 7% of confirmed product cost, minimum GH₵58.</div>';
  html+='<div class="os-qty" style="margin-bottom:12px"><label>Quantity needed</label><div class="os-ctrl"><button onclick="adjExaQty(-1)">−</button><span id="exaQtyShow">1</span><button onclick="adjExaQty(1)">+</button></div></div>';
  /* WhatsApp 必填:代购全靠它联系客户报价,已登录用户预填账号手机号 */
  html+='<div style="padding:12px;background:rgba(37,99,235,.06);border:1.5px solid rgba(37,99,235,.25);border-radius:12px;margin-bottom:12px">'
      + '<div style="font-size:12px;font-weight:800;color:var(--navy);margin-bottom:4px">' + (currentUser ? 'WhatsApp for your quote' : 'How do we reply to you?') + '</div>'
      + '<div style="font-size:11px;color:var(--mid);margin-bottom:9px;line-height:1.5">' + (currentUser ? 'We confirm the supplier price, then send your quote here.' : 'No sign-up needed. Leave WhatsApp or email for your quote.') + '</div>'
      + (currentUser ? '' : '<input id="exaGuestName" type="text" placeholder="Your name" style="width:100%;padding:10px 12px;border:1px solid var(--brd);border-radius:8px;font-family:inherit;font-size:13px;margin-bottom:8px">')
      + '<input id="exaWhatsapp" type="tel" placeholder="WhatsApp number, e.g. +233 5x xxx xxxx" value="' + escapeHtml((currentUser && currentUser.phone) || '') + '" style="width:100%;padding:10px 12px;border:1px solid var(--brd);border-radius:8px;font-family:inherit;font-size:13px">'
      + '</div>';
  html+='<div class="form-field" style="margin-bottom:12px"><label>Your requirements</label><textarea id="exaInquiryMsg" rows="3" placeholder="Specs, target price, deadline" style="font-family:inherit;font-size:13px"></textarea></div>';
  html+='<div class="os-note"><span>💡</span><span>We will contact suppliers and send a confirmed quote within 24–48 hours.</span></div>';
  /* 存当前商品到全局变量,onclick 只传索引 — 避免 JSON.stringify 的双引号破坏 HTML 属性 */
  window._exaInquiryData = { title: r.title||'Product', url: url||'', source: r.sourceLabel||'', supplier: r.supplierName||'', imageUrl: r.imageUrl||'' };
  html+='<button class="btn-primary" onclick="submitExaInquiryFromData()">Submit Assisted Purchase Request →</button>';
  html+='<div style="text-align:center;margin-top:10px"><a href="https://wa.me/233565015533" target="_blank" rel="noopener" style="font-size:12px;color:#25D366;font-weight:600;text-decoration:none">Chat on WhatsApp</a></div>';
  sheet.innerHTML=html; document.getElementById('orderModal').classList.add('show');
}
function adjExaQty(d){var el=document.getElementById('exaQtyShow');if(!el)return;var q=parseInt(el.textContent)+d;if(q<1)q=1;el.textContent=q;}
/* 从全局变量取商品数据并提交(避免 JSON.stringify 双引号破坏 onclick) */
function submitExaInquiryFromData(){
  var d = window._exaInquiryData || {};
  submitExaInquiry(d.title||'Product', d.url||'', d.source||'', d.supplier||'', d.imageUrl||'');
}
function submitExaInquiry(title,url,source,supplier,imageUrl){
  var msg=document.getElementById('exaInquiryMsg'), qtyEl=document.getElementById('exaQtyShow');
  var note=msg?msg.value.trim():'', qty=qtyEl?parseInt(qtyEl.textContent)||1:1, inquiryId='INQ-'+Date.now().toString(36).toUpperCase();
  var gName=document.getElementById('exaGuestName'), gContact=document.getElementById('exaGuestContact');
  var waEl=document.getElementById('exaWhatsapp'), waVal=waEl?waEl.value.trim():'';
  var guestName=gName?gName.value.trim():'', guestContact=waVal||(gContact?gContact.value.trim():'');
  if(!currentUser){if(!guestName||guestName.length<2){toast(T('inq_need_name'),'#ef4444');if(gName)gName.focus();return;}}
  /* WhatsApp / 邮箱必填 —— 后台靠它联系客户报价 */
  if(!guestContact||guestContact.length<6){toast('Please leave your WhatsApp number (or email) so we can send your quote','#ef4444');if(waEl)waEl.focus();return;}
  var ip='',geo=null;try{geo=JSON.parse(localStorage.getItem('okad_geo')||'null');}catch(e){} if(geo&&geo.ip)ip=geo.ip;if(geo&&geo.country)note=(note?note+'\n':'')+'[From '+geo.country+']';
  var waLink=(guestContact&&/^\+?\d[\d\s\-]{7,}$/.test(guestContact))?'https://wa.me/'+guestContact.replace(/\D/g,''):'mailto:'+guestContact;
  var inquiries=JSON.parse(localStorage.getItem('okad_inquiries')||'[]');
  inquiries.push({id:inquiryId,title:title,url:url||'',source:source||'',supplier:supplier||'',imageUrl:imageUrl||'',qty:qty,note:note,type:'okad_assisted',status:'Pending',date:new Date().toISOString(),customer:(currentUser&&currentUser.name)||guestName||'Guest',email:(currentUser&&currentUser.email)||((guestContact||'').indexOf('@')>-1?guestContact:''),phone:(guestContact||'').indexOf('@')>-1?((currentUser&&currentUser.phone)||''):guestContact,isGuest:!currentUser,ip:ip,geo:(geo&&geo.country)||'',contactLink:waLink,fee:'7%',estFee:'7% of confirmed product cost (min GH₵58)'});
  localStorage.setItem('okad_inquiries',JSON.stringify(inquiries)); closeOrder(); closeSearch();
  /* 代购申请 = status:'lead' 的订单,写进 D1 orders 表(后台任意设备可见) */
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      var leadOrder = {
        id: inquiryId,
        type: 'okad_assisted',
        status: 'lead',
        title: title, url: url||'', source: source||'', supplier: supplier||'',
        imageUrl: imageUrl||'', qty: qty, note: note,
        customer: (currentUser&&currentUser.name)||guestName||'Guest',
        email: (currentUser&&currentUser.email)||((guestContact||'').indexOf('@')>-1?guestContact:''),
        phone: (guestContact||'').indexOf('@')>-1?((currentUser&&currentUser.phone)||''):guestContact,
        isGuest: !currentUser, ip: ip, geo: (geo&&geo.country)||'',
        contactLink: waLink, fee: '7%',
        createdAt: Date.now(), statusUpdatedAt: Date.now()
      };
      DB.createOrder(leadOrder).catch(function(e){ console.warn('[lead→orders]', e); });
    }
  }catch(e){ console.warn('[lead order]', e); }
  toast(!currentUser?T('inq_guest_received',{id:inquiryId,contact:guestContact}):T('inq_user_received',{id:inquiryId}),'var(--green)',6000);
}

/* ===== ORDER FLOW ===== */
var currentOrder = null;

function openOrder(pr){
  currentOrder = pr;
  couponDiscount = 0; /* 每个新订单重置优惠券 */
  var t = i18n[curLang];
  var qty = 1; /* 默认 1 件，用户按 + 增加；MOQ 在 hint 中提示 */
  var prodCost = (parseFloat(pr.p) * qty).toFixed(2);
  var sheet = document.getElementById('orderSheet');

  var html = '';
  html += '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">';
  html += '<h2>'+t.order_title+'</h2>';
  html += '<button class="modal-close" onclick="closeOrder()">×</button>';
  html += '</div>';
  html += '<div class="os-sub">'+t.order_sub+'</div>';

  // Product
  html += '<div class="os-prod">';
  var _origImg = safeProductUrl(pr.imageUrl);
  var orderImage = _origImg ? '<img src="'+escapeHtml(proxyProductImage(_origImg))+'" data-orig-src="'+escapeHtml(_origImg)+'" loading="lazy" alt="'+escapeHtml(pr.n || pr.title || 'Product')+'" onerror="productImgError(this)">' : '<div class="sr-image-fallback">No image</div>';
  html += '<div class="op-img">'+orderImage+'</div>';
  html += '<div class="op-info"><div class="op-name">'+pr.n+'</div>';
  html += '<div class="op-price">' + fmtMoney(pr.p)+'<small>'+pr.u+'</small></div></div>';
  html += '</div>';

  // Quantity
  html += '<div class="os-qty"><label>'+t.order_qty+'</label>';
  html += '<div class="os-ctrl"><button onclick="adjQty(-1)">−</button><span id="qtyShow">'+qty+'</span><button onclick="adjQty(1)">+</button></div>';
  html += '</div>';
  /* MOQ hint (默认隐藏) */
  html += '<div id="qtyMOQHint" style="display:none;font-size:11px;color:#f59e0b;margin:-8px 0 12px;padding:6px 10px;background:rgba(245,158,11,.08);border-radius:6px">⚠️ Supplier MOQ is '+pr.moq+' — bulk pricing applies at '+pr.moq+'+ units</div>';

  // Service options
  html += '<div class="os-service"><div class="os-label">'+t.order_service+'</div><div class="os-opts">';
  html += '<div class="os-opt on" data-svc="okad" onclick="selectSvc(this)"><span class="oo-icon">🤖</span><div class="oo-text"><div class="oo-name">'+t.svc_okad+'</div><div class="oo-desc">'+t.svc_okad_d+' · service fee 7%</div></div><div class="oo-price" id="svcOkadPrice">+7%</div></div>';
  html += '<div class="os-opt" data-svc="self" onclick="selectSvc(this)"><span class="oo-icon">✋</span><div class="oo-text"><div class="oo-name">'+t.svc_self+'</div><div class="oo-desc">'+t.svc_self_d+' · OKAD charges GH₵0, no account needed</div></div><div class="oo-price" style="color:var(--green)">'+t.svc_free+'</div></div>';
  html += '</div></div>';

  // Coupon
  html += '<div class="os-qty" id="orderCouponWrap" style="flex-direction:column;align-items:stretch;gap:10px"><label>'+t.order_coupon+'</label>';
  html += '<div style="display:flex;gap:8px"><input type="text" id="couponInput" placeholder="OKAD-NEW10" style="flex:1;border:1.5px solid var(--border);border-radius:10px;padding:11px 12px;font-size:14px;font-family:inherit;outline:none">';
  html += '<button onclick="applyCoupon()" style="background:var(--navy);color:#fff;border:none;padding:0 14px;border-radius:10px;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap">'+t.order_apply+'</button></div>';
  html += '<div id="couponMsg" style="font-size:11px;display:none"></div>';
  html += '</div>';

  // Total
  html += '<div class="os-total"><span class="ot-label">'+t.order_total+'</span><span class="ot-amount" id="orderTotal">' + fmtMoney(prodCost)+'</span></div>';

  // Note
  html += '<div class="os-note" id="orderSvcNote"><span>💡</span><span>'+t.order_note+' <b>Service fee 7% (' + fmtMoney(calcSvcFee(prodCost).toFixed(2)) + ')</b>.</span></div>';

  // Buttons
  html += '<button class="btn-primary" id="orderSubmitBtn" onclick="submitOrder()">'+t.order_btn+'</button>';

  sheet.innerHTML = html;
  document.getElementById('orderModal').classList.add('show');
  applySvcMode();   /* 初始化:默认 OKAD Assisted */
}

function adjQty(d){
  var el = document.getElementById('qtyShow');
  var q = parseInt(el.textContent) + d;
  if(q < 1) q = 1; /* 至少 1 件；MOQ 仅作参考 */
  el.textContent = q;
  updateOrderTotal(); /* 保留优惠券抵扣 */
  /* 提示 MOQ */
  var hint = document.getElementById('qtyMOQHint');
  if(hint){
    if(currentOrder && currentOrder.moq > 1 && q < currentOrder.moq){
      hint.style.display = 'block';
    } else {
      hint.style.display = 'none';
    }
  }
}

function selectSvc(el){
  el.parentElement.querySelectorAll('.os-opt').forEach(function(o){o.classList.remove('on')});
  el.classList.add('on');
  applySvcMode();
}

/* 根据所选购买方式,重算总价 / 按钮 / 说明
   - self:Self Purchase → 商品费归零,OKAD 不收服务费,无需登录,直接跳供应商
   - okad:OKAD Assisted → 商品费 + 7% 服务费,走完整下单流程 */
function applySvcMode(){
  var mode = getSvcMode();
  var totalEl = document.getElementById('orderTotal');
  var btn = document.getElementById('orderSubmitBtn');
  var noteEl = document.getElementById('orderSvcNote');
  var couponWrap = document.getElementById('orderCouponWrap');
  var qty = parseInt((document.getElementById('qtyShow')||{}).textContent) || 1;
  var unit = currentOrder ? parseFloat(currentOrder.p) : 0;
  var goods = (unit * qty);

  if(mode === 'self'){
    if(totalEl){ totalEl.textContent = 'GH₵0'; totalEl.style.color = 'var(--green)'; }
    if(btn){
      btn.textContent = currentOrder && currentOrder.url
        ? '🔗 Go to Supplier — Free, No Login'
        : '🛒 Record My Purchase — Free, No Login';
      btn.style.background = 'var(--green)';
    }
    if(noteEl){
      noteEl.innerHTML = '<span>✅</span><span><b>Zero cost.</b> You buy from the supplier directly and pay them. '
        + 'OKAD charges <b>no service fee</b> and does not require an account. '
        + (currentOrder && currentOrder.url ? 'We will open the supplier page for you — you can also use OKAD for logistics only.' : 'We simply record it so we can help with logistics later if needed.') + '</span>';
    }
    if(couponWrap) couponWrap.style.display = 'none';   /* 没服务费就没必要用优惠券 */
  } else {
    var fee = calcSvcFee(goods);
    var disc = couponDiscount || 0;
    var due = Math.max(0, goods + fee - disc);
    if(totalEl){
      totalEl.textContent = fmtMoney(due.toFixed)(2);
      totalEl.style.color = 'var(--orange)';
    }
    if(btn){
      btn.textContent = i18n[curLang].order_btn || 'Confirm Order → Ship with OKAD';
      btn.style.background = '';
    }
    if(noteEl){
      noteEl.innerHTML = '<span>💡</span><span>' + i18n[curLang].order_note + ' <b>Service fee 7% ('
        + fmtMoney(fee.toFixed)(2) + ')</b>.</span>';
    }
    if(couponWrap) couponWrap.style.display = '';
  }
}

/* 读取当前选中的购买方式 */
function getSvcMode(){
  var on = document.querySelector('.os-opt.on');
  if(!on) return 'okad';
  return (on.getAttribute('data-svc') === 'self') ? 'self' : 'okad';
}

function submitOrder(){
  /* Self Purchase:免费、无需登录、不建订单,直接跳供应商 */
  if(getSvcMode() === 'self'){
    var m = currentOrder || {};
    track('self_purchase_order', { product: m.n, url: m.url || '' });
    var geo = null;
    try{ geo = JSON.parse(localStorage.getItem('okad_geo')||'null'); }catch(e){}
    var list = JSON.parse(localStorage.getItem('okad_inquiries')||'[]');
    list.push({
      id: 'SELF-' + Date.now().toString(36).toUpperCase(),
      title: m.n || 'Product',
      url: m.url || '',
      domain: m.domain || '',
      qty: parseInt((document.getElementById('qtyShow')||{}).textContent) || 1,
      note: 'Self Purchase from order sheet — Free, no service fee, no account required',
      type: 'self_purchase',
      status: 'Redirected',
      date: new Date().toISOString(),
      customer: (currentUser && currentUser.name) || 'Guest',
      email: (currentUser && currentUser.email) || '',
      phone: (currentUser && currentUser.phone) || '',
      isGuest: !currentUser,
      ip: (geo && geo.ip) || '',
      geo: (geo && geo.country) || ''
    });
    try{ localStorage.setItem('okad_inquiries', JSON.stringify(list)); }catch(e){}

    closeOrder();
    closeSearch();
    toast('✅ Free — no service fee, no account needed. Opening supplier…', 'var(--green)', 4000);
    var goUrl = m.url ? safeProductUrl(m.url) : '';   /* 挡住 "undefined" 字面量 → 避免跳到 /undefined */
    if(goUrl) setTimeout(function(){ window.open(goUrl, '_blank'); }, 600);
    return;
  }

  /* OKAD Assisted 走完整流程,需登录 + KYC */
  if(typeof checkKycOrBlock === 'function' && !checkKycOrBlock()) return;

  var t = i18n[curLang];
  var orderId = 'ORD-' + Date.now().toString(36).toUpperCase();
  var svcQty = parseInt((document.getElementById('qtyShow')||{}).textContent) || 1;
  var svcGoods = ((currentOrder ? parseFloat(currentOrder.p) : 0) * svcQty) || 0;
  var svcFee = calcSvcFee(svcGoods);
  var order = {
    id: orderId,
    status: 'Pending',
    date: new Date().toISOString(),
    customer: (currentUser && currentUser.name) || 'Guest',
    email: (currentUser && currentUser.email) || '',
    phone: (currentUser && currentUser.phone) || '',
    product: (currentOrder && currentOrder.n) || (document.getElementById('ordProduct') ? document.getElementById('ordProduct').value : ''),
    /* 代购必须保留商品来源链接:后台接单后要照着这个链接去供应商处采购。
       之前只存了商品名,没存 url → 后台「找不到链接」。 */
    productUrl: safeProductUrl(currentOrder && currentOrder.url) || '',
    qty: svcQty,
    serviceMode: 'okad_assisted',
    serviceFee: Number(svcFee.toFixed(2)),
    serviceFeePct: 7,
    goodsAmount: Number(svcGoods.toFixed(2)),
    couponDiscount: couponDiscount || 0,
    route: document.getElementById('ordRoute') ? document.getElementById('ordRoute').value : 'Shenzhen → Tema',
    method: document.getElementById('ordMethod') ? document.getElementById('ordMethod').value : 'sea',
    wt: document.getElementById('ordWt') ? parseFloat(document.getElementById('ordWt').value) || 0 : 0,
    vol: document.getElementById('ordVol') ? parseFloat(document.getElementById('ordVol').value) || 0 : 0,
    quote: 0,
    cost: 0,
    profit: 0,
    paymentMethod: '',
    paymentProof: '',
    notes: ''
  };

  /* 保存到 localStorage */
  var orders = getOrders();
  orders.push(order);
  saveOrders(orders);

  /* 同步到云端 */
  if(DB && DB.cfg){
    DB.upsert('orders', order).catch(function(){});
  }

  closeOrder();
  closeSearch();

  /* 显示成功提示 */
  toast('✓ Order submitted! ID: ' + orderId + ' · Service fee 7% (' + fmtMoney(svcFee.toFixed(2)) + '). We will send you a quote within 24 hours.', 'var(--green)', 4500);

  /* 切换到订单页
     Pay tab 用的是 showPage('payPage') 浮层(不是 switchTab 的面板),
     原来这里调 switchTab(...,'pay') 会命中不到正确的 tab,导致页面不跳转。 */
  setTimeout(function(){
    try{ showPage('payPage'); }catch(e){ switchTab(null, 'pay'); }
    /* loadOrders() 全站已无定义,直接调用会抛 ReferenceError 打断下单后的后续逻辑 */
    if(typeof loadOrders === 'function') loadOrders();
  }, 500);
}

function closeOrder(){ document.getElementById('orderModal').classList.remove('show'); }
document.addEventListener('click', function(e){
  if(e.target && e.target.classList && e.target.classList.contains('order-modal')) closeOrder();
});

/* ===== CUSTOMER SERVICE — Smart FAQ + WhatsApp fallback ===== */
var csHistory = []; /* {role:'bot'|'user', intent:'price'|...|'human'|'unknown', text:'...'} */
var csInitDone = false;

/* Multilingual keyword dictionary — 7 FAQ intents + human request */
var CS_INTENTS = {
  price: {
    kw: ['price','quote','cost','rate','how much','freight','shipping cost','运费','报价','多少钱','价格','费率','prix','devis','coût','combien','tarif']
  },
  track: {
    kw: ['track','tracking','where is','status','my cargo','my order','追踪','物流','货物到哪','到哪了','状态','suivre','suivi','où est','mon colis','statut']
  },
  source: {
    kw: ['supplier','find a supplier','source','search product','find product','供应商','采购','找货','搜索产品','fournisseur','chercher produit','sourcing','produit']
  },
  order: {
    kw: ['order','place order','modify order','change order','new order','下单','订单','修改订单','新建订单','commande','passer commande','modifier commande']
  },
  pay: {
    kw: ['pay','payment','invoice','receipt','mtn','airtel','m-pesa','visa','mastercard','bank transfer','支付','付款','发票','收据','银行转账','移动支付','paiement','facture','virement','mobile money']
  },
  clear: {
    kw: ['customs','clearance','duty','tax','import tax','清关','海关','关税','税','dédouanement','douane','taxe','droit']
  },
  partner: {
    kw: ['partner','driver','become a driver','join okad','collaborate','合作','司机','加入','driver','partenaire','chauffeur','rejoindre']
  }
};

/* Human-handoff triggers — checked FIRST, before keyword scoring */
var CS_HUMAN_KEYWORDS = [
  'human','agent','representative','talk to','real person','staff','speak to someone','operator',
  '人工','客服','转人工','真人','人工客服',
  'humain','agent','représentant','parler','vraie personne'
];

function normalizeCS(s){
  if(!s) return '';
  return String(s).toLowerCase().replace(/[\s\u3000]+/g,' ').trim();
}

function matchesHumanRequest(text){
  var n = normalizeCS(text);
  if(!n) return false;
  for(var i=0;i<CS_HUMAN_KEYWORDS.length;i++){
    if(n.indexOf(CS_HUMAN_KEYWORDS[i]) !== -1) return true;
  }
  return false;
}

function detectCSIntent(text){
  if(matchesHumanRequest(text)) return 'human';
  var n = normalizeCS(text);
  if(!n) return 'unknown';
  var best = 'unknown', bestScore = 0;
  for(var intent in CS_INTENTS){
    if(!CS_INTENTS.hasOwnProperty(intent)) continue;
    var kws = CS_INTENTS[intent].kw;
    var score = 0;
    for(var i=0;i<kws.length;i++){
      if(n.indexOf(kws[i]) !== -1) score++;
    }
    if(score > bestScore){ bestScore = score; best = intent; }
  }
  return bestScore > 0 ? best : 'unknown';
}

function csAddUserMessage(text){
  csHistory.push({role:'user', text:text});
  var box = document.getElementById('csMessages');
  if(!box) return;
  var b = document.createElement('div');
  b.className = 'cs-bubble cs-user';
  b.textContent = text;
  box.appendChild(b);
  box.scrollTop = box.scrollHeight;
}

function csAddBotMessage(text, intent){
  csHistory.push({role:'bot', intent: intent || 'unknown', text:text});
  var box = document.getElementById('csMessages');
  if(!box) return;
  var b = document.createElement('div');
  b.className = 'cs-bubble cs-bot';
  b.textContent = text;
  box.appendChild(b);
  box.scrollTop = box.scrollHeight;
}

function csWhatsAppBtn(){
  var t = i18n[curLang] || i18n.en;
  return ' <a class="cs-wa-btn" onclick="openWhatsApp()" href="javascript:void(0)" role="button">💬 ' + escapeHtml(t.cs_human_btn) + '</a>';
}

function csReplyForIntent(intent){
  var t = i18n[curLang] || i18n.en;
  var map = {
    price:t.cs_a1, track:t.cs_a2, source:t.cs_a3, clear:t.cs_a4,
    order:t.cs_a5, pay:t.cs_a6, partner:t.cs_a7
  };
  if(map[intent]) return map[intent];
  return csReplyUnknown();
}

function csReplyUnknown(){
  var t = i18n[curLang] || i18n.en;
  return t.cs_unknown + csWhatsAppBtn();
}

function csReplyHuman(){
  var t = i18n[curLang] || i18n.en;
  return t.cs_human + csWhatsAppBtn();
}

/* Render a bot reply from a raw HTML string (only from our own controlled csReply* functions) */
function csRenderBotHTML(html){
  csHistory.push({role:'bot', intent:'html', text:html});
  var box = document.getElementById('csMessages');
  if(!box) return;
  var b = document.createElement('div');
  b.className = 'cs-bubble cs-bot';
  b.innerHTML = html;
  box.appendChild(b);
  box.scrollTop = box.scrollHeight;
}

function csInitIfEmpty(){
  if(csInitDone) return;
  csInitDone = true;
  var t = i18n[curLang] || i18n.en;
  csAddBotMessage(t.cs_welcome, 'welcome');
}

/* Re-render entire chat in current language (called on language switch) */
function csRerender(){
  csHistory = [];
  csInitDone = false;
  var box = document.getElementById('csMessages');
  if(box) box.innerHTML = '';
  csInitIfEmpty();
}

function toggleCS(){
  var panel = document.getElementById('csPanel');
  panel.classList.toggle('show');
  if(panel.classList.contains('show')){
    csInitIfEmpty();
    setTimeout(function(){
      var box = document.getElementById('csMessages');
      if(box) box.scrollTop = box.scrollHeight;
    }, 50);
  }
}

function csQuick(type){
  csInitIfEmpty();
  var t = i18n[curLang] || i18n.en;
  if(type === 'human'){
    csAddUserMessage(t.cs_human);
    setTimeout(function(){
      csRenderBotHTML(csReplyHuman());
    }, 500);
    return;
  }
  var label = t['cs_q' + ({price:1,track:2,source:3,clear:4,order:5,pay:6,partner:7}[type])];
  if(!label){
    var qMap = {price:'cs_q1',track:'cs_q2',source:'cs_q3',clear:'cs_q4',order:'cs_q5',pay:'cs_q6',partner:'cs_q7'};
    label = t[qMap[type]] || type;
  }
  csAddUserMessage(label);
  var reply = csReplyForIntent(type);
  if(reply.indexOf('cs-wa-btn') !== -1){
    setTimeout(function(){ csRenderBotHTML(reply); }, 500);
  } else {
    setTimeout(function(){ csAddBotMessage(reply, type); }, 500);
  }
}

function csSend(){
  var input = document.getElementById('csInput');
  var v = input.value.trim();
  if(!v) return;
  csInitIfEmpty();
  csAddUserMessage(v);
  input.value = '';
  var intent = detectCSIntent(v);
  var reply = intent === 'human' ? csReplyHuman() : (intent === 'unknown' ? csReplyUnknown() : csReplyForIntent(intent));
  setTimeout(function(){
    if(reply.indexOf('cs-wa-btn') !== -1){
      csRenderBotHTML(reply);
    } else {
      csAddBotMessage(reply, intent);
    }
  }, 600);
}

/* ===== AI COMPARE ===== */
/* Real 2025 data: Sea LCL GH₵928-120/CBM, Air GH₵54.52-6/kg, FCL 20ft GH₵17,980-1950 */

/* 照片预览 */
var cmpPhotoData = null;
function previewCmpPhoto(input){
  var file = input.files[0];
  if(!file) return;
  var reader = new FileReader();
  reader.onload = function(e){
    cmpPhotoData = e.target.result;
    document.getElementById('cmpPhotoImg').src = cmpPhotoData;
    document.getElementById('cmpPhotoPreview').style.display = 'block';
  };
  reader.readAsDataURL(file);
}

/* ===== 报价表单状态：pcs=按单个 / carton=按整箱；kg / cbm / dim = 尺寸录入方式
   qMethod = 运输方式 sea|air（客户选哪个就只出哪个方案，不并列显示） ===== */
var qUnit = 'pcs';
var qMeas = 'kg';
var qMethod = 'sea';

/* 切换运输方式：只切换所选方式，不自动推荐 */
function setQuoteMethod(v){
  qMethod = (v === 'air') ? 'air' : 'sea';
  document.querySelectorAll('#segMethod .q-seg-b').forEach(function(b){
    b.classList.toggle('on', b.getAttribute('data-v') === qMethod);
  });
  /* 已经算过报价就立刻按新方式重算一次，客户不用再点一次按钮 */
  var res = document.getElementById('cmpResults');
  if(res && res.classList.contains('show')){
    try{ compareShipping(true); }catch(e){}
  }
}

function setQuoteUnit(v){
  qUnit = v;
  document.querySelectorAll('#segUnit .q-seg-b').forEach(function(b){
    b.classList.toggle('on', b.getAttribute('data-v') === v);
  });
  /* carton 模式下按“每箱”录入，pcs 模式下按“每个”录入 */
  applyFieldGroups();
  var lblQty = document.getElementById('lblQty');
  if(lblQty) lblQty.innerHTML = v === 'carton' ? T('q_qty_ctn') : T('q_qty_pcs');
  var ex = document.getElementById('qExample');
  if(ex){
    ex.innerHTML = qMeas === 'kg' ? T('q_ex_kg') : (qMeas === 'cbm' ? T('q_ex_cbm') : T('q_ex_dim'));
  }
  calcQuoteLive();
}

function setQuoteMeas(v){
  qMeas = v;
  document.querySelectorAll('#segMeas .q-seg-b').forEach(function(b){
    b.classList.toggle('on', b.getAttribute('data-v') === v);
  });
  applyFieldGroups();
  var ex = document.getElementById('qExample');
  if(ex){
    ex.innerHTML = v === 'kg' ? T('q_ex_kg') : (v === 'cbm' ? T('q_ex_cbm') : T('q_ex_dim'));
  }
  calcQuoteLive();
}

/* CSS 里 [data-*]{display:none} 是兜底，这里用 block/flex 显式恢复，否则空字符串会回落到 CSS 的 none */
function applyFieldGroups(){
  document.querySelectorAll('[data-unit-only]').forEach(function(el){
    el.style.display = el.getAttribute('data-unit-only') === qUnit ? 'block' : 'none';
  });
  document.querySelectorAll('[data-meas-only]').forEach(function(el){
    el.style.display = el.getAttribute('data-meas-only') === qMeas ? 'grid' : 'none';
  });
}

function num(id){ var v = parseFloat(document.getElementById(id).value); return isFinite(v) && v > 0 ? v : 0; }

/* 把用户填的单品/单箱参数换算成整票货物的总重与总体积 */
function readQuoteCargo(){
  var G = getQuoteRules();
  var isCtn = (qUnit === 'carton');
  var qty = num('cmpQty');                       /* pcs 模式=件数，carton 模式=箱数 */
  var pcsPerCtn = isCtn ? num('cmpPcsPerCtn') : 0;
  var totalPcs = isCtn ? qty * pcsPerCtn : qty;
  var totalCtn = isCtn ? qty : (pcsPerCtn > 0 ? Math.ceil(totalPcs / pcsPerCtn) : totalPcs);

  var wt = 0, vol = 0, note = '';
  var estD = G.estDensity || 250;

  if(qMeas === 'kg'){
    /* carton 模式：只填“每箱重量”；pcs 模式：只填“每件重量” */
    wt = isCtn ? num('cmpKgPerCtn') * qty : num('cmpKgPer') * totalPcs;
    vol = 0;
    if(wt > 0){ vol = wt / estD; note = 'vol_est'; }   /* 无体积信息时按估算密度反推 */
  } else if(qMeas === 'cbm'){
    var perCbmVal = isCtn ? num('cmpCbmPerCtn') : num('cmpCbmPer');
    vol = perCbmVal * qty;
    var kgPer = num('cmpKgPerCbm');
    if(kgPer > 0){ wt = vol * kgPer; }
    else { wt = vol * estD; note = 'kg_est'; }
  } else { /* dim：长宽高 → 体积 */
    var L = num('cmpLen'), W = num('cmpWid'), H = num('cmpHgt');
    vol = ((L * W * H) / 1000000) * qty;   /* cm³ → m³ */
    var kgPer2 = num('cmpKgPerCbm');
    if(kgPer2 > 0){ wt = vol * kgPer2; } else { wt = vol * estD; note = 'kg_est'; }
  }

  return {
    pcs: totalPcs, ctn: totalCtn, kg: wt, cbm: vol, note: note,
    route: (document.getElementById('cmpFrom') ? document.getElementById('cmpFrom').value : 'Shenzhen')
         + '-' + (document.getElementById('cmpTo') ? document.getElementById('cmpTo').value : 'Tema')
  };
}

function fmtNum(n, dec){
  if(!isFinite(n)) return '0';
  var d = (dec === undefined) ? 2 : dec;
  var s = n.toFixed(d);
  /* 去掉多余的 0 */
  if(s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s;
}

/* 实时把汇总显示在表单第 3 步里 */
function calcQuoteLive(){
  var c = readQuoteCargo();
  var set = function(id, v){ var e = document.getElementById(id); if(e) e.textContent = v; };
  set('qOutPcs', fmtNum(c.pcs, 0));
  set('qOutCtn', fmtNum(Math.max(c.ctn, 0), 0));
  set('qOutKg', c.kg > 0 ? fmtNum(c.kg, c.kg < 10 ? 2 : 0) + ' kg' : '—');
  set('qOutCbm', c.cbm > 0 ? fmtNum(c.cbm, c.cbm < 1 ? 3 : 2) + ' m³' : '—');

  var hint = document.getElementById('qChargeHint');
  if(hint){
    if(c.kg === 0 && c.cbm === 0){
      hint.innerHTML = T('q_need_input');
    } else if(c.note === 'kg_est'){
      hint.innerHTML = T('q_note_kg_est', {kg: fmtNum(c.kg, 0)});
    } else if(c.note === 'vol_est'){
      hint.innerHTML = T('q_note_vol_est', {cbm: fmtNum(c.cbm, 2)});
    } else {
      hint.innerHTML = T('q_note_ok');
    }
  }
  return c;
}

/* ===== INQUIRY WIZARD — 自动化询价流程 =====
   目标:客户自助填 4 步 → 系统自动报价 → 生成追踪码 → 推 WhatsApp。
   代码共用原则:
     - 计费逻辑完全复用 getQuoteRules() + getPriceTable()(与 Get Quote 页同一套规则)
     - 订单结构复用现有 order 对象,Admin 订单页/追踪页/状态机零改动
     - 只新增 2 个字段: waPhone(WhatsApp 号) / source:'wizard'
   ================================================== */
var wizMeas = 'kg';
var wizMethod = 'sea';     /* 运输方式 sea|air —— 客户选哪个就只出哪个方案 */
var wizData = null;          /* 收集到的原始信息 */
var wizQuoteResult = null;   /* 报价计算结果 */

/* ===== 首页 7 步流程(与客户手中的流程图逐条对应) =====
   1 在中国下单 → 2 我们给你仓库地址 → 3 发货后把物流信息给我们
   → 4 我们确认货物与费用 → 5 到阿克拉办公室更新 → 6 付款 → 7 提货或送货
   tag 字段对应追踪页 6 段里程碑(warehouse/packed/transit/payment/customs/pickup) */
var HOW_STEPS = [
  { n:'1', t:'hw_s1_t', d:'hw_s1_d', tag:'hw_s1_tag', icon:'🛒' },
  { n:'2', t:'hw_s2_t', d:'hw_s2_d', tag:'hw_s2_tag', icon:'🏭' },
  { n:'3', t:'hw_s3_t', d:'hw_s3_d', tag:'hw_s3_tag', icon:'🚚' },
  { n:'4', t:'hw_s4_t', d:'hw_s4_d', tag:'hw_s4_tag', icon:'✅' },
  { n:'5', t:'hw_s5_t', d:'hw_s5_d', tag:'hw_s5_tag', icon:'🏬' },
  { n:'6', t:'hw_s6_t', d:'hw_s6_d', tag:'hw_s6_tag', icon:'💳' },
  { n:'7', t:'hw_s7_t', d:'hw_s7_d', tag:'hw_s7_tag', icon:'🏠' }
];
function renderHowItWorks(){
  var box = document.getElementById('hwSteps');
  if(!box) return;
  var h = '';
  for(var i=0;i<HOW_STEPS.length;i++){
    var s = HOW_STEPS[i];
    h += '<div class="hw-step">';
    h +=   '<div class="hw-num">' + s.n + '</div>';
    h +=   '<div class="hw-body">';
    h +=     '<div class="hw-t">' + s.icon + ' ' + T(s.t) + '</div>';
    h +=     '<div class="hw-d">' + T(s.d) + '</div>';
    var tg = T(s.tag);
    if(tg && tg !== s.tag) h += '<div class="hw-tag">' + escapeHtml(tg) + '</div>';
    h +=   '</div>';
    h += '</div>';
  }
  box.innerHTML = h;
}

/* ===== 仓库地址页渲染 ===== */
var WH_NOTICES = [  '发货前,必须先向 OKAD 工作人员获取正确的入仓号 / Before shipping, you must obtain the correct CODE from OKAD staff.',
  '拿到入仓号后,直接把完整收货信息提供给货代公司发货 / After receiving the CODE, provide the complete shipping information to the freight forwarder.',
  '货物发出后,请向货代公司索取发票,并转发单据给 OKAD Africa / After the cargo is shipped, request the invoice from the freight forwarder and send it to OKAD Africa.',
  '没有正确入仓号,请不要发货 / DO NOT SHIP THE CARGO WITHOUT THE CORRECT CODE.',
  '如未提供正确入仓号,导致货物遗失、延误或无法确认,OKAD Africa 不承担责任 / OKAD Africa is not responsible for loss, delay or inability to identify cargo caused by an incorrect or missing CODE.'
];
function renderWarehousePage(){
  var w = getWarehouse();
  var set = function(id, v){ var el = document.getElementById(id); if(el) el.textContent = v; };
  set('whCode', w.code);
  /* 你的 OKAD 追踪码:有发货上下文就提前生成并固定下来,没有就显示「下单后自动生成」。
     ★ 只写本地暂存,不落 D1;第 2 步 notifyShipped() 会沿用同一个码。 */
  var shipCode = ensureShipmentCode();
  set('whTrackCode', shipCode || '—');
  var tn = document.getElementById('whTrackNote');
  var tp = document.getElementById('whTrackPending');
  if(tn) tn.style.display = shipCode ? '' : 'none';
  if(tp) tp.style.display = shipCode ? 'none' : '';
  set('whAddrCn', w.cn);
  set('whAddrEn', w.en);
  set('whReceiver', w.receiver);
  set('whHours', w.hours);
  set('whTel', w.tel || '—');
  set('whWa', w.wa || '—');
  var n = document.getElementById('whNotices');
  if(n){
    var h = '';
    for(var i=0;i<WH_NOTICES.length;i++){
      h += '<div style="display:flex;gap:8px;margin-bottom:6px"><b style="flex-shrink:0">' + (i+1) + '.</b><span>' + escapeHtml(WH_NOTICES[i]) + '</span></div>';
    }
    n.innerHTML = h;
  }
  renderDeliveryContext();
  renderShipSteps();
}

/* ══════════════════════════════════════════════════════════════════════════
   发货闭环 —— 报价确认 → 拿仓库地址 → 发货 → 通知我们 → 生成追踪码订单
   ─────────────────────────────────────────────────────────────────────────
   之前报价页算完价就断了,客户不知道下一步该干什么。现在:
     1) 报价结果页底部 "Deliver Now" → 把报价上下文存进 pendingDelivery,跳仓库地址页
     2) 仓库地址页顶部显示"本次发货信息"(产品/数量/重量/路线/价格)
     3) 客户把地址发给中国供应商发货后,点「我已发货」→ 立刻生成追踪码订单
        (本机 + 云端 D1),后台订单页直接看到,收到货推里程碑,客户可追踪 */
var PENDING_DELIVERY_KEY = 'okad_pending_delivery';

function getPendingDelivery(){
  return Store.get(PENDING_DELIVERY_KEY, null);
}
function setPendingDelivery(d){
  if(d) Store.set(PENDING_DELIVERY_KEY, d);
  else { try { localStorage.removeItem(PENDING_DELIVERY_KEY); } catch(e){} }
}

/* ── 这一票货的 OKAD 追踪码 ──────────────────────────────────────────
   ★ 和「入仓号 GN149」是两回事,别混:
     入仓号  = 仓库贴标用,所有客户共用,供应商写在每件包裹上,仓库靠它认货
     OKAD 码 = 客户在 OKAD 平台查这一票货的追踪码,一票一个,以后按它查件/看进度
   原来只有发货登记第 2 步 notifyShipped() 才用 'OKAD'+时间戳 生成,
   所以发货前看的仓库地址页上一直看不到它 —— 客户问的「我的 okad code」就是这个。
   这里在「有发货上下文」时提前生成,只写本地 pending 暂存(不落 D1、不建订单),
   第 2 步 d.code || (...) 会自动沿用同一个码,全程只有一个号,
   不会出现「页面上有一个、发货后又变一个、查件查不到」的问题。
   没有下单上下文的直接访客:不生成孤立码,页面显示「下单后自动生成」。 */
function getShipmentCode(){
  var d = getPendingDelivery();
  return (d && d.code) ? String(d.code) : '';
}
function ensureShipmentCode(){
  var d = getPendingDelivery();
  var u = currentUser || {};
  var loggedIn = !!(u.email || u.phone);
  /* 客户来拿仓库地址就是要发货,所以「已登录」本身就足以生成码,
     不再要求必须走过报价/询价。未登录访客仍不生成(无账户信息,建单没意义,也防刷空单)。 */
  if(!d && !loggedIn) return '';
  if(!d) d = { stage:1, ts:Date.now() };
  if(d.code) return String(d.code);    /* 复用询价单 / 之前已生成 → 直接沿用 */
  if(!d.product && !loggedIn) return '';
  var code = 'OKAD' + Date.now().toString().slice(-8);
  d.code = code;
  d.codeFromWarehouse = true;          /* 标记:提前生成,不是「复用已有询价单」 */
  setPendingDelivery(d);
  ensureTrackOrder(code, d);           /* ★ 同步落一张占位单,让这个码立刻真实可查 */
  return code;
}

/* 让刚生成的 OKAD 码从第一秒就能在追踪页查到。
   ★ 不建单的话,客户拿 OKADxxxx 去查只会得到「查无此单」(doTrackQuery 只认
     getOrders() 本机单和 DB.getOrderById() 云端单)—— 比显示「—」更糟。
   占位单 status=Pending / source=warehouse / isPlaceholder=true,
   后面「我已发货」用同一个 id 覆盖升级(D1 是 INSERT OR REPLACE),不会变成两票货。
   本机先写保证同设备立刻可查,云端异步写保证换设备也能查,失败不阻塞页面。 */
function ensureTrackOrder(code, d){
  if(!code) return;
  try{ if(findLocalOrder(code)) return; }catch(e){}
  var u = currentUser || {};
  var now = new Date().toISOString();
  var order = {
    id: code,
    status: 'Pending',
    date: now,
    createdAt: Date.now(),
    customer: u.name || 'Guest',
    email: u.email || '',
    phone: u.phone || '',
    waPhone: u.phone || '',
    customerPhone: u.phone || '',
    customerEmail: u.email || '',
    product: d.product || 'Awaiting cargo / 待入仓',
    qty: Number(d.pcs)||0, wt: Number(d.wt)||0, vol: Number(d.vol)||0,
    route: d.route || '', method: d.method || 'sea',
    quote: Number(d.cost)||0, cost: Number(d.cost)||0, profit: 0,
    warehouseCode: getWarehouse().code,
    source: 'warehouse',
    isPlaceholder: true,
    trackLog: [],
    lastLocation: 'Waiting for your cargo to arrive at OKAD China warehouse / 等待货物送达 OKAD 中国仓库'
  };
  try{
    var arr = getOrders() || [];
    arr.unshift(order);
    saveOrders(arr);
  }catch(e){ console.warn('[track order local]', e); }
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){ DB.upsert('orders', order).catch(function(e){ console.warn('[track order cloud]', e); }); }
  }catch(e){ console.warn('[track order cloud init]', e); }
}

/* 报价页 Deliver Now 点击:存上下文 → 跳仓库地址页
   ★ 询价合一:如果客户此前已经提交过询价(Shipping Enquiry)生成了追踪码,
     这里不再新建一单,而是复用那个 code —— 保证「一个下单只展示一条」。
     匹配规则:同一客户 + 同一产品 + 同一路线 + 未完成(Pending/Quoted) */
async function deliverNow(){
  var d = window._deliverQuote;
  if(!d){
    toast(T('wh_shipped_nodata'), '#ef4444');
    return;
  }
  /* days 可能是 "3-7" 区间,取下限数字显示 */
  var daysNum = parseInt(String(d.days||0), 10) || 0;

  /* 尝试复用已有询价单(不新建,避免重复) */
  var reuse = await findReusableEnquiry(d);
  var code = (reuse && reuse.id) ? reuse.id : '';
  /* ★ 客户可能先来仓库地址页领过追踪码,再去走报价。这里整份覆盖 pendingDelivery,
     必须把那个码带上,否则仓库页会换一个新码、旧占位单变孤儿 —— 正是「查件查不到」的坑。 */
  var prev = getPendingDelivery();
  var keptCode = (!code && prev && prev.code) ? prev.code : '';

  setPendingDelivery({
    product: d.product || '',
    pcs: Number(d.pcs)||0, wt: Number(d.wt)||0, vol: Number(d.vol)||0,
    route: d.route || '', method: d.method || 'sea',
    cost: Number(d.cost)||0, days: daysNum,
    daysText: String(d.days||''),
    code: code || keptCode,
    codeFromWarehouse: !!keptCode && !code,
    stage: 1,
    ts: Date.now()
  });
  renderDeliveryContext();
  renderShipSteps();
  showPage('whPage');
  try{ window.scrollTo(0,0); }catch(e){}
}

/* 查找可复用的询价单:同客户 + 同产品 + 同路线 + 状态仍是 Pending/Quoted
   → 复用它的 id,后面 notifyShipped 时升级这单,而不是另起一单 */
async function findReusableEnquiry(q){
  var u = currentUser || {};
  var myPhone = normPhoneLocal(u.phone || '');
  var myEmail = String(u.email || '').trim().toLowerCase();
  if(!myPhone && !myEmail) return null;

  var prod = String(q.product || '').trim().toLowerCase();
  var route = String(q.route || '').trim();
  var cand = [];
  try{ cand = getOrders() || []; }catch(e){}
  try{
    if(DB && !DB.cfg) DB.init();
    if(DB && DB.cfg){
      var rows = await DB.listAllOrders();
      (rows||[]).map(orderFromCloudRow).filter(Boolean).forEach(function(o){ cand.push(o); });
    }
  }catch(e){ console.warn('[reuse] cloud fetch failed', e); }

  var hit = null;
  for(var i=0;i<cand.length;i++){
    var o = cand[i];
    if(!o || !o.id) continue;
    var st = String(o.status || 'Pending');
    if(st !== 'Pending' && st !== 'Quoted') continue;
    if(o.deliveryCompleted || o.shippedAt) continue;         /* 已发货的不复用 */
    var op = String(o.product || '').trim().toLowerCase();
    if(prod && op && op !== prod) continue;
    if(route && o.route && String(o.route) !== route) continue;
    var oPhone = normPhoneLocal(o.customerPhone || o.waPhone || o.phone || '');
    var oEmail = String(o.customerEmail || o.email || '').trim().toLowerCase();
    var same = (myPhone && oPhone && myPhone === oPhone) || (myEmail && oEmail && myEmail === oEmail);
    if(!same) continue;
    hit = o; break;
  }
  return hit;
}

/* 仓库页顶部的「本次发货信息」卡片 */
function renderDeliveryContext(){
  var box = document.getElementById('whCtx');
  if(!box) return;
  var d = getPendingDelivery();
  if(!d || !d.product){
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }
  box.style.display = 'block';
  var methodLabel = methodIsSea(d.method) ? '🚢 Sea LCL' : '✈️ Air';
  box.innerHTML =
    '<div style="display:flex;align-items:center;gap:9px;margin-bottom:10px">' +
      '<span style="font-size:20px">📦</span>' +
      '<div style="min-width:0">' +
        '<div style="font-size:13.5px;font-weight:900;color:var(--navy)">' + escapeHtml(d.product) + '</div>' +
        '<div style="font-size:10.5px;color:var(--mid);margin-top:2px" data-i18n="wh_ctx_sub">' + T('wh_ctx_sub') + '</div>' +
      '</div>' +
    '</div>' +
    '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:7px;margin-bottom:10px">' +
      '<div style="background:#fff;border:1px solid var(--line);border-radius:9px;padding:7px 8px">' +
        '<div style="font-size:8.5px;font-weight:900;letter-spacing:.6px;color:var(--mid);text-transform:uppercase" data-i18n="wh_ctx_qty">' + T('wh_ctx_qty') + '</div>' +
        '<div style="font-size:12px;font-weight:800;color:var(--navy);margin-top:2px">' + fmtNum(d.pcs,0) + ' pcs</div>' +
      '</div>' +
      '<div style="background:#fff;border:1px solid var(--line);border-radius:9px;padding:7px 8px">' +
        '<div style="font-size:8.5px;font-weight:900;letter-spacing:.6px;color:var(--mid);text-transform:uppercase" data-i18n="wh_ctx_weight">' + T('wh_ctx_weight') + '</div>' +
        '<div style="font-size:12px;font-weight:800;color:var(--navy);margin-top:2px">' + fmtNum(d.wt, d.wt<10?2:0) + ' kg</div>' +
      '</div>' +
      '<div style="background:#fff;border:1px solid var(--line);border-radius:9px;padding:7px 8px">' +
        '<div style="font-size:8.5px;font-weight:900;letter-spacing:.6px;color:var(--mid);text-transform:uppercase" data-i18n="wh_ctx_price">' + T('wh_ctx_price') + '</div>' +
        '<div style="font-size:12px;font-weight:800;color:var(--orange);margin-top:2px">' + fmtMoney(fmtNum(d.cost,0)) + '</div>' +
      '</div>' +
    '</div>' +
    '<div style="font-size:11px;color:var(--mid);line-height:1.6">' +
      escapeHtml(d.route || '') + ' · ' + methodLabel + ' · ' +
      escapeHtml(d.daysText ? d.daysText + ' ' + T('wh_ctx_days') : fmtNum(d.days,0) + ' ' + T('wh_ctx_days')) +
    '</div>';
}

/* 客户点「我已发货」→ 生成追踪码订单(本机 + 云端),后台即可收到 */
async function notifyShipped(){
  var d = getPendingDelivery();
  /* ★ 门槛只看「有没有追踪码」,不再要求必须先走过报价。
     客户登录后打开仓库地址页就拿到了码,这时点「我已发货」应该直接通知后台,
     否则「等待发货 → 通知 OKAD → 上传回执 → 完成」这条链对没报价的客户是断的。 */
  if(!d || !d.code){
    toast(T('wh_shipped_nodata'), '#ef4444');
    return;
  }
  var btn = document.getElementById('whShippedBtn');
  if(btn){ btn.disabled = true; btn.style.opacity = '.6'; }

  /* 追踪码格式与向导单一致:OKAD + 时间戳后 8 位
     ★ 若已复用询价单的 code → 升级那一单(Pending→Confirmed),不新建,
       保证货物记录中心「一个下单只展示一条」。 */
  var code = d.code || ('OKAD' + Date.now().toString().slice(-8));
  /* ★ codeFromWarehouse = 仓库地址页提前生成的新码,D1 里还没有这一单,
     不能当成「复用已有询价单」,否则云端会走 mutateOrder 兜底而找不到记录。 */
  var reusing = !!d.code && !d.codeFromWarehouse;
  /* 已有单(占位单/询价单)的产品名:没走过报价时 d.product 为空,
     别把占位单里的产品名覆盖掉。 */
  var prevOrder = null;
  try{ prevOrder = findLocalOrder(code); }catch(e){}
  var now = new Date().toISOString();
  var u = currentUser || {};
  var order = {
    id: code,
    status: 'Confirmed',
    date: now,
    createdAt: Date.now(),
    customer: u.name || 'Guest',
    email: u.email || '',
    phone: u.phone || '',
    waPhone: u.phone || '',
    customerPhone: u.phone || '',
    customerEmail: u.email || '',
    product: d.product || (prevOrder && prevOrder.product) || 'Awaiting cargo / 待入仓',
    qty: Number(d.pcs)||0,
    wt: Number(d.wt)||0,
    vol: Number(d.vol)||0,
    route: d.route || (prevOrder && prevOrder.route) || '',
    method: normMethod(d.method || (prevOrder && prevOrder.method) || 'sea'),
    quote: Number(d.cost)||0,
    cost: Number(d.cost)||0,
    profit: 0,
    warehouseCode: getWarehouse().code,
    /* 仓库地址页起头的单一律标 'warehouse',别混进后台的 WhatsApp 询价看板 */
    source: d.codeFromWarehouse ? 'warehouse' : (reusing ? (d.srcSource || 'delivery') : 'delivery'),
    /* 客户已发货 → 第一个环节(入仓)已经有事实依据,后台收到货再推后面的 */
    trackLog: [{ key:'warehouse', ts:now, by:'customer', note:'' }],
    lastLocation: ''
  };

  /* 本机:复用时原地升级,新建时插入 */
  try{
    var arr = getOrders();
    var idx = -1;
    for(var i=0;i<arr.length;i++){ if(String(arr[i].id) === String(code)){ idx = i; break; } }
    if(idx >= 0){
      /* 保留原单已有的客户信息与创建时间,只覆盖发货相关字段 */
      arr[idx] = Object.assign({}, arr[idx], order, {
        date: arr[idx].date || now,
        createdAt: arr[idx].createdAt || Date.now(),
        customer: arr[idx].customer || order.customer,
        email: arr[idx].email || order.email,
        phone: arr[idx].phone || order.phone,
        waPhone: arr[idx].waPhone || order.waPhone,
        customerPhone: arr[idx].customerPhone || order.customerPhone,
        customerEmail: arr[idx].customerEmail || order.customerEmail
      });
    } else {
      arr.unshift(order);
    }
    saveOrders(arr);
  }catch(e){ console.warn('[delivery] local save failed', e); }

  /* 云端 D1 —— 后台订单页立刻能看到这一单 */
  var cloud = false;
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      cloud = await DB.upsert('orders', order);
      if(reusing && !cloud){
        /* upsert 失败时退回整单写回(notes 里带完整 JSON) */
        cloud = await DB.mutateOrder(code, function(o){
          o.status = 'Confirmed';
          o.product = order.product; o.qty = order.qty; o.wt = order.wt; o.vol = order.vol;
          o.route = order.route; o.method = order.method;
          o.quote = order.quote; o.cost = order.cost;
          o.warehouseCode = order.warehouseCode;
          o.trackLog = order.trackLog;
        });
      }
    }
  }catch(e){ console.warn('[delivery] cloud sync failed', e); }

  /* 保留待发货上下文:后面还要传送货单 + 点完成,不能清掉。
     只把追踪码和当前阶段记下来(阶段 2 = 已通知发货) */
  d.code = code;
  d.stage = 2;
  d.cloudOk = !!cloud;
  setPendingDelivery(d);
  renderDeliveryContext();
  renderShipSteps();

  var box = document.getElementById('whShippedResult');
  if(box){
    box.style.display = 'block';
    box.innerHTML =
      '<div class="ok-banner" style="margin-bottom:10px">' +
        '<div class="ok-ico">✅</div>' +
        '<div style="min-width:0">' +
          '<div class="ok-t" data-i18n="wh_shipped_ok">' + T('wh_shipped_ok') + '</div>' +
          '<div class="ok-d" data-i18n="wh_shipped_ok_body">' + T('wh_shipped_ok_body') + (cloud ? '' : ' ' + T('wh_shipped_localonly')) + '</div>' +
        '</div>' +
      '</div>' +
      '<div style="background:#fff;border:1.5px solid var(--border);border-radius:12px;padding:13px;text-align:center">' +
        '<div style="font-size:9.5px;font-weight:900;letter-spacing:1px;color:var(--mid);text-transform:uppercase" data-i18n="wh_shipped_code">' + T('wh_shipped_code') + '</div>' +
        '<div style="font-size:22px;font-weight:900;color:var(--navy);margin:5px 0 2px;letter-spacing:1px;font-family:ui-monospace,Menlo,Consolas,monospace">' + escapeHtml(code) + '</div>' +
        '<div style="font-size:10.5px;color:var(--mid);margin-bottom:10px" data-i18n="wh_shipped_code_hint">' + T('wh_shipped_code_hint') + '</div>' +
        '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">' +
          '<button class="copy-btn" onclick="copyText(\'' + escapeHtml(code) + '\', this)">📋 <span data-i18n="wiz_copy_code">' + T('wiz_copy_code') + '</span></button>' +
          '<button class="copy-btn ghost" onclick="showPage(\'trackPage\'); setTimeout(function(){ var i=document.getElementById(\'trackInput\'); if(i){ i.value=\'' + escapeHtml(code) + '\'; doTrack(); } }, 260)">🔍 <span data-i18n="wh_shipped_track">' + T('wh_shipped_track') + '</span></button>' +
        '</div>' +
      '</div>';
  }
  toast('✅ ' + T('wh_shipped_ok'), 'var(--green)', 4000);
  try{ box.scrollIntoView({ behavior:'smooth', block:'nearest' }); }catch(e){}
}

/* ══════════════════════════════════════════════════════════════════════════
   发货登记第 3 步 —— 上传送货单(回执)
   ─────────────────────────────────────────────────────────────────────────
   客户把仓库地址发给供应商后,供应商/货代会给他一张运单(送货单)。
   客户拍张照片传上来 → 后台立刻能看到这张单据 → 客户才被允许点「完成」。
   这一步是「上传后才可完成」的闸门:没有送货单,完成按钮保持锁定。 */
function whRcptPreview(input){
  var f = input && input.files && input.files[0];
  var row = document.getElementById('whRcptPreviewRow');
  var img = document.getElementById('whRcptImg');
  var nm  = document.getElementById('whRcptName');
  if(!f){ if(row) row.style.display='none'; return; }
  var fr = new FileReader();
  fr.onload = function(){
    if(img) img.src = fr.result;
    if(nm) nm.textContent = f.name;
    if(row) row.style.display='flex';
  };
  fr.readAsDataURL(f);
}

/* 上传送货单 → 存进订单的 receipts(后台立刻可见) */
async function uploadDeliveryNote(){
  var d = getPendingDelivery();
  if(!d || !d.code){ toast(T('wh_shipped_nodata'), '#ef4444'); return; }
  var fEl = document.getElementById('whRcptFile');
  var file = fEl && fEl.files && fEl.files[0];
  if(!file){ toast(T('wh_up_nofile'), '#ef4444'); return; }

  var btn = document.getElementById('whRcptUploadBtn');
  if(btn){ btn.disabled = true; btn.style.opacity = '.6'; btn.textContent = T('wh_up_uploading'); }
  var dataUrl;
  try{ dataUrl = await compressImageFile(file); }
  catch(e){
    if(btn){ btn.disabled=false; btn.style.opacity=''; btn.textContent = T('wh_up_btn'); }
    toast(T('wh_up_badfile'), '#ef4444'); return;
  }

  var entry = {
    ts: new Date().toISOString(),
    type: 'delivery',          /* POD / 送货单 —— 后台「要签收单 POD」同一类 */
    note: T('wh_up_entrynote'),
    by: 'customer',
    dataUrl: dataUrl
  };

  /* 1) 本机 */
  var localOk = false;
  try{
    var arr = getOrders() || [];
    for(var i=0;i<arr.length;i++){
      if(String(arr[i].id) === String(d.code)){
        arr[i].receipts = orderReceipts(arr[i]).concat([entry]);
        arr[i].deliveryNoteUploaded = true;
        saveOrders(arr); localOk = true; break;
      }
    }
  }catch(e){ console.warn('[delivery note local]', e); }

  /* 2) 云端 —— 后台跨设备能看到 */
  var cloudOk = false;
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      await DB.mutateOrder(d.code, function(o){
        o.receipts = orderReceipts(o).concat([entry]);
        o.deliveryNoteUploaded = true;
      });
      cloudOk = true;
    }
  }catch(e){ console.warn('[delivery note cloud]', e); }

  d.stage = 3;
  d.noteUploaded = true;
  setPendingDelivery(d);

  if(btn){ btn.disabled=false; btn.style.opacity=''; btn.textContent = T('wh_up_done'); }
  toast((localOk || cloudOk) ? '✓ ' + T('wh_up_ok') : T('wh_up_localonly'), 'var(--green)', 4000);
  renderShipSteps();
  try{ document.getElementById('whFinishBtn').scrollIntoView({ behavior:'smooth', block:'center' }); }catch(e){}
}

/* 点「完成」→ 把这一单标记为发货登记完毕,后台待收件。
   上传送货单是硬前置:没上传就不让点(按钮已锁定)。 */
async function finishDelivery(){
  var d = getPendingDelivery();
  if(!d || !d.code){ toast(T('wh_shipped_nodata'), '#ef4444'); return; }
  if(!d.noteUploaded){
    toast(T('wh_finish_need_note'), '#ef4444', 4000);
    return;
  }
  var btn = document.getElementById('whFinishBtn');
  if(btn){ btn.disabled = true; btn.style.opacity = '.6'; }

  var now = new Date().toISOString();
  /* 客户完成登记 = 我们已收到送货单,等仓库确认实物入仓。
     trackLog 的 warehouse 节点此刻才成立(之前只是"客户说已发货")。 */
  var patch = {
    deliveryCompleted: true,
    deliveryCompletedAt: now,
    status: 'Confirmed',
    trackLog: [{ key:'warehouse', ts:now, by:'customer:delivery', note:T('wh_finish_note') }]
  };

  var localOk = false;
  try{
    var arr = getOrders() || [];
    for(var i=0;i<arr.length;i++){
      if(String(arr[i].id) === String(d.code)){
        arr[i].deliveryCompleted = true;
        arr[i].deliveryCompletedAt = now;
        arr[i].status = 'Confirmed';
        arr[i].trackLog = patch.trackLog;
        saveOrders(arr); localOk = true; break;
      }
    }
  }catch(e){ console.warn('[delivery finish local]', e); }

  var cloudOk = false;
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      await DB.mutateOrder(d.code, function(o){
        o.deliveryCompleted = true;
        o.deliveryCompletedAt = now;
        o.status = 'Confirmed';
        o.trackLog = patch.trackLog;
      });
      cloudOk = true;
    }
  }catch(e){ console.warn('[delivery finish cloud]', e); }

  d.stage = 4;
  d.completed = true;
  setPendingDelivery(d);
  renderShipSteps();

  var box = document.getElementById('whShippedResult');
  if(box){
    box.innerHTML =
      '<div class="ok-banner" style="margin-bottom:10px">' +
        '<div class="ok-ico">🎉</div>' +
        '<div style="min-width:0">' +
          '<div class="ok-t" data-i18n="wh_finish_ok">' + T('wh_finish_ok') + '</div>' +
          '<div class="ok-d" data-i18n="wh_finish_ok_body">' + T('wh_finish_ok_body') + '</div>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        '<button class="copy-btn" style="flex:1;min-width:140px;justify-content:center" onclick="showPage(\'trackPage\'); setTimeout(function(){ var i=document.getElementById(\'trackInput\'); if(i){ i.value=\'' + escapeHtml(d.code) + '\'; doTrack(); } }, 260)">🔍 <span data-i18n="wh_shipped_track">' + T('wh_shipped_track') + '</span></button>' +
        '<button class="copy-btn ghost" style="flex:1;min-width:140px;justify-content:center" onclick="showPage(\'cargoPage\')">📦 <span data-i18n="cargo_title">' + T('cargo_title') + '</span></button>' +
      '</div>';
  }
  toast('🎉 ' + T('wh_finish_ok'), 'var(--green)', 4500);
  try{ if(box) box.scrollIntoView({ behavior:'smooth', block:'nearest' }); }catch(e){}
}

/* 发货登记步骤条(4 步:复制地址 → 通知发货 → 上传送货单 → 完成) */
function renderShipSteps(){
  var box = document.getElementById('whShipSteps');
  if(!box) return;
  var d = getPendingDelivery();
  var stage = d ? Number(d.stage||1) : 1;

  var steps = [
    { n:1, t:'wh_st1_t', d:'wh_st1_d', done: stage > 1, active: stage === 1 },
    { n:2, t:'wh_st2_t', d:'wh_st2_d', done: stage > 2, active: stage === 2 },
    { n:3, t:'wh_st3_t', d:'wh_st3_d', done: stage > 3, active: stage === 3 },
    { n:4, t:'wh_st4_t', d:'wh_st4_d', done: stage > 4, active: stage === 4 }
  ];
  var h = '';
  steps.forEach(function(s){
    var cls = 'ship-step' + (s.done ? ' done' : '') + (s.active ? ' active' : '');
    h += '<div class="' + cls + '">' +
      '<div class="ship-num">' + (s.done ? '✓' : s.n) + '</div>' +
      '<div class="ship-body">' +
        '<div class="ship-t" data-i18n="' + s.t + '">' + T(s.t) + '</div>' +
        '<div class="ship-d" data-i18n="' + s.d + '">' + T(s.d) + '</div>' +
      '</div></div>';
  });
  box.innerHTML = h;

  /* 步骤 3 的上传区:stage>=2 才显示(还没生成追踪码,上传了也没地方存) */
  var up = document.getElementById('whUploadBox');
  if(up) up.style.display = (stage >= 2 && stage < 4) ? 'block' : 'none';

  /* 「完成」按钮:必须上传了送货单才解锁 */
  var fb = document.getElementById('whFinishBtn');
  var fh = document.getElementById('whFinishHint');
  var done = !!(d && d.completed);
  var unlocked = (stage >= 3) && !done;
  if(fb){
    fb.classList.toggle('btn-locked', !unlocked);
    fb.disabled = !unlocked;
    fb.style.opacity = '';
    fb.textContent = done ? T('wh_finish_done') : T('wh_finish_btn');
  }
  if(fh) fh.style.display = (unlocked || done) ? 'none' : 'block';
}

function wizReset(){
  wizGateMode(false);
  wizMeas = 'kg';
  wizMethod = 'sea';
  wizData = null;
  wizQuoteResult = null;
  var p = document.getElementById('wizProduct'); if(p) p.value = '';
  var q = document.getElementById('wizQty');     if(q) q.value = '1';
  var kg= document.getElementById('wizKg');      if(kg)kg.value = '0';
  var cb= document.getElementById('wizCbm');     if(cb)cb.value = '0';
  var cb2=document.getElementById('wizCbm2');    if(cb2)cb2.value='0';
  var ph= document.getElementById('wizPhone');   if(ph)ph.value = '';
  var em= document.getElementById('wizEmail');   if(em)em.value = '';
  var nt= document.getElementById('wizNote');    if(nt)nt.value = '';
  var fr= document.getElementById('wizFrom');    if(fr)fr.value = 'Shenzhen';
  var to= document.getElementById('wizTo');      if(to)to.value = 'Tema';
  wizSetMeas('kg');
  wizSetMethod('sea');
  renderWizWarehouse();
  wizNext(1);
  /* 打开向导时不要凭空报错:wizSetMeas/wizSetMethod 内部会跑 wizValidate(),
     而此刻字段刚被清空 → 直接弹"Please enter the product name."假警报。
     用户还没开始填,清掉错误条,让他面对一个干净的表单。 */
  var errEl = document.getElementById('wizErr');
  if(errEl){ errEl.classList.remove('show'); errEl.textContent = ''; }
}

/* 把仓库地址刷进向导第 1 步(客户在这里把地址发给供应商) */
function renderWizWarehouse(){
  var w = getWarehouse();
  var c = document.getElementById('wizWhCode'); if(c) c.textContent = w.code;
  var a = document.getElementById('wizWhAddr'); if(a) a.textContent = w.cn;
}

/* 打开向导。fromProduct 可选:从 AI 搜索结果点进来时预填商品名 */
/* ===== 发货咨询「注册门禁」=====
   未注册 → 先注册/登录(强制),拿到专属追踪码后再进询价表单;
   已注册 → 直接进表单,不打扰。注册/登录成功后自动续接回表单。 */
var wizAuthPending    = false;   /* 用户从门禁点了注册/登录,等认证回调 */
var wizAuthPendingAt  = 0;       /* 防遗留标志误触发(5 分钟有效) */
var wizPendingPrefill = '';      /* 门禁前携带的预填商品名,认证后恢复 */

function wizApplyPrefill(product){
  var p = document.getElementById('wizProduct');
  if(!p || !product) return '';
  var t = String(product)
    .replace(/\s*[|｜]\s*[^|｜]*$/g, '')
    .replace(/\(\s*[\d,.]+\s*\+\s*\)/g, '')
    .replace(/^\s*[^A-Za-z0-9\u4e00-\u9fff]+/, '')
    .trim();
  var prefill = t.slice(0, 60);
  p.value = prefill;
  var doSel = function(){ try{ p.focus(); p.setSelectionRange(0, p.value.length); }catch(e){} };
  doSel(); setTimeout(doSel, 80);
  return prefill;
}

function openWizard(fromProduct){
  wizPendingPrefill = fromProduct || '';
  wizAuthPending = false;
  wizGateMode(false);
  showPage('wizPage');
  var loggedIn = !!(currentUser && (currentUser.email || currentUser.phone));
  if(!loggedIn){
    wizRenderGate();
    wizGateMode(true);
    try{ track('wiz_gate_shown'); }catch(e){}
    return;
  }
  wizReset();
  wizApplyPrefill(wizPendingPrefill);
  renderWizMyCode(ensureShipmentCode());
}

/* gate 文案(三语),不依赖 i18n 字典 */
function wizGateCopy(){
  var c = {
    en:{ t:"Get your OKAD code first",
         s:"Register with just your email + WhatsApp number — we generate a personal OKAD tracking code so you can track this shipment anytime. Real-name & payment can be done later.",
         b1:"🎫 Personal OKAD tracking code — track your cargo anytime",
         b2:"🎁 GH₵50 sea-freight reward on signup",
         b3:"📦 Email + phone only — quick, no ID photo needed now",
         reg:"Register & continue", login:"I already have an account — Log in", skip:"Continue without registering →", hint:"Takes less than a minute." },
    zh:{ t:"先领取你的 OKAD 专属码",
         s:"只需邮箱 + WhatsApp 电话即可注册,系统会立刻生成属于你的 OKAD 专属追踪码,随时查这一票货;实名和付款以后再补。",
         b1:"🎫 专属 OKAD 追踪码 —— 随时查货",
         b2:"🎁 注册即送 GH₵50 海运费奖励",
         b3:"📦 只需邮箱+电话 —— 快捷,现在不用证件照",
         reg:"注册并继续", login:"已有账号?登录", skip:"不注册,直接询价 →", hint:"只需 1 分钟。" },
    fr:{ t:"Obtenez d’abord votre code OKAD",
         s:"Inscrivez-vous avec votre e-mail + numéro WhatsApp — nous générons votre code de suivi OKAD personnel pour suivre votre envoi. Identité et paiement plus tard.",
         b1:"🎫 Code de suivi OKAD personnel — suivez votre colis",
         b2:"🎁 GH₵50 offerts sur le fret maritime à l’inscription",
         b3:"📦 E-mail + téléphone seulement — rapide, pas de photo d’identité",
         reg:"S’inscrire et continuer", login:"J’ai déjà un compte — Se connecter", skip:"Continuer sans inscription →", hint:"Une minute suffit." }
  };
  return c[curLang] || c.en;
}
function wizRenderGate(){
  var c = wizGateCopy();
  var set = function(id,val){ var e = document.getElementById(id); if(e) e.innerHTML = val; };
  set('wizGateTitle', c.t);
  set('wizGateSub', c.s);
  set('wizGateBenefits', '<div>'+c.b1+'</div><div>'+c.b2+'</div><div>'+c.b3+'</div>');
  set('wizGateRegBtn', c.reg);
  set('wizGateLoginBtn', c.login);
  set('wizGateSkipBtn', c.skip);
  set('wizGateHint', c.hint);
}
function wizGateMode(on){
  var g = document.getElementById('wizGate');
  var steps = document.getElementById('wizSteps');
  var err = document.getElementById('wizErr');
  var mc = document.getElementById('wizMyCode');
  if(g) g.style.display = on ? 'block' : 'none';
  if(steps) steps.style.display = on ? 'none' : 'flex';
  if(err && on) err.classList.remove('show');
  if(mc && on) mc.style.display = 'none';
  for(var i=1;i<=4;i++){
    var el = document.getElementById('wizStep'+i);
    if(el && on) el.style.display = 'none';
  }
}
function renderWizMyCode(code){
  var box = document.getElementById('wizMyCode');
  if(!box) return;
  if(!code){ box.style.display = 'none'; return; }
  var v = document.getElementById('wizMyCodeVal');
  if(v) v.textContent = code;
  box.style.display = 'block';
}
function wizGateAuth(mode){
  wizAuthPending = true;
  wizAuthPendingAt = Date.now();
  if(mode === 'login'){
    try{ closeModal('quickModal'); }catch(e){}
    if(typeof openLoginModal === 'function') openLoginModal();
    else openModal('loginModal');
  } else {
    openModal('quickModal');   /* 轻量注册:邮箱+电话+验证码 */
    setTimeout(function(){ var e=document.getElementById('quickEmail'); if(e) e.focus(); },150);
  }
}
/* 软引导:不注册直接询价 */
function wizSkipGate(){
  wizAuthPending = false;
  wizAuthPendingAt = 0;
  wizGateMode(false);
  wizReset();
  try{ track('wiz_gate_skipped'); }catch(e){}
}
function wizShouldResume(){
  return !!(wizAuthPending && (Date.now() - (wizAuthPendingAt || 0) < 300000)
    && document.getElementById('wizPage') && document.getElementById('wizPage').classList.contains('show'));
}
function wizResumeAfterAuth(){
  if(!wizAuthPending) return;
  wizAuthPending = false;
  wizAuthPendingAt = 0;
  var code = '';
  try{ code = ensureShipmentCode(); }catch(e){ console.warn('[wiz code]', e); }
  wizGateMode(false);
  wizReset();
  wizApplyPrefill(wizPendingPrefill);
  renderWizMyCode(code);
  var msg = curLang === 'zh' ? ('✓ 注册成功!你的专属追踪码:' + code)
          : (curLang === 'fr' ? ('✓ Inscription réussie ! Votre code : ' + code)
          : ('✓ You are in! Your tracking code: ' + code));
  try{ toast(msg, 'var(--green)', 4000); }catch(e){}
  try{ track('wiz_gate_passed', { code: code }); }catch(e){}
}

function wizSetMeas(v){
  wizMeas = v;
  var seg = document.getElementById('wizMeasSeg');
  if(seg){
    seg.querySelectorAll('.q-seg-b').forEach(function(b){
      b.classList.toggle('on', b.getAttribute('data-v') === v);
    });
  }
  /* kg 模式:体积作为可选补充(cbm2);cbm 模式:显示主体积框 */
  var cbm1 = document.querySelector('[data-wiz-only="cbm"]');
  var cbm2 = document.querySelector('[data-wiz-only="kg"]');
  var kgBox = document.getElementById('wizKgBox');
  if(cbm1) cbm1.style.display = (v === 'cbm') ? 'block' : 'none';
  if(cbm2) cbm2.style.display = (v === 'kg') ? 'block' : 'none';
  if(kgBox)  kgBox.style.display  = (v === 'kg') ? 'block' : 'none';
  wizValidate();
}

/* 切换运输方式（海运/空运）—— 只影响报价方式，不影响其余流程 */
function wizSetMethod(v){
  wizMethod = (v === 'air') ? 'air' : 'sea';
  var seg = document.getElementById('wizMethodSeg');
  if(seg){
    seg.querySelectorAll('.q-seg-b').forEach(function(b){
      b.classList.toggle('on', b.getAttribute('data-v') === wizMethod);
    });
  }
  wizValidate();
}

/* 步骤切换 */
function wizNext(step){
  for(var i=1;i<=4;i++){
    var el = document.getElementById('wizStep' + i);
    if(el) el.style.display = (i === step) ? 'block' : 'none';
  }
  /* 进度条 */
  var bar = document.getElementById('wizSteps');
  if(bar){
    var h = '';
    for(var j=1;j<=4;j++) h += '<div class="wiz-dot' + (j <= step ? ' on' : '') + '"></div>';
    bar.innerHTML = h;
  }
  /* 进入第 3 步时,路线下拉同步后台已开通的路线 */
  if(step === 3) wizSyncRoutes();
  window.scrollTo(0,0);
}

/* 路线下拉:只列后台已开通(from,to)组合 */
function wizSyncRoutes(){
  try{
    var list = (getRoutes()||[]).filter(function(r){ return r.on && r.from && r.to; });
    if(!list.length) return;
    var fEl = document.getElementById('wizFrom'), tEl = document.getElementById('wizTo');
    if(!fEl || !tEl) return;
    var fs = [];
    list.forEach(function(r){ if(fs.indexOf(r.from) < 0) fs.push(r.from); });
    var curFrom = fEl.value;
    if(fs.indexOf(curFrom) < 0) curFrom = fs[0];
    fEl.innerHTML = fs.map(function(k){ return '<option value="'+escapeHtml(k)+'">'+escapeHtml(k)+'</option>'; }).join('');
    fEl.value = curFrom;
    wizSyncTo(curFrom, list);
  }catch(e){}
}
function wizSyncTo(from, list){
  list = list || (getRoutes()||[]).filter(function(r){ return r.on && r.from && r.to; });
  var tEl = document.getElementById('wizTo');
  if(!tEl) return;
  var ts = [];
  list.forEach(function(r){ if(r.from === from && ts.indexOf(r.to) < 0) ts.push(r.to); });
  if(!ts.length) ts = ['Tema','Lagos','Mombasa','Durban','Alexandria'];
  var cur = tEl.value;
  tEl.innerHTML = ts.map(function(k){ return '<option value="'+escapeHtml(k)+'">'+escapeHtml(k)+'</option>'; }).join('');
  tEl.value = ts.indexOf(cur) >= 0 ? cur : ts[0];
}

/* 当前校验失败的字段 id —— 跳转失败时把光标放进去 */
var wizErrField = '';

/* 步骤跳转(带校验):校验不过就停在原地,并把光标放进出错的输入框,
   用户可以直接接着打字,不用自己找是哪个框。
   原来第 1/2 步的 Next 直接调 wizNext() 不校验,静默跳步,让人白填。 */
function wizGoStep(step){
  if(!wizValidate()){
    try{
      var f = document.getElementById(wizErrField);
      if(f){ f.focus(); if(f.select) f.select(); }
    }catch(e){}
    return;
  }
  wizNext(step);
}

/* 校验:逐步检查,错误就地提示 */
function wizValidate(){
  var err = document.getElementById('wizErr');
  var step = 1;
  var errs = [];
  var prod = (document.getElementById('wizProduct')||{}).value || '';
  var qty  = parseFloat((document.getElementById('wizQty')||{}).value) || 0;
  var kg   = parseFloat((document.getElementById('wizKg')||{}).value) || 0;
  var cbm1 = parseFloat((document.getElementById('wizCbm')||{}).value) || 0;
  var cbm2 = parseFloat((document.getElementById('wizCbm2')||{}).value) || 0;
  var to   = ((document.getElementById('wizTo')||{}).value || '').trim();
  var phone= ((document.getElementById('wizPhone')||{}).value || '').trim();

  /* 只校验"当前步"所需字段,避免后面的空字段提前报错 */
  wizErrField = '';
  if(wizCurrentStep() === 1){
    if(!prod.trim()){ errs.push('Please enter the product name.'); if(!wizErrField) wizErrField = 'wizProduct'; }
    if(qty <= 0)    { errs.push('Please enter how many pieces.');  if(!wizErrField) wizErrField = 'wizQty'; }
  } else if(wizCurrentStep() === 2){
    if(wizMeas === 'kg' && kg <= 0 && cbm2 <= 0){ errs.push('Please enter the total weight (kg).'); if(!wizErrField) wizErrField = 'wizKg'; }
    if(wizMeas === 'cbm' && cbm1 <= 0){ errs.push('Please enter the total volume (m³).'); if(!wizErrField) wizErrField = 'wizCbm'; }
  } else if(wizCurrentStep() === 3){
    if(!to){ errs.push('Please enter the destination port.'); if(!wizErrField) wizErrField = 'wizTo'; }
    if(!phone){ errs.push('Please enter your WhatsApp number.'); if(!wizErrField) wizErrField = 'wizPhone'; }
    else if(phone.replace(/\D/g,'').length < 8){ errs.push('That WhatsApp number looks too short.'); if(!wizErrField) wizErrField = 'wizPhone'; }
  }

  if(err && errs.length){
    err.textContent = errs[0];
    err.classList.add('show');
  } else if(err){
    err.classList.remove('show');
  }
  return errs.length === 0;
}

function wizCurrentStep(){
  for(var i=1;i<=4;i++){
    var el = document.getElementById('wizStep' + i);
    if(el && el.style.display !== 'none') return i;
  }
  return 1;
}

/* 收集 + 报价。计费完全复用 Get Quote 页的规则与价格表 */
function wizQuote(){
  if(!wizValidate()){
    /* 跳回出错的步骤 */
    var cur = wizCurrentStep();
    toast('Please check the highlighted field.', '#ef4444');
    return;
  }
  var product = (document.getElementById('wizProduct')||{}).value.trim();
  var qty     = parseFloat((document.getElementById('wizQty')||{}).value) || 0;
  var kg      = parseFloat((document.getElementById('wizKg')||{}).value) || 0;
  var cbm1    = parseFloat((document.getElementById('wizCbm')||{}).value) || 0;
  var cbm2    = parseFloat((document.getElementById('wizCbm2')||{}).value) || 0;
  var from    = ((document.getElementById('wizFrom')||{}).value || 'Shenzhen').trim();
  var to      = ((document.getElementById('wizTo')||{}).value || 'Tema').trim();
  var phone   = ((document.getElementById('wizPhone')||{}).value || '').trim();
  var email   = ((document.getElementById('wizEmail')||{}).value || '').trim();
  var note    = ((document.getElementById('wizNote')||{}).value || '').trim();

  var vol = wizMeas === 'cbm' ? cbm1 : cbm2;
  var wt  = (wizMeas === 'kg') ? kg : 0;

  /* 体积未填时按估算密度反推重量(与现有 readQuoteCargo 同款口径) */
  var G = getQuoteRules();
  var estD = G.estDensity || 250;
  var note2 = '';
  if(wt <= 0 && vol > 0){ wt = vol * estD; note2 = 'kg_est'; }
  if(vol <= 0 && wt > 0){ vol = wt / estD; note2 = 'vol_est'; }
  if(wt <= 0 && vol <= 0){ toast('Please enter weight or volume.', '#ef4444'); wizNext(2); return; }

  var routeKey = getRouteKey(from, to);
  var tbl = getPriceTable();
  var r = tbl[routeKey];
  if(!r){
    /* 该组合未开通:退回第一条已开通路线算价,并如实告知 */
    var op = (getRoutes()||[]).filter(function(x){ return x.on; })[0];
    r = op ? tbl[op.id] : null;
    if(!r){ toast('No open route yet — please open one in admin', '#ef4444'); return; }
    from = op.from || from; to = op.to || to;
    routeKey = op.id;
  }

  /* ── 计费:与 Get Quote 页 compareShipping() 完全同一套公式 ── */
  var billVol = Math.max(vol, G.seaMinCbm);
  var tonRate = r.seaTonRate || G.seaTonRate;
  var seaWtKg = (typeof billableSeaKg==='function') ? billableSeaKg((currentUser&&currentUser.phone)||phone||'', wt) : wt;  /* 🎁 等级海运免费kg抵扣 */
  var seaRaw  = Math.max(billVol * r.seaRate, (seaWtKg / 1000) * tonRate);
  var seaCost = Math.max(seaRaw, G.seaMin);
  var volWt   = vol * G.volDensity;
  var airCost = Math.max(Math.max(wt, volWt) * r.airRate, G.airMin);

  /* ★ 运输方式由客户自己选(wizMethod)—— 选哪个只出哪个方案,不自动推荐 */
  var isSea = (wizMethod !== 'air');
  /* 🎁 注册成功奖励 GH₵50:仅海运费可用,空运完全不参与 */
  var seaReward = isSea ? seaRewardAvailable() : 0;
  var cost  = Math.max(0, (isSea ? seaCost : airCost) - seaReward);
  var days  = isSea ? r.seaDays : r.airDays;
  var method= isSea ? 'sea' : 'air';

  /* 生成追踪码:与现有订单 ID 同格式(OKAD + 时间戳后 8 位) */
  var code = 'OKAD' + Date.now().toString().slice(-8);

  wizData = {
    code: code, product: product, qty: qty,
    wt: wt, vol: vol, from: from, to: to, route: from + ' → ' + to,
    phone: phone, email: email, note: note,
    method: method, cost: Math.round(cost), days: days, note2: note2, seaReward: seaReward
  };
  wizQuoteResult = wizData;

  /* 落库:复用现有 order 结构,只加 waPhone / source 两个字段 */
  wizSaveOrder(wizData);
  wizRenderResult(wizData);
  wizNext(4);
  /* 成功提示(结果页顶部已有绿色横幅,这里再加一条 toast,双保险) */
  toast('✅ ' + T('wiz_ok_title'), 'var(--green)', 3500);
}

/* 保存订单:本机 localStorage + 云端 D1(两处都存,跨设备可追踪) */
function wizSaveOrder(d){
  var order = {
    id: d.code,
    status: 'Pending',
    date: new Date().toISOString(),
    customer: 'Guest',
    email: d.email || '',
    phone: d.phone || '',
    waPhone: d.phone || '',
    product: d.product,
    qty: d.qty,
    serviceMode: 'okad_assisted',
    serviceFee: 0,
    goodsAmount: 0,
    couponDiscount: 0,
    route: d.route,
    method: normMethod(d.method),
    wt: d.wt,
    vol: d.vol,
    quote: d.cost,
    cost: d.cost,
    profit: 0,
    seaReward: Number(d.seaReward || 0),
    paymentMethod: '',
    paymentProof: '',
    notes: d.note || '',
    source: 'wizard'
  };

  /* 本机 */
  try{
    var orders = getOrders();
    orders.push(order);
    saveOrders(orders);
  }catch(e){ console.warn('[wizard] local save failed', e); }

  /* 🎁 GH₵50 注册奖励:只有真实海运订单落库后才核销(报价阶段不扣),一人一次 */
  if(String(d.method || '').toLowerCase() !== 'air' && Number(d.seaReward || 0) > 0){
    try{ consumeSeaReward((currentUser && currentUser.phone) || d.phone || ''); }catch(e){}
  }

  /* 云端 */
  if(DB && DB.cfg){
    DB.upsert('orders', order).then(function(ok){
      if(ok) console.log('[wizard] order synced to cloud:', d.code);
      else console.warn('[wizard] cloud sync failed:', d.code);
    }).catch(function(e){ console.warn('[wizard] cloud sync error', e); });
  }
  return order;
}

/* 渲染结果页:code + 报价 + WhatsApp 按钮 + 追踪链接 */
function wizRenderResult(d){
  var box = document.getElementById('wizResult');
  if(!box) return;

  var h = '';
  /* ═══ 成功横幅:询价已提交 ═══ */
  h += '<div class="ok-banner">' +
    '<div class="ok-ico">🎉</div>' +
    '<div style="min-width:0">' +
      '<div class="ok-t">' + T('wiz_ok_title') + '</div>' +
      '<div class="ok-d">' + T('wiz_ok_body') + '</div>' +
    '</div>' +
  '</div>';

  h += '<div class="wiz-code">';
  h += '<div class="wiz-code-label">YOUR OKAD CODE</div>';
  h += '<div class="wiz-code-val">' + escapeHtml(d.code) + '</div>';
  h += '<div style="font-size:11px;opacity:.6;margin-top:8px">Save this code — it is your reference for this enquiry. Our team will confirm details on WhatsApp.</div>';
  h += '<div style="margin-top:10px;display:flex;justify-content:center"><button class="copy-btn" style="background:rgba(255,255,255,.16);color:#fff" onclick="copyText(\'' + escapeHtml(d.code) + '\', this)">📋 ' + T('wiz_copy_code') + '</button></div>';
  h += '</div>';

  /* 报价卡 */
  h += '<div style="background:#fff;border:1.5px solid var(--border);border-radius:14px;padding:16px;margin-bottom:14px">';
  h += '<div style="font-size:14px;font-weight:800;color:var(--navy);margin-bottom:10px">' + escapeHtml(d.product) + '</div>';
  h += '<div class="wiz-price-row"><span>Quantity</span><b>' + fmtNum(d.qty, 0) + ' pcs</b></div>';
  h += '<div class="wiz-price-row"><span>Total weight</span><b>' + fmtNum(d.wt, d.wt < 10 ? 2 : 0) + ' kg</b></div>';
  h += '<div class="wiz-price-row"><span>Total volume</span><b>' + fmtNum(d.vol, d.vol < 1 ? 3 : 2) + ' m³</b></div>';
  h += '<div class="wiz-price-row"><span>Route</span><b>' + escapeHtml(d.route) + '</b></div>';
  h += '<div class="wiz-price-row"><span>Method</span><b>' + (methodIsSea(d.method) ? '🚢 Sea LCL' : '✈️ Air') + '</b></div>';
  h += '<div class="wiz-price-row"><span>Est. transit</span><b>' + escapeHtml(String(d.days || '—')) + ' days</b></div>';
  if(d.seaReward > 0){
    h += '<div class="wiz-price-row"><span>🎁 注册成功奖励 / Sign-up Reward</span><b style="color:var(--green)">-' + fmtMoney(d.seaReward) + '</b></div>'
      + '<div style="font-size:10.5px;color:#9a3412;background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:8px;margin-bottom:8px;line-height:1.5">GH₵50 USD 海运费奖励 / Sea Freight Reward · 仅限海运费使用 (Sea freight only, not valid for air)</div>';
  }
  h += '<div class="wiz-price-row" style="border-bottom:none"><span>Est. freight</span><b style="color:var(--orange);font-size:19px">' + fmtMoney(d.cost) + '</b></div>';
  if(d.note2 === 'kg_est'){
    h += '<div style="font-size:10.5px;color:var(--mid);margin-top:8px">Weight estimated from volume (final weight confirmed after pickup).</div>';
  } else if(d.note2 === 'vol_est'){
    h += '<div style="font-size:10.5px;color:var(--mid);margin-top:8px">Volume estimated from weight (final volume confirmed after pickup).</div>';
  }
  h += '<div style="font-size:10.5px;color:var(--mid);margin-top:8px">Freight only. Customs duty, insurance and local charges are quoted separately.</div>';
  h += '</div>';

  /* 操作按钮
     ★ 询价 → 发货 合一:主按钮是 Deliver Now,直接带报价上下文进仓库地址页,
       复用同一个追踪码(不新建单),后面传送货单 + 完成都在这一单上闭环。
       原来的「仓库地址」降级为次要按钮(纯查地址,不进入发货流程)。 */
  h += '<div style="display:flex;flex-direction:column;gap:8px;margin-bottom:14px">';
  h += '<button class="deliver-cta" id="wizDeliverBtn" onclick="wizDeliverNow()" type="button" style="margin-top:0">'
     + '<span class="dc-ico">🏭</span>'
     + '<span style="min-width:0;flex:1">'
       + '<span class="dc-t" data-i18n="wiz_deliver_now">' + T('wiz_deliver_now') + '</span>'
       + '<span class="dc-d" data-i18n="wiz_deliver_now_desc">' + T('wiz_deliver_now_desc') + '</span>'
     + '</span>'
     + '<span class="dc-arrow">→</span>'
   + '</button>';
  h += '<button class="wiz-next" onclick="wizSendWhatsApp()">📲 Send this code to my WhatsApp</button>';
  h += '<button class="wiz-next" style="background:var(--navy);color:#fff" onclick="wizTrackNow()">🔍 Track my shipment</button>';
  h += '<button class="wiz-next" style="background:#fff;color:var(--navy);border:1.5px solid var(--border)" onclick="showPage(\'whPage\')">🏭 ' + T('wiz_wh_btn') + '</button>';
  h += '<button class="wiz-back" onclick="wizNext(1)">↩ Start a new enquiry</button>';
  h += '</div>';

  h += '<div id="wizSendStatus" style="display:none;margin-bottom:12px"></div>';

  h += '<div style="background:var(--soft);border-radius:12px;padding:12px;font-size:11.5px;color:var(--mid);line-height:1.6">';
  h += 'Our team will confirm the supplier price and final freight on WhatsApp. Keep your code handy — every update is logged under it.';
  h += '</div>';

  box.innerHTML = h;
}

/* 把 code 和详情发到客户 WhatsApp(带参数预填,客户一点就发出去) */
function wizSendWhatsApp(){
  var d = wizQuoteResult;
  if(!d) return;
  var num = cachedConfig && cachedConfig.whatsapp ? cachedConfig.whatsapp.number : '233565015533';
  num = String(num).replace(/[^0-9]/g, '');
  var text =
    'Hello OKAD AFRICA! I just submitted a shipping enquiry.\n\n' +
    'Tracking code: ' + d.code + '\n' +
    'Product: ' + d.product + '\n' +
    'Quantity: ' + fmtNum(d.qty, 0) + ' pcs\n' +
    'Weight: ' + fmtNum(d.wt, d.wt < 10 ? 2 : 0) + ' kg\n' +
    'Volume: ' + fmtNum(d.vol, d.vol < 1 ? 3 : 2) + ' m³\n' +
    'Route: ' + d.route + '\n' +
    'Method: ' + (methodIsSea(d.method) ? 'Sea LCL' : 'Air') + '\n' +
    'Est. freight: ' + fmtMoney(d.cost) + '\n' +
    (d.note ? 'Note: ' + d.note + '\n' : '') +
    'Please confirm the final quote. Tracking: ' + location.origin + '/?track=' + d.code;

  /* 点击反馈:wa.me 弹窗经常被浏览器拦截,不给提示用户会以为"点了没反应"。
     同时把完整文本也复制一份,客户可以直接粘贴到任意 WhatsApp 聊天窗口。 */
  var box = document.getElementById('wizSendStatus');
  if(box){
    box.style.display = '';
    box.innerHTML = '<div class="ok-banner" style="margin-bottom:0">' +
      '<div class="ok-ico">📲</div>' +
      '<div style="min-width:0">' +
        '<div class="ok-t">' + T('wiz_wa_title') + '</div>' +
        '<div class="ok-d">' + T('wiz_wa_body') + '</div>' +
        '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">' +
          '<button class="copy-btn" onclick="copyText(' + JSON.stringify(text).replace(/"/g,'&quot;') + ', this)">📋 ' + T('wiz_copy_msg') + '</button>' +
          '<a class="copy-btn ghost" style="text-decoration:none" target="_blank" href="https://wa.me/' + num + '?text=' + encodeURIComponent(text) + '">' + T('wiz_open_wa') + ' ↗</a>' +
        '</div>' +
      '</div>' +
    '</div>';
  }
  var win = null;
  try{ win = window.open('https://wa.me/' + num + '?text=' + encodeURIComponent(text), '_blank'); }catch(e){}
  if(!win){
    /* 弹窗被拦截 → 直接给一个可点的链接,别让流程断在这 */
    toast('⚠️ ' + T('wiz_wa_blocked'), '#f59e0b', 5000);
  } else {
    toast('✅ ' + T('wiz_wa_title'), 'var(--green)', 3000);
  }
}

/* 跳到追踪页并自动查这次的单 */
function wizTrackNow(){
  var d = wizQuoteResult;
  if(!d) return;
  hidePage('wizPage');
  var inp = document.getElementById('trackInput');
  if(inp) inp.value = d.code;
  showPage('trackPage');
  setTimeout(function(){ try{ doTrack(); }catch(e){} }, 250);
}

/* ★ 询价 → 发货 合一的入口
   向导算完价 → 客户点「Deliver Now」→ 直接进仓库地址页,并且:
     1) 把报价上下文(产品/数量/重量/体积/路线/价格)带过去
     2) 复用向导已生成的追踪码(不新建单)→ 货物记录中心「一个下单只展示一条」
     3) 之后在仓库页继续:通知发货 → 上传送货单 → 点完成,全程同一单 */
function wizDeliverNow(){
  var d = wizQuoteResult;
  if(!d){ toast(T('wh_shipped_nodata'), '#ef4444'); return; }
  var daysNum = parseInt(String(d.days||0), 10) || 0;
  setPendingDelivery({
    product: d.product || '',
    pcs: Number(d.qty)||0, wt: Number(d.wt)||0, vol: Number(d.vol)||0,
    route: d.route || '', method: d.method || 'sea',
    cost: Number(d.cost)||0, days: daysNum,
    daysText: String(d.days||''),
    code: d.code || '',          /* ★ 复用向导的单号 */
    srcSource: 'wizard',
    stage: 1,
    ts: Date.now()
  });
  renderDeliveryContext();
  renderShipSteps();
  hidePage('wizPage');
  showPage('whPage');
  try{ window.scrollTo(0,0); }catch(e){}
}

/* 从 AI 搜索结果直接发起询价:把商品名带进向导 */
function wizFromProduct(title){
  /* 搜索结果页 z-index 9999 > 向导页 9998 → 不关掉搜索页的话,
     向导会在下面被完全遮住(实测点击后最上层元素仍是搜索结果),
     表现为"点了报价按钮没反应"。 */
  try{ closeSearch(); }catch(e){}
  openWizard(title);
}
/* 按索引取商品名再开向导 —— 避免把标题直接拼进 onclick
   (商品名带单引号/引号时会把 HTML 属性打断,按钮直接失效)。 */
function wizFromProductByIndex(index){
  var p = (searchProducts || [])[index];
  if(!p){ toast('Product not found', '#ef4444'); return; }
  wizFromProduct(p.title || '');
}

function compareShipping(quiet){
  var product = (document.getElementById('cmpProduct') ? document.getElementById('cmpProduct').value : '').trim();
  if(!product){ toast(T('q_need_product'), '#ef4444');
    var pi = document.getElementById('cmpProduct'); if(pi) pi.focus(); return; }

  var c = readQuoteCargo();
  if(c.kg <= 0 && c.cbm <= 0){ toast(T('q_need_measure'), '#ef4444'); return; }

  var wt = c.kg, vol = c.cbm;
  var tbl = getPriceTable();
  var r = tbl[c.route];
  if(!r){ var op = (getRoutes()||[]).filter(function(x){ return x.on; })[0]; r = op ? tbl[op.id] : null; }
  if(!r){ toast('No open route yet — please open one in admin', '#ef4444'); return; }
  var G = getQuoteRules();

  /* ── LCL 计费（规则可在后台修改）──
     海运 = max(体积×$/CBM, 重量÷1000×$/ton, 最低计费体积×$/CBM)，且不低于最低收费
     空运 = max(实重, 体积重)×$/kg，且不低于最低收费                     */
  var billVol = Math.max(vol, G.seaMinCbm);          /* 最低计费体积 */
  var tonRate = r.seaTonRate || G.seaTonRate;         /* 航线可单独覆盖 */
  var seaByVol = billVol * r.seaRate;
  var seaWtKg  = (typeof billableSeaKg==='function') ? billableSeaKg((currentUser&&currentUser.phone)||'', wt) : wt;  /* 🎁 等级海运免费kg抵扣 */
  var seaByWt  = (seaWtKg / 1000) * tonRate;
  var seaRaw   = Math.max(seaByVol, seaByWt);
  var seaCost  = Math.max(seaRaw, G.seaMin);
  var seaMinHit = (seaRaw < G.seaMin);

  var volWt   = vol * G.volDensity;                   /* 体积重 */
  var airChargeWt = Math.max(wt, volWt);
  var airCost = Math.max(airChargeWt * r.airRate, G.airMin);
  var airMinHit = (airChargeWt * r.airRate < G.airMin);

  var seaDays = r.seaDays;
  var airDays = r.airDays;

  var results = document.getElementById('cmpResults');

  /* ★ 运输方式由客户自己选（qMethod）—— 选哪个只出哪个方案，
     不再自动推荐、不再两个并列。后台按 method 字段自行区分空运/海运。 */
  var recomType = (qMethod === 'air') ? 'air' : 'sea';

  var html = '<div style="margin-top:16px">';

  /* ═══ 成功横幅:估算已生成 —— 不再只是"数字悄悄出现在下面" ═══ */
  /* 🎁 注册成功奖励 GH₵50:仅海运费可用,空运完全不参与 */
  var seaReward = (recomType === 'sea') ? seaRewardAvailable() : 0;
  var finalCost = Math.max(0, Math.round(recomType==='sea'?seaCost:airCost) - seaReward);
  var finalDays = recomType==='sea'?seaDays:airDays;
  html += '<div class="ok-banner">' +
    '<div class="ok-ico">✅</div>' +
    '<div style="min-width:0">' +
      '<div class="ok-t">' + T('q_ok_title') + '</div>' +
      '<div class="ok-d">' + T('q_ok_body', {
        method: recomType==='sea' ? '🚢 Sea LCL' : '✈️ Air',
        cost: finalCost, days: finalDays, route: c.route.replace('-',' → ')
      }) + '</div>' +
    '</div>' +
  '</div>';
  if(seaReward > 0){
    html += '<div style="background:linear-gradient(135deg,#fff7ed,#ffedd5);border:1px solid #fed7aa;border-radius:10px;padding:10px 12px;margin-top:10px;font-size:11.5px;color:#9a3412;line-height:1.6">'
      + '🎁 <b>注册成功奖励 -' + fmtMoney(seaReward) + ' USD</b> · 海运费奖励 / Sea Freight Reward<br>'
      + '<span style="font-size:10.5px">已计入本次海运报价 · 仅限海运费使用 (Sea freight only, not valid for air)</span></div>';
  }

  // ═══ 产品信息卡片（最突出）═══
  html += '<div style="background:#fff;border:1.5px solid var(--border);border-radius:14px;padding:14px;margin-bottom:12px">' +
    '<div style="display:flex;align-items:flex-start;gap:12px">' +
      (cmpPhotoData
        ? '<img src="'+cmpPhotoData+'" alt="Product photo preview 产品图预览" style="width:72px;height:72px;object-fit:cover;border-radius:10px;flex-shrink:0;border:1px solid var(--brd)">'
        : '<div style="width:72px;height:72px;background:var(--bg);border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:28px;flex-shrink:0">📦</div>') +
      '<div style="min-width:0;flex:1">' +
        '<div style="font-size:15px;font-weight:800;color:var(--navy);line-height:1.3">' + (product || T('q_unnamed')) + '</div>' +
        '<div style="font-size:12px;color:var(--mid);margin-top:4px">' +
          fmtNum(c.pcs, 0) + ' ' + T('q_unit_pcs_short') + ' · ' + fmtNum(Math.max(c.ctn,0), 0) + ' ' + T('q_unit_ctn_short') +
        '</div>' +
        '<div style="font-size:12px;color:var(--mid);margin-top:3px">' +
          fmtNum(wt, wt < 10 ? 2 : 0) + ' kg · ' + fmtNum(vol, vol < 1 ? 3 : 2) + ' m³' +
        '</div>' +
        '<div style="font-size:11px;color:var(--orange);margin-top:4px;font-weight:600">' +
          (document.getElementById('cmpFrom') ? document.getElementById('cmpFrom').value : 'Shenzhen') +
          ', China → ' + (document.getElementById('cmpTo') ? document.getElementById('cmpTo').value : 'Tema') +
        '</div>' +
      '</div>' +
    '</div>' +
  '</div>';

  // ═══ 价格表（只显示客户所选的运输方式）═══
  html += '<div style="background:var(--bg);border:1.5px solid var(--border);border-radius:14px;padding:16px;margin-bottom:12px">' +
    '<div style="font-size:11px;font-weight:700;color:var(--mid);text-transform:uppercase;letter-spacing:.5px;margin-bottom:12px;text-align:center">Reference Price</div>' +

    // 所选方案（唯一展示的那个）
    '<div style="background:var(--navy);color:#fff;border-radius:12px;padding:14px;margin-bottom:10px">' +
      '<div style="display:flex;justify-content:space-between;align-items:center">' +
        '<div>' +
          '<div style="font-size:11px;opacity:.7">' + T('q_selected_label') + '</div>' +
          '<div style="font-size:15px;font-weight:800;margin-top:2px">' + (recomType==='sea'?'🚢 Sea Cargo':'✈️ Air Cargo') + '</div>' +
        '</div>' +
        '<div style="text-align:right">' +
          '<div style="font-size:28px;font-weight:900">' + fmtMoney(Math.round(recomType==='sea'?seaCost:airCost)) + '</div>' +
          '<div style="font-size:11px;opacity:.7">' + (recomType==='sea'?seaDays:airDays) + '</div>' +
        '</div>' +
      '</div>' +
    '</div>' +

// 切换提示：不并列列出另一种方式的价格，只告诉客户可以切换
'<div style="display:flex;justify-content:space-between;align-items:center;padding:10px 12px;background:#fff;border-radius:10px;border:1px solid var(--border)">' +
      '<div style="font-size:12px;font-weight:700;color:var(--mid)">' + (recomType==='sea'?'✈️ Switch to Air':'🚢 Switch to Sea') + '</div>' +
      '<button type="button" onclick="setQuoteMethod(\'' + (recomType==='sea'?'air':'sea') + '\')" style="padding:6px 12px;background:var(--orange);color:#000;border:none;border-radius:8px;font-size:11px;font-weight:800;cursor:pointer">' +
        T('q_switch_btn') +
      '</button>' +
    '</div>' +

// 计费口径说明（透明化，避免客户觉得算错）—— 只说明所选方式的算法
'<div style="margin-top:10px;padding:10px 12px;background:var(--soft);border-radius:10px;font-size:10.5px;color:var(--mid);line-height:1.7">' +
      '<b style="color:var(--navy)">' + T('q_calc_title') + '</b><br>' +
      (recomType==='sea'
        ? T('q_calc_sea', {rate: r.seaRate, billVol: fmtNum(billVol, 2), tonRate: tonRate, kg: fmtNum(wt, 0), ton: fmtNum(wt/1000, 3), min: G.seaMin}) +
          (seaMinHit ? '<br><span style="color:#b45309">⚠️ ' + T('q_sea_min_hit', {min: G.seaMin}) + '</span>' : '')
        : T('q_calc_air', {rate: r.airRate, actual: fmtNum(wt, wt<10?2:0), volWt: fmtNum(volWt, volWt<10?2:0), useWt: fmtNum(airChargeWt, airChargeWt<10?2:0), min: G.airMin}) +
          (airMinHit ? '<br><span style="color:#b45309">⚠️ ' + T('q_air_min_hit', {min: G.airMin}) + '</span>' : '')) +
    '</div>' +

    // 整柜（仅海运 + 体积达标时显示）
    (recomType==='sea' && vol >= 10 ?
      '<div style="display:flex;justify-content:space-between;align-items:center;padding:10px 12px;background:#fff;border-radius:10px;border:1px solid var(--border);margin-top:8px">' +
        '<div style="font-size:13px;font-weight:700;color:var(--mid)">📦 Full Container (20ft)</div>' +
        '<div style="text-align:right">' +
          '<div style="font-size:18px;font-weight:800;color:var(--navy)">' + fmtMoney(r.fclRate) + '</div>' +
          '<div style="font-size:11px;color:var(--mid)">' + seaDays + '</div>' +
        '</div>' +
      '</div>' : '') +

  '</div>';

  // ═══ 免责声明 ═══
  html += '<div style="padding:10px 12px;background:#FEF3C7;border-radius:10px;font-size:11px;color:#92400E;line-height:1.5;text-align:center">' +
    T('q_disclaimer') +
  '</div>';

  /* 小件/样品单：提示快递与合箱更划算 */
  if(c.pcs <= 20 || (wt > 0 && wt <= 20) || (vol > 0 && vol <= 0.2)){
    html += '<div style="margin-top:10px;padding:12px;background:#EFF6FF;border:1px solid #BFDBFE;border-radius:12px;font-size:11.5px;color:#1E40AF;line-height:1.6">' +
      '<b>💡 ' + T('q_small_title') + '</b><br>' + T('q_small_body') +
    '</div>';
  }

  /* ═══ Deliver Now:价格已定 → 直接去仓库地址下单发货 ═══
     客户拿到的下一步动作是"把这个地址发给中国供应商",而不是再填一遍表单。
     参数不走 onclick 字符串(会被引号/转义吃掉),改用全局对象传递。 */
  var _dq = {
    product: product || '',
    pcs: c.pcs,
    wt: wt,
    vol: vol,
    route: c.route || '',
    method: recomType === 'sea' ? 'sea' : 'air',
    cost: finalCost,
    days: finalDays
  };
  window._deliverQuote = _dq;
  html += '<button class="deliver-cta" id="deliverNowBtn" onclick="deliverNow()" ' +
    'type="button">' +
    '<span class="dc-ico">🏭</span>' +
    '<span style="min-width:0;flex:1">' +
      '<span class="dc-t" data-i18n="q_deliver_now">' + T('q_deliver_now') + '</span>' +
      '<span class="dc-d" data-i18n="q_deliver_now_desc">' + T('q_deliver_now_desc') + '</span>' +
    '</span>' +
    '<span class="dc-arrow">→</span>' +
  '</button>';

  html += '</div>';

  results.innerHTML = html;
  results.classList.add('show');
  /* 成功提示 + 自动滚到结果(以前点了按钮"下面什么都没有"的错觉)
     quiet = 切换运输方式触发的重算,不重复弹提示、不再滚动 */
  if(!quiet){
    toast('✅ ' + T('q_ok_title'), 'var(--green)', 3200);
    try{
      results.scrollIntoView({ behavior:'smooth', block:'start' });
    }catch(e){
      try{ results.scrollIntoView(); }catch(e2){}
    }
  }

  // 显示实时海运价格搜索框（关键词跟随所选运输方式）
  var shipRateBox = document.getElementById('shippingRatesBox');
  var shipRateInput = document.getElementById('shipRateQuery');
  var routeStr = c.route.replace('-', ' to ');
  if(shipRateBox && shipRateInput){
    shipRateBox.style.display = 'block';
    shipRateInput.value = (product || 'China') + ' ' + routeStr +
      (recomType==='sea' ? ' sea freight rate per CBM 2026' : ' air freight rate per kg 2026');
  }

  // 显示 Quote 页面的客服和分享区块（从 API 加载配置）
  loadQuotePageConfig(product, wt, vol, c);

  // update payment section
  document.getElementById('payRoute').textContent = c.route.replace('-', ' → ');
  document.getElementById('payService').textContent = (recomType==='sea'?'Sea':'Air') + ' · ' + fmtNum(c.pcs,0) + 'pcs / ' + fmtNum(wt, wt<10?2:0) + 'kg / ' + fmtNum(vol, vol<1?3:2) + 'm³';
  document.getElementById('payTotal').textContent = fmtMoney(finalCost);

  lastQuote = {
    from: c.route.split('-')[0], to: c.route.split('-')[1],
    wt: wt, vol: vol, pcs: c.pcs, ctn: c.ctn, unit: qUnit,
    method: recomType, quote: finalCost, seaReward: seaReward,
    date: new Date().toISOString()
  };
}

/* ===== LIVE SHIPPING RATES SEARCH (direct Exa API) ===== */
function searchShippingRates(){
  var q = document.getElementById('shipRateQuery').value.trim();
  if(!q) return;
  var box = document.getElementById('shipRateResults');
  box.style.display = 'block';
  box.innerHTML = '<div style="text-align:center;padding:20px"><div style="width:40px;height:40px;margin:0 auto 10px;border:3px solid var(--orange-l);border-top-color:var(--orange);border-radius:50%;animation:spin 1s linear infinite"></div><div style="font-size:12px;color:var(--mid)">Searching live shipping rates…</div></div>';

  fetch(apiBase() + '/api/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: q + ' container shipping freight rate price USD CBM kg 2026',
      numResults: 6,
      type: 'keyword',
      contents: { text: { maxCharacters: 600 } }
    })
  })
  .then(function(r){ if(!r.ok) throw new Error('proxy'); return r.json(); })
  .then(function(data){
    var results = parseExaResults(data);
    if(results.length > 0){
      var html = '';
      results.forEach(function(r){
        var domain = r.domain;
        /* 根因修复:早年这里直接把 r.url 拼进 window.open —— 一旦后端/mock 返回
           字符串 "undefined",浏览器就会跳到 https://okadafrica.com/undefined。
           统一走 safeProductUrl 过滤,无效链接不生成可点击卡片。 */
        var url = safeProductUrl(r.url);
        if(!url) return;
        html += '<div style="padding:12px;background:#fff;border:1px solid var(--border);border-radius:10px;margin-bottom:8px;cursor:pointer" onclick="window.open(\''+url.replace(/'/g,"%27")+'\',\'_blank\')">';
        html += '<div style="font-size:13px;font-weight:700;color:var(--navy);margin-bottom:4px">'+r.title+'</div>';
        html += '<div style="font-size:11px;color:var(--mid);line-height:1.4">'+(r.snippet || '').substring(0,120)+'…</div>';
        html += '<div style="font-size:10px;color:var(--blue);margin-top:4px">'+domain+' →</div>';
        html += '</div>';
      });
      box.innerHTML = html || '<div style="padding:12px;background:var(--bg);border-radius:10px;font-size:12px;color:var(--mid)">No live rates found. Try a different search term.</div>';
    } else {
      box.innerHTML = '<div style="padding:12px;background:var(--bg);border-radius:10px;font-size:12px;color:var(--mid)">No live rates found. Try a different search term.</div>';
    }
  })
  .catch(function(){
    box.innerHTML = '<div style="padding:12px;background:var(--bg);border-radius:10px;font-size:12px;color:var(--mid)">🟡 Search temporarily unavailable. Try again later.</div>';
  });
}

/* ===== SHIP ORDER: quote → cargo details → payment ===== */
var pendingShipOrder = null;

function openShipOrder(opts){
  /* opts: {method:'sea'|'air'|'fcl', cost, days, from, to, wt, vol, product, brand} */
  pendingShipOrder = opts;
  var t = i18n[curLang];
  var methodLabel = opts.method==='sea' ? '🚢 Sea Cargo (LCL)' : (opts.method==='air' ? '✈️ Air Cargo' : '📦 Full Container (FCL)');
  document.getElementById('shipOrderTitle').textContent = methodLabel;
  var summary = (opts.product ? opts.product + ' · ' : '') + (opts.brand ? opts.brand + ' · ' : '') +
    opts.from + ' → ' + opts.to + ' · ' + opts.wt + 'kg / ' + opts.vol + 'CBM · ' + opts.days + ' days · Est. ' + fmtMoney(opts.cost);
  document.getElementById('shipOrderSummary').textContent = summary;
  document.getElementById('shipOrderTotal').textContent = fmtMoney(opts.cost);
  /* 预填（如果已登录） */
  if(typeof currentUser !== 'undefined' && currentUser){
    if(currentUser.name) document.getElementById('shipReceiver').value = currentUser.name;
    if(currentUser.phone) document.getElementById('shipReceiverPhone').value = currentUser.phone;
  }
  /* 预填产品名到货物描述 */
  document.getElementById('shipDesc').value = opts.product || '';
  document.getElementById('shipPcs').value = '1';
  document.getElementById('shipPkgs').value = '1';
  document.getElementById('shipNotesTxt').value = '';
  document.getElementById('shipCoupon').value = '';
  openModal('shipOrderModal');
}

/* 加载 Quote 页面配置（WhatsApp + Share） */
var cachedConfig = null;
async function loadQuotePageConfig(product, wt, vol, c){
  var supportDiv = document.getElementById('quoteSupport');
  var shareDiv = document.getElementById('quoteShare');
  if(!supportDiv || !shareDiv) return;

  // 显示区块（先显示默认内容）
  supportDiv.style.display = 'block';
  shareDiv.style.display = 'block';

  // 从 API 加载配置
  try {
    var resp = await fetch(apiUrl('api/config'));
    var data = await resp.json();
    if(data.ok && data.config){
      cachedConfig = data.config;
      var cfg = data.config;

      // WhatsApp
      if(cfg.whatsapp){
        var waText = cfg.whatsapp.text || 'Hello OKAD AFRICA';
        if(product){
          waText += ' — Quote request: ' + product;
          if(c){
            waText += ' | ' + c.pcs + ' pcs / ' + c.ctn + ' cartons';
            waText += ' | ' + (wt < 10 ? wt.toFixed(2) : wt.toFixed(0)) + ' kg';
            waText += ' | ' + (vol < 1 ? vol.toFixed(3) : vol.toFixed(2)) + ' CBM';
            waText += ' | Route: ' + c.route.replace('-', ' → ');
          }
        }
        var waLink = 'https://wa.me/' + (cfg.whatsapp.number || '233565015533') + '?text=' + encodeURIComponent(waText);
        document.getElementById('quoteWaLink').href = waLink;
        document.getElementById('quoteWaLabel').textContent = cfg.whatsapp.label || 'Chat on WhatsApp';
      }
      if(cfg.contact && cfg.contact.hours){
        document.getElementById('quoteWaHours').textContent = cfg.contact.hours;
      }

      // Share —— 始终显示本人 code 与 GH₵50 注册奖励(海运费专用),不再用固定优惠券码
      var _rc = myRefCode() || '—';
      var _t = document.getElementById('quoteShareTitle');
      var _d = document.getElementById('quoteShareDesc');
      var _c = document.getElementById('quoteShareCode');
      if(_t) _t.textContent = 'Share OKAD & Earn GH₵50';
      if(_d) _d.textContent = '注册成功奖励 GH₵50 USD · 海运费奖励 / Sea Freight Reward · 双方各得 GH₵50 · 仅限海运费';
      if(_c) _c.textContent = 'My code ' + _rc + ' · GH₵50 海运费奖励 · 仅限海运费使用';
    }
  } catch(e) {
    // 用默认值，静默失败
  }
}

function confirmShipOrder(){
  if(!pendingShipOrder){ toast('No order in progress', '#ef4444'); return; }
  var desc = document.getElementById('shipDesc').value.trim();
  if(!desc){ toast('❌ Cargo description required', '#ef4444'); document.getElementById('shipDesc').focus(); return; }
  var pcs = parseInt(document.getElementById('shipPcs').value) || 1;
  var pkgs = parseInt(document.getElementById('shipPkgs').value) || 1;
  var receiver = document.getElementById('shipReceiver').value.trim();
  var phone = document.getElementById('shipReceiverPhone').value.trim();
  var notes = document.getElementById('shipNotesTxt').value.trim();
  var couponCode = (document.getElementById('shipCoupon').value || '').trim().toUpperCase();

  /* 1. 更新 lastQuote 写入 cargo 字段 */
  if(typeof lastQuote !== 'undefined' && lastQuote){
    lastQuote.desc = desc;
    lastQuote.pcs = pcs;
    lastQuote.pkgs = pkgs;
    lastQuote.receiver = receiver;
    lastQuote.receiverPhone = phone;
    lastQuote.notes = notes;
    lastQuote.couponCode = couponCode;
  }

  /* 2. 优惠券 */
  if(typeof applyCoupon === 'function' && couponCode){
    /* 复用订单表单的优惠券逻辑 */
    if(typeof currentOrder === 'object' && currentOrder){
      currentOrder.p = pendingShipOrder.cost.toString();
      currentOrder.moq = 1;
    }
    /* 直接计算折扣写回 lastQuote */
    var coupon = (typeof getCoupons === 'function') ? getCoupons().find(function(c){return c.code === couponCode;}) : null;
    if(coupon && coupon.active){
      var d = 0;
      if(coupon.type === 'percent') d = pendingShipOrder.cost * coupon.value / 100;
      else d = coupon.value;
      if(typeof lastQuote !== 'undefined' && lastQuote){
        lastQuote.quote = Math.round(pendingShipOrder.cost - d);
      }
    }
  }

  /* 3. 写入 sessionStorage,支付页打开时取回 */
  try { sessionStorage.setItem('okad_pending_ship', JSON.stringify(pendingShipOrder)); } catch(e){}

  /* 4. 关闭弹窗,跳支付 */
  closeModal('shipOrderModal');
  toast('✓ Cargo saved · proceeding to Pay', 'var(--green)');

  /* 5. 滚到支付 */
  if(typeof switchTab === 'function'){
    /* 找 Pay tab 并触发 */
    var tabs = document.querySelectorAll('.tab');
    for(var i=0; i<tabs.length; i++){
      if(tabs[i].textContent.indexOf('Pay') >= 0 || tabs[i].textContent.indexOf('支付') >= 0 || tabs[i].textContent.indexOf('Payer') >= 0){
        tabs[i].click();
        break;
      }
    }
  }
  setTimeout(function(){
    if(typeof scrollToSec === 'function') scrollToSec('pay');
    else document.getElementById('pay').scrollIntoView({behavior:'smooth'});
  }, 300);
}

/* ===== TRACK ===== */
/* 里程碑定义：追踪页的唯一事实来源。
   后台推一次 milestone → o.trackLog 追加一条 { key, ts, note } → 追踪页按此渲染。*/
/* 客户视角 6 段流程：仓库 → 上船 → 在途 → 付款 → 清关 → 送货
   confirmed / arrived 已按业务要求移除；历史单 trackLog 里的旧 key
   在 buildMilestones() 里会被过滤，不会污染进度计数。 */
var TRACK_STEPS = [
  { key:'warehouse', icon:'🏭', i18n:'tk_s_warehouse' },
  { key:'packed',    icon:'🚢', i18n:'tk_s_packed'    },
  { key:'transit',   icon:'🌊', i18n:'tk_s_transit'   },
  { key:'payment',   icon:'💳', i18n:'tk_s_payment'   },
  { key:'customs',   icon:'🛃', i18n:'tk_s_customs'   },
  { key:'pickup',    icon:'🏠', i18n:'tk_s_pickup'    }
];
/* 已废弃的里程碑 key（历史订单 trackLog 里仍存在）——仅用于过滤，不参与展示 */
var TRACK_STEPS_RETIRED = ['confirmed', 'arrived'];

/* 后台状态 → 隐含已完成的里程碑（状态推进时自动补 trackLog，避免要手工点7次） */
var STATUS_TO_MILESTONE = {
  'review_pending': [],
  'Pending':        [],
  'Quoted':         [],
  'Confirmed':      [],
  'Paid':           ['payment'],
  'Shipped':        ['warehouse','packed','transit'],
  'Delivered':      ['warehouse','packed','transit','payment','customs','pickup'],
  'Cancelled':      []
};

function trackStepLabel(key){
  for(var i=0;i<TRACK_STEPS.length;i++) if(TRACK_STEPS[i].key === key) return T(TRACK_STEPS[i].i18n);
  return key;
}
function trackStepIcon(key){
  for(var i=0;i<TRACK_STEPS.length;i++) if(TRACK_STEPS[i].key === key) return TRACK_STEPS[i].icon;
  return '•';
}

/* 订单状态变到这个状态时，把隐含里程碑补进 trackLog（幂等） */
function syncOrderTrackLog(o){
  if(!o) return false;
  var implied = STATUS_TO_MILESTONE[o.status] || [];
  if(!implied.length) return false;
  o.trackLog = Array.isArray(o.trackLog) ? o.trackLog : [];
  var have = {};
  o.trackLog.forEach(function(l){ if(l && l.key) have[l.key] = true; });
  var base = o.statusUpdatedAt || o.paidAt || o.date || new Date().toISOString();
  var changed = false;
  implied.forEach(function(k){
    if(have[k]) return;
    o.trackLog.push({ key:k, ts:base, note:'auto', by:'status:' + o.status });
    changed = true;
  });
  /* 保持顺序：按 TRACK_STEPS 排 */
  if(changed){
    o.trackLog.sort(function(a,b){
      return TRACK_STEPS.findIndex(function(s){return s.key===a.key;})
           - TRACK_STEPS.findIndex(function(s){return s.key===b.key;});
    });
  }
  return changed;
}

/* 后台手动推进里程碑
   note = "现在到哪了"（例 Tema Port），落到该节点 note 与 order.lastLocation，
   客户在追踪页直接看到位置文字 —— 这就是客服回答"到什么地方了"的那一行。 */
async function pushOrderMilestone(orderId, key, note){
  if(!orderId || !key) return;
  /* ★ 本机优先,云端兜底。
     客户在自己手机上下的单(Deliver Now / 发货登记)只存在于 D1 云端,
     后台这台电脑的 localStorage 里没有 → 以前直接报 "Order not found",
     后台根本推不动里程碑,客户也就永远看不到位置更新。
     现在找不到本机单就去云端取回整单再改,改完整行写回。 */
  var o = await adminFindOrder(orderId);
  if(!o){ toast('Order not found', '#ef4444'); return; }
  var arr = getOrders();
  var localHit = arr.some(function(x){ return x && String(x.id) === String(orderId); });

  o.trackLog = Array.isArray(o.trackLog) ? o.trackLog : [];
  if(o.trackLog.some(function(l){ return l && l.key === key; })){
    toast('· already pushed: ' + trackStepLabel(key), 'var(--mid)');
    var b0 = document.getElementById('adminBody');
    if(b0) b0.innerHTML = renderOrdersAdmin();
    return;
  }
  var now = new Date().toISOString();
  var target = TRACK_STEPS.findIndex(function(s){ return s.key === key; });
  /* 允许跳推（如货代直接报"已到港"），但前置环节自动补齐，时间轴保持单调 */
  for(var i = 0; i <= target; i++){
    var k = TRACK_STEPS[i].key;
    if(o.trackLog.some(function(l){ return l && l.key === k; })) continue;
    o.trackLog.push({ key:k, ts:now, by: i === target ? 'admin' : 'auto-fill',
                      note: (i === target && note) ? note : '' });
  }
  o.trackLog.sort(function(a,b){
    return TRACK_STEPS.findIndex(function(s){return s.key===a.key;})
         - TRACK_STEPS.findIndex(function(s){return s.key===b.key;});
  });
  syncOrderTrackLog(o);
  if(note) o.lastLocation = note;

  /* 本机有就同步写本机 */
  if(localHit){
    try{
      var arr2 = getOrders();
      for(var i=0;i<arr2.length;i++){
        if(arr2[i] && String(arr2[i].id) === String(orderId)){
          arr2[i].trackLog = o.trackLog;
          arr2[i].lastLocation = o.lastLocation || '';
          saveOrders(arr2); break;
        }
      }
    }catch(e){ console.warn('[milestone local]', e); }
  }

  /* 云端:整单写回(PATCH 在 Worker 侧是 405,动态字段也会因缺列失败) */
  var cloud = false;
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      cloud = await DB.mutateOrder(orderId, function(x){
        x.trackLog = o.trackLog;
        x.lastLocation = o.lastLocation || '';
      });
    }
  }catch(e){ console.warn('[milestone cloud]', e); }

  toast('✓ ' + orderId + ' · ' + trackStepLabel(key) + (note ? ' · 📍' + note : '')
        + (cloud ? ' · ☁ synced' : (localHit ? ' · ⚠ local only' : ' · ⚠ not saved')),
        (cloud || localHit) ? 'var(--green)' : '#f59e0b');
  var body = document.getElementById('adminBody');
  if(body) body.innerHTML = renderOrdersAdmin();
}

/* 后台找单助手:本机 localStorage → 云端 D1 → 都没有则 null
   后台所有改单动作(推里程碑/改状态/撤销/审批)都走这个,
   保证"客户手机端下的单"在后台电脑上一样能操作。 */
async function adminFindOrder(orderId){
  var id = String(orderId || '').trim();
  if(!id) return null;
  try{
    var arr = getOrders() || [];
    for(var i=0;i<arr.length;i++){
      if(arr[i] && String(arr[i].id) === id) return arr[i];
    }
  }catch(e){}
  try{
    if(DB && !DB.cfg) DB.init();
    if(DB && DB.cfg){
      var remote = await DB.getOrderById(id);
      if(remote && String(remote.id) === id) return remote;
    }
  }catch(e){ console.warn('[adminFindOrder cloud]', e); }
  return null;
}

/* 后台一键撤销所有里程碑（客户投诉/录错单时用） */
async function clearOrderMilestones(orderId){
  if(!orderId) return;
  if(!confirm('Clear all tracking milestones for ' + orderId + ' ?')) return;
  var o = await adminFindOrder(orderId);
  if(!o) { toast('Order not found', '#ef4444'); return; }
  o.trackLog = [];
  try{
    var arr = getOrders() || [];
    for(var i=0;i<arr.length;i++){
      if(arr[i] && String(arr[i].id) === String(orderId)){ arr[i].trackLog = []; saveOrders(arr); break; }
    }
  }catch(e){}
  if(DB && DB.cfg){
    try{ await DB.mutateOrder(orderId, function(x){ x.trackLog = []; }); }catch(e){}
  }
  toast('· ' + orderId + ' milestones cleared', 'var(--mid)');
  var body = document.getElementById('adminBody');
  if(body) body.innerHTML = renderOrdersAdmin();
}

/* ==========================================================================
   回执图片 / Receipts —— WhatsApp 个人号场景
   个人号没有官方 API，客户在 WhatsApp 里发的回执图无法自动入库。
   闭环：客服一键发带 code 的链接 → 客户网页上传回执 → 后台 Orders 页立刻看到图
   并推进状态/填写当前位置 → 客户再查 code 看到进度与回执。
   存储沿用 paymentProof 的 base64 姿势（随整单 JSON 进 notes），不新增组件。
   ========================================================================== */
var RCPT_TYPES = [
  { key:'payment',   icon:'💳', label:'Payment 付款回执' },
  { key:'delivery',  icon:'📦', label:'POD 签收单' },
  { key:'customs',   icon:'🛃', label:'Customs 清关单' },
  { key:'warehouse', icon:'🏭', label:'Warehouse 入库照' },
  { key:'other',     icon:'📎', label:'Other 其他' }
];
var RCPT_ASK = {
  payment:   'Please upload your payment receipt for order {code} — tap here: {link}',
  delivery:  'Please upload the signed delivery note (POD) for order {code} — tap here: {link}',
  customs:   'Please upload the customs document for order {code} — tap here: {link}',
  warehouse: 'Please upload the warehouse photo for order {code} — tap here: {link}',
  other:     'Please upload the document for order {code} — tap here: {link}'
};
function rcptTypeOf(k){
  for(var i=0;i<RCPT_TYPES.length;i++) if(RCPT_TYPES[i].key === k) return RCPT_TYPES[i];
  return RCPT_TYPES[RCPT_TYPES.length-1];
}
/* 归一化：兼容历史 paymentProof（单张付款截图） */
function orderReceipts(o){
  if(!o) return [];
  var arr = Array.isArray(o.receipts) ? o.receipts.slice() : [];
  if(o.paymentProof && !arr.some(function(r){ return r && r.dataUrl === o.paymentProof; })){
    arr.unshift({ ts:o.paymentSubmittedAt || o.date || Date.now(), type:'payment',
                  dataUrl:o.paymentProof, note:o.paymentRef || '', by:'legacy' });
  }
  return arr.filter(function(r){ return r && r.dataUrl; });
}

/* 轻量通用弹窗（与 viewPaymentProof 同一套 modal 样式） */
function okadModal(id, html, maxW){
  var old = document.getElementById(id);
  if(old && old.parentNode) old.parentNode.removeChild(old);
  var modal = document.createElement('div');
  modal.className = 'modal-overlay show admin-modal';
  modal.id = id;
  /* z-index 必须高于 .admin-overlay(10003) —— 后台面板后来从 9999 提到 10003,
     这里原来写 10001 → 弹窗被后台面板整层盖住,点「接单/处理/完成」毫无反应。
     取 10007:高于后台面板(10003)、代购抽屉(10003)、安装条(10004)、iOS 引导(10005)。 */
  modal.style.zIndex = 10007;
  modal.innerHTML = '<div class="modal-card" onclick="event.stopPropagation()" style="max-width:'
    + (maxW || 520) + 'px;max-height:88vh;overflow:auto">' + html + '</div>';
  modal.onclick = function(){ okadCloseModal(id); };
  document.body.appendChild(modal);
}
function okadCloseModal(id){
  var m = document.getElementById(id);
  if(m && m.parentNode) m.parentNode.removeChild(m);
}

/* 压缩到长边 maxPx、base64 体积 maxKB 以内（D1 单行不宜过大） */
function compressImageFile(file, maxPx, maxKB){
  maxPx = maxPx || 1100; maxKB = maxKB || 260;
  return new Promise(function(resolve, reject){
    if(!file || !/^image\//.test(file.type || '')){ reject('not an image'); return; }
    var fr = new FileReader();
    fr.onload = function(){
      var img = new Image();
      img.onload = function(){
        try{
          var w = img.width || 1, h = img.height || 1;
          var scale = Math.min(1, maxPx / Math.max(w, h));
          var cw = Math.max(1, Math.round(w*scale)), ch = Math.max(1, Math.round(h*scale));
          var cv = document.createElement('canvas');
          cv.width = cw; cv.height = ch;
          var ctx = cv.getContext('2d');
          ctx.fillStyle = '#fff'; ctx.fillRect(0,0,cw,ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          var q = 0.72, out = cv.toDataURL('image/jpeg', q);
          while(out.length > maxKB*1024 && q > 0.34){ q -= 0.1; out = cv.toDataURL('image/jpeg', q); }
          resolve(out);
        }catch(e){ reject(e); }
      };
      img.onerror = function(){ reject('decode failed'); };
      img.src = fr.result;
    };
    fr.onerror = function(){ reject('read failed'); };
    fr.readAsDataURL(file);
  });
}

var rcptUploadCode = '';
function openReceiptUpload(code){
  code = String(code || '').trim().toUpperCase();
  if(!isValidTrackCode(code)){ toast('Invalid tracking code', '#ef4444'); return; }
  rcptUploadCode = code;
  var opts = RCPT_TYPES.map(function(t){
    return '<option value="' + t.key + '">' + t.icon + ' ' + escapeHtml(t.label) + '</option>';
  }).join('');
  var html = '<div style="padding:16px">'
    + '<div style="font-size:15px;font-weight:800;margin-bottom:4px">📎 Upload receipt 上传回执</div>'
    + '<div style="font-size:11px;color:var(--mid);margin-bottom:12px;line-height:1.5">Order <b style="color:var(--orange)">'
      + escapeHtml(code) + '</b> · 图片会绑到这个单号，后台立刻可见</div>'
    + '<label style="font-size:11px;font-weight:700;color:var(--mid)">Type 类型</label>'
    + '<select id="rcptType" style="width:100%;margin:6px 0 12px;padding:10px;border:1.5px solid var(--border);border-radius:9px;font-size:13px;font-family:inherit">'
      + opts + '</select>'
    + '<label style="font-size:11px;font-weight:700;color:var(--mid)">Photo 图片</label>'
    + '<input id="rcptFile" type="file" accept="image/*" onchange="rcptPreviewFile(this)" '
      + 'style="width:100%;margin:6px 0 12px;padding:9px;border:1.5px dashed var(--border);border-radius:9px;font-size:12px">'
    + '<div id="rcptPreview" style="display:none;margin-bottom:12px">'
      + '<img id="rcptPrevImg" alt="Receipt preview 收据预览" style="width:100%;border-radius:8px;border:1px solid var(--border)"></div>'
    + '<label style="font-size:11px;font-weight:700;color:var(--mid)">Note 备注 (optional)</label>'
    + '<input id="rcptNote" type="text" placeholder="e.g. MTN MoMo, ref 8832" '
      + 'style="width:100%;margin:6px 0 14px;padding:10px;border:1.5px solid var(--border);border-radius:9px;font-size:13px;font-family:inherit">'
    + '<div style="display:flex;gap:8px">'
      + '<button class="btn-primary" style="flex:1;background:var(--green)" onclick="submitReceipt()">⬆ Upload 上传</button>'
      + '<button class="btn-primary" style="background:#6B7280" onclick="okadCloseModal(\'rcptModal\')">Cancel</button>'
    + '</div></div>';
  okadModal('rcptModal', html, 460);
}
function rcptPreviewFile(input){
  var f = input && input.files && input.files[0];
  var box = document.getElementById('rcptPreview');
  var img = document.getElementById('rcptPrevImg');
  if(!f || !box || !img) return;
  var fr = new FileReader();
  fr.onload = function(){ img.src = fr.result; box.style.display = 'block'; };
  fr.readAsDataURL(f);
}

async function submitReceipt(){
  var code = String(rcptUploadCode || '').trim().toUpperCase();
  var fEl = document.getElementById('rcptFile');
  var file = fEl && fEl.files && fEl.files[0];
  if(!file){ toast('Please choose a photo first', '#ef4444'); return; }
  var typeEl = document.getElementById('rcptType');
  var noteEl = document.getElementById('rcptNote');
  var btn = document.querySelector('#rcptModal .btn-primary');
  if(btn){ btn.disabled = true; btn.textContent = 'Uploading…'; }
  var dataUrl;
  try{ dataUrl = await compressImageFile(file); }
  catch(e){ if(btn){ btn.disabled=false; btn.textContent='⬆ Upload 上传'; } toast('Cannot read that image', '#ef4444'); return; }
  var entry = { ts:new Date().toISOString(), type:(typeEl ? typeEl.value : 'other'),
                note:(noteEl ? noteEl.value.trim() : ''), by:'customer', dataUrl:dataUrl };

  /* 1) 本机 */
  try{
    var arr = getOrders() || [];
    var o = null;
    for(var i=0;i<arr.length;i++){ if(String(arr[i].id).toUpperCase() === code){ o = arr[i]; break; } }
    if(o){ o.receipts = orderReceipts(o).concat([entry]); saveOrders(arr); }
  }catch(e){ console.warn('[receipt local]', e); }

  /* 2) 云端（跨设备：客服后台靠这个看到） */
  var cloudOk = false;
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      var remote = await DB.getOrderById(code);
      if(remote && remote.id){
        remote.receipts = orderReceipts(remote).concat([entry]);
        cloudOk = await DB.createOrder(remote);
      }
    }
  }catch(e){ console.warn('[receipt cloud]', e); }

  okadCloseModal('rcptModal');
  toast(cloudOk ? '✓ Receipt uploaded 回执已上传' : '✓ Saved on this device', 'var(--green)');
  var tl = document.getElementById('timeline');
  if(tl) doTrackQuery(code, tl);
}

/* 回执缩略图条 —— 前台追踪页与后台订单页共用同一份渲染 */
function rcptStripHtml(o){
  var list = orderReceipts(o);
  if(!list.length) return '';
  var id = String((o && o.id) || '');
  var h = '<div class="rcpt-strip">';
  list.slice(0, 10).forEach(function(r, i){
    var t = rcptTypeOf(r.type);
    var dStr = '';
    try{ dStr = new Date(r.ts).toISOString().slice(5,10); }catch(e){}
    h += '<div class="rcpt-item" title="' + escapeHtml(t.label) + '" onclick="viewReceipts(\''
      + id + '\',' + i + ')"><img src="' + r.dataUrl + '" loading="lazy" alt="receipt">'
      + '<span class="rcpt-tag">' + t.icon + ' ' + escapeHtml(dStr) + '</span></div>';
  });
  h += '</div>';
  return h;
}

function viewReceipts(orderId, startIdx){
  orderId = String(orderId || '').trim().toUpperCase();
  var o = null;
  try{
    var arr = getOrders() || [];
    for(var i=0;i<arr.length;i++){ if(String(arr[i].id).toUpperCase() === orderId){ o = arr[i]; break; } }
  }catch(e){}
  var render = function(list){
    var h = '<div style="padding:16px">'
      + '<div style="font-size:15px;font-weight:800;margin-bottom:4px">📎 Receipts 回执 · '
        + escapeHtml(orderId) + '</div>'
      + '<div style="font-size:11px;color:var(--mid);margin-bottom:12px">' + list.length + ' file(s)</div>';
    list.forEach(function(r, i){
      var t = rcptTypeOf(r.type);
      var dStr = '';
      try{ dStr = new Date(r.ts).toLocaleString(); }catch(e){}
      h += '<div style="border:1px solid var(--border);border-radius:10px;padding:10px;margin-bottom:10px">'
        + '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap">'
          + '<span style="font-size:12px;font-weight:800;color:var(--navy)">' + t.icon + ' '
            + escapeHtml(t.label) + '</span>'
          + '<span style="font-size:10.5px;color:var(--light)">' + escapeHtml(dStr) + '</span>'
        + '</div>'
        + '<img src="' + r.dataUrl + '" alt="Receipt image 收据图片" style="width:100%;border-radius:8px;border:1px solid var(--border);background:#fff">'
        + (r.note ? '<div style="font-size:11px;color:var(--mid);margin-top:7px">📝 ' + escapeHtml(r.note) + '</div>' : '')
        + '<div style="display:flex;gap:6px;margin-top:9px">'
          + '<button class="adm-btn small" onclick="window.open(\'' + r.dataUrl + '\',\'_blank\')">🔍 Open full</button>'
          + '<button class="adm-btn small" style="background:#ef4444;color:#fff" onclick="deleteReceipt(\''
            + orderId + '\',' + i + ')">🗑 Delete</button>'
        + '</div></div>';
    });
    h += '<button class="btn-primary" style="width:100%;background:#6B7280" onclick="okadCloseModal(\'rcptViewModal\')">Close</button></div>';
    okadModal('rcptViewModal', h, 520);
  };
  if(o){ render(orderReceipts(o)); return; }
  if(DB && !DB.cfg){ DB.init(); }
  if(DB && DB.cfg){
    DB.getOrderById(orderId).then(function(remote){
      render(remote ? orderReceipts(remote) : []);
    }).catch(function(){ render([]); });
  } else { render([]); }
}

async function deleteReceipt(orderId, idx){
  var code = String(orderId || '').trim().toUpperCase();
  var arr = getOrders() || [];
  var o = null;
  for(var i=0;i<arr.length;i++){ if(String(arr[i].id).toUpperCase() === code){ o = arr[i]; break; } }
  var apply = function(obj){
    var list = orderReceipts(obj);
    if(idx < 0 || idx >= list.length) return false;
    list.splice(idx, 1);
    obj.receipts = list;
    return true;
  };
  if(o && apply(o)) saveOrders(arr);
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      var remote = await DB.getOrderById(code);
      if(remote && remote.id && apply(remote)) await DB.createOrder(remote);
    }
  }catch(e){ console.warn('[receipt delete]', e); }
  okadCloseModal('rcptViewModal');
  toast('· receipt removed', 'var(--mid)');
  var body = document.getElementById('adminBody');
  if(body) body.innerHTML = renderOrdersAdmin();
}

/* 客服一键：WhatsApp 发带 code 的上传链接给客户（个人号 = 人工点击发送即可）
   号码只能是客户的 waPhone/phone —— 之前 fallback 到公司自己的号,
   结果「请上传凭证」这条消息会发给我们自己。缺号码就提示,不发。 */
function waAskReceipt(code, typeKey, phone){
  code = String(code || '').trim().toUpperCase();
  if(!code){ toast('No order code', '#ef4444'); return; }
  var key = RCPT_ASK[typeKey] ? typeKey : 'payment';
  var num = String(phone || '').replace(/[^0-9]/g,'');
  if(!num){
    toast('⚠ 这单没有客户 WhatsApp 号 — 请先在订单里补上号码', '#ef4444', 5000);
    return;
  }
  var link = location.origin + '/?track=' + code;
  var msg = String(RCPT_ASK[key]).replace('{code}', code).replace('{link}', link);
  window.open('https://wa.me/' + num + '?text=' + encodeURIComponent(msg), '_blank');
}

/* 后台订单行内的回执区：当前位置 + 缩略图 + 一键 WhatsApp 要回执 */
function rcptAdminBlock(o){
  if(!o) return '';
  var id = String(o.id || '');
  if(!id) return '';
  var phone = String(o.waPhone || o.customerPhone || o.phone || '').replace(/[^0-9]/g, '');
  var list = orderReceipts(o);
  var h = '<div style="margin-top:8px;border-top:1px dashed var(--border);padding-top:8px">';
  /* 接单 / 处理 / 完成 —— 与回执、位置同一块，一次操作写完整条物流数据 */
  h += actionBarHtml(o);
  if(o.lastLocation){
    h += '<div style="margin-top:8px;font-size:11px;color:var(--orange);font-weight:800">📍 '
      + escapeHtml(o.lastLocation) + '</div>';
  }
  if(list.length){
    h += '<div style="font-size:10px;font-weight:800;color:var(--mid);margin-bottom:6px">📎 RECEIPTS ('
      + list.length + ')</div>' + rcptStripHtml(o);
  }
  h += '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:' + (list.length ? '8px' : '2px') + '">'
    + '<button class="adm-btn small" style="background:#25D366;border-color:#25D366;color:#fff" '
      + 'onclick="waNotifyProgress(\'' + id + '\')" '
      + 'title="打开 WhatsApp 对话并预填进度消息,你点一下发送就发给客户">📤 推送进度</button>'
    + '<button class="adm-btn small" onclick="resendProgressEmail(\'' + id + '\')" '
      + 'title="自动发邮件给客户(无需人工点击)">✉ 重发邮件</button>'
    + '<button class="adm-btn small" onclick="waAskReceipt(\'' + id + '\',\'payment\',\'' + phone + '\')" '
      + 'title="WhatsApp 问客户要付款凭证图片(预填消息,你点发送)">📲 要付款凭证</button>'
    + '<button class="adm-btn small" onclick="waAskReceipt(\'' + id + '\',\'delivery\',\'' + phone + '\')" '
      + 'title="WhatsApp 问客户要签收单图片(POD = Proof of Delivery)">📦 要签收单 POD</button>'
    + (list.length ? '<button class="adm-btn small" onclick="viewReceipts(\'' + id + '\',0)" '
      + 'title="查看这单所有回执图片">🔍 看全部 ' + list.length + '</button>' : '')
    + '</div>'
    + '<div style="font-size:10px;color:var(--mid);margin-top:6px;line-height:1.5">'
    + '📲 WhatsApp 按钮 = 打开对话并预填消息,<b>你点一下发送</b>才发出去(个人号没法全自动)。'
    + '✉ 邮件是程序自动发的。</div>'
    + '</div>';
  return h;
}

/* 重发进度邮件：用该单最后一次动作的状态重发一遍（自动发送失败时可手动补） */
async function resendProgressEmail(orderId){
  var id = String(orderId || '').trim().toUpperCase();
  if(!id){ toast('No order code', '#ef4444'); return; }
  var o = null;
  try{
    var arr = getOrders() || [];
    for(var i = 0; i < arr.length; i++){
      if(String(arr[i].id).toUpperCase() === id){ o = arr[i]; break; }
    }
  }catch(e){}
  if(!o){ toast('Order not found', '#ef4444'); return; }
  var lastKey = (o.actionLog && o.actionLog.length) ? o.actionLog[o.actionLog.length - 1].key : 'process';
  var act = orderActionDef(lastKey);
  var st = await notifyCustomerEmail(o, act, o.lastLocation || '');
  toast(st === 'sent' ? ('✉ 邮件已发送给 ' + (o.email || ''))
       : (st === 'no-email' ? '该订单没有邮箱' : '⚠ 邮件发送失败'),
       st === 'sent' ? 'var(--green)' : '#ef4444');
}

/* 后台下拉推进里程碑：先问"现在到哪了"，写进 trackLog.note + order.lastLocation */
function advanceOrderStep(orderId, key){
  if(!key) return;
  var sel = document.getElementById('msSel_' + orderId);
  var note = window.prompt('Where is it now? 现在到哪了（可留空）\n例：Tema Port / 已装柜 / Accra warehouse', '');
  if(note === null){ if(sel) sel.value = ''; return; }   /* 取消 */
  pushOrderMilestone(orderId, key, String(note || '').trim());
}

/* ==========================================================================
   后台一键动作：接单 Accept / 处理 Process / 完成 Complete
   一次点击 = 状态 + 物流节点 + "现在到哪了" + 回执图，一次性写本机与云端，
   只产生一次云端写回。客户再查 code 就看到进度 + 位置 + 回执。
   ========================================================================== */
var ORDER_ACTIONS = [
  { key:'accept',   label:'接单', sub:'Accept',    emoji:'🏭', color:'var(--navy)',
    status:'Confirmed', ms:'warehouse', rcpt:'warehouse',
    locHint:'e.g. 已入仓 · 深圳仓 / Goods received at Shenzhen warehouse' },
  { key:'process',  label:'处理', sub:'Process',   emoji:'🚢', color:'var(--orange)',
    status:'Shipped', ms:'transit', rcpt:'warehouse',
    locHint:'e.g. 已装柜 · 深圳盐田港 / Loaded, sailing from Yantian' },
  /* 收款确认：财务收到款后点这个，第 4 段「付款」点亮，并可直接邮件通知客户 */
  { key:'payconfirm', label:'收款', sub:'Payment OK', emoji:'💰', color:'#10b981',
    status:'Paid', ms:'payment', rcpt:'payment',
    locHint:'e.g. 已收款 · MTN MoMo TX123 / Payment confirmed' },
  { key:'complete', label:'完成', sub:'Complete',  emoji:'✅', color:'var(--green)',
    status:'Delivered', ms:'pickup', rcpt:'delivery',
    locHint:'e.g. 已签收 · Accra Spintex / Delivered, signed by Kwame' }
];
function orderActionDef(k){
  for(var i=0;i<ORDER_ACTIONS.length;i++) if(ORDER_ACTIONS[i].key === k) return ORDER_ACTIONS[i];
  return ORDER_ACTIONS[0];
}
/* 该动作是否已做过：用里程碑终点判断，云端单/本机单一视同仁 */
function orderActionDone(o, act){
  var log = (o && Array.isArray(o.trackLog)) ? o.trackLog : [];
  if(!log.length && o && o.actionLog){
    log = Array.isArray(o.actionLog) ? o.actionLog : [];
    return log.some(function(a){ return a && a.key === act.key; });
  }
  return log.some(function(l){ return l && l.key === act.ms; });
}
/* ===== 后台运营:一单的两种链接 =====
   「我们帮客户买东西」的地方(订单列表 / WhatsApp 询价 / 接单弹窗)必须能看到:
     1) 商品来源链接 Source —— 运营照着去供应商处采购
     2) 可分享的追踪链接 —— 发给客户,?track=OKADxxxx 打开直达追踪页
   之前这些卡片只有单号,链接既没存(见 submitOrder 的 productUrl)也没渲染。
   链接原文放全局 map,onclick 只传订单号,避免把 URL 拼进引号里造成转义问题。 */
window._adminLinkMap = window._adminLinkMap || {};
function adminOrderLinksHtml(o, code){
  var c = String(code || (o && o.id) || '').trim().toUpperCase();
  var src = '';
  try{ src = safeProductUrl(o && (o.productUrl || o.url || o.sourceUrl || o.listingUrl)) || ''; }catch(e){}
  var tUrl = (/^OKAD\d{6,12}$/i.test(c) || /^INQ-[A-Z0-9]+$/i.test(c)) ? trackShareUrl(c) : '';
  window._adminLinkMap[c] = { src: src, track: tUrl };
  if(!src && !tUrl) return '';
  var h = '<div style="margin:8px 0;padding:9px 10px;background:var(--bg);border:1px solid var(--border);border-radius:9px">';
  h += '<div style="font-size:10px;font-weight:900;color:var(--mid);letter-spacing:.5px;margin-bottom:7px">🔗 LINKS 链接 · 采购 / 发客户</div>';
  if(src){
    h += '<div style="font-size:10.5px;color:var(--mid);margin-bottom:3px">🛒 商品来源 Source（代购采购用）</div>'
      + '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
      + '<a href="' + escapeHtml(src) + '" target="_blank" rel="noopener" style="font-size:11px;color:var(--blue);word-break:break-all;flex:1;min-width:150px;text-decoration:underline">' + escapeHtml(src) + '</a>'
      + '<button class="adm-btn small" onclick="copyAdminLink(\'src\',\'' + escapeHtml(c) + '\')">📋 Copy</button>'
      + '</div>';
  }
  if(tUrl){
    h += '<div style="font-size:10.5px;color:var(--mid);margin-bottom:3px">📦 追踪链接 Tracking（发给客户自查进度）</div>'
      + '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">'
      + '<span style="font-size:11px;color:var(--navy);word-break:break-all;flex:1;min-width:150px">' + escapeHtml(tUrl) + '</span>'
      + '<button class="adm-btn small" onclick="copyAdminLink(\'track\',\'' + escapeHtml(c) + '\')">📋 Copy</button>'
      + '</div>';
  }
  if(!src) h += '<div style="font-size:10px;color:var(--light);margin-top:7px">⚠️ 本单未记录商品来源链接（历史单或客户未提供商品页）</div>';
  h += '</div>';
  return h;
}
function copyAdminLink(kind, code){
  var m = (window._adminLinkMap || {})[String(code || '').toUpperCase()] || {};
  var t = (kind === 'track') ? m.track : m.src;
  if(!t){ toast('No link on this order', '#f59e0b'); return; }
  try{
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(t).catch(function(){});
    } else {
      var ta = document.createElement('textarea');
      ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try{ document.execCommand('copy'); }catch(e){}
      document.body.removeChild(ta);
    }
  }catch(e){}
  toast('✓ Link copied 链接已复制', 'var(--green)');
}

/* 三键动作条 —— 后台订单卡 / WhatsApp 询价卡共用 */
function actionBarHtml(o){
  var id = String((o && o.id) || '');
  if(!id) return '';
  var h = '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:9px">';
  ORDER_ACTIONS.forEach(function(a){
    var done = orderActionDone(o, a);
    /* 视觉规范：没做完的一律黄色（好辨认待办），点完「完成/OK」才变绿色。
       黄色 #F59E0B + 深色文字在浅色/深色背景下都清晰；完成态用主题绿。 */
    h += '<button class="adm-btn small" onclick="openOrderAction(\'' + escapeHtml(id) + '\',\'' + a.key + '\')" '
      + 'style="font-weight:800;' + (done
          ? 'background:var(--green);border-color:var(--green);color:#fff'
          : 'background:#F59E0B;border-color:#F59E0B;color:#1a1a1a')
      + '" title="' + escapeHtml(a.sub + ' · ' + a.status) + '">'
      + a.emoji + ' ' + (done ? '✓ ' : '') + a.label + ' ' + a.sub + '</button>';
  });
  h += '</div>';
  return h;
}

var orderActionCtx = { code:'', key:'', dataUrl:'', fileName:'' };
function openOrderAction(orderId, key){
  var act = orderActionDef(key);
  var code = String(orderId || '').trim().toUpperCase();
  if(!code){ toast('No order code', '#ef4444'); return; }
  orderActionCtx = { code:code, key:key, dataUrl:'', fileName:'' };
  /* 预填当前位置：本机单优先，云端单走本地缓存行 */
  var o = null;
  try{
    var arr = getOrders() || [];
    for(var i=0;i<arr.length;i++){ if(String(arr[i].id).toUpperCase() === code){ o = arr[i]; break; } }
  }catch(e){}
  var curLoc = (o && o.lastLocation) ? String(o.lastLocation) : '';
  var opts = RCPT_TYPES.map(function(t){
    return '<option value="' + t.key + '"' + (t.key === act.rcpt ? ' selected' : '') + '>'
      + t.icon + ' ' + escapeHtml(t.label) + '</option>';
  }).join('');
  var html = '<div style="padding:16px">'
    + '<div style="font-size:15px;font-weight:800;margin-bottom:3px">'
    + act.emoji + ' ' + act.label + ' ' + act.sub + '</div>'
    + '<div style="font-size:11px;color:var(--mid);margin-bottom:12px;line-height:1.5">'
    + 'Order <b style="color:var(--orange)">' + escapeHtml(code) + '</b> · 状态 → <b>' + act.status
    + '</b><br>填位置 + 可选回执图，一次写完，客户查单立刻看到。</div>'
    /* 接单弹窗里直接给出链接:运营不用再回卡片上找,也能顺手复制发给客户 */
    + adminOrderLinksHtml(o || {id:code}, code)
    + '<label style="font-size:11px;font-weight:700;color:var(--mid)">📍 Where is it now 现在到哪了</label>'
    + '<input id="oaLoc" type="text" value="' + escapeHtml(curLoc) + '" placeholder="' + escapeHtml(act.locHint) + '" '
      + 'style="width:100%;margin:6px 0 12px;padding:10px;border:1.5px solid var(--border);border-radius:9px;font-size:13px;font-family:inherit">'
    + '<label style="font-size:11px;font-weight:700;color:var(--mid)">📎 Receipt 回执图 (optional 可不传)</label>'
    + '<select id="oaType" style="width:100%;margin:6px 0 8px;padding:10px;border:1.5px solid var(--border);border-radius:9px;font-size:13px;font-family:inherit">'
      + opts + '</select>'
    + '<input id="oaFile" type="file" accept="image/*" onchange="oaPreviewFile(this)" '
      + 'style="width:100%;margin:0 0 10px;padding:9px;border:1.5px dashed var(--border);border-radius:9px;font-size:12px">'
    + '<div id="oaPreview" style="display:none;margin-bottom:10px">'
      + '<img id="oaPrevImg" alt="Payment proof preview 付款凭证预览" style="width:100%;border-radius:8px;border:1px solid var(--border)"></div>'
    + '<label style="font-size:11px;font-weight:700;color:var(--mid)">Note 备注 (optional)</label>'
    + '<input id="oaNote" type="text" placeholder="e.g. container MSKU7731 / 客户已签字" '
      + 'style="width:100%;margin:6px 0 14px;padding:10px;border:1.5px solid var(--border);border-radius:9px;font-size:13px;font-family:inherit">'
    + '<div style="display:flex;gap:8px">'
      + '<button class="btn-primary" style="flex:1;background:' + act.color + '" onclick="submitOrderAction()">'
      + act.emoji + ' Confirm 确认</button>'
      + '<button class="btn-primary" style="background:#6B7280" onclick="okadCloseModal(\'oaModal\')">Cancel</button>'
    + '</div></div>';
  okadModal('oaModal', html, 460);
}
function oaPreviewFile(input){
  var f = input && input.files && input.files[0];
  var box = document.getElementById('oaPreview');
  var img = document.getElementById('oaPrevImg');
  if(!f || !box || !img) return;
  var fr = new FileReader();
  fr.onload = function(){ img.src = fr.result; box.style.display = 'block'; };
  fr.readAsDataURL(f);
}

/* 把一次动作写进订单对象（本机与云端走同一个函数，保证两边一致） */
function applyActionToOrder(o, act, loc, rcptEntry){
  if(!o) return o;
  var now = new Date().toISOString();
  o.status = act.status;
  o.statusUpdatedAt = now;
  if(act.status === 'Paid' && !o.paidAt) o.paidAt = now;
  if(act.status === 'Delivered' && !o.deliveredAt) o.deliveredAt = now;

  o.trackLog = Array.isArray(o.trackLog) ? o.trackLog : [];
  var target = TRACK_STEPS.findIndex(function(s){ return s.key === act.ms; });
  if(target < 0) target = TRACK_STEPS.length - 1;
  var have = {};
  o.trackLog.forEach(function(l){ if(l && l.key) have[l.key] = true; });
  /* 跳推时前置节点自动补齐，时间轴保持单调 */
  for(var i = 0; i <= target; i++){
    var k = TRACK_STEPS[i].key;
    if(have[k]) continue;
    o.trackLog.push({ key:k, ts:now, by: (i === target ? 'admin:' + act.key : 'auto-fill'),
                      note: (i === target && loc) ? loc : '' });
  }
  if(loc){
    o.lastLocation = loc;
    /* 位置同时落到该动作对应的节点上，客户时间轴那一行直接显示 */
    for(var j = 0; j < o.trackLog.length; j++){
      if(o.trackLog[j] && o.trackLog[j].key === act.ms) o.trackLog[j].note = loc;
    }
  }
  if(rcptEntry) o.receipts = orderReceipts(o).concat([rcptEntry]);
  /* 动作流水：便于日后对账"谁在哪一步做了什么、附了哪张图" */
  o.actionLog = Array.isArray(o.actionLog) ? o.actionLog : [];
  o.actionLog.push({ key:act.key, ts:now, by:'admin', status:act.status,
                     loc:loc || '', rcpt: rcptEntry ? rcptEntry.type : '' });
  return o;
}

async function submitOrderAction(){
  var code = String(orderActionCtx.code || '').trim().toUpperCase();
  var act = orderActionDef(orderActionCtx.key);
  var locEl  = document.getElementById('oaLoc');
  var typeEl = document.getElementById('oaType');
  var noteEl = document.getElementById('oaNote');
  var fEl    = document.getElementById('oaFile');
  var loc  = locEl  ? String(locEl.value || '').trim()  : '';
  var note = noteEl ? String(noteEl.value || '').trim() : '';
  var type = typeEl ? typeEl.value : 'other';
  var file = fEl && fEl.files && fEl.files[0];
  var btn = document.querySelector('#oaModal .btn-primary');
  if(btn){ btn.disabled = true; btn.textContent = 'Saving…'; }

  var entry = null;
  if(file){
    try{
      entry = { ts:new Date().toISOString(), type:type, note:note, by:'admin',
                dataUrl: await compressImageFile(file) };
    }catch(e){
      if(btn){ btn.disabled = false; btn.textContent = act.emoji + ' Confirm 确认'; }
      toast('Cannot read that image', '#ef4444'); return;
    }
  }

  /* 1) 本机 */
  var localHit = false;
  try{
    var arr = getOrders() || [];
    for(var i = 0; i < arr.length; i++){
      if(String(arr[i].id).toUpperCase() === code){ applyActionToOrder(arr[i], act, loc, entry); localHit = true; break; }
    }
    if(localHit) saveOrders(arr);
  }catch(e){ console.warn('[action local]', e); }

  /* 2) 云端：取回整单 → 跑同一个 applyActionToOrder → 整行写回。
        本机没有的云端询价单也走这条路（_loadOrderObj 云端优先）。 */
  var cloud = false;
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      cloud = await DB.mutateOrder(code, function(o){ applyActionToOrder(o, act, loc, entry); });
    }
  }catch(e){ console.warn('[action cloud]', e); }

  /* 3) 通知客户 —— B 方案:只有「付款通过」自动发邮件。
        已发货 / 派送 不再自动发邮件,改成提醒客服点该单的「📤 推送进度」
        用 WhatsApp 话术发出(个人号无法全自动)。其余节点一律不发邮件。 */
  var mailState = 'skipped';
  var waRemind = '';
  try{
    if(act.key === 'payconfirm'){
      var tgt = null;
      var arr2 = getOrders() || [];
      for(var k = 0; k < arr2.length; k++){
        if(String(arr2[k].id).toUpperCase() === code){ tgt = arr2[k]; break; }
      }
      if(!tgt && DB && DB.cfg){ tgt = await DB.getOrderById(code); }
      if(tgt) mailState = await notifyCustomerEmail(tgt, act, loc);
    } else if(act.key === 'process' || act.key === 'complete'){
      waRemind = '📲 请点该订单的「推送进度」把「' + act.label + '」用 WhatsApp 发给客户';
      try{ markWaPending(code, act.key); }catch(e){}
    }
  }catch(e){ console.warn('[action notify]', e); }

  okadCloseModal('oaModal');
  var mailTxt = mailState === 'sent' ? ' · ✉ 邮件已发'
              : (mailState === 'failed' ? ' · ⚠ 邮件失败'
              : (mailState === 'skipped' ? '' : ' · 无邮箱'));
  toast(act.emoji + ' ' + code + ' · ' + act.label + '完成' + (loc ? ' · 📍' + loc : '')
        + (cloud ? ' · ☁ synced' : (localHit ? ' · ⚠ local only' : ' · ⚠ not saved'))
        + mailTxt + (waRemind ? ' · ' + waRemind : ''),
        cloud || localHit ? 'var(--green)' : '#ef4444');
  refreshAdminOrders();
  var tl = document.getElementById('timeline');
  if(tl && document.getElementById('trackPage') && document.getElementById('trackPage').classList.contains('show')){
    try{ doTrackQuery(code, tl); }catch(e){}
  }
}
function refreshAdminOrders(){
  var body = document.getElementById('adminBody');
  if(body) body.innerHTML = renderOrdersAdmin();
}

/* ===== 物流节点更新 → 通知客户 =====
   邮件：走 Worker 的 Brevo 通道直接发出（与 OTP 验证码共用发信基础设施，零新组件）
   WhatsApp：个人号没有官方 API，无法自动发，只能生成话术让客服一键发出 */
/* 只传业务参数,不再传 subject/html —— 邮件模板由 Worker 按白名单动作生成。
   原来前端整段 HTML 直接 POST 出去,任何人都能拿这个端点群发任意内容。 */
async function notifyCustomerEmail(o, act, loc){
  var to = String((o && (o.email || o.customerEmail || o.userEmail)) || '').trim().toLowerCase();
  if(!to || to.indexOf('@') < 0) return 'no-email';
  var code = String((o && o.id) || '').toUpperCase();
  if(!code) return 'failed';
  try{
    var r = await fetch(apiUrl('api/notify/email'), {
      method:'POST',
      headers: Object.assign({ 'Content-Type':'application/json' }, adminKeyHeader()),
      body: JSON.stringify({ to:to, code:code, action:mailActionOf(act), loc:String(loc || '') })
    });
    var d = await r.json().catch(function(){ return {}; });
    return (d && d.ok) ? 'sent' : 'failed';
  }catch(e){ return 'failed'; }
}
function mailActionOf(act){
  var k = act && act.key;
  if(k === 'payconfirm') return 'payconfirm';
  if(k === 'process') return 'shipped';
  if(k === 'complete') return 'delivered';
  return 'manual';
}
/* ---- WhatsApp 待发标记:后台「今日待办 → 发送信息」据此统计 ---- */
function _waKey(code){ return 'okad_wa_pending_' + String(code || '').toUpperCase(); }
function markWaPending(code, key){
  try{
    localStorage.setItem(_waKey(code), JSON.stringify({ key:key, ts:Date.now(), sent:false }));
  }catch(e){}
}
function markWaSent(code){
  try{
    var raw = localStorage.getItem(_waKey(code));
    var d = raw ? JSON.parse(raw) : {};
    d.sent = true; d.sentTs = Date.now();
    localStorage.setItem(_waKey(code), JSON.stringify(d));
  }catch(e){}
}
function waPendingCount(orders){
  var n = 0;
  (orders || []).forEach(function(o){
    var id = String((o && o.id) || '').toUpperCase();
    if(!id) return;
    try{
      var raw = localStorage.getItem(_waKey(id));
      if(!raw) return;
      var d = JSON.parse(raw);
      if(d && !d.sent) n++;
    }catch(e){}
  });
  return n;
}

/* 生成一条可直接发给客户的 WhatsApp 进度话术（个人号：客服点一下即发出） */
async function waNotifyProgress(orderId){
  var id = String(orderId || '').trim().toUpperCase();
  if(!id){ toast('No order code', '#ef4444'); return; }
  var o = null;
  try{
    var arr = getOrders() || [];
    for(var i = 0; i < arr.length; i++){
      if(String(arr[i].id).toUpperCase() === id){ o = arr[i]; break; }
    }
  }catch(e){}
  if(!o && window._trackOrder && String(window._trackOrder.id).toUpperCase() === id) o = window._trackOrder;
  /* 本机没有这单(后台机器通常如此)→ 去云端拿 */
  if(!o){
    try{
      if(DB && !DB.cfg) DB.init();
      if(DB && DB.cfg && typeof DB.getOrderById === 'function'){
        o = await DB.getOrderById(id);
      }
    }catch(e){ console.warn('[waNotify cloud]', e); }
  }
  if(!o){ toast('Order not found', '#ef4444'); return; }
  /* 客户号码:waPhone / customerPhone / phone 都要认(向导单只有 waPhone) */
  var num = String(o.waPhone || o.customerPhone || o.phone || '').replace(/[^0-9]/g, '');
  if(!num){ toast('⚠ 这单没有客户 WhatsApp 号 — 请先补上号码再推送', '#ef4444', 5000); return; }
  var link = location.origin + '/?track=' + id;
  var m = buildMilestones(o);
  var done = 0;
  m.steps.forEach(function(s){ if(s.state === 'done' || s.state === 'done-frozen') done++; });
  var msg = '🚚 OKAD 物流更新 · ' + id + '\n'
    + '📦 进度 ' + done + '/' + TRACK_STEPS.length + '\n'
    + (o.lastLocation ? '📍 ' + o.lastLocation + '\n' : '')
    + '👉 查看实时进度：' + link;
  window.open('https://wa.me/' + num + '?text=' + encodeURIComponent(msg), '_blank');
  /* 已打开预填话术 → 从「今日待办 → 发送信息」里销掉 */
  try{ markWaSent(id); }catch(e){}
}

/* 从真实订单构造里程碑列表（trackLog 优先，缺失时按状态推导） */
function buildMilestones(o){
  var log = Array.isArray(o.trackLog) && o.trackLog.length ? o.trackLog : null;
  var map = {};
  if(log){
    /* 过滤已废弃节点(confirmed/arrived)：历史单 trackLog 里仍存在，
       不过滤会让 6 段流程的进度计数与排序错乱 */
    log.forEach(function(l){
      if(l && l.key && TRACK_STEPS_RETIRED.indexOf(l.key) < 0) map[l.key] = l;
    });
  } else {
    var implied = STATUS_TO_MILESTONE[o.status] || [];
    var base = o.statusUpdatedAt || o.paidAt || o.date || null;
    implied.forEach(function(k){ map[k] = { key:k, ts:base, note:'derived' }; });
  }
  var cancelled = (o.status === 'Cancelled');
  var doneCount = 0;
  var steps = TRACK_STEPS.map(function(s, idx){
    var hit = map[s.key];
    var state, ts = null;
    if(cancelled){
      state = hit ? 'done' : 'blocked';
    } else if(hit){
      state = 'done'; ts = hit.ts || null;
    } else {
      /* 第一个未完成的环节 = 当前环节 */
      state = null;
    }
    return { key:s.key, icon:s.icon, state:state, ts:ts, label:trackStepLabel(s.key),
             /* 'auto'/'derived' 是状态机内部标记，不是"现在到哪了"，不能显示给客户 */
             note: (hit && hit.note && hit.note !== 'auto' && hit.note !== 'derived') ? hit.note : '' };
  });
  if(cancelled){
    steps.forEach(function(s){
      if(s.state === 'done'){ s.state = 'done-frozen'; doneCount++; }
    });
  } else {
    var cur = -1;
    steps.forEach(function(s,i){ if(s.state === 'done'){ cur = i; } });
    for(var i=0;i<steps.length;i++){
      if(steps[i].state === 'done'){ doneCount++; continue; }
      if(i === cur + 1){ steps[i].state = 'active'; }
      else { steps[i].state = 'blocked'; }
    }
    if(cur + 1 >= steps.length && cur >= 0){
      /* 全部完成 */
    }
  }
  return { steps:steps, done:doneCount, cancelled:cancelled };
}

function statusBadgeOf(o){
  var map = {
    'review_pending':{ bg:'linear-gradient(135deg,#6B7280,#4B5563)', icon:'🕐', key:'tk_st_review_pending' },
    'Pending':       { bg:'linear-gradient(135deg,#6B7280,#4B5563)', icon:'🕐', key:'tk_st_pending' },
    'Quoted':        { bg:'linear-gradient(135deg,#3b82f6,#1d4ed8)', icon:'💬', key:'tk_st_quoted' },
    'Confirmed':     { bg:'linear-gradient(135deg,#3b82f6,#1d4ed8)', icon:'📋', key:'tk_st_confirmed' },
    'Paid':          { bg:'linear-gradient(135deg,#10b981,#059669)', icon:'💳', key:'tk_st_paid' },
    'Shipped':       { bg:'linear-gradient(135deg,var(--orange),#ea580c)', icon:'🚢', key:'tk_st_shipped' },
    'Delivered':     { bg:'linear-gradient(135deg,#10b981,#059669)', icon:'✅', key:'tk_st_delivered' },
    'Cancelled':     { bg:'linear-gradient(135deg,#ef4444,#dc2626)', icon:'✗', key:'tk_st_cancelled' }
  };
  return map[o.status] || map['Pending'];
}

function tsLabel(ts){
  if(!ts) return '';
  try{
    var d = new Date(ts);
    if(isNaN(d.getTime())) return '';
    return fmtDate(ts);
  }catch(e){ return ''; }
}

/* 渲染单个 timeline 节点 */
function trackStepRow(s, idx, total){
  var isLast = idx === total - 1;
  var done = s.state === 'done' || s.state === 'done-frozen';
  var active = s.state === 'active';
  var blocked = s.state === 'blocked';
  var frozen = s.state === 'done-frozen';
  var dotColor = frozen ? '#ef4444' : (done ? 'var(--green)' : (active ? 'var(--orange)' : 'var(--border)'));
  var nameColor = frozen ? '#991B1B' : (done ? 'var(--navy)' : (active ? 'var(--orange)' : 'var(--light)'));
  var pulse = active ? 'animation:pulse 2s infinite' : '';
  var mark = done ? '✓ ' : (active ? '● ' : '');
  /* blocked 状态屏蔽 emoji 图标（否则 ✅ 会让"未发生"看起来像"已完成"） */
  var icon = blocked ? '○' : s.icon;
  var t = tsLabel(s.ts);
  var timeTxt;
  if(done)       timeTxt = t ? t : (s.state === 'done-frozen' ? T('tk_st_cancelled') : T('tk_current'));
  else if(active) timeTxt = T('tk_current');
  else            timeTxt = T('tk_pending');
  var lineColor = frozen ? '#ef4444' : (done ? 'var(--green)' : 'var(--border)');

  return '<div style="display:flex;gap:12px;padding-bottom:' + (isLast ? '0' : '16px') + '">'
    + '<div style="display:flex;flex-direction:column;align-items:center">'
      + '<div style="width:20px;height:20px;border-radius:50%;background:' + dotColor
        + ';border:3px solid ' + (blocked ? '#fff' : dotColor) + ';box-shadow:0 0 0 3px '
        + (blocked ? 'var(--border)' : 'transparent') + ';' + pulse + '"></div>'
      + (isLast ? '' : '<div style="width:2px;flex:1;background:' + lineColor + ';margin-top:4px"></div>')
    + '</div>'
    + '<div style="flex:1;min-width:0;padding-top:1px">'
      + '<div style="font-size:13px;font-weight:700;color:' + nameColor + '">' + icon + ' ' + mark + escapeHtml(s.label) + '</div>'
      + '<div style="font-size:11px;color:var(--light);margin-top:2px">' + escapeHtml(timeTxt) + '</div>'
      /* 后台推进时填的"现在到哪了"，直接显示在节点下方 */
      + (s.note ? '<div style="font-size:11px;color:var(--orange);font-weight:800;margin-top:3px;line-height:1.4">📍 '
          + escapeHtml(s.note) + '</div>' : '')
    + '</div>'
  + '</div>';
}

/* 顶部状态卡片 */
function trackHeaderCard(badge, code, o){
  var title = T(badge.key);
  var sub = code;
  if(o && o.route){
    sub = code + ' · ' + T('tk_order_meta', {
      route:o.route, method:o.method||'', wt:o.wt||'0', vol:o.vol||'0'
    });
  }
  return '<div style="background:' + badge.bg + ';color:#fff;padding:16px;border-radius:14px;margin-bottom:16px;display:flex;align-items:center;gap:14px">'
    + '<div style="font-size:36px">' + badge.icon + '</div>'
    + '<div style="flex:1;min-width:0">'
      + '<div style="font-size:16px;font-weight:800;margin-bottom:3px">' + escapeHtml(title) + '</div>'
      + '<div style="font-size:12px;opacity:.85;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + escapeHtml(sub) + '</div>'
    + '</div>'
    + '</div>';
}

/* ===== 渲染分支 ===== */
/* ===== 可分享的追踪链接 =====
   与 window.load 里的 ?track=OKADxxxx 分支配套:
   复制/分享出去的链接,别人打开会直接落到追踪页并自动查询这票货。
   之前结果页只有一串单号,货代/客户拿不到可转发的链接 → 「找不到链接」。 */
function trackShareUrl(code){
  return window.location.origin + window.location.pathname + '?track=' + encodeURIComponent(String(code || '').trim().toUpperCase());
}
function copyTrackLink(code){
  var u = trackShareUrl(code);
  try{
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(u).catch(function(){});
    } else {
      var ta = document.createElement('textarea');
      ta.value = u; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try{ document.execCommand('copy'); }catch(e){}
      document.body.removeChild(ta);
    }
  }catch(e){}
  toast('✓ Tracking link copied 追踪链接已复制', 'var(--green)');
  try{ track('track_link_copied', { code: code }); }catch(e){}
}
function shareTrackLink(code){
  var u = trackShareUrl(code);
  if(navigator.share){
    navigator.share({ title:'OKAD AFRICA · Tracking ' + code, text:'Track your OKAD shipment: ' + code, url:u })
      .catch(function(){ /* 用户取消分享,不打扰 */ });
  } else { copyTrackLink(code); }
}

/* ===== 二期:代购单(INQ-)客户自助追踪视图 =====
   客户点开分享链接 → 看到 6 段采购进度 + 报价付款卡 + 采购链接 + WhatsApp 联系。
   付款按钮按运营方案:只显示收款方式 + WhatsApp 联系,不接在线支付网关。 */
function assistTrackUnpack(o){
  o = o || {};
  /* 云端代购单的完整字段在 notes 里,getOrderById 已解析;这里再兜底一次 */
  var d = o;
  if(o.notes && typeof o.notes === 'string'){
    try{ var n = JSON.parse(o.notes); if(n && typeof n === 'object'){
      Object.keys(n).forEach(function(k){ if(d[k] === undefined || d[k] === '') d[k] = n[k]; });
    }}catch(e){}
  }
  return d;
}
function assistTrackCopy(){
  var c = {
    en:{ title:'Your Assisted Purchase', progress:'Purchase progress',
         new:'New', contacted:'Contacted', quoted:'Quoted', purchased:'Purchased', shipped:'Shipped', done:'Done',
         goods:'Goods', fee:'OKAD service fee', total:'Total to pay',
         paytitle:'💳 How to pay', paynote:'Pay after you receive the official payment details on WhatsApp with your order ID. Never pay to public placeholder numbers.',
         paybtn:'💬 Get payment details on WhatsApp', srcline:'🛒 Product source (for your reference)',
         nosrc:'Source link not recorded for this request.', contact:'💬 Contact OKAD',
         waitquote:'We are verifying the China supplier and preparing your quote. Usually within 24–48h.',
         shippedmsg:'Your item has shipped. Track the airway/sea waybill sent to you on WhatsApp.',
         donemsg:'Done — your goods are on the way to you. Thank you for using OKAD.' },
    zh:{ title:'你的代购订单', progress:'采购进度',
         new:'新单', contacted:'已联系', quoted:'已报价', purchased:'已采购', shipped:'已发货', done:'完成',
         goods:'货值', fee:'OKAD 服务费', total:'应付合计',
         paytitle:'💳 付款方式', paynote:'请在 WhatsApp 收到含你订单号的官方收款信息后再付款。切勿向公开示例账号付款。',
         paybtn:'💬 在 WhatsApp 获取收款信息', srcline:'🛒 商品来源链接(供你核对)',
         nosrc:'本单未记录商品来源链接。', contact:'💬 联系 OKAD',
         waitquote:'我们正在核实中国供应商并准备报价,通常 24–48 小时内。',
         shippedmsg:'你的货已发出,运单号已通过 WhatsApp 发给你。',
         donemsg:'已完成 —— 货物正在送给你,感谢使用 OKAD。' },
    fr:{ title:'Votre achat assisté', progress:'Progression de l’achat',
         new:'Nouveau', contacted:'Contacté', quoted:'Devis', purchased:'Acheté', shipped:'Expédié', done:'Terminé',
         goods:'Marchandise', fee:'Frais de service OKAD', total:'Total à payer',
         paytitle:'💳 Comment payer', paynote:'Payez après avoir reçu les coordonnées officielles sur WhatsApp avec votre numéro de commande. Ne payez jamais les comptes publics.',
         paybtn:'💬 Obtenir les coordonnées sur WhatsApp', srcline:'🛒 Lien du produit source (pour vérification)',
         nosrc:'Aucun lien source enregistré pour cette demande.', contact:'💬 Contacter OKAD',
         waitquote:'Nous vérifions le fournisseur chinois et préparons votre devis. Généralement sous 24 à 48 h.',
         shippedmsg:'Votre article a été expédié. Le numéro de suivi vous a été envoyé sur WhatsApp.',
         donemsg:'Terminé — vos marchandises sont en route. Merci d’avoir utilisé OKAD.' }
  };
  return c[curLang] || c.en;
}
function renderAssistTrack(o, code, tl){
  var d = assistTrackUnpack(o);
  var c = assistTrackCopy();
  var st = String(d.status || 'lead');
  var idx = (typeof assistStepIdx === 'function') ? assistStepIdx(st) : 0;
  var steps = [
    {k:'lead',label:c.new},{k:'contacted',label:c.contacted},{k:'quoted',label:c.quoted},
    {k:'purchased',label:c.purchased},{k:'shipped',label:c.shipped},{k:'done',label:c.done}
  ];
  var phone = String(d.phone || d.waPhone || '').replace(/[^\d]/g,'');
  var goods = Number(d.goodsAmount||0), pct = Number(d.serviceFeePct||0) || 7;
  var fee = Number(d.serviceFee||0) || Math.max(goods*pct/100, 58);
  var total = Number(d.totalUSD||0) || (goods+fee);
  var hasQuote = goods > 0;

  var html = '<div style="background:linear-gradient(135deg,#1e3a8a,#2563eb);color:#fff;padding:16px;border-radius:14px;margin-bottom:16px">'
    + '<div style="font-size:11px;opacity:.85;letter-spacing:.5px">OKAD · ASSISTED PURCHASE 代购</div>'
    + '<div style="font-size:17px;font-weight:900;margin:3px 0">' + escapeHtml(d.title || d.product || 'Assisted order') + '</div>'
    + '<div style="font-size:12px;opacity:.9">' + escapeHtml(code) + (d.qty ? ' · ×' + fmtNum(d.qty,0) : '') + (d.customer ? ' · ' + escapeHtml(d.customer) : '') + '</div>'
    + '</div>';

  /* 云同步提示 */
  if(d._fromCloud){
    html += '<div style="display:flex;align-items:center;gap:6px;margin-bottom:12px;padding:8px 12px;background:var(--bg);border:1px solid var(--border);border-radius:8px">'
      + '<span>☁️</span><span style="font-size:12px;color:var(--mid);font-weight:600">Synced from cloud</span></div>';
  }

  /* 6 段进度 */
  html += '<div style="display:flex;align-items:center;gap:6px;margin-bottom:14px;padding:8px 12px;background:var(--orange-l);border-radius:8px">'
    + '<span>🤖</span><span style="font-size:12px;color:var(--navy);font-weight:600">' + escapeHtml(c.progress) + ' · ' + (idx+1) + '/' + steps.length + '</span></div>';
  html += '<div style="background:var(--card-bg,#fff);border:1px solid var(--border);border-radius:12px;padding:14px;margin-bottom:14px">';
  steps.forEach(function(s,i){
    var done = i < idx, cur = i === idx;
    var dot = done ? '#16a34a' : (cur ? 'var(--orange)' : '#e5e7eb');
    var txt = done ? '#fff' : (cur ? 'var(--orange)' : 'var(--light,#9ca3af)');
    html += '<div style="display:flex;align-items:flex-start;gap:10px;position:relative;padding-bottom:14px">'
      + (i < steps.length-1 ? '<div style="position:absolute;left:11px;top:24px;bottom:0;width:2px;background:' + (i < idx-1 ? '#16a34a' : '#e5e7eb') + '"></div>' : '')
      + '<div style="width:24px;height:24px;flex:0 0 24px;border-radius:50%;background:' + dot + ';color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:800;' + (cur ? 'box-shadow:0 0 0 4px rgba(249,115,22,.2)' : '') + '">' + (done ? '✓' : (i+1)) + '</div>'
      + '<div style="font-size:13px;font-weight:' + (cur ? '800' : '600') + ';color:' + txt + ';padding-top:2px">' + escapeHtml(s.label) + (cur ? ' · ' + (curLang==='zh'?'当前':'current') : '') + '</div>'
      + '</div>';
  });
  html += '</div>';

  /* 当前状态说明 */
  var hint = st==='quoted' ? (curLang==='zh'?'你的报价已准备好,请查看下方金额并联系 OKAD 确认。':'Your quote is ready — check the amount below and confirm with OKAD.')
    : st==='lead' ? c.waitquote : st==='shipped' ? c.shippedmsg : st==='done' ? c.donemsg : '';
  if(hint){
    html += '<div style="padding:10px 12px;background:rgba(37,99,235,.07);border-left:3px solid #2563eb;border-radius:8px;font-size:12px;color:var(--navy);line-height:1.6;margin-bottom:14px">' + escapeHtml(hint) + '</div>';
  }

  /* 报价付款卡 */
  if(hasQuote){
    html += '<div style="background:rgba(249,115,22,.08);border:1.5px solid var(--orange);border-radius:12px;padding:13px 15px;margin-bottom:14px">'
      + '<div style="font-size:11px;font-weight:900;color:var(--orange);margin-bottom:9px">' + escapeHtml(c.paytitle) + '</div>'
      + '<div style="display:flex;justify-content:space-between;font-size:12px;color:var(--navy);margin-bottom:5px"><span>' + escapeHtml(c.goods) + '</span><b>' + fmtMoney(goods.toFixed(2)) + '</b></div>'
      + '<div style="display:flex;justify-content:space-between;font-size:12px;color:var(--navy);margin-bottom:8px"><span>' + escapeHtml(c.fee) + ' ' + pct + '%</span><b>' + fmtMoney(fee.toFixed(2)) + '</b></div>'
      + '<div style="display:flex;justify-content:space-between;font-size:15px;font-weight:900;color:var(--navy);border-top:1px dashed var(--border);padding-top:9px"><span>' + escapeHtml(c.total) + '</span><b style="color:var(--orange)">' + fmtMoney(total.toFixed(2)) + '</b></div>'
      + '<div style="font-size:10.5px;color:var(--mid);line-height:1.6;margin-top:9px">' + escapeHtml(c.paynote) + '</div>';
    if(phone){
      var wmsg = 'Hi OKAD, I want to confirm payment for my assisted order ' + code + ' (total ' + fmtMoney(total.toFixed(2)) + '). Please send me the official payment details.';
      html += '<a href="https://wa.me/' + phone + '?text=' + encodeURIComponent(wmsg) + '" target="_blank" rel="noopener" style="display:block;text-align:center;margin-top:11px;padding:11px;background:#25D366;color:#fff;border-radius:10px;font-weight:800;font-size:12px;text-decoration:none">💬 ' + escapeHtml(c.paybtn) + '</a>';
    }
    html += '</div>';
  }

  /* 采购来源链接 */
  var src = '';
  try{ src = safeProductUrl(d.productUrl || d.url || d.sourceUrl || d.listingUrl) || ''; }catch(e){}
  html += '<div style="background:var(--bg);border:1px solid var(--border);border-radius:10px;padding:11px 12px;margin-bottom:14px">'
    + '<div style="font-size:10px;font-weight:900;color:var(--mid);letter-spacing:.5px;margin-bottom:6px">' + escapeHtml(c.srcline) + '</div>'
    + (src ? '<a href="' + escapeHtml(src) + '" target="_blank" rel="noopener" style="font-size:11px;color:var(--blue);word-break:break-all;text-decoration:underline">' + escapeHtml(src) + '</a>'
           : '<div style="font-size:11px;color:var(--light)">' + escapeHtml(c.nosrc) + '</div>')
    + '</div>';

  /* 追踪链接(可分享) + 联系客服 */
  html += '<div style="padding:11px 12px;background:var(--bg);border:1px solid var(--border);border-radius:10px;margin-bottom:14px">'
    + '<div style="font-size:10px;font-weight:900;color:var(--mid);letter-spacing:.6px;margin-bottom:6px">🔗 TRACKING LINK 追踪链接</div>'
    + '<div style="font-size:11px;color:var(--navy);word-break:break-all;line-height:1.5;margin-bottom:9px">' + escapeHtml(trackShareUrl(code)) + '</div>'
    + '<button onclick="copyTrackLink(\'' + escapeHtml(code) + '\')" style="width:100%;padding:9px 12px;background:var(--orange);color:#000;border:none;border-radius:20px;font-size:12px;font-weight:800;cursor:pointer;font-family:inherit">📋 Copy link 复制链接</button>'
    + '</div>';
  html += '<div style="display:flex;justify-content:center">'
    + (phone ? '<a href="https://wa.me/' + phone + '" target="_blank" rel="noopener" style="background:transparent;border:1px solid var(--border);color:var(--mid);border-radius:20px;padding:9px 18px;font-size:12px;font-weight:700;text-decoration:none">' + escapeHtml(c.contact) + '</a>'
             : '<button onclick="openWhatsApp()" style="background:transparent;border:1px solid var(--border);color:var(--mid);border-radius:20px;padding:9px 18px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">' + escapeHtml(c.contact) + '</button>')
    + '</div>';

  tl.innerHTML = html;
  window._trackOrder = d;
  try{ track('assist_track_view', { code: code, status: st }); }catch(e){}
}

function renderTrackFound(o, code, tl){
  /* 二期:代购单(INQ-)走专用客户视图:6段采购进度 + 报价付款卡 + 采购链接,
     不套物流 5 段里程碑(状态语义不同,强套会错乱)。 */
  var isAssist = /^INQ-/i.test(String(code||'')) || (o && o.type === 'okad_assisted');
  if(isAssist){ return renderAssistTrack(o, code, tl); }
  var badge = statusBadgeOf(o);
  var m = buildMilestones(o);
  var html = trackHeaderCard(badge, code, o);
  /* 记住当前订单：追踪页可能来自云端，付款页要用同一份数据判断是否已收款 */
  window._trackOrder = o;

  if(o._fromCloud){
    html += '<div style="display:flex;align-items:center;gap:6px;margin-bottom:12px;padding:8px 12px;background:var(--bg);border:1px solid var(--border);border-radius:8px">'
      + '<span style="font-size:13px">☁️</span>'
      + '<span style="font-size:12px;color:var(--mid);font-weight:600">Synced from cloud</span>'
      + '</div>';
  }

  /* 📐 询价单重量/体积为系统按估算密度反推，明确告知，避免客户/运营以为"填的数被改了" */
  if(o && (o.source === 'wizard' || String(o.notes||'').indexOf('"source":"wizard"') >= 0)){
    html += '<div style="display:flex;align-items:flex-start;gap:8px;margin-bottom:12px;padding:9px 12px;background:rgba(245,158,11,.09);border:1px solid rgba(245,158,11,.35);border-left:3px solid var(--orange);border-radius:8px">'
      + '<span style="font-size:14px;line-height:1.2">📐</span>'
      + '<span style="font-size:11.5px;color:var(--navy);line-height:1.55">'
      +   '<b>Weight / volume is an estimate.</b> 重量/体积为询价时的估算值（按体积 × 密度推算），最终以实际收货称重为准。<br>'
      +   '<span style="color:var(--mid)">Prices shown are indicative — our team confirms the final charge on WhatsApp.</span>'
      + '</span>'
      + '</div>';
  }

  html += '<div style="display:flex;align-items:center;gap:6px;margin-bottom:12px;padding:8px 12px;background:var(--orange-l);border-radius:8px">'
    + '<span style="font-size:13px">🤖</span>'
    + '<span style="font-size:12px;color:var(--navy);font-weight:600">'
      + escapeHtml(T('tk_progress', { done:m.done, total:TRACK_STEPS.length })) + '</span>'
    + '</div>';

  if(m.cancelled){
    html += '<div style="display:flex;align-items:center;gap:8px;margin-bottom:14px;padding:10px 12px;background:#FEF2F2;border:1px solid #FECACA;border-radius:10px">'
      + '<span style="font-size:14px">⚠️</span>'
      + '<span style="font-size:12px;color:#B91C1C;font-weight:700">' + escapeHtml(T('tk_st_cancelled')) + '</span>'
      + '</div>';
  }

  /* 📍 最新位置：后台"接单/处理/完成"填的那句话，客户第一眼就看到 */
  var locNow = String(o.lastLocation || '');
  if(!locNow && Array.isArray(o.trackLog)){
    for(var li = o.trackLog.length - 1; li >= 0; li--){
      var ln = o.trackLog[li];
      if(ln && ln.note && ln.note !== 'auto' && ln.note !== 'derived'){ locNow = String(ln.note); break; }
    }
  }
  if(locNow){
    html += '<div style="display:flex;align-items:flex-start;gap:8px;margin-bottom:12px;padding:10px 12px;'
      + 'background:var(--orange-l);border-left:3px solid var(--orange);border-radius:8px">'
      + '<span style="font-size:14px;line-height:1.2">📍</span>'
      + '<div style="flex:1;min-width:0">'
      + '<div style="font-size:10px;font-weight:900;color:var(--mid);letter-spacing:.5px">CURRENT LOCATION 现在到哪了</div>'
      + '<div style="font-size:13px;font-weight:800;color:var(--navy);margin-top:2px;line-height:1.4">'
      + escapeHtml(locNow) + '</div></div></div>';
  }

  m.steps.forEach(function(s, i){ html += trackStepRow(s, i, m.steps.length); });

  /* 回执图片：客户自己传的 + 后台传的，双方看到同一份 */
  var rcpt = rcptStripHtml(o);
  if(rcpt){
    html += '<div style="margin-top:14px">'
      + '<div style="font-size:10px;font-weight:900;color:var(--mid);letter-spacing:.6px;margin-bottom:7px">📎 RECEIPTS 回执</div>'
      + rcpt + '</div>';
  } else {
    html += '<div style="margin-top:14px;padding:10px 12px;background:var(--bg);border:1px dashed var(--border);border-radius:10px;font-size:11px;color:var(--mid);line-height:1.5">'
      + '📎 No receipt uploaded yet. Send us your payment / delivery photo and we confirm faster.</div>';
  }

  /* 第 4 段「付款」：已收款的订单直接展示后台确认结果，不再让客户重复付款 */
  var paidNow = orderIsPaid(o);
  if(paidNow){
    html += '<div style="margin-top:14px;display:flex;align-items:center;gap:8px;padding:10px 12px;'
      + 'background:rgba(16,185,129,.08);border:1.5px solid var(--green);border-radius:10px">'
      + '<span style="font-size:16px;line-height:1.2">✅</span>'
      + '<div style="flex:1;min-width:0">'
      + '<div style="font-size:12px;font-weight:800;color:var(--green)">付款成功 · Payment received</div>'
      + '<div style="font-size:11px;color:var(--mid);margin-top:2px;line-height:1.4">'
      + 'OKAD 已确认收款，货物进入下一步</div>'
      + '</div></div>';
  }

  /* 🔗 可分享的追踪链接:查询到结果后,货代/客户能直接复制转发给相关人 */
  html += '<div style="margin-top:14px;padding:11px 12px;background:var(--bg);border:1px solid var(--border);border-radius:10px">'
    + '<div style="font-size:10px;font-weight:900;color:var(--mid);letter-spacing:.6px;margin-bottom:6px">🔗 TRACKING LINK 追踪链接</div>'
    + '<div style="font-size:11px;color:var(--navy);word-break:break-all;line-height:1.5;margin-bottom:9px">' + escapeHtml(trackShareUrl(code)) + '</div>'
    + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
    + '<button onclick="copyTrackLink(\'' + escapeHtml(code) + '\')" style="flex:1;min-width:120px;padding:9px 12px;background:var(--orange);color:#000;border:none;border-radius:20px;font-size:12px;font-weight:800;cursor:pointer;font-family:inherit">'
    + '📋 Copy link 复制链接</button>'
    + '<button onclick="shareTrackLink(\'' + escapeHtml(code) + '\')" style="flex:1;min-width:120px;padding:9px 12px;background:transparent;border:1px solid var(--border);color:var(--navy);border-radius:20px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">'
    + '📤 Share 分享</button>'
    + '</div>'
    + '<div style="font-size:10px;color:var(--light);margin-top:8px;line-height:1.5">发给货代或客户，打开链接即可直接看到这票货的最新状态。</div>'
    + '</div>';

  html += '<div style="margin-top:14px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap">';
  if(!paidNow){
    html += '<button onclick="openPayForOrder(\'' + escapeHtml(code) + '\')" style="background:#10b981;color:#fff;border:none;border-radius:20px;padding:9px 18px;font-size:12px;font-weight:800;cursor:pointer;font-family:inherit">'
      + '💳 Pay now 去付款</button>';
  }
  /* 「📎 Upload receipt 上传回执」已移除:付款成功后由后台确认收款,
     客户再传一次回执没有作用,只保留付款入口与联系客服。 */
  html += '<button onclick="openWhatsApp()" style="background:transparent;border:1px solid var(--border);color:var(--mid);border-radius:20px;padding:8px 18px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">'
    + escapeHtml(T('tk_contact')) + '</button></div>';

  tl.innerHTML = html;
  /* 客户停留在追踪页时自动跟进后台更新（后台一推进，这里 30s 内自己变） */
  startTrackAutoRefresh(code);
}

/* 是否已收款：状态 Paid / 有 paidAt / 时间轴已点亮 payment 节点 */
function orderIsPaid(o){
  if(!o) return false;
  if(o.status === 'Paid' || o.paidAt) return true;
  var log = o.trackLog || [];
  for(var i = 0; i < log.length; i++){
    if(log[i] && log[i].key === 'payment') return true;
  }
  return false;
}

/* 追踪页第 4 段「付款」→ 直达付款页
   已收款的订单落到成功态；未收款的正常走 选方式 → 传凭证 流程 */
function openPayForOrder(code){
  var id = String(code || '').trim().toUpperCase();
  if(!id){ toast('No order code', '#ef4444'); return; }
  currentReviewOrderId = id;
  var o = (window._trackOrder && String(window._trackOrder.id).toUpperCase() === id)
        ? window._trackOrder : null;
  showPage('payPage');
  var cb = document.getElementById('payConfirmBtn');
  var s2 = document.getElementById('payStep2');
  var s3 = document.getElementById('payStep3');
  if(o && orderIsPaid(o)){
    if(cb) cb.style.display = 'none';
    if(s2) s2.style.display = 'none';
    if(s3) showPayStep3('approved', { note: 'Order ' + id + ' · 已收款 / payment confirmed' });
  } else {
    if(s3) s3.style.display = 'none';
    if(s2) s2.style.display = 'none';
    if(cb) cb.style.display = '';
    toast('选择支付方式并完成付款', 'var(--orange)');
  }
}

/* 客户停在追踪页时自动跟进后台进度（30s 轮询云端，状态变了就地刷新） */
var _trackRefreshTimer = null;
var _trackRefreshCode = '';
var _trackRefreshSig = '';
function startTrackAutoRefresh(code){
  var id = String(code || '').trim().toUpperCase();
  if(!id) return;
  try{ if(_trackRefreshTimer){ clearInterval(_trackRefreshTimer); _trackRefreshTimer = null; } }catch(e){}
  _trackRefreshCode = id;
  _trackRefreshSig = trackSig(window._trackOrder);
  _trackRefreshTimer = setInterval(async function(){
    /* 离开追踪页就停掉，别在后台空转 */
    var tp = document.getElementById('trackPage');
    if(!tp || !tp.classList.contains('show')){
      try{ clearInterval(_trackRefreshTimer); _trackRefreshTimer = null; }catch(e){}
      return;
    }
    try{
      var remote = await DB.getOrderById(_trackRefreshCode);
      if(!remote || !remote.id) return;
      var sig = trackSig(remote);
      if(sig && sig !== _trackRefreshSig){
        _trackRefreshSig = sig;
        var tl = document.getElementById('timeline');
        if(tl) renderTrackFound(remote, _trackRefreshCode, tl);
        toast('🔔 有新进展 · ' + (remote.lastLocation || '物流已更新'), 'var(--orange)');
      }
    }catch(e){}
  }, 30000);
}
/* 订单指纹：进度变了才算"有更新"，避免无意义重绘 */
function trackSig(o){
  if(!o) return '';
  var keys = (o.trackLog || []).map(function(l){ return l && l.key; }).join(',');
  return [o.status, keys, o.lastLocation || '', (o.receipts || []).length].join('|');
}

function renderTrackNotFound(code, tl){
  var html = '<div style="background:linear-gradient(135deg,#ef4444,#dc2626);color:#fff;padding:16px;border-radius:14px;margin-bottom:16px;display:flex;align-items:center;gap:14px">'
    + '<div style="font-size:36px">🔍</div>'
    + '<div style="flex:1;min-width:0">'
      + '<div style="font-size:16px;font-weight:800;margin-bottom:3px">' + escapeHtml(T('tk_notfound_title')) + '</div>'
      + '<div style="font-size:12px;opacity:.9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">'
        + escapeHtml(code) + '</div>'
    + '</div></div>';

  html += '<div style="display:flex;align-items:flex-start;gap:8px;margin-bottom:16px;padding:10px 12px;background:#FEF2F2;border:1px solid #FECACA;border-radius:10px">'
    + '<span style="font-size:14px;line-height:1.2">❗</span>'
    + '<span style="font-size:12px;color:#B91C1C;line-height:1.5">' + escapeHtml(T('tk_notfound_msg')) + '</span>'
    + '</div>';

  /* 第一步 = 错误态，不是绿色 ✓ */
  html += '<div style="display:flex;gap:12px;padding-bottom:16px">'
    + '<div style="display:flex;flex-direction:column;align-items:center">'
      + '<div style="width:22px;height:22px;border-radius:50%;background:#ef4444;color:#fff;border:3px solid #fff;box-shadow:0 0 0 3px #FECACA;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:900;line-height:1">✕</div>'
      + '<div style="width:2px;flex:1;background:var(--border);margin-top:4px"></div>'
    + '</div>'
    + '<div style="flex:1;min-width:0;padding-top:2px">'
      + '<div style="font-size:13px;font-weight:800;color:#dc2626">✕ ' + escapeHtml(T('tk_notfound_step')) + '</div>'
      + '<div style="font-size:11px;color:var(--light);margin-top:2px">' + escapeHtml(T('tk_pending')) + '</div>'
    + '</div></div>';

  /* 后续环节全部灰掉，明确表示"未发生"而不是"进行中" */
  for(var i = 1; i < TRACK_STEPS.length; i++){
    html += trackStepRow({ key:TRACK_STEPS[i].key, icon:TRACK_STEPS[i].icon,
      state:'blocked', ts:null, label:trackStepLabel(TRACK_STEPS[i].key) }, i, TRACK_STEPS.length);
  }

  html += '<div style="margin-top:18px;text-align:center">'
    + '<button onclick="openWhatsApp()" style="background:transparent;border:1px solid var(--border);color:var(--mid);border-radius:20px;padding:8px 18px;font-size:12px;font-weight:700;cursor:pointer">'
    + escapeHtml(T('tk_contact')) + '</button></div>';

  tl.innerHTML = html;
}

function renderTrackInvalid(code, tl){
  var html = '<div style="background:linear-gradient(135deg,#f59e0b,#d97706);color:#fff;padding:16px;border-radius:14px;margin-bottom:16px;display:flex;align-items:center;gap:14px">'
    + '<div style="font-size:36px">⚠️</div>'
    + '<div style="flex:1;min-width:0">'
      + '<div style="font-size:16px;font-weight:800;margin-bottom:3px">' + escapeHtml(T('tk_invalid_title')) + '</div>'
      + '<div style="font-size:12px;opacity:.9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">'
        + escapeHtml(code) + '</div>'
    + '</div></div>';
  html += '<div style="margin-bottom:16px;padding:10px 12px;background:var(--orange-l);border-radius:10px">'
    + '<div style="font-size:12px;color:var(--navy);line-height:1.6">'
      + escapeHtml(T('tk_invalid_msg')) + '<br>' + escapeHtml(T('tk_invalid_tip')) + '</div></div>';
  html += '<div style="display:flex;gap:12px">'
    + '<div style="width:22px;height:22px;border-radius:50%;background:#f59e0b;color:#fff;border:3px solid #fff;box-shadow:0 0 0 3px #FDE68A;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:900;line-height:1">✕</div>'
    + '<div style="flex:1;min-width:0;padding-top:2px">'
      + '<div style="font-size:13px;font-weight:800;color:#b45309">✕ ' + escapeHtml(T('tk_invalid_step')) + '</div>'
    + '</div></div>';
  tl.innerHTML = html;
}

/* 示例（仅当用户主动点击示例按钮才走这里，卡片上带明显 DEMO 标记） */
function renderTrackSample(tl){
  var steps = TRACK_STEPS.map(function(s){
    return { key:s.key, icon:s.icon, state:'blocked', ts:null, label:trackStepLabel(s.key) };
  });
  /* 示例刻意展示 2/6：前2步 done，第3步 active */
  ['warehouse','packed'].forEach(function(k){
    var st = steps.find(function(x){ return x.key === k; });
    if(st){ st.state = 'done'; st.ts = null; }
  });
  steps[2].state = 'active';

  var html = '<div style="background:repeating-linear-gradient(45deg,#6B7280,#6B7280 12px,#5B6470 12px,#5B6470 24px);color:#fff;padding:16px;border-radius:14px;margin-bottom:16px;display:flex;align-items:center;gap:14px">'
    + '<div style="font-size:36px">🧪</div>'
    + '<div style="flex:1;min-width:0">'
      + '<div style="display:flex;align-items:center;gap:8px;margin-bottom:3px">'
        + '<span style="font-size:16px;font-weight:800">' + escapeHtml(T('tk_sample_title')) + '</span>'
        + '<span style="font-size:9px;font-weight:900;background:#fff;color:#6B7280;padding:2px 7px;border-radius:6px;letter-spacing:.5px">'
          + escapeHtml(T('tk_sample_badge')) + '</span>'
      + '</div>'
      + '<div style="font-size:12px;opacity:.9">' + escapeHtml(T('tk_sample_note')) + '</div>'
    + '</div></div>';
  html += '<div style="display:flex;align-items:center;gap:6px;margin-bottom:12px;padding:8px 12px;background:var(--orange-l);border-radius:8px">'
    + '<span style="font-size:13px">🤖</span><span style="font-size:12px;color:var(--navy);font-weight:600">'
    + escapeHtml(T('tk_progress', { done:2, total:6 })) + '</span></div>';
  steps.forEach(function(s, i){ html += trackStepRow(s, i, steps.length); });
  tl.innerHTML = html;
}

/* 兼容旧调用：不再编造数据，一切走真实订单 */
function renderTrackResult(num, tl){
  doTrackQuery(num, tl);
}

/* ===== 查询主流程 ===== */
function isValidTrackCode(code){
  var c = String(code||'').trim();
  /* OKAD 物流追踪码 + INQ- 代购询价单号(二期:代购客户也能自助查进度) */
  return /^OKAD\d{6,12}$/i.test(c) || /^INQ-[A-Z0-9]+$/i.test(c);
}
function findLocalOrder(code){
  var arr = getOrders() || [];
  var c = String(code||'').trim().toUpperCase();
  for(var i=0;i<arr.length;i++){
    if(arr[i] && String(arr[i].id||'').trim().toUpperCase() === c) return arr[i];
  }
  return null;
}

async function doTrackQuery(num, tl){
  var code = String(num||'').trim();

  if(!isValidTrackCode(code)){
    renderTrackInvalid(code, tl);
    return null;
  }

  /* 1) 本机订单 */
  var local = findLocalOrder(code);
  if(local){
    /* 推导出的里程碑立刻落盘：否则后续改成 Cancelled 会把已完成的环节全抹掉 */
    if(syncOrderTrackLog(local)){
      var arr = getOrders();
      arr.forEach(function(x){ if(x && x.id === local.id) x.trackLog = local.trackLog; });
      saveOrders(arr);
      if(DB && DB.cfg){ DB.updateOrderFields(local.id, { trackLog:local.trackLog }).catch(function(){}); }
    }
    renderTrackFound(local, code, tl);
    return local;
  }

  /* 2) 云端（跨设备） */
  if(DB && DB.cfg){
    try{
      var remote = await DB.getOrderById(code);
      if(remote){
        renderTrackFound(remote, code, tl);
        return remote;
      }
    }catch(e){ console.warn('[track] cloud lookup failed', e); }
  }

  /* 3) 查无此单 —— 明确报"不存在"，不再伪造进度 */
  renderTrackNotFound(code, tl);
  return null;
}

async function doTrack(){
  var input = document.getElementById('trackInput');
  if(!input) return;
  var num = input.value.trim();
  if(!num) return;

  saveTrackHistory(num);

  var tl = document.getElementById('timeline');
  if(!tl) return;

  tl.innerHTML = '<div style="text-align:center;padding:30px 0">'
    + '<div style="display:inline-block;width:40px;height:40px;border:3px solid var(--border);border-top-color:var(--orange);border-radius:50%;animation:spin 1s linear infinite"></div>'
    + '<div style="font-size:13px;color:var(--mid);margin-top:12px;font-weight:600">'
      + escapeHtml(T('tk_checking')) + '</div>'
    + '<div style="font-size:11px;color:var(--light);margin-top:4px">Code: ' + escapeHtml(num) + '</div>'
  + '</div>';
  tl.classList.add('show');
  tl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  await doTrackQuery(num, tl);
  renderTrackChips();
}

/* 追踪页示例/快捷 chips —— 用本机真实订单，示例明确标注 */
function renderTrackChips(){
  var wrap = document.getElementById('trackChips');
  if(!wrap) return;
  var orders = (getOrders() || []).filter(function(o){ return o && o.id; }).slice(0, 4);
  var html = '<span style="font-size:11px;color:rgba(255,255,255,.5)">'
    + escapeHtml(T('tk_your_orders')) + '</span>';
  if(!orders.length){
    html += '<span style="font-size:11px;color:rgba(255,255,255,.45)">'
      + escapeHtml(T('tk_no_orders')) + '</span>';
  }
  orders.forEach(function(o){
    html += '<button onclick="document.getElementById(\'trackInput\').value=\'' + escapeHtml(o.id)
      + '\';doTrack()" style="padding:4px 10px;background:rgba(255,255,255,.1);border:none;border-radius:6px;color:#fff;font-size:11px;cursor:pointer">'
      + escapeHtml(o.id) + '</button>';
  });
  html += '<button onclick="renderTrackSample(document.getElementById(\'timeline\'));document.getElementById(\'timeline\').classList.add(\'show\')" '
    + 'style="padding:4px 10px;background:rgba(255,255,255,.06);border:1px dashed rgba(255,255,255,.35);border-radius:6px;color:rgba(255,255,255,.75);font-size:11px;cursor:pointer">'
    + escapeHtml(T('tk_view_sample')) + '</button>';
  wrap.innerHTML = html;
}

/* 保存查询历史 */
function saveTrackHistory(code){
  try {
    var history = JSON.parse(localStorage.getItem('okad_track_history') || '[]');
    history = history.filter(function(h){ return h.code !== code; });
    history.unshift({ code: code, time: Date.now() });
    if(history.length > 10) history = history.slice(0, 10);
    localStorage.setItem('okad_track_history', JSON.stringify(history));
  } catch(e) {}
}

/* 显示查询历史 */
function showTrackHistory(){
  var container = document.getElementById('trackHistory');
  var list = document.getElementById('trackHistoryList');
  if(!container || !list) return;

  try {
    var history = JSON.parse(localStorage.getItem('okad_track_history') || '[]');
    if(history.length === 0){
      container.style.display = 'none';
      return;
    }

    var html = '';
    history.forEach(function(h){
      var date = new Date(h.time);
      var timeStr = date.getMonth()+1 + '/' + date.getDate() + ' ' + String(date.getHours()).padStart(2,'0') + ':' + String(date.getMinutes()).padStart(2,'0');
      html += '<div onclick="document.getElementById(\'trackInput\').value=\'' + escapeHtml(h.code) + '\';doTrack()" style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:var(--bg);border:1px solid var(--border);border-radius:10px;cursor:pointer;transition:all .2s">'
        + '<div style="display:flex;align-items:center;gap:10px">'
          + '<span style="font-size:16px">📦</span>'
          + '<span style="font-size:13px;font-weight:700;color:var(--navy)">' + escapeHtml(h.code) + '</span>'
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:8px">'
          + '<span style="font-size:10px;color:var(--mid)">' + timeStr + '</span>'
          + '<span style="font-size:12px;color:var(--orange)">→</span>'
        + '</div>'
      + '</div>';
    });

    list.innerHTML = html;
    container.style.display = 'block';
  } catch(e) {
    container.style.display = 'none';
  }
}

/* ===== PAY ===== */
function selectPay(el){
  document.querySelectorAll('.pay-opt').forEach(function(o){o.classList.remove('selected')});
  el.classList.add('selected');
  /* 显示对应支付方式的详情 */
  var method = el.getAttribute('data-method');
  if(method) showPaymentDetails(method);
}
function processPayment(){
  /* KYC 拦截 */
  if(typeof checkKycOrBlock === 'function' && !checkKycOrBlock()) return;
  /* 记录订单+利润到后台 */
  /* 如果有 pending ship（来自 openShipOrder 流程），合并 desc/pcs 等字段 */
  var pending = null;
  try { pending = JSON.parse(sessionStorage.getItem('okad_pending_ship') || 'null'); } catch(e){}
  /* 捕获客户选的支付方式 */
  var selPay = document.querySelector('.pay-opt.selected');
  var payMethod = selPay ? selPay.getAttribute('data-method') : 'unknown';
  var o = {
    id: 'OKAD' + Date.now().toString().slice(-8),
    date: new Date().toISOString(),
    route: lastQuote ? (lastQuote.from + ' → ' + lastQuote.to) : '—',
    method: lastQuote ? {sea:'Sea',air:'Air',fcl:'FCL'}[lastQuote.method] : '—',
    wt: lastQuote ? lastQuote.wt : 0,
    vol: lastQuote ? lastQuote.vol : 0,
    quote: lastQuote ? lastQuote.quote : 0,
    cost: lastQuote ? lastQuote.cost : 0,
    profit: lastQuote ? lastQuote.profit : 0,
    seaReward: lastQuote ? Number(lastQuote.seaReward || 0) : 0,
    status: 'review_pending',
    paymentMethod: payMethod,
    paymentProof: '',
    paymentRef: '',
    flags: {},
    customer: currentUser ? currentUser.name : 'Guest',
    customerPhone: currentUser ? currentUser.phone : ''
  };
  if(pending || (lastQuote && lastQuote.desc)){
    o.desc = (lastQuote && lastQuote.desc) ? lastQuote.desc : '';
    o.pcs = (lastQuote && lastQuote.pcs) ? lastQuote.pcs : 1;
    o.pkgs = (lastQuote && lastQuote.pkgs) ? lastQuote.pkgs : 1;
    o.receiver = (lastQuote && lastQuote.receiver) ? lastQuote.receiver : '';
    o.receiverPhone = (lastQuote && lastQuote.receiverPhone) ? lastQuote.receiverPhone : '';
    o.notes = (lastQuote && lastQuote.notes) ? lastQuote.notes : '';
    o.couponCode = (lastQuote && lastQuote.couponCode) ? lastQuote.couponCode : '';
    /* 用 cargo 后的 quote 重算 profit */
    if(pending && typeof pending.lastQuote !== 'undefined' && pending.lastQuote){
      o.quote = pending.lastQuote.profit ? pending.lastQuote.quote : o.quote;
    }
  }
  /* 重算利润 = quote - cost */
  o.profit = Math.max(0, o.quote - o.cost);
  addOrder(o);
  /* 🎁 GH₵50 注册奖励:海运订单真正落库后核销,空运完全不参与,一人只用一次 */
  if(lastQuote && String(lastQuote.method || '').toLowerCase() !== 'air' && Number(lastQuote.seaReward || 0) > 0){
    try{ consumeSeaReward(currentUser && currentUser.phone); }catch(e){}
  }
  recordCouponUsage(appliedCouponCode, o.customer, o.quote);
  track('payment', { order_id:o.id, quote:o.quote, profit:o.profit, customer:o.customer, method:o.method, coupon: appliedCouponCode });
  /* 清理 pending ship */
  try { sessionStorage.removeItem('okad_pending_ship'); } catch(e){}
  /* 记录当前订单 ID,Step 2 提交截图时知道更新哪个 */
  currentReviewOrderId = o.id;

  /* 隐藏 Step 1,显示 Step 2 (上传截图) */
  document.getElementById('payConfirmBtn').style.display = 'none';
  document.getElementById('payStep2').style.display = 'block';

  toast('✓ Order ' + o.id + ' · Please upload payment proof', 'var(--orange)');
  track('payment_initiated', { order_id:o.id, paymentMethod:payMethod, quote:o.quote });
}

/* ===== Step 2: 上传付款凭证 ===== */
function compressProofImage(input){
  var file = input.files && input.files[0];
  if(!file) return;
  if(file.size > 5 * 1024 * 1024){
    toast('Image too large (max 5MB)', '#ef4444');
    input.value = '';
    return;
  }
  var reader = new FileReader();
  reader.onload = function(e){
    /* Canvas 压缩到 800px 宽 JPEG 质量 0.7 */
    var img = new Image();
    img.onload = function(){
      var maxW = 800;
      var scale = Math.min(1, maxW / img.width);
      var w = Math.round(img.width * scale);
      var h = Math.round(img.height * scale);
      var canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      var dataUrl = canvas.toDataURL('image/jpeg', 0.7);
      /* 存到一个隐藏字段 */
      document.getElementById('payProofPreview').innerHTML =
        '<div style="font-size:10px;color:var(--green);margin-top:4px">✓ Compressed to ' + Math.round(dataUrl.length/1024) + ' KB</div>';
      input.setAttribute('data-b64', dataUrl);
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function submitPaymentProof(){
  var fileInput = document.getElementById('payProofFile');
  var refInput = document.getElementById('payRef');
  var b64 = fileInput ? fileInput.getAttribute('data-b64') : null;
  var ref = refInput ? refInput.value.trim() : '';
  if(!b64){ toast('Please upload a screenshot', '#ef4444'); return; }
  if(!currentReviewOrderId){ toast('No active order. Please retry.', '#ef4444'); return; }
  /* 更新订单记录 */
  var arr = getOrders();
  for(var i=0;i<arr.length;i++){
    if(arr[i].id === currentReviewOrderId){
      arr[i].paymentProof = b64;
      arr[i].paymentRef = ref;
      arr[i].paymentSubmittedAt = new Date().toISOString();
      if(arr[i].flags && arr[i].flags.rejected){
        arr[i].flags.rejected = false;
        arr[i].flags.reResubmittedAt = new Date().toISOString();
      }
      break;
    }
  }
  saveOrders(arr);
  track('payment_proof_submitted', { order_id: currentReviewOrderId, hasRef: !!ref });
  /* 显示 Step 3 */
  showPayStep3('awaiting');
}

/* ===== Step 3: 状态显示 ===== */
function showPayStep3(state, opts){
  opts = opts || {};
  document.getElementById('payStep2').style.display = 'none';
  var box = document.getElementById('payStep3');
  var content = document.getElementById('payStep3Content');
  box.style.display = 'block';
  if(state === 'awaiting'){
    box.style.background = 'rgba(245,158,11,.08)';
    box.style.border = '1.5px solid var(--orange)';
    content.innerHTML =
      '<div style="text-align:center">' +
        '<div style="font-size:36px">🟡</div>' +
        '<div style="font-weight:700;color:var(--orange);font-size:14px;margin-top:6px" data-i18n="pay_awaiting">' + i18n[curLang].pay_awaiting + '</div>' +
        '<div style="font-size:11px;color:var(--mid);margin-top:6px" data-i18n="pay_awaiting_d">' + i18n[curLang].pay_awaiting_d + '</div>' +
        '<div style="font-size:10px;color:var(--light);margin-top:8px">Order ID: ' + currentReviewOrderId + '</div>' +
      '</div>';
  } else if(state === 'approved'){
    box.style.background = 'rgba(16,185,129,.08)';
    box.style.border = '1.5px solid var(--green)';
    /* 付款成功后不要再把客户推去追踪页(原来的 Track 按钮),
       直接给两个出口:回首页 / 直接看货物记录页。 */
    content.innerHTML =
      '<div style="text-align:center">' +
        '<div style="font-size:36px">✅</div>' +
        '<div style="font-weight:700;color:var(--green);font-size:14px;margin-top:6px" data-i18n="pay_approved">' + i18n[curLang].pay_approved + '</div>' +
        '<div style="font-size:11px;color:var(--mid);margin-top:6px">' + (opts.note||'') + '</div>' +
        '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:12px">' +
          '<button class="btn-primary" style="flex:1;min-width:130px;background:var(--navy)" onclick="switchTab(null,\'home\')">🏠 ' + i18n[curLang].pay_back_home + '</button>' +
          '<button class="btn-primary" style="flex:1;min-width:130px" onclick="closeAllPages();showPage(\'cargoPage\')">📦 ' + i18n[curLang].pay_go_cargo + '</button>' +
        '</div>' +
      '</div>';
  } else if(state === 'rejected'){
    box.style.background = 'rgba(239,68,68,.06)';
    box.style.border = '1.5px solid #ef4444';
    content.innerHTML =
      '<div style="text-align:center">' +
        '<div style="font-size:36px">🔄</div>' +
        '<div style="font-weight:700;color:#ef4444;font-size:14px;margin-top:6px" data-i18n="pay_resubmit">' + i18n[curLang].pay_resubmit + '</div>' +
        '<div style="font-size:11px;color:var(--mid);margin-top:6px">' + (opts.note||i18n[curLang].pay_resubmit_d) + '</div>' +
        '<button class="btn-primary" style="margin-top:10px" onclick="reuploadPaymentProof()">' + i18n[curLang].pay_reupload + '</button> ' +
        '<button class="btn-primary" style="margin-top:10px;background:#25D366" onclick="openWhatsApp()">💬 WhatsApp</button>' +
      '</div>';
  }
}

/* 重新上传截图 - 隐藏 Step 3,回到 Step 2,保留订单 ID */
function reuploadPaymentProof(){
  document.getElementById('payStep3').style.display = 'none';
  document.getElementById('payStep2').style.display = 'block';
  /* 清空当前 input,允许重新选 */
  var f = document.getElementById('payProofFile');
  if(f) { f.value = ''; f.removeAttribute('data-b64'); }
  var pv = document.getElementById('payProofPreview');
  if(pv) pv.innerHTML = '';
  toast('Upload a new screenshot', 'var(--orange)');
}

/* ===== CONNECT ===== */
/* ===== 商务合作咨询(单一表单,人工对接) ===== */
function submitBizCoop(){
  var company = (document.getElementById('bcCompany')||{}).value || '';
  var phone   = (document.getElementById('bcPhone')||{}).value   || '';
  var type    = (document.getElementById('bcType')||{}).value    || '';
  var country = (document.getElementById('bcCountry')||{}).value || '';
  var note    = (document.getElementById('bcNote')||{}).value    || '';

  company = company.trim(); phone = phone.trim(); country = country.trim();

  if(company.length < 2){ toast('❌ Company / Name required', '#ef4444'); return; }
  if(phone.length < 6){ toast('❌ Contact number required', '#ef4444'); return; }
  if(country.length < 2){ toast('❌ Country / Region required', '#ef4444'); return; }

  var entry = {
    id: 'BC' + Date.now().toString(36) + Math.random().toString(36).slice(2,6),
    ts: Date.now(),
    company: company,
    phone: phone,
    type: type,
    country: country,
    note: note,
    ip: (function(){ try{ var g=JSON.parse(localStorage.getItem('okad_geo')||'{}'); return g.ip||''; }catch(e){ return ''; } })(),
    userCountry: (typeof currentUser!=='undefined' && currentUser && currentUser.country) ? currentUser.country : ''
  };

  var arr = [];
  try { arr = JSON.parse(localStorage.getItem('okad_partner_inquiries')||'[]'); } catch(e){ arr=[]; }
  arr.unshift(entry);
  try { localStorage.setItem('okad_partner_inquiries', JSON.stringify(arr)); } catch(e){}

  /* 云端双写 */
  if(DB && DB.cfg){ DB.createInquiry(entry).catch(function(){}); }

  /* 埋点 */
  if(typeof track === 'function') track('biz_coop_submit', { type: type, country: country });

  closeModal('bizCoopModal');
  toast('✅ Inquiry received! Our team will contact you within 48h.', 'var(--green)');

  /* 清空表单 */
  ['bcCompany','bcPhone','bcCountry','bcNote'].forEach(function(id){
    var el = document.getElementById(id); if(el) el.value = '';
  });
}

/* ===== AI MUSE IMAGE GENERATOR =====
   调用 /api/muse (Cloudflare Worker) → OpenRouter Meta Muse Image
   未配置 Worker 时, fallback 到 mock base64 占位图
*/

/* ===== API 基址 =====
   api.okadafrica.com 的 DNS 委派在注册商侧失效(父区 .com 对本域返回 NOANSWER),
   公网解析不到该域名 → 所有 API 调用报 "Network error"。
   现在统一走 Pages 同源 /api,由 deploy/_worker.js 反向代理到后端 Worker。
   真正的 apiBase() / apiUrl() 定义在文件前部(靠近 DB module),此处不再重复定义。 */

function getAIConfig(){
  var c = { workerUrl:'', mockMode:false, dailyQuota:5, perUserCount:0, perUserDate:'' };
  try {
    var raw = JSON.parse(localStorage.getItem('okad_ai_config')||'null');
    if(raw && typeof raw === 'object'){
      /* 关键:原来写 raw.workerUrl || '' —— 只要用户在后台存过 AI 配置(哪怕只改了别的字段),
         workerUrl 就会被清空,导致发验证码时弹 "No server configured"。必须保留默认值兜底 */
      c.workerUrl = raw.workerUrl || c.workerUrl;
      c.mockMode  = raw.mockMode !== false; // default true
      c.dailyQuota = parseInt(raw.dailyQuota)||5;
    }
  } catch(e){}
  /* 每用户每日生成次数 (在 frontend 计数,后端 Worker 也会校验) */
  try {
    var today = new Date().toISOString().slice(0,10);
    var stat  = JSON.parse(localStorage.getItem('okad_ai_usage')||'{}');
    if(stat.date === today){ c.perUserCount = stat.count||0; c.perUserDate = today; }
  } catch(e){}
  return c;
}
function bumpAIUsage(){
  var today = new Date().toISOString().slice(0,10);
  var stat  = {};
  try { stat = JSON.parse(localStorage.getItem('okad_ai_usage')||'{}'); } catch(e){}
  if(stat.date !== today){ stat = { date: today, count: 0 }; }
  stat.count = (stat.count||0) + 1;
  try { localStorage.setItem('okad_ai_usage', JSON.stringify(stat)); } catch(e){}
  return stat;
}

function openMuseModal(){
  openModal('museModal');
  /* reset state */
  var r = document.getElementById('museResult'); if(r) r.style.display='none';
  var img = document.getElementById('museImg'); if(img) img.src='';
  var st = document.getElementById('museStatus'); if(st) st.textContent='';
  var cfg = getAIConfig();
  var bar = document.getElementById('museQuotaBar');
  if(bar){
    var mode = (apiBase() && !cfg.mockMode) ? '🟢 Live API' : '🟡 Demo Mode (configure Worker in Admin → AI)';
    bar.innerHTML = mode + ' · Today: <b>' + cfg.perUserCount + '/' + cfg.dailyQuota + '</b> images';
  }
}

function getScenePrefix(scene){
  var map = {
    market:     'A vibrant product photo at a busy open-air African market stall, with colorful goods, natural daylight, candid shoppers in background,',
    warehouse:  'A clean professional product photo inside a Chinese export warehouse, with cardboard boxes and shipping pallets in background, soft industrial lighting,',
    social:     'A trendy Instagram-style lifestyle product photo, young stylish person holding the product, warm sunset light, urban background, modern aesthetic,',
    packaging:  'A premium product packaging photo on a clean pure white background, soft studio lighting with subtle shadow, e-commerce catalog style,',
    delivery:   'A dynamic product photo on a delivery truck or at an international shipping port, with containers and forklifts in the background, golden hour light,',
    lifestyle:  'A warm lifestyle product photo showing the product being used at home by a happy customer, cozy natural environment, soft daylight,'
  };
  return map[scene] || map.market;
}

async function generateMuseImage(){
  var product = (document.getElementById('museProduct')||{}).value || '';
  var scene   = (document.getElementById('museScene')||{}).value   || 'market';
  var style   = (document.getElementById('museStyle')||{}).value   || '';
  product = product.trim();

  if(product.length < 2){
    toast('❌ Please describe what you are selling', '#ef4444');
    return;
  }

  var cfg = getAIConfig();
  /* quota check (frontend + worker should both check) */
  if(cfg.perUserCount >= cfg.dailyQuota){
    toast('⚠️ Daily quota reached (' + cfg.dailyQuota + ' images). Resets at midnight.', '#f59e0b');
    return;
  }

  var prompt = getScenePrefix(scene) + ' ' + product + (style ? ', ' + style : '') + ', photorealistic, high quality, 4K, professional photography, sharp focus, no text overlay';

  var btn = document.getElementById('museBtn');
  var st  = document.getElementById('museStatus');
  btn.disabled = true;
  btn.innerHTML = '⏳ <span>Generating…</span> (~20-40s)';
  if(st) st.textContent = (apiBase() && !cfg.mockMode) ? 'Calling Meta Muse API…' : 'Demo Mode: showing mock preview. Deploy Cloudflare Worker to enable real generation.';

  try{
    var dataUrl = null;
    var usedMock = false;

    var liveBase = apiBase();
    if(liveBase && !cfg.mockMode){
      /* LIVE: call Cloudflare Worker /api/muse(经 Pages /api 代理) */
      var museUrl = liveBase + '/api/muse';
      var r = await fetch(museUrl, {
        method: 'POST',
        headers: { 'Content-Type':'application/json' },
        body: JSON.stringify({
          prompt: prompt,
          userId: (typeof currentUser!=='undefined' && currentUser) ? (currentUser.phone||'anon') : 'anon'
        })
      });
      if(!r.ok){
        var err = await r.text();
        throw new Error('Worker ' + r.status + ': ' + err.slice(0, 200));
      }
      var j = await r.json();
      dataUrl = j.image;  // expected: data:image/png;base64,...
    } else {
      /* MOCK: simulate latency then return placeholder */
      await new Promise(function(res){ setTimeout(res, 1500); });
      dataUrl = generateMockImage(prompt, scene);
      usedMock = true;
    }

    var img = document.getElementById('museImg');
    var res = document.getElementById('museResult');
    var meta = document.getElementById('museMeta');
    if(img && res){
      img.src = dataUrl;
      res.style.display = 'block';
      meta.textContent = usedMock
        ? '🟡 Demo Mode · Deploy Worker for real images'
        : '🟢 Generated by Meta Muse Image · ~GH₵0.12';
    }

    /* 计数 + 配额更新 */
    var s = bumpAIUsage();
    var bar = document.getElementById('museQuotaBar');
    if(bar) bar.innerHTML = ((apiBase() && !cfg.mockMode) ? '🟢 Live API' : '🟡 Demo Mode (configure Worker in Admin → AI)') +
      ' · Today: <b>' + s.count + '/' + cfg.dailyQuota + '</b> images';

    /* save to admin records (admin 可看到所有生成记录) */
    try {
      var rec = JSON.parse(localStorage.getItem('okad_muse_records')||'[]');
      rec.unshift({
        id: 'M' + Date.now().toString(36),
        ts: Date.now(),
        product: product, scene: scene, style: style,
        mode: usedMock ? 'mock' : 'live',
        user: (typeof currentUser!=='undefined' && currentUser) ? (currentUser.phone||'anon') : 'anon'
      });
      /* cap records */
      if(rec.length > 200) rec = rec.slice(0, 200);
      localStorage.setItem('okad_muse_records', JSON.stringify(rec));
    } catch(e){}

    if(typeof track === 'function') track('muse_generate', { scene: scene, mode: usedMock ? 'mock' : 'live' });

  } catch(e){
    toast('❌ Generation failed: ' + e.message, '#ef4444');
    if(st) st.textContent = 'Error: ' + e.message;
  }
  btn.disabled = false;
  btn.innerHTML = '✨ <span data-i18n="modal_muse_btn">Generate Image</span>';
  /* re-apply i18n */
  if(typeof applyI18n === 'function') applyI18n();
}

function downloadMuseImage(){
  var img = document.getElementById('museImg');
  if(!img || !img.src) return;
  var a = document.createElement('a');
  a.href = img.src;
  a.download = 'okad-muse-' + Date.now() + '.png';
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  toast('✓ Downloaded', 'var(--green)');
}

/* SVG placeholder — different colors per scene, drawn on canvas, exported as PNG dataURL */
function generateMockImage(prompt, scene){
  var canvas = document.createElement('canvas');
  canvas.width = 768; canvas.height = 512;
  var ctx = canvas.getContext('2d');

  /* background gradients per scene */
  var grads = {
    market:     [['#FCD34D','#F59E0B','#DC2626'], '#FEF3C7'],
    warehouse:  [['#3B82F6','#6366F1','#8B5CF6'], '#E0E7FF'],
    social:     [['#EC4899','#F472B6','#FBCFE8'], '#FCE7F3'],
    packaging:  [['#F3F4F6','#E5E7EB','#9CA3AF'], '#FFFFFF'],
    delivery:   [['#F59E0B','#EA580C','#7C2D12'], '#FED7AA'],
    lifestyle:  [['#10B981','#14B8A6','#0EA5E9'], '#D1FAE5']
  };
  var g = grads[scene] || grads.market;
  var grad = ctx.createLinearGradient(0,0,canvas.width,canvas.height);
  g[0].forEach(function(c,i){ grad.addColorStop(i/(g[0].length-1), c); });
  ctx.fillStyle = grad;
  ctx.fillRect(0,0,canvas.width,canvas.height);

  /* overlay pattern - circles */
  ctx.globalAlpha = 0.15;
  for(var i=0; i<8; i++){
    ctx.beginPath();
    ctx.arc(80 + i*90, 100 + (i%2)*200, 60 + i*8, 0, Math.PI*2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  /* center: stylized product silhouette */
  ctx.save();
  ctx.translate(canvas.width/2, canvas.height/2 - 30);
  ctx.fillStyle = 'rgba(255,255,255,0.95)';
  ctx.strokeStyle = 'rgba(255,255,255,0.6)';
  ctx.lineWidth = 4;
  /* Rounded box (placeholder for product) */
  ctx.beginPath();
  var w=180, h=180, r=24;
  ctx.moveTo(-w/2+r, -h/2);
  ctx.lineTo(w/2-r, -h/2);
  ctx.quadraticCurveTo(w/2, -h/2, w/2, -h/2+r);
  ctx.lineTo(w/2, h/2-r);
  ctx.quadraticCurveTo(w/2, h/2, w/2-r, h/2);
  ctx.lineTo(-w/2+r, h/2);
  ctx.quadraticCurveTo(-w/2, h/2, -w/2, h/2-r);
  ctx.lineTo(-w/2, -h/2+r);
  ctx.quadraticCurveTo(-w/2, -h/2, -w/2+r, -h/2);
  ctx.closePath();
  ctx.fill(); ctx.stroke();
  /* ✨ sparkle inside */
  ctx.font = '80px sans-serif';
  ctx.textAlign='center'; ctx.textBaseline='middle';
  ctx.fillStyle = g[1] || '#FCD34D';
  ctx.fillText('✨', 0, 0);
  ctx.restore();

  /* top-left badge */
  ctx.fillStyle = 'rgba(255,255,255,0.9)';
  ctx.fillRect(20, 20, 220, 38);
  ctx.fillStyle = '#111827';
  ctx.font = 'bold 14px sans-serif';
  ctx.textAlign='left'; ctx.textBaseline='middle';
  ctx.fillText('🟡 DEMO PREVIEW', 30, 39);

  /* bottom banner with prompt (truncated) */
  var shortPrompt = prompt.length > 80 ? prompt.slice(0, 80) + '…' : prompt;
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fillRect(0, canvas.height-60, canvas.width, 60);
  ctx.fillStyle = '#ffffff';
  ctx.font = '13px sans-serif';
  ctx.textAlign='center';
  ctx.fillText(shortPrompt, canvas.width/2, canvas.height-30);

  /* footer brand */
  ctx.fillStyle = 'rgba(255,255,255,0.85)';
  ctx.font = 'bold 12px sans-serif';
  ctx.textAlign='right';
  ctx.fillText('OKAD AFRICA · AI Marketing', canvas.width-16, canvas.height-72);

  return canvas.toDataURL('image/png');
}

/* Join sub-options toggle */
function toggleJoinSub(){
  var sub = document.getElementById('joinSub');
  var btn = document.getElementById('joinToggleBtn');
  sub.classList.toggle('show');
  if(sub.classList.contains('show')){
    btn.innerHTML = i18n[curLang].join_collapse;
  } else {
    btn.innerHTML = i18n[curLang].join_expand;
  }
}

/* ===== SERVICES COLLAPSE ===== */
function toggleSvc(el){
  el.classList.toggle('open');
}

/* ===== MODALS ===== */
function openModal(id){
  document.getElementById(id).classList.add('show');
  /* 打开登录弹窗时:若本设备仍处于免密窗口(10 分钟内 / 同 IP+同设备)→ 静默直接登录,
     用户连邮箱都不用再输一次 */
  if(id === 'loginModal' && typeof maybeSilentLogin === 'function'){ maybeSilentLogin(); }
  /* 打开登录/注册弹窗时,恢复该邮箱的发送验证码倒计时 */
  if(id === 'loginModal' || id === 'registerModal'){ setTimeout(syncCodeCountdown, 0); }
}
function closeModal(id){ document.getElementById(id).classList.remove('show'); }
document.querySelectorAll('.modal-overlay').forEach(function(m){
  m.addEventListener('click', function(e){ if(e.target === m) m.classList.remove('show'); });
});

/* ===== WHATSAPP ===== */
function openWhatsApp(){
  var num = cachedConfig && cachedConfig.whatsapp ? cachedConfig.whatsapp.number : '233565015533';
  var text = cachedConfig && cachedConfig.whatsapp ? cachedConfig.whatsapp.text : 'Hello OKAD AFRICA, I want to ship from China to Africa.';
  /* Clean number: strip everything except digits for wa.me format */
  num = String(num).replace(/[^0-9]/g, '');
  window.open('https://wa.me/' + num + '?text=' + encodeURIComponent(text), '_blank');
}

/* ===== TAB BAR =====
   全屏子页(.page-section,z-index 9998)是覆盖在 tab 面板之上的独立层。
   底部导航已抬到 9999,所以在全屏子页里也能看见并点击;
   但切 tab 时必须把子页关掉,否则子页一直盖在上面,点了像没反应。 */
var pageStack = [];   /* 全屏子页的后退栈:showPage 压栈,hidePage 出栈 */

/* 关闭所有全屏子页(切 tab / 回首页时用) */
function closeAllPages(){
  document.querySelectorAll('.page-section.show').forEach(function(x){
    x.classList.remove('show');
  });
  pageStack = [];
  document.body.style.overflow = '';
}

/* 依据当前全屏页高亮对应的底部导航项 */
var PAGE_TAB_MAP = {
  quotePage:'ship', wizPage:'ship', procurePage:'ship', whPage:'ship',
  trackPage:'track', payPage:'pay', cargoPage:'me'
};
function setActiveTab(name){
  document.querySelectorAll('.tab').forEach(function(t){
    var d = t.getAttribute('data-tab') || '';
    t.classList.toggle('active', d === name);
  });
}

/* ===== 底部安全区适配 =====
   H5(微信/手机浏览器)底部常有"网站域名"栏,会把 fixed 定位的底部导航盖住。
   env(safe-area-inset-bottom) 只在 PWA 独立窗口里有值,普通 H5 里是 0,
   所以这里用 visualViewport 计算"布局视口底部被浏览器栏遮住的高度",
   写进 --vv-bottom,让底部导航自动上移。 */
(function(){
  function sync(){
    var vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    var top = window.visualViewport ? (window.visualViewport.offsetTop || 0) : 0;
    var hidden = Math.round(window.innerHeight - (vh + top));
    /* 只处理合理的工具栏高度(0~120px),避免键盘弹出等异常值把导航顶飞 */
    if(!(hidden > 0)) hidden = 0;
    if(hidden > 120) hidden = 0;
    document.documentElement.style.setProperty('--vv-bottom', hidden + 'px');
  }
  if(window.visualViewport){
    window.visualViewport.addEventListener('resize', sync);
    window.visualViewport.addEventListener('scroll', sync);
  }
  window.addEventListener('resize', sync);
  window.addEventListener('orientationchange', function(){ setTimeout(sync, 260); });
  sync();
})();

function switchTab(el, sec){
  /* 容错:允许 switchTab('me') / switchTab('track') 这种省略 el 的调用。
     之前 el 缺失会抛 "Cannot read properties of undefined (reading 'add')",
     导致所有面板被隐藏 → 页面空白,用户以为被"踢出登录"。 */
  if(el && typeof el === 'object' && el.classList){
    /* 正常调用:传了 tab 元素 */
  } else {
    /* 参数错位或省略:把第一个参数当作 section 名 */
    if(!sec && typeof el === 'string'){ sec = el; }
    el = null;
  }
  /* 全屏子页(报价/追踪/付款/仓库…)是一层独立浮层,
     切 tab 前先关掉,否则它会一直盖在 tab 面板上面。 */
  closeAllPages();
  /* 进入 Pay 页时,如果当前没有进行中的订单,重置 3 步骤显示 */
  if(sec === 'pay' && !currentReviewOrderId){
    var s1 = document.getElementById('payConfirmBtn');
    var s2 = document.getElementById('payStep2');
    var s3 = document.getElementById('payStep3');
    if(s1) s1.style.display = 'block';
    if(s2) s2.style.display = 'none';
    if(s3) s3.style.display = 'none';
  }
  /* track / pay / connect 在底部导航里对应的是全屏浮层页(trackPage / payPage / connectPage),
     不是首页里的面板 id,所以这里转交给浮层逻辑。 */
  if(sec === 'track'){ setActiveTab('track'); navPage('trackPage'); return; }
  if(sec === 'pay'){ setActiveTab('pay'); navPage('payPage'); return; }
  if(sec === 'connect'){ setActiveTab(''); navPage('connectPage'); return; }
  document.querySelectorAll('.tab').forEach(function(t){t.classList.remove('active')});
  /* 找到对应的 tab 按钮并高亮 */
  var activeTab = el;
  if(!activeTab && sec){
    /* 只在 switchTab 系列的 tab 里找,不要匹配到 showPage 系列的浮层 tab */
    activeTab = [...document.querySelectorAll('.tab')].find(function(t){
      var oc = t.getAttribute('onclick') || '';
      if(oc.indexOf('switchTab') < 0) return false;
      return oc.indexOf("'" + sec + "'") > -1 || oc.indexOf('"' + sec + '"') > -1;
    }) || null;
  }
  if(activeTab && activeTab.classList) activeTab.classList.add('active');
  setActiveTab(sec === 'me' ? 'me' : 'home');
  /* 所有顶层面板先隐藏
     这里只列实际存在的元素 id。之前列了一堆早已删除的旧 id
     (trend/shareBarWrap/quick/compare/track/pay/connect),
     而真正需要隐藏的首页区块(hero/liveStrip/services)没被管到,
     导致切到 Me 页时首页内容还留在上面,用户以为"没进去"。 */
  ['hero','liveStrip','services','me','stats','routes','howItWorks'].forEach(function(id){
    var x = document.getElementById(id);
    if(x) x.style.display = 'none';
  });
  /* 各 Tab 对应面板 */
  var showMap = {
    home:    ['hero','liveStrip','services','stats','routes','howItWorks'],
    compare: ['compare'],
    track:   ['track'],
    pay:     ['pay'],
    connect: ['connect'],
    me:      ['me']
  };
  var visible = showMap[sec] || [sec];
  visible.forEach(function(id){
    var x = document.getElementById(id);
    if(x) x.style.display = '';
  });
  /* Me 区块进入时实时渲染 */
  if(sec === 'me') renderMeSection();
  window.scrollTo({top:0, behavior:'smooth'});
}

/* ===== SCROLL ===== */
function scrollToSec(id){
  document.getElementById(id).scrollIntoView({behavior:'smooth', block:'start'});
}

/* ===== LIVE STRIP AUTO-SCROLL ===== */
var stripEl = document.getElementById('liveStrip');
var stripPos = 0;
setInterval(function(){
  if(!stripEl) return;
  stripPos += 1;
  if(stripPos > stripEl.scrollWidth - stripEl.clientWidth) stripPos = 0;
  stripEl.scrollLeft = stripPos;
}, 40);

/* ===== TRENDING CAROUSEL AUTO-SCROLL ===== */
var trendEl = document.getElementById('trendScroll');
var trendPos = 0;
var trendDir = 1;
setInterval(function(){
  if(!trendEl) return;
  trendPos += trendDir * 0.8;
  if(trendPos > trendEl.scrollWidth - trendEl.clientWidth){ trendDir = -1; }
  if(trendPos < 0){ trendDir = 1; trendPos = 0; }
  trendEl.scrollLeft = trendPos;
}, 35);
// Pause auto-scroll on touch
if(trendEl){
  trendEl.addEventListener('touchstart', function(){ trendDir = 0; });
  trendEl.addEventListener('touchend', function(){ setTimeout(function(){ trendDir = 1; }, 2000); });
}

/* ===== COUPON IN ORDER ===== */
/* ===== SHARE & COUPON ===== */
function copyCoupon(){
  var code = document.getElementById('couponCode').textContent;
  if(navigator.clipboard){
    navigator.clipboard.writeText(code);
  }
  var el = document.getElementById('couponApplied');
  el.classList.add('show');
  setTimeout(function(){ el.classList.remove('show'); }, 3000);
  track('coupon_copied', { code: code });
}

/* 分享链接:带上当前用户手机号(code)的注册链接 */
function shareLink(){
  var refCode = myRefCode() || 'OKAD-NEW10';
  var url = myRefUrl(refCode);
  var text = (i18n[curLang].share_text || 'Register with OKAD and get GH₵50 sea freight reward! ') + url;
  if(navigator.share){
    navigator.share({ title:'OKAD AFRICA', text:text, url:url });
  } else if(navigator.clipboard){
    navigator.clipboard.writeText(url);
    alert(i18n[curLang].share_copied || 'Share link copied!');
  } else {
    alert(url);
  }
  /* 计入分享次数 */
  bumpShareCount();
  track('shared', { code: refCode });
}

/* 累计分享次数 */
function bumpShareCount(){
  if(!currentUser || !currentUser.phone) return;
  var stats = JSON.parse(localStorage.getItem('okad_share_stats')||'{}');
  var ph = currentUser.phone;
  stats[ph] = (stats[ph] || 0) + 1;
  localStorage.setItem('okad_share_stats', JSON.stringify(stats));
}

/* 渲染推荐等级进度 */
function renderReferralTier(){
  var stats = getReferralStats();
  var cur = REFERRAL_TIERS.find(function(t){ return t.id === stats.currentTier; }) || REFERRAL_TIERS[0];
  var next = getNextTier(stats.currentTier);
  var t = i18n[curLang];

  var badge = document.getElementById('currentTierBadge');
  var name = document.getElementById('currentTierName');
  var credit = document.getElementById('tierCredit');
  var bar = document.getElementById('tierProgressBar');
  var count = document.getElementById('inviteCount');
  var hint = document.getElementById('nextTierHint');

  if(badge) badge.textContent = cur.badge;
  if(name) name.textContent = cur.name;
  if(credit) credit.textContent = '+' + fmtMoney((stats.creditBalance || cur.credit)) + ' credit';
  if(count) count.textContent = stats.invites;
  if(next){
    var need = Math.max(0, next.minInvites - stats.invites);
    var gNeed = Math.max(0, next.minGifters - stats.gifters);
    var pct = (stats.invites / next.minInvites) * 100;
    if(bar) bar.style.width = Math.min(100, pct) + '%';
    if(hint){
      var parts = [];
      if(need > 0) parts.push(need + ' ' + (t.ref_t1_d || 'invites'));
      if(gNeed > 0) parts.push(gNeed + ' gifter' + (gNeed>1?'s':''));
      hint.textContent = '→ ' + next.name + ' (' + parts.join(' + ') + ')';
    }
  } else {
    /* 已是最高等级 */
    if(bar) bar.style.width = '100%';
    if(hint) hint.textContent = '👑 Max tier reached';
  }
}

/* 赠送优惠券弹窗 */
function openGiftModal(){
  if(!currentUser){
    openLoginModal();
    toast('Please log in first to gift', '#f59e0b');
    return;
  }
  var couponCode = document.getElementById('couponCode').textContent;
  var coupon = getCoupons().find(function(c){ return c.code === couponCode; });
  if(!coupon || !coupon.giftable){
    toast('❌ This coupon is not giftable', '#ef4444');
    return;
  }
  var html = '<div class="modal-overlay" id="giftModal" style="display:block">' +
    '<div class="modal" style="max-width:280px;padding:16px">' +
    '<button class="modal-close" onclick="closeModal(\'giftModal\')">×</button>' +
    '<div style="text-align:center;margin-bottom:12px">' +
      '<div style="font-size:32px;margin-bottom:4px">🎁</div>' +
      '<div style="font-size:18px;font-weight:800;color:var(--orange)">GH₵50 OFF</div>' +
      '<div style="font-size:11px;color:var(--mid)">Save GH₵50 on first order</div>' +
    '</div>' +
    '<div style="background:linear-gradient(135deg,#fef3c7,#fde68a);border:2px dashed #f59e0b;border-radius:10px;padding:10px;margin-bottom:12px;text-align:center">' +
      '<div style="font-size:20px;font-weight:800;color:var(--orange)">' + coupon.code + '</div>' +
      '<div style="font-size:10px;color:var(--mid);margin-top:2px">New customers only · 7 days</div>' +
    '</div>' +
    '<div class="form-field" style="margin-bottom:10px"><label style="font-size:11px">Friend\'s WhatsApp</label>' +
      '<input id="giftPhone" type="tel" placeholder="+233 ..." style="padding:10px;font-size:13px"></div>' +
    '<button class="btn-primary" onclick="submitGift(\'' + coupon.code + '\')" style="padding:10px;font-size:13px">Send GH₵50 Gift</button>' +
    '<div id="giftMsg" style="margin-top:8px;font-size:11px;text-align:center"></div>' +
    '</div></div>';
  /* 移除旧的,加新的 */
  var old = document.getElementById('giftModal');
  if(old) old.remove();
  document.body.insertAdjacentHTML('beforeend', html);
}

function submitGift(code){
  var ph = document.getElementById('giftPhone').value.trim();
  var msg = document.getElementById('giftMsg');
  var t = i18n[curLang];
  if(!ph){ msg.style.color='#ef4444'; msg.textContent='❌ Phone required'; return; }
  var result = giftCoupon(code, ph);
  if(result.ok){
    msg.style.color='var(--green)';
    msg.textContent='✓ ' + (t.gift_sent || 'Gift sent');
    track('coupon_gifted', { code: code, to: ph });
    setTimeout(function(){ closeModal('giftModal'); }, 1800);
  } else {
    var reason = result.msg === 'gift_invalid' ? (t.gift_invalid || 'Only new customers') : result.msg;
    msg.style.color='#ef4444';
    msg.textContent='❌ ' + reason;
  }
}

/* ===== ADMIN PANEL ===== */
var logoTapCount = 0, logoTapTimer = null;
function logoTap(){
  /* 连点logo 5次进入后台 */
  logoTapCount++;
  clearTimeout(logoTapTimer);
  logoTapTimer = setTimeout(function(){ logoTapCount = 0; }, 1500);
  if(logoTapCount >= 5){
    logoTapCount = 0;
    openAdmin();
  }
}

/* ===== TOAST 通知 ===== */
function toast(msg, color, duration){
  var el = document.getElementById('toast');
  if(!el){ el = document.createElement('div'); el.id='toast'; el.className='toast';
    document.body.appendChild(el); }
  el.textContent = msg;
  el.style.background = color || 'var(--navy)';
  el.classList.add('show');
  clearTimeout(window._toastT);
  window._toastT = setTimeout(function(){ el.classList.remove('show'); }, duration || 2200);
}

/* ===== 弹窗内行内反馈条:成功/失败/进度都显示在当前弹窗里,不再只靠 toast ===== */
function setFormStatus(id, msg, type){
  var el = document.getElementById(id);
  if(!el) return;
  if(!msg){ el.classList.remove('show'); el.textContent = ''; return; }
  el.textContent = msg;
  el.className = 'form-status show ' + (type || 'info');
  try{ el.scrollIntoView({block:'nearest'}); }catch(e){}
}
function clearFormStatus(id){ setFormStatus(id, '', ''); }

/* ===== 验证码 15 分钟冷却(与后端 OTP_TTL / OTP_COOLDOWN 一致) =====
   发一次锁死 15 分钟:期间按钮禁用并显示剩余 mm:ss,刷新页面也能恢复倒计时。
   不再提供「没收到?重新发送」入口 —— 后端也已废弃 force,冷却期内一律不发第二封。 */
var CODE_COUNTDOWN_SEC = 300;  /* 重发冷却 5 分钟（验证码有效期仍 15 分钟） */
var _codeTimers = {};
function _codeTsKey(email){ return 'okad_sendcode_ts_email_' + String(email || '').trim().toLowerCase(); }
function _cdText(left){
  var m = Math.floor(left / 60), s = left % 60;
  return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
}
function sendCodeBtn(mode){
  return document.getElementById(mode === 'reg' ? 'sendCodeBtnReg'
    : (mode === 'quick' ? 'sendCodeBtnQuick'
    : (mode === 'reset' ? 'sendCodeBtnReset' : 'sendCodeBtnLogin')));
}
function startCodeCountdown(mode, email){
  var btn = sendCodeBtn(mode);
  if(!btn) return;
  var key = _codeTsKey(email);
  var ts = parseInt(localStorage.getItem(key) || '0', 10);
  if(!ts){ ts = Date.now(); try{ localStorage.setItem(key, String(ts)); }catch(e){} }
  if(_codeTimers[mode]) { clearInterval(_codeTimers[mode]); _codeTimers[mode] = null; }
  var tick = function(){
    var left = CODE_COUNTDOWN_SEC - Math.floor((Date.now() - ts) / 1000);
    if(left <= 0){
      if(_codeTimers[mode]){ clearInterval(_codeTimers[mode]); _codeTimers[mode] = null; }
      try{ localStorage.removeItem(key); }catch(e){}
      btn.disabled = false;
      btn.classList.remove('btn-cooling');
      btn.textContent = T('modal_send') || 'Send Code';
      btn.setAttribute('onclick', "sendCode('" + mode + "')");
      return;
    }
    btn.disabled = true;
    btn.classList.add('btn-cooling');
    btn.textContent = T('btn_code_sent', { left: _cdText(left) });
  };
  tick();
  _codeTimers[mode] = setInterval(tick, 250);
}
/* 刷新/切换页面后,若仍在冷却窗口内,恢复倒计时 */
function syncCodeCountdown(){
  try{
    ['login','reset','reg','quick'].forEach(function(mode){
      var btn = sendCodeBtn(mode);
      if(!btn) return;
      var em = (mode === 'reg')
        ? ((document.getElementById('regEmail') || {}).value || '')
        : ((document.getElementById('loginContact') || {}).value || '');
      em = String(em || '').trim().toLowerCase();
      if(!em){ return; }
      var ts = em ? parseInt(localStorage.getItem(_codeTsKey(em)) || '0', 10) : 0;
      if(ts && (Date.now() - ts) < CODE_COUNTDOWN_SEC * 1000){
        startCodeCountdown(mode, em);
      } else {
        /* 冷却已过,或用户换了邮箱 → 按钮恢复可点 */
        if(_codeTimers[mode]){ clearInterval(_codeTimers[mode]); _codeTimers[mode] = null; }
        btn.disabled = false;
        btn.classList.remove('btn-cooling');
        btn.textContent = T('modal_send') || 'Send Code';
        btn.setAttribute('onclick', "sendCode('" + mode + "')");
      }
    });
  }catch(e){}
}

/* ===== AUTH (Real-name registration: name + phone + ID + IP) ===== */
var currentUser = null;

/* 国家 + 证件类型 → ID 占位符 + 验证规则 */
var COUNTRY_ID_RULES = {
  GH: { national_id:'GHA-NIN-XXXXXXXXX (11 digits)', passport:'GH-Passport-XXXXXXXX', drivers_license:'GHA-DL-XXXXXXX', voter_id:'Voter ID XXXXXXX', phone:'+233 XXX XXX XXX' },
  NG: { national_id:'NIN 11 digits (e.g. 12345678901)', passport:'NG-Passport-XXXXXXXX', drivers_license:'NIN/DL XXXXXX',     voter_id:'VIN XXXXXXXX',       phone:'+234 XXX XXX XXXX' },
  KE: { national_id:'ID XXXXXXX (Kenya)',           passport:'KE-Passport-XXXXXXXX', drivers_license:'DL XXXXXXX',         voter_id:'—',                  phone:'+254 7XX XXX XXX' },
  ZA: { national_id:'SA ID 13 digits',              passport:'ZA-Passport-XXXXXXXX', drivers_license:'DL XXXXXXXX',        voter_id:'—',                  phone:'+27 XX XXX XXXX' },
  EG: { national_id:'EG ID 14 digits',              passport:'EG-Passport-XXXXXXXX', drivers_license:'—',                  voter_id:'—',                  phone:'+20 1X XXX XXXX' },
  TZ: { national_id:'NIDA XXXXXXXX',                passport:'TZ-Passport-XXXXXXXX', drivers_license:'DL XXXXXXX',         voter_id:'—',                  phone:'+255 XXX XXX XXX' },
  UG: { national_id:'NIN XXXXXXXX',                passport:'UG-Passport-XXXXXXXX', drivers_license:'DL XXXXXXX',         voter_id:'—',                  phone:'+256 7XX XXX XXX' },
  CI: { national_id:'CNI XXXXXXXX',                 passport:'CI-Passport-XXXXXXXX', drivers_license:'—',                  voter_id:'—',                  phone:'+225 XX XXX XXXX' },
  SN: { national_id:'CNI XXXXXXXXX',               passport:'SN-Passport-XXXXXXXX', drivers_license:'—',                  voter_id:'—',                  phone:'+221 7X XXX XXXX' },
  MA: { national_id:'CIN XXXXXXXX',                 passport:'MA-Passport-XXXXXXXX', drivers_license:'—',                  voter_id:'—',                  phone:'+212 6X XXX XXXX' },
  MZ: { national_id:'BI XXXXXXXXX',                 passport:'MZ-Passport-XXXXXXXX', drivers_license:'—',                  voter_id:'—',                  phone:'+258 8X XXX XXXX' },
  BF: { national_id:'CNIB XXXXXXXX',                passport:'BF-Passport-XXXXXXXX', drivers_license:'—',                  voter_id:'—',                  phone:'+226 7X XX XX XX' },
  ML: { national_id:'NINA XXXXXXXXX',               passport:'ML-Passport-XXXXXXXX', drivers_license:'—',                  voter_id:'—',                  phone:'+223 7X XX XX XX' },
  CN: { national_id:'CN National ID (18 digits)',   passport:'CN Passport (E + 7 digits)', drivers_license:'CN Driver License XXXXXXX', voter_id:'—',                  phone:'+86 1XX XXXX XXXX' }
};
/* 默认国家=加纳,默认证件类型=国家身份证 */
var DEFAULT_COUNTRY = 'GH';
var DEFAULT_ID_TYPE = 'national_id';

function onLoginCountryChange(){
  /* 登录/注册分离后,国家+证件类型已移到注册表单(regCountry/regIDType),
     登录框里不再有 loginCountry/loginIDType/loginID 这三个元素。
     这里全部做空值保护,避免打开登录框时抛 "reading 'value'"。 */
  var ccEl = document.getElementById('loginCountry');
  var itEl = document.getElementById('loginIDType');
  var cc = ccEl ? ccEl.value : '';
  var it = itEl ? itEl.value : '';
  var rules = cc ? (COUNTRY_ID_RULES[cc] || {}) : {};
  /* id placeholder */
  var idEl = document.getElementById('loginID');
  if(idEl && rules[it]) idEl.placeholder = rules[it];
  /* 同步国家到 Store(供价格/优惠码校验使用) */
  if(cc) Store.set('okad_country_override', { country: cc, city: '', ts: Date.now() });
}
function onLoginIDTypeChange(){
  onLoginCountryChange(); /* 复用同一逻辑 */
}

/* 联系类型切换：Email / Phone */
var currentContactType = 'email';
function setContactType(type){
  currentContactType = type;
  var emailBtn = document.getElementById('contactTypeEmail');
  var phoneBtn = document.getElementById('contactTypePhone');
  var contactInput = document.getElementById('loginContact');
  if(type === 'email'){
    if(emailBtn){ emailBtn.style.borderColor = 'var(--orange)'; emailBtn.style.background = 'var(--orange)'; emailBtn.style.color = '#fff'; emailBtn.style.fontWeight = '700'; emailBtn.style.boxShadow = '0 2px 8px rgba(245,158,11,.3)'; }
    if(phoneBtn){ phoneBtn.style.borderColor = 'var(--brd)'; phoneBtn.style.background = '#fff'; phoneBtn.style.color = 'var(--mid)'; phoneBtn.style.fontWeight = '600'; phoneBtn.style.boxShadow = 'none'; }
    if(contactInput){ contactInput.type = 'email'; contactInput.placeholder = 'you@gmail.com'; }
  } else {
    if(emailBtn){ emailBtn.style.borderColor = 'var(--brd)'; emailBtn.style.background = '#fff'; emailBtn.style.color = 'var(--mid)'; emailBtn.style.fontWeight = '600'; emailBtn.style.boxShadow = 'none'; }
    if(phoneBtn){ phoneBtn.style.borderColor = 'var(--orange)'; phoneBtn.style.background = 'var(--orange)'; phoneBtn.style.color = '#fff'; phoneBtn.style.fontWeight = '700'; phoneBtn.style.boxShadow = '0 2px 8px rgba(245,158,11,.3)'; }
    if(contactInput){ contactInput.type = 'tel'; contactInput.placeholder = '+233565015533'; }
  }
}

/* 压缩并预览 ID 照片 */
function compressIDPhoto(input, mode){
  mode = mode || 'login';
  var file = input.files[0];
  if(!file) return;
  if(file.size > 5 * 1024 * 1024){ toast('❌ Image too large (max 5MB)', '#ef4444'); input.value = ''; return; }
  
  var reader = new FileReader();
  reader.onload = function(e){
    var img = new Image();
    img.onload = function(){
      var canvas = document.createElement('canvas');
      var maxWidth = 800;
      var scale = Math.min(1, maxWidth / img.width);
      canvas.width = img.width * scale;
      canvas.height = img.height * scale;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      var dataUrl = canvas.toDataURL('image/jpeg', 0.7);
      
      /* 存到对应的预览区 + sessionStorage */
      var prefix = mode === 'reg' ? 'reg' : 'login';
      var preview = document.getElementById(prefix + 'IDPreview');
      var previewImg = document.getElementById(prefix + 'IDPreviewImg');
      if(previewImg) previewImg.src = dataUrl;
      if(preview) preview.style.display = 'block';
      
      try { sessionStorage.setItem('okad_id_photo_temp' + (mode==='reg'?'_reg':''), dataUrl); } catch(err){}
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

/* 应用国家(默认 GH) → UI 初始化 */
function initLoginCountryUI(){
  var ccEl = document.getElementById('loginCountry');
  if(ccEl){
    /* 默认 GH,除非已有用户记录 */
    var cur = (typeof currentUser !== 'undefined' && currentUser && currentUser.country) ? currentUser.country : DEFAULT_COUNTRY;
    /* 检查是否在列表里,否则用默认 */
    var codes = Object.keys(COUNTRY_ID_RULES);
    if(codes.indexOf(cur) < 0) cur = DEFAULT_COUNTRY;
    ccEl.value = cur;
  }
  var itEl = document.getElementById('loginIDType');
  if(itEl) itEl.value = DEFAULT_ID_TYPE;
  /* 触发 placeholder 更新 */
  setTimeout(onLoginCountryChange, 50);
}

function syncHeaderAuth(){
  var btn = document.getElementById('headerLoginBtn');
  if(!btn) return;
  var dict = (typeof i18n!=='undefined' && i18n[curLang]) ? i18n[curLang] : null;
  if(typeof currentUser!=='undefined' && currentUser && currentUser.name){
    btn.textContent = currentUser.name;
    btn.onclick = function(){
      var meTab = document.querySelector(".tab[onclick*=\"this,'me'\"]");
      if(typeof switchTab==='function') switchTab(meTab || null, 'me');
    };
  } else {
    btn.textContent = (dict && dict.login) || 'Log In';
    btn.onclick = function(){ if(typeof openLoginModal==='function') openLoginModal(); };
  }
}
function loadUser(){
  currentUser = Store.get('okad_user', null);
  var el = document.getElementById('currentUser');
  if(el) el.textContent = currentUser ? currentUser.name : 'Guest';
  /* 更新顶部导航栏登录按钮 */
  var loginBtn = document.getElementById('headerLoginBtn');
  if(loginBtn){
    if(currentUser && currentUser.name){
      loginBtn.textContent = currentUser.name;
      /* 切到 Me 页:传 tab 元素,高亮才正确 */
      loginBtn.onclick = function(){
        var meTab = document.querySelector(".tab[onclick*=\"this,'me'\"]");
        switchTab(meTab || null, 'me');
      };
    } else {
      loginBtn.textContent = i18n[curLang] && i18n[curLang].login || 'Log In';
      loginBtn.onclick = function(){ openLoginModal(); };
    }
  }
  /* 触发 Me 区块刷新(若存在) */
  if(typeof renderMeSection === 'function') renderMeSection();
}

/* 异步获取用户 IP(用于注册验证) */
var _ipFetchPromise = null;
/* 多源 IP 探测:任一成功即可,全部失败返回 null */
function fetchClientIP(){
  if(_ipFetchPromise) return _ipFetchPromise;
  var sources = [
    'https://api.ipify.org?format=json',
    'https://api.myip.com',
    'https://ipinfo.io/json'
  ];
  var attempt = function(i){
    if(i >= sources.length) return Promise.resolve(null);
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = setTimeout(function(){ if(ctrl) ctrl.abort(); }, 4000);
    return fetch(sources[i], ctrl ? { signal: ctrl.signal } : undefined)
      .then(function(r){ clearTimeout(timer); return r.ok ? r.json() : null; })
      .then(function(d){
        if(!d) return attempt(i+1);
        var ip = d.ip || (typeof d.ip === 'string' ? d.ip : '');
        if(!ip || ip === 'undefined' || ip.length < 7) return attempt(i+1);
        return ip;
      })
      .catch(function(){ clearTimeout(timer); return attempt(i+1); });
  };
  _ipFetchPromise = attempt(0).then(function(ip){
    if(ip){
      /* 与 geo 缓存合并,后续查询/线索都能带上 IP */
      var geo = {};
      try{ geo = JSON.parse(localStorage.getItem('okad_geo')||'{}'); }catch(e){}
      if(!geo || typeof geo !== 'object') geo = {};
      geo.ip = ip; geo.ts = Date.now();
      try{ localStorage.setItem('okad_geo', JSON.stringify(geo)); }catch(e){}
    } else {
      _ipFetchPromise = null;   /* 允许下次重试 */
    }
    return ip;
  });
  return _ipFetchPromise;
}

function captureUserIP(){
  var ipEl = document.getElementById('loginIP');
  if(!ipEl) return;
  /* 优先从 L2 IP 缓存读取 */
  var cached = null;
  try{ cached = JSON.parse(localStorage.getItem('okad_geo')||'null'); }catch(e){}
  if(cached && cached.ip){ ipEl.value = cached.ip; return; }
  /* 无缓存:显示"检测中",拿到后回填 */
  ipEl.value = 'detecting…';
  fetchClientIP().then(function(ip){
    if(ip) ipEl.value = ip;
    else if(ipEl.value === 'detecting…') ipEl.value = 'unavailable';
  });
}

/* ===== 邮箱验证(Resend via Worker, Mock fallback) ===== */
function validateEmail(em){
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test((em||'').toLowerCase());
}

/* 发送验证码 — mode='login'(登录页) 或 'reg'(注册页),默认 login */
async function sendCode(mode){
  mode = mode || 'login';
  var contactEl = mode === 'reg'   ? document.getElementById('regEmail')
    : mode === 'quick'              ? document.getElementById('quickEmail')
    : document.getElementById('loginContact');
  var email = (contactEl && contactEl.value || '').trim().toLowerCase();
  var t = i18n[curLang] || {};
  /* 反馈一律写在本弹窗内部的状态条里(toast 会被弹窗遮住) */
  var statusId = (mode === 'reg') ? 'regStatus' : (mode === 'quick' ? 'quickStatus' : 'loginStatus');

  if(!validateEmail(email)){
    setFormStatus(statusId, '❌ ' + T('st_email_bad'), 'err');
    toast('❌ ' + (t.modal_email_invalid||'Please enter a valid email'), '#ef4444', 5000);
    if(contactEl) contactEl.focus();
    return;
  }

  /* 节流 15 分钟(按钮同时有倒计时):冷却期内连请求都不发,后端也拒绝 */
  var lastTs = parseInt(localStorage.getItem(_codeTsKey(email)) || '0', 10);
  if(lastTs && (Date.now() - lastTs) < CODE_COUNTDOWN_SEC * 1000){
    var _left = CODE_COUNTDOWN_SEC - Math.floor((Date.now() - lastTs) / 1000);
    setFormStatus(statusId, '⏳ ' + T('modal_code_again') + ' (' + _cdText(_left) + ')', 'warn');
    startCodeCountdown(mode, email);
    return;
  }

  setFormStatus(statusId, T('st_sending', { email: email }), 'info');

  /* 登录 / 找回密码:先检查邮箱是否已注册。未注册提示去注册页 */
  if(mode === 'login' || mode === 'reset'){
    var users = getAllUsers();
    var existing = users.find(function(u){ return u.email === email; });
    /* 也查云端 —— 只问"这个邮箱存在吗",不再拉全表(全表 GET 已加管理密钥) */
    if(!existing && DB && DB.cfg){
      try{
        var ex = await DB.emailExists(email);
        if(ex) existing = { email: email };
      }catch(e){}
    }
    if(!existing){
      /* 不再自动跳转/返回：原地提示，让用户自己决定点下方 Register here */
      setFormStatus(statusId, (T('st_not_reg2')||T('st_not_reg')||('📧 {email} is not registered yet')).replace('{email}', email), 'warn');
      toast('📧 This email is not registered. Use "Register here" below to create an account.', '#f59e0b', 5000);
      return;
    }
  }

  var cfg = {};
  try{ cfg = (typeof getAIConfig==='function') ? getAIConfig() : {}; }catch(e){ cfg = {}; }
  /* api.okadafrica.com 是死域 → 一律走同源 /api 代理(Pages _worker.js 反代到后端 Worker) */
  var workerUrl = apiBase();
  if(!apiReady()){ toast('❌ No server configured', '#ef4444'); return; }

  var codeEl = mode === 'reg'   ? document.getElementById('regCode')
             : mode === 'quick' ? document.getElementById('quickCode')
             : mode === 'reset' ? document.getElementById('loginResetCode')
                                : document.getElementById('loginCode');
  try{
    var res = await fetch('/api/send-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'email', to: email })
    });
    var data = await res.json().catch(function(){ return {}; });
    if(res.ok && data && data.ok){
      try{ localStorage.setItem(_codeTsKey(email), String(Date.now())); }catch(e){}
      if(codeEl){
        codeEl.value = '';
        codeEl.style.background = 'rgba(34,197,94,.08)';
        codeEl.style.borderColor = 'var(--green)';
        codeEl.focus();
      }
      startCodeCountdown(mode, email);
      setFormStatus(statusId, T('st_code_sent', { email: email }), 'ok');
      /* alreadySent = 15 分钟内已有有效码,服务端这次没有再发信。
         只显示「已发送」,别再弹「验证码已发送」让用户以为又来一封而反复点。 */
      if(!data.alreadySent){
        toast('✅ ' + (t.modal_code_sent || ('✓ Code sent to ' + email)), 'var(--green)', 5000);
      }
    } else {
      var _em = (data && data.error) || 'Send failed, please retry';
      /* 后端已进入 15 分钟冷却(429 / alreadySent，常见于换设备或清过缓存):
         前端同样锁死按钮，别让用户反复点 —— 与 startEmailVerify 保持一致 */
      if(res.status === 429 || (data && data.alreadySent)){
        var _lock = Math.max(1, parseInt((data && (data.expiresIn || data.retryAfter)) || CODE_COUNTDOWN_SEC, 10) || CODE_COUNTDOWN_SEC);
        try{ localStorage.setItem(_codeTsKey(email), String(Date.now() - (CODE_COUNTDOWN_SEC - _lock) * 1000)); }catch(e2){}
        startCodeCountdown(mode, email);
        setFormStatus(statusId, '⏳ ' + T('modal_code_again') + ' (' + _cdText(_lock) + ')', 'warn');
      } else {
        setFormStatus(statusId, T('st_send_fail', { err: _em }), 'err');
        toast('❌ ' + _em, '#ef4444', 6000);
      }
    }
  } catch(e){
    console.warn('[sendCode]', e);
    setFormStatus(statusId, T('st_net_err'), 'err');
    toast('❌ Network error — please retry', '#ef4444');
  }
}

/* ========== 邮箱验证码 OTP 工具(Brevo) ========== */
/* 把验证码交给服务端比对,不再本地糊弄。返回 true=通过 */
async function verifyOtpRemote(to, code){
  to = String(to || '').trim().toLowerCase();
  if(!to || !code){ toast('❌ Missing code', '#ef4444'); return false; }
  var cfg = {};
  try{ cfg = (typeof getAIConfig==='function') ? getAIConfig() : {}; }catch(e){ cfg = {}; }
  var workerUrl = apiBase();
  if(!apiReady()){ toast('❌ No server configured', '#ef4444'); return false; }
  try{
    var res = await fetch('/api/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'email', to: to, code: String(code).trim() })
    });
    var data = await res.json().catch(function(){ return {}; });
    if(res.ok && data && data.verified) return true;
    toast('❌ ' + ((data && data.error) || 'Wrong or expired code'), '#ef4444', 5000);
    return false;
  } catch(e){
    console.warn('[verifyOtp]', e);
    toast('❌ Network error — please retry', '#ef4444');
    return false;
  }
}

/* ==================================================================
   6 位数字密码登录(个人中心设置 / login 弹窗使用)
   规则:① 10 分钟内免密 ② 超过 10 分钟但同 IP + 同设备仍免密 ③ 换设备/换网络必须重输
   ================================================================== */
var PWD_FREE_WINDOW = 10 * 60 * 1000;   /* 10 分钟免密窗口(与服务端一致) */
var loginMode = 'pwd';                  /* 'pwd' | 'code' | 'reset' | 'wa' —— 默认密码登录 */

function getDeviceId(){
  var id = '';
  try{ id = localStorage.getItem('okad_device_id') || ''; }catch(e){}
  if(!id){
    id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2,10);
    try{ localStorage.setItem('okad_device_id', id); }catch(e){}
  }
  return id;
}
function pwdWorkerUrl(){
  var cfg = {};
  try{ cfg = (typeof getAIConfig==='function') ? getAIConfig() : {}; }catch(e){ cfg = {}; }
  var w = (cfg.workerUrl || localStorage.getItem('okad_worker_url') || '').trim();
  /* api.okadafrica.com 是死域,忽略 → 走同源 /api 代理 */
  if(w && w.indexOf('api.okadafrica.com') === -1) return w.replace(/\/+$/,'');
  return apiBase();
}
function pwdSessKey(em){ return 'okad_pwdsess_' + String(em||'').trim().toLowerCase(); }
function pwdSetKey(em){ return 'okad_pwdset_' + String(em||'').trim().toLowerCase(); }

function getPwdSession(em){
  try{
    var raw = localStorage.getItem(pwdSessKey(em));
    if(!raw) return null;
    var s = JSON.parse(raw);
    if(!s || !s.ts) return null;
    if(s.deviceId && s.deviceId !== getDeviceId()) return null;   /* 换设备 → 作废 */
    return s;
  }catch(e){ return null; }
}
function setPwdSession(em, extra){
  var s = { email: String(em||'').trim().toLowerCase(), ts: Date.now(), deviceId: getDeviceId() };
  if(extra){ for(var k in extra){ s[k] = extra[k]; } }
  try{ localStorage.setItem(pwdSessKey(em), JSON.stringify(s)); }catch(e){}
  return s;
}
function clearPwdSession(em){ try{ localStorage.removeItem(pwdSessKey(em)); }catch(e){} }
function pwdIsFresh(em){
  var s = getPwdSession(em);
  return !!(s && (Date.now() - s.ts) < PWD_FREE_WINDOW);
}
function hasPwdLocal(em){ try{ return !!localStorage.getItem(pwdSetKey(em)); }catch(e){ return false; } }
function markPwdLocal(em){ try{ localStorage.setItem(pwdSetKey(em), String(Date.now())); }catch(e){} }

async function authStatusRemote(em){
  try{
    var r = await fetch(pwdWorkerUrl() + '/api/auth/status?email=' + encodeURIComponent(em)
      + '&deviceId=' + encodeURIComponent(getDeviceId()), { method:'GET' });
    return await r.json().catch(function(){ return {}; });
  }catch(e){ return {}; }
}
/* ===== 证件照上云(KV) =====
   注册时客户拍的 ID 照之前只存在 sessionStorage,后台审核完全看不到。
   现在存到 Worker KV,后台 KYC 点开即看大图;客户自己换设备也能回看。 */
async function uploadIdPhoto(em, dataUrl){
  try{
    if(!em || !dataUrl || dataUrl.indexOf('data:image') !== 0) return false;
    var r = await fetch(pwdWorkerUrl() + '/api/kyc/photo', {
      method:'POST', headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ email: String(em).trim().toLowerCase(), photo: dataUrl })
    });
    var d = await r.json().catch(function(){ return {}; });
    return !!(d && d.ok);
  }catch(e){ return false; }
}
async function fetchIdPhoto(em){
  try{
    if(!em) return '';
    var r = await fetch(pwdWorkerUrl() + '/api/kyc/photo?email=' + encodeURIComponent(String(em).trim().toLowerCase()), { method:'GET', headers: adminKeyHeader() });
    var d = await r.json().catch(function(){ return {}; });
    return (d && d.ok && d.photo) ? d.photo : '';
  }catch(e){ return ''; }
}
async function authSetPassword(em, pw){
  try{
    var r = await fetch(pwdWorkerUrl() + '/api/auth/set-password', {
      method:'POST', headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ email: em, password: pw, deviceId: getDeviceId() })
    });
    return await r.json().catch(function(){ return { ok:false, error:'Bad response' }; });
  }catch(e){ return { ok:false, error:'Network error' }; }
}
async function authLoginPassword(em, pw){
  try{
    var r = await fetch(pwdWorkerUrl() + '/api/auth/login', {
      method:'POST', headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ email: em, password: pw, deviceId: getDeviceId() })
    });
    return await r.json().catch(function(){ return { ok:false, error:'Bad response' }; });
  }catch(e){ return { ok:false, error:'Network error' }; }
}
/* 找回密码:邮件 code 校验通过 → 服务端直接改成新密码,并返回免密会话 */
async function authResetPassword(em, pw, code){
  try{
    var r = await fetch(pwdWorkerUrl() + '/api/auth/reset-password', {
      method:'POST', headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ email: em, password: pw, code: code, deviceId: getDeviceId() })
    });
    return await r.json().catch(function(){ return { ok:false, error:'Bad response' }; });
  }catch(e){ return { ok:false, error:'Network error' }; }
}
/* WhatsApp 登录:申请一次性登录链接 */
async function authWaRequest(em, phone){
  try{
    var r = await fetch(pwdWorkerUrl() + '/api/auth/wa-request', {
      method:'POST', headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ email: em, phone: phone, deviceId: getDeviceId() })
    });
    return await r.json().catch(function(){ return { ok:false, error:'Bad response' }; });
  }catch(e){ return { ok:false, error:'Network error' }; }
}
/* WhatsApp 登录:校验链接里的 token → 直接登录 */
async function authWaVerify(token){
  try{
    var r = await fetch(pwdWorkerUrl() + '/api/auth/wa-verify?token=' + encodeURIComponent(token)
                        + '&deviceId=' + encodeURIComponent(getDeviceId()));
    return await r.json().catch(function(){ return { ok:false, error:'Bad response' }; });
  }catch(e){ return { ok:false, error:'Network error' }; }
}

async function authRefreshRemote(em){
  try{
    var r = await fetch(pwdWorkerUrl() + '/api/auth/refresh', {
      method:'POST', headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ email: em, deviceId: getDeviceId() })
    });
    return await r.json().catch(function(){ return { ok:false, error:'Bad response' }; });
  }catch(e){ return { ok:false, error:'Network error' }; }
}
async function authLogoutRemote(em){
  try{
    await fetch(pwdWorkerUrl() + '/api/auth/logout', {
      method:'POST', headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ email: em, deviceId: getDeviceId() })
    });
  }catch(e){}
}

/* ── 免密判定:先本地(10 分钟窗口),再问服务端(同 IP + 同设备静默续期) ── */
async function tryPasswordless(em){
  em = String(em||'').trim().toLowerCase();
  if(!em) return false;
  if(pwdIsFresh(em)) return true;                 /* 10 分钟内 → 直接免密 */
  if(!hasPwdLocal(em)) return false;              /* 没设过密码 → 谈不上免密 */
  var d = await authRefreshRemote(em);            /* 超 10 分钟 → 服务端判同 IP + 同设备 */
  if(d && d.ok && d.renewed){ setPwdSession(em); return true; }
  return false;
}

/* ── login 弹窗:切换「验证码 / 密码」── */
/* 登录弹窗四个面板:密码(默认) / 邮件码 / 找回密码 / WhatsApp 链接 */
function setLoginMode(mode){
  loginMode = (mode === 'code' || mode === 'reset' || mode === 'wa') ? mode : 'pwd';
  var map = { pwd: 'loginPanePwd', code: 'loginPaneCode', reset: 'loginPaneReset', wa: 'loginPaneWa' };
  Object.keys(map).forEach(function(k){
    var el = document.getElementById(map[k]);
    if(el) el.style.display = (k === loginMode) ? '' : 'none';
  });
  /* 兼容旧的双 tab 按钮(已移除,留着防止别处还在引用) */
  var tc = document.getElementById('loginTabCode');
  var tp = document.getElementById('loginTabPwd');
  if(tc){ tc.style.background = loginMode==='code' ? 'var(--orange)' : 'transparent';
          tc.style.color      = loginMode==='code' ? '#fff' : 'var(--mid)'; }
  if(tp){ tp.style.background = loginMode==='pwd'  ? 'var(--orange)' : 'transparent';
          tp.style.color      = loginMode==='pwd'  ? '#fff' : 'var(--mid)'; }
  if(loginMode === 'pwd') refreshLoginPwdHint();
  if(loginMode === 'reset'){
    var em = ((document.getElementById('loginContact')||{}).value || '').trim().toLowerCase();
    var h = document.getElementById('loginResetEmailHint');
    if(h) h.textContent = em || 'your email';
    setTimeout(function(){
      var c = document.getElementById('loginResetCode');
      if(c && !((document.getElementById('loginResetPwd')||{}).value)) c.focus();
    }, 120);
  }
  if(loginMode === 'wa'){
    setTimeout(function(){
      var p = document.getElementById('waLoginPhone');
      if(p && !p.value) p.focus();
    }, 120);
  }
  /* 切换面板:清掉上一次的反馈;同时恢复该邮箱的发送倒计时 */
  clearFormStatus('loginStatus');
  syncCodeCountdown();
  return true;
}

/* 打开登录弹窗:默认密码面板,可预填邮箱 */
function openLoginModal(email){
  var lc = document.getElementById('loginContact');
  if(lc && email) lc.value = String(email).trim().toLowerCase();
  openModal('loginModal');
  setLoginMode('pwd');
  var hint = document.getElementById('loginResetEmailHint');
  if(hint) hint.textContent = (lc && lc.value) ? lc.value : 'your email';
  refreshLoginPwdHint();
  clearFormStatus('loginStatus');
  syncCodeCountdown();
  setTimeout(function(){
    var el = document.getElementById(((lc && lc.value) ? 'loginPwd' : 'loginContact'));
    if(el) el.focus();
  }, 150);
}

/* 切到密码页时提示:本设备是否已设密码 / 是否免密 */
function refreshLoginPwdHint(){
  var hint = document.getElementById('loginPwdHint');
  if(!hint) return;
  var em = (document.getElementById('loginContact') || {}).value || '';
  em = String(em).trim().toLowerCase();
  if(!em || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)){
    hint.style.color = 'var(--mid)';
    hint.textContent = '🔑 Enter the 6-digit password you set in your profile.';
    return;
  }
  if(pwdIsFresh(em)){
    hint.style.color = 'var(--green)';
    hint.textContent = '✓ Trusted device — you will not be asked again within 10 minutes.';
    return;
  }
  if(!hasPwdLocal(em)){
    hint.style.color = 'var(--mid)';
    hint.textContent = '🔑 No password on this device yet? Log in with an email code, then set one in Me → Login Password.';
    return;
  }
  hint.style.color = 'var(--mid)';
  hint.textContent = '🔑 Same device & network → signed in automatically. Otherwise enter your password.';
}

/* ── 密码登录 ── */
async function doLoginWithPassword(){
  var em = ((document.getElementById('loginContact')||{}).value || '').trim().toLowerCase();
  var pw = ((document.getElementById('loginPwd')||{}).value || '').trim();
  var _fail = function(m){ setFormStatus('loginStatus', '❌ ' + m, 'err'); toast('❌ ' + m, '#ef4444', 5000); };
  if(!validateEmail(em)){ _fail(T('st_email_bad')); return; }

  /* ① 10 分钟内免密  ② 超 10 分钟但同 IP + 同设备免密 → 密码可留空 */
  if(!pw){
    setFormStatus('loginStatus', T('st_check_dev'), 'info');
    var free = await tryPasswordless(em);
    if(free){ await finishLoginByEmail(em); return; }
    _fail(T('st_need_pwd'));
    return;
  }
  if(!/^\d{6}$/.test(pw)){ _fail(T('st_pwd6')); return; }

  setFormStatus('loginStatus', T('st_signing_in'), 'info');
  var d = await authLoginPassword(em, pw);
  if(!d || !d.ok){
    _fail((d && d.error) || T('st_login_fail'));
    return;
  }
  markPwdLocal(em);
  setPwdSession(em, { token: d.token });
  var ok = await finishLoginByEmail(em);
  if(ok){
    closeModal('loginModal');
    clearFormStatus('loginStatus');
    toast('✓ Signed in — no password needed for the next 10 minutes', 'var(--green)', 4000);
  }
}

/* ── 找回密码:邮件 code 校验 → 重设 6 位密码 → 直接登录 ── */
async function doResetPassword(){
  var em  = ((document.getElementById('loginContact')||{}).value || '').trim().toLowerCase();
  var code= ((document.getElementById('loginResetCode')||{}).value || '').trim();
  var pw  = ((document.getElementById('loginResetPwd')||{}).value || '').trim();
  var pw2 = ((document.getElementById('loginResetPwd2')||{}).value || '').trim();
  var _fail = function(m){
    setFormStatus('loginStatus', '❌ ' + m, 'err');
    toast('❌ ' + m, '#ef4444', 5000);
  };
  if(!validateEmail(em)){ _fail(T('st_email_bad')); return; }
  if(!/^\d{6}$/.test(code)){ _fail(T('st_need_code')); return; }
  if(!/^\d{6}$/.test(pw)){ _fail(T('st_newpwd6')); return; }
  if(pw !== pw2){ _fail(T('st_pwd_diff')); return; }

  setFormStatus('loginStatus', T('st_verify_reset'), 'info');
  var d = await authResetPassword(em, pw, code);
  if(!d || !d.ok){
    _fail((d && d.error) || T('st_reset_fail'));
    return;
  }
  markPwdLocal(em);
  setPwdSession(em, { token: d.token });
  try{
    var c=document.getElementById('loginResetCode'), a=document.getElementById('loginResetPwd'), b=document.getElementById('loginResetPwd2');
    if(c) c.value=''; if(a) a.value=''; if(b) b.value='';
  }catch(e){}
  setFormStatus('loginStatus', T('st_reset_signin'), 'ok');
  /* 不再跳回密码面板:成功后直接登录并进入 Me 页 */
  var ok = await finishLoginByEmail(em);
  if(ok){
    closeModal('loginModal');
    clearFormStatus('loginStatus');
    toast('✓ Password reset — you are signed in with the new password', 'var(--green)', 4500);
  } else {
    setFormStatus('loginStatus', T('st_reset_manual'), 'warn');
    toast('✓ Password reset. Please log in with your new password.', 'var(--green)', 4500);
  }
}

/* ── WhatsApp 登录:生成一次性登录链接(邮件自动发 + wa.me 手动发) ── */
async function requestWaLogin(){
  var em = ((document.getElementById('loginContact')||{}).value || '').trim().toLowerCase();
  var ph = ((document.getElementById('waLoginPhone')||{}).value || '').trim();
  var box = document.getElementById('waLoginResult');
  var _fail = function(m){
    setFormStatus('loginStatus', '❌ ' + m, 'err');
    if(box){ box.style.display=''; box.innerHTML = '❌ ' + m; }
    toast('❌ ' + m, '#ef4444', 5000);
  };
  if(!validateEmail(em)){ _fail('Please enter your registered email first'); return; }
  if(ph.replace(/\D/g,'').length < 8){ _fail('Please enter a valid WhatsApp number'); return; }

  setFormStatus('loginStatus', '⏳ Generating your one-time sign-in link…', 'info');
  if(box){ box.style.display=''; box.innerHTML = '⏳ Generating your sign-in link…'; }
  var d = await authWaRequest(em, ph);
  if(!d || !d.ok){
    _fail((d && d.error) || 'Could not generate the link');
    return;
  }
  setFormStatus('loginStatus', '✅ Sign-in link created — we also emailed it to you.', 'ok');
  var link = d.link || '';
  var waMsg = encodeURIComponent('Hi OKAD, please send me my login link for ' + em + ' : ' + link);
  var waNum = '233565015533';
  try{
    var _c = (typeof getAIConfig === 'function') ? getAIConfig() : {};
    if(_c && _c.whatsapp && _c.whatsapp.number) waNum = String(_c.whatsapp.number);
  }catch(e){}
  var waUrl = 'https://wa.me/' + String(waNum).replace(/\D/g,'') + '?text=' + waMsg;
  if(box){
    box.style.display='';
    box.innerHTML =
      (d.emailed ? '📧 Link emailed to <b>' + em + '</b><br>' : '⚠ Email delivery unavailable — use the buttons below.<br>')
      + '<div style="margin:8px 0;word-break:break-all;background:#fff;padding:7px 8px;border-radius:7px;border:1px solid var(--brd)">' + link + '</div>'
      + '<button onclick="window.open(\'' + waUrl + '\',\'_blank\')" style="width:100%;padding:9px;background:#25D366;border:none;border-radius:9px;color:#fff;font-weight:700;font-size:12px;font-family:inherit;cursor:pointer;margin-bottom:6px">💬 Send to our agent on WhatsApp</button>'
      + '<button onclick="navigator.clipboard?navigator.clipboard.writeText(\'' + link + '\'):null;toast(\'✓ Link copied\',\'var(--green)\')" style="width:100%;padding:9px;background:#fff;border:1px solid var(--brd);border-radius:9px;font-weight:700;font-size:12px;font-family:inherit;cursor:pointer">📋 Copy link</button>'
      + '<div style="margin-top:7px;color:var(--mid)">Link works once · expires in 30 minutes.</div>';
  }
  track('wa_login_request', { email: em });
}

/* 页面带 ?wa=token 进来 → 自动校验并登录 */
async function handleWaLoginToken(){
  var token = '';
  try{ token = new URLSearchParams(location.search).get('wa') || ''; }catch(e){}
  if(!token) return;
  /* 占住静默登录标志,防止 800ms 的 maybeSilentLogin 在 wa-verify
     网络请求期间抢先登录旧用户(竞态条件) */
  _silentLoginBusy = true;
  try{
    var d = await authWaVerify(token);
    /* 用掉就把地址栏里的 token 抹掉,避免刷新重复挑战 / 链接泄漏 */
    try{ history.replaceState(null, '', location.pathname + (location.hash || '')); }catch(e){}
    if(!d || !d.ok){
      toast('❌ ' + ((d && d.error) || 'This sign-in link is invalid or expired'), '#ef4444', 6000);
      return;
    }
    var em = (d.email || '').toLowerCase();
    if(!em){ toast('❌ Invalid sign-in link', '#ef4444'); return; }
    setPwdSession(em, { token: d.token });

    /* 兜底档案:wa-verify 在 Worker 端已经用 getUserByEmail 确认过用户存在,
       并把完整档案(name/phone/country/regTs/kycStatus)一起返回。
       把它作为 trustedProfile 交给 finishLoginByEmail → 不再依赖前端
       「本地 localStorage + 云端 listAllUsers 全量拉取」这条脆弱链路。
       换设备 / 清缓存 / 手机网络慢(listAllUsers 拉 500 条超时)时,
       客户不会再被莫名其妙弹到注册页 —— 这就是「登入直接跳转不了」的根因。
       这里只写本地档案,不会向 D1 创建新用户。 */
    var _waProfile = null;
    var _waName = (d.name || '').toString().trim();
    if(_waName || d.phone || d.country){
      _waProfile = {
        email: em,
        name: _waName,
        phone: d.phone || '',
        country: d.country || DEFAULT_COUNTRY,
        regTs: d.regTs || Date.now(),
        kycStatus: d.kycStatus || 'pending',
        idType: d.idType || ''
      };
    }

    /* WhatsApp 链接进入 → 登录后落在 Home(第一个 tab),不是个人中心 */
    var ok = await finishLoginByEmail(em, false, true, _waProfile);
    if(ok) toast('✓ Signed in via WhatsApp link — ' + em, 'var(--green)', 5000);
    else   toast('⚠ Link verified for ' + em + ', but the profile could not be restored', '#f59e0b', 5000);
  }finally{
    _silentLoginBusy = false;
  }
}

/* ── 个人中心:设置 / 修改密码 ── */
function openPwdModal(){
  if(!currentUser){ closeModal('loginModal'); openLoginModal(); return; }
  var hint = document.getElementById('pwdEmailHint');
  if(hint) hint.textContent = currentUser.email || 'your account';
  var a = document.getElementById('pwdNew'), b = document.getElementById('pwdNew2');
  if(a) a.value = ''; if(b) b.value = '';
  pwdMsg('', '');
  openModal('pwdModal');
  setTimeout(function(){ if(a) a.focus(); }, 150);
}
function pwdMsg(txt, color){
  var m = document.getElementById('pwdMsg');
  if(m){ m.textContent = txt || ''; m.style.color = color || '#ef4444'; }
}
async function saveMyPassword(){
  if(!currentUser){ pwdMsg('❌ Please log in first.'); return; }
  var a = ((document.getElementById('pwdNew')||{}).value || '').trim();
  var b = ((document.getElementById('pwdNew2')||{}).value || '').trim();
  if(!/^\d{6}$/.test(a)){ pwdMsg('❌ Password must be exactly 6 digits'); return; }
  if(a !== b){ pwdMsg('❌ The two passwords do not match'); return; }
  pwdMsg('Saving…', 'var(--mid)');
  var d = await authSetPassword(currentUser.email, a);
  if(!d || !d.ok){ pwdMsg('❌ ' + ((d && d.error) || 'Save failed, please retry')); return; }
  markPwdLocal(currentUser.email);
  setPwdSession(currentUser.email);
  pwdMsg('✓ Password saved — you can now log in with it.', 'var(--green)');
  renderMePassword();
  setTimeout(function(){ closeModal('pwdModal'); }, 1300);
}

/* ── 个人中心:密码卡片状态 ── */
function renderMePassword(){
  var st  = document.getElementById('mePwdState');
  var btn = document.getElementById('mePwdBtn');
  var tip = document.getElementById('mePwdTip');
  if(!st || !btn) return;
  if(!currentUser){
    st.textContent = '—'; st.style.color = 'var(--mid)';
    btn.textContent = 'Set 6-digit password';
    if(tip) tip.textContent = '';
    return;
  }
  var em = String(currentUser.email || '').trim().toLowerCase();
  var set = hasPwdLocal(em);
  st.textContent = set ? 'Active ✓' : 'Not set';
  st.style.color = set ? 'var(--green)' : 'var(--mid)';
  btn.textContent = set ? 'Change password' : 'Set 6-digit password';
  if(tip){
    if(!set){
      tip.style.color = 'var(--mid)';
      tip.textContent = '💡 Set it once — then this phone signs in without the email code.';
    } else if(pwdIsFresh(em)){
      tip.style.color = 'var(--green)';
      tip.textContent = '✓ No password needed for the next 10 minutes on this device.';
    } else {
      tip.style.color = 'var(--mid)';
      tip.textContent = 'Same device & network → stays signed in, no re-entry.';
    }
  }
  /* 换设备时本地没有标记 → 以服务端为准校正一次 UI */
  if(!set && em){
    authStatusRemote(em).then(function(d){
      if(d && d.hasPassword){ markPwdLocal(em); renderMePassword(); }
    });
  }
}

/* 邮箱验证状态:存本机 localStorage(换设备需重新点一次验证) */
function evKey(em){ return 'okad_ev_' + String(em||'').trim().toLowerCase(); }
function isEmailVerified(em){ return !!localStorage.getItem(evKey(em)); }
function markEmailVerified(em){ localStorage.setItem(evKey(em), String(Date.now())); }

/* 个人中心点「Verify email」→ 发码 → 就地展开输入框
   与登录/注册共用同一个 /api/send-otp,所以同样遵守 15 分钟只发一次:
   冷却期内不再发请求,直接给输入框 + 剩余时间,避免反复点击。 */
function _meEvBox(em, leftSec){
  var input = '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">'
    + '<input id="meEvCode" type="text" inputmode="numeric" maxlength="6" placeholder="6-digit code" '
    + 'style="width:112px;padding:6px 8px;border:1px solid rgba(128,128,128,.35);border-radius:8px;'
    + 'font-size:12px;font-family:inherit;background:var(--bg);color:var(--text)">'
    + '<button onclick="submitEmailVerify()" style="padding:6px 12px;background:var(--green);color:#fff;'
    + 'border:none;border-radius:8px;font-size:11px;font-weight:700;font-family:inherit;cursor:pointer">Confirm</button>'
    + '</div>';
  var note = leftSec > 0
    ? '<div style="margin-top:5px;color:var(--mid)">✅ Code already sent · valid ' + _cdText(leftSec)
      + ' · check inbox &amp; spam</div>'
    : '<div style="margin-top:5px">Code sent to ' + escapeHtml(em) + '</div>';
  return input + note;
}
async function startEmailVerify(){
  var em = (currentUser && currentUser.email) || '';
  if(!em){ toast('❌ No email on this account', '#ef4444'); return; }
  var box = document.getElementById('meEmailVerify');

  /* 15 分钟冷却:复用与登录/注册同一个时间戳 key,同一邮箱全局只发一封 */
  var tsKey = _codeTsKey(String(em).trim().toLowerCase());
  var lastTs = parseInt(localStorage.getItem(tsKey) || '0', 10);
  if(lastTs && (Date.now() - lastTs) < CODE_COUNTDOWN_SEC * 1000){
    var left = CODE_COUNTDOWN_SEC - Math.floor((Date.now() - lastTs) / 1000);
    if(box) box.innerHTML = _meEvBox(em, left);
    return;
  }

  if(box) box.innerHTML = '<span style="color:var(--mid)">⏳ Sending code…</span>';

  var cfg = {};
  try{ cfg = (typeof getAIConfig==='function') ? getAIConfig() : {}; }catch(e){ cfg = {}; }
  var workerUrl = apiBase();
  if(!apiReady()){
    toast('❌ No server configured', '#ef4444');
    if(typeof renderMeSection === 'function') renderMeSection();
    return;
  }
  var leftOnLock = 0;
  try{
    var res = await fetch('/api/send-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'email', to: em })
    });
    var d = await res.json().catch(function(){ return {}; });
    if(!(res.ok && d.ok)){
      /* 429 / 已发过:后端在冷却,前端也跟着锁死,别让用户反复点 */
      if(res.status === 429 || d.alreadySent){
        leftOnLock = Math.max(1, parseInt(d.expiresIn || d.retryAfter || CODE_COUNTDOWN_SEC, 10) || CODE_COUNTDOWN_SEC);
      } else {
        toast('❌ ' + ((d && d.error) || 'Send failed'), '#ef4444', 5000);
        if(typeof renderMeSection === 'function') renderMeSection();
        return;
      }
    }
  } catch(e){
    toast('❌ Network error', '#ef4444');
    if(typeof renderMeSection === 'function') renderMeSection();
    return;
  }
  /* 成功发码或后端已在冷却 → 本地记时间戳,15 分钟内按钮锁死 */
  try{ localStorage.setItem(tsKey, String(Date.now() - (CODE_COUNTDOWN_SEC - (leftOnLock || CODE_COUNTDOWN_SEC)) * 1000)); }catch(e){}
  if(box) box.innerHTML = _meEvBox(em, leftOnLock || CODE_COUNTDOWN_SEC);
}

async function submitEmailVerify(){
  var em = (currentUser && currentUser.email) || '';
  var el = document.getElementById('meEvCode');
  var code = el ? el.value.trim() : '';
  if(!/^\d{6}$/.test(code)){ toast('❌ Enter the 6-digit code', '#ef4444'); return; }
  var ok = await verifyOtpRemote(em, code);
  if(ok){
    markEmailVerified(em);
    toast('✅ Email verified', 'var(--green)');
  }
  if(typeof renderMeSection === 'function') renderMeSection();
}

/* 验证身份证(简单规则:NIN/护照/中国身份证) */
function validateID(id){
  if(!id || id.length < 6) return false;
  id = id.trim();
  /* 中国身份证 18位 */
  if(/^\d{17}[\dXx]$/.test(id)) return true;
  /* 加纳 GHA-XXXXXXXXX (9位数字) */
  if(/^GHA[-\s]?\d{7,12}$/i.test(id)) return true;
  /* 尼日利亚 NIN 11位 */
  if(/^\d{11}$/.test(id)) return true;
  /* 护照 字母+数字 ≥6位 */
  if(/^[A-Z]{1,2}\d{6,9}$/.test(id)) return true;
  /* 通用:字母+数字组合 ≥6位 */
  if(/^[A-Z0-9]{6,20}$/.test(id.toUpperCase())) return true;
  return false;
}

/* 验证手机号(简单:至少8位数字) */
function validatePhone(ph){
  var digits = (ph||'').replace(/\D/g,'');
  return digits.length >= 8;
}

function continueAsGuest(){
  closeModal('loginModal');
  currentUser = null;
  try{ localStorage.removeItem('okad_user'); }catch(e){}
  loadUser();
  toast('👋 Welcome, Guest! You can search, quote & track without logging in.', 'var(--blue)');
}

/* 有效 IP 判定:排除 detecting…/unavailable/unknown 等占位值 */
function isRealIP(ip){
  if(!ip) return false;
  var v = String(ip).trim();
  if(!v || v.length < 7) return false;
  if(/^(detecting|unavailable|unable|unknown|null|undefined)/i.test(v)) return false;
  return /^[0-9a-f.:]+$/i.test(v);
}

/* ========== 登录(纯邮箱+验证码) ==========
   流程:输入邮箱 → sendCode 已检查是否注册 → 输入验证码 → doLogin 验证码 → 恢复客户信息 */
async function doLogin(){
  var email = (document.getElementById('loginContact').value || '').trim().toLowerCase();
  var code  = (document.getElementById('loginCode').value || '').trim();
  var t = i18n[curLang] || {};

  var _fail = function(m){ setFormStatus('loginStatus', '❌ ' + m, 'err'); toast('❌ ' + m, '#ef4444', 5000); };
  if(!validateEmail(email)){ _fail(t.modal_email_invalid || 'Please enter a valid email address'); return; }
  if(!code || !/^\d{6}$/.test(code)){ _fail('Please enter the 6-digit code sent to your email'); return; }

  setFormStatus('loginStatus', '⏳ Verifying your code…', 'info');
  /* 验证码交给服务端比对 */
  var otpOk = await verifyOtpRemote(email, code);
  if(!otpOk){
    setFormStatus('loginStatus', '❌ Wrong or expired code. Please request a new one and try again.', 'err');
    return;
  }

  /* 验证码登录同样开启 10 分钟免密窗口 */
  setPwdSession(email);
  var ok = await finishLoginByEmail(email);
  if(ok){ closeModal('loginModal'); clearFormStatus('loginStatus'); }
}

/* 邮箱/密码两条登录路径共用:恢复客户信息 → 云端同步 → 进 Me 页
   silent=true 时不弹 toast、不强制切页(用于静默续期)
   goHome=true 时落到首页而不是 Me 区(WhatsApp 链接进入用 —— 客户点开链接
             目的是"能开始用",不是"看个人中心";落地页必须是 Home) */
/* ── 用邮箱完成登录 ──
   trustedProfile: 服务端(wa-verify)已经确认过这条邮箱在系统里存在,
                  直接带上完整档案对象 → 不再依赖前端本地/云端查找,
                  避免手机上网络慢、listAllUsers() 拉 500 条超时,
                  客户被莫名其妙弹到注册页(这就是"WhatsApp 登录跳转不了"的真凶)。 */
async function finishLoginByEmail(email, silent, goHome, trustedProfile){
  email = String(email || '').trim().toLowerCase();

  /* 查找用户:先本地后云端 */
  var users = getAllUsers();
  var existing = users.find(function(u){ return u.email === email; });
  if(!existing && trustedProfile){
    /* 服务端已确认存在 → 直接采信,建一条本地档案 */
    existing = Object.assign({ email: email }, trustedProfile);
    users.push(existing);
    saveAllUsers(users);
  }
  if(!existing){
    /* 本地没有,查云端 —— 只问"存在吗",不拉全表 */
    try{
      if(DB && !DB.cfg) DB.init();
      if(DB && DB.cfg){
        var ex = await DB.emailExists(email);
        if(ex) existing = { email: email };
        /* 云端有但本地没有 → 同步到本地 */
        if(existing){
          users.push(existing);
          saveAllUsers(users);
        }
      }
    }catch(e){ console.warn('[doLogin cloud lookup]', e); }
  }

  if(!existing){
    setFormStatus('loginStatus', '❌ This email is not registered. Opening the registration page…', 'err');
    toast('❌ This email is not registered. Please register first.', '#ef4444', 5000);
    setTimeout(function(){
      closeModal('loginModal');
      var reg = document.getElementById('regEmail');
      if(reg) reg.value = email;
      openModal('registerModal');
      setFormStatus('regStatus', '📧 ' + email + ' is not registered yet — finish this form to create your account.', 'warn');
    }, 1500);
    return false;
  }

  /* 恢复客户信息(不要求重填任何东西) */
  currentUser = {
    name: existing.name || '',
    email: existing.email || email,
    phone: existing.phone || '',
    id: existing.id || '',
    idType: existing.idType || '',
    country: existing.country || DEFAULT_COUNTRY,
    countrySource: existing.countrySource || 'manual',
    ip: existing.ip || '',
    isNew: false,
    ts: Date.now(),
    regTs: existing.regTs || existing.ts || Date.now(),
    kycStatus: existing.kycStatus || 'pending',
    kycReason: existing.kycReason || '',
    kycTs: existing.kycTs || 0,
    kycBy: existing.kycBy || ''
  };
  try{ localStorage.setItem('okad_user', JSON.stringify(currentUser)); }catch(e){}

  /* 更新 lastLogin */
  existing.lastLogin = Date.now();
  saveAllUsers(users);

  /* 换设备登录 → 把云端的代理奖励(credit/tier/邀请数)拉回本机,
     否则客户换台手机余额就清零了 */
  try{ pullReferralFromCloud(email, existing.phone || ''); }catch(e){}

  /* 云端同步 KYC + upsert */
  try{
    if(DB && DB.cfg){
      syncMyKycFromCloud(true).then(function(){
        DB.upsertUser({
          email: currentUser.email, name: currentUser.name, phone: currentUser.phone || '',
          id: '', idType: currentUser.idType, ip: currentUser.ip,
          country: currentUser.country, regTs: currentUser.regTs,
          kycStatus: currentUser.kycStatus || 'pending',
          kycReason: currentUser.kycReason || '', kycTs: currentUser.kycTs || 0, kycBy: currentUser.kycBy || ''
        }).catch(function(e){ console.warn('[doLogin upsertUser]', e); });
      });
    }
  }catch(e){}

  try{ localStorage.setItem('okad_last_login_email', email); }catch(e){}

  closeModal('loginModal');
  if(!silent) toast('✓ Welcome back, ' + currentUser.name + '!', 'var(--green)');
  loadUser();
  /* 登录可能晚于首屏渲染(静默登录 / 弹窗登录),补刷仓库页,让刚生成的追踪码立刻出现 */
  try{ renderWarehousePage(); }catch(e){}
  /* 切到 Me 页,让用户明确看到"已进入登录状态"(静默续期不打断当前浏览)
     goHome=true → 落到 Home 并关掉所有全屏子页(WhatsApp 链接进入的落点) */
  if(wizShouldResume()){
    try{ wizResumeAfterAuth(); }catch(e){ console.warn('[wiz resume after login]', e); }
  } else if(!silent){
    try{
      if(goHome){
        var homeTab = document.querySelector(".tab[data-tab=\"home\"]");
        switchTab(homeTab || null, 'home');
      }else{
        var meTab = document.querySelector(".tab[onclick*=\"this,'me'\"]");
        if(meTab) switchTab(meTab, 'me');
        else switchTab(null, 'me');
      }
    }catch(e){ console.warn('[doLogin switchTab]', e); }
  }
  if(typeof renderReferralTier === 'function') renderReferralTier();
  renderMePassword();
  return true;
}

/* ── 静默登录:同一设备 + (10 分钟内 或 同 IP)→ 回来即自动登录,无需任何输入 ── */
var _silentLoginBusy = false;
async function maybeSilentLogin(){
  if(_silentLoginBusy || currentUser) return;
  var em = '';
  try{ em = localStorage.getItem('okad_last_login_email') || ''; }catch(e){}
  if(!em) return;
  if(!hasPwdLocal(em)) return;          /* 没在本机设过密码 → 走原验证码流程 */
  _silentLoginBusy = true;
  try{
    var free = await tryPasswordless(em);
    if(free){
      await finishLoginByEmail(em, true);
    }
  }catch(e){ console.warn('[silentLogin]', e); }
  finally{ _silentLoginBusy = false; }
}

/* ========== 轻量注册(发货咨询:邮箱+电话即可,实名/付款后补) ========== */
async function doQuickRegister(){
  var email = ((document.getElementById('quickEmail')||{}).value||'').trim().toLowerCase();
  var phone = ((document.getElementById('quickPhone')||{}).value||'').trim();
  var code  = ((document.getElementById('quickCode')||{}).value||'').trim();
  var _fail = function(m){ setFormStatus('quickStatus','❌ '+m,'err'); toast('❌ '+m,'#ef4444',5000); };

  if(!validateEmail(email)){ _fail((i18n[curLang]||{}).modal_email_invalid || 'Invalid email'); return; }
  if(phone.replace(/\D/g,'').length < 8){ _fail((i18n[curLang]||{}).qr_phone_bad || 'Enter a valid WhatsApp number'); return; }
  if(!/^\d{6}$/.test(code)){ _fail((i18n[curLang]||{}).qr_code_bad || 'Enter the 6-digit code'); return; }

  setFormStatus('quickStatus','⏳ Verifying…','info');
  var otpOk = await verifyOtpRemote(email, code);
  if(!otpOk){ _fail((i18n[curLang]||{}).qr_code_wrong || 'Wrong or expired code'); return; }

  /* 已注册?直接放行(当作登录),不重复建号 */
  var users = getAllUsers();
  var existing = users.find(function(u){ return String(u.email||'').toLowerCase()===email; });
  if(!existing){
    try{ if(DB && !DB.cfg) DB.init(); if(DB && DB.cfg){
      if(await DB.emailExists(email)) existing = { email: email };
    }}catch(e){}
  }
  if(existing){
    toast('✓ Account found — signing you in', 'var(--green)');
    try{ closeModal('quickModal'); }catch(e){}
    if(typeof finishLoginByEmail==='function'){ await finishLoginByEmail(email, false); }
    return;
  }

  /* 从电话/邮箱生成一个临时姓名,正式姓名实名时再补 */
  var tmpName = 'OKAD ' + phone.replace(/\D/g,'').slice(-4);
  currentUser = {
    name: tmpName, email: email, phone: phone, id:'', idPhoto:'', idType:'',
    country: DEFAULT_COUNTRY, countrySource:'manual', ip:'', isNew:true,
    ts: Date.now(), regTs: Date.now(),
    kycStatus:'pending', kycReason:'', kycTs:0, kycBy:''
  };
  try{ localStorage.setItem('okad_user', JSON.stringify(currentUser)); }catch(e){}
  users.push({
    name: tmpName, email: email, phone: phone, id:'', idPhoto:'', idType:'', ip:'',
    country: DEFAULT_COUNTRY, regTs: currentUser.regTs,
    kycStatus:'pending', kycReason:'', kycTs:0, kycBy:'', orders:0, totalSpent:0
  });
  saveAllUsers(users);
  try{ localStorage.setItem('okad_last_login_email', email); }catch(e){}
  setPwdSession(email);

  /* 云端双写 */
  try{
    if(DB && !DB.cfg) DB.init();
    if(DB && DB.cfg) DB.upsertUser({
      email:email, name:tmpName, phone:phone, id:'', idType:'', ip:'',
      country:DEFAULT_COUNTRY, regTs:currentUser.regTs,
      kycStatus:'pending', kycReason:'', kycTs:0, kycBy:''
    }).catch(function(e){ console.warn('[quick upsert]',e); });
  }catch(e){}

  /* 注册奖励(海运费专用)—— 复用完整注册同一套账本 */
  try{
    var pendingRef = sessionStorage.getItem('okad_pending_ref') || '';
    try{ grantSignupRewardBoth(email, phone, pendingRef); }catch(e){}
    if(pendingRef) sessionStorage.removeItem('okad_pending_ref');
  }catch(e){}

  try{ closeModal('quickModal'); }catch(e){}
  try{ loadUser(); }catch(e){}
  if(typeof renderReferralTier==='function') renderReferralTier();
  setFormStatus('quickStatus','✅ Done!','ok');
  toast('✓ Welcome! Your OKAD code is ready.', 'var(--green)', 4500);

  /* 续接回询价表单(自动续接依赖 wizAuthPending) */
  if(wizShouldResume()){
    try{ wizResumeAfterAuth(); }catch(e){ console.warn('[wiz resume after quick]',e); }
  }
}

/* ========== 注册(新用户:完整信息+验证码) ========== */
async function doRegister(){
  var name    = (document.getElementById('regName').value || '').trim();
  var email   = (document.getElementById('regEmail').value || '').trim().toLowerCase();
  var cc      = (document.getElementById('regCountry') && document.getElementById('regCountry').value) || DEFAULT_COUNTRY;
  var idType  = (document.getElementById('regIDType') && document.getElementById('regIDType').value) || DEFAULT_ID_TYPE;
  var code    = (document.getElementById('regCode').value || '').trim();
  var regPwd  = ((document.getElementById('regPwd') || {}).value || '').trim();
  var regPwd2 = ((document.getElementById('regPwd2') || {}).value || '').trim();
  var t = i18n[curLang] || {};

  var _fail = function(m){ setFormStatus('regStatus', '❌ ' + m, 'err'); toast('❌ ' + m, '#ef4444', 5000); };

  if(!name || name.length < 2){ _fail((t.modal_name||'Full name') + ' required (min 2 chars)'); return; }
  if(!validateEmail(email)){ _fail(t.modal_email_invalid || 'Invalid email address'); return; }

  /* 密码可留空(后面去 Me 页再设);填了就必须是 6 位且两次一致 */
  if(regPwd && !/^\d{6}$/.test(regPwd)){
    _fail('Login password must be exactly 6 digits (or leave it blank)'); return;
  }
  if(regPwd && regPwd !== regPwd2){
    _fail('The two passwords do not match'); return;
  }

  /* ID 照片 */
  var idPhoto = '';
  try{ idPhoto = sessionStorage.getItem('okad_id_photo_temp_reg') || ''; }catch(e){}
  if(!idPhoto){ _fail('Please upload your ID photo'); return; }

  if(!code || !/^\d{6}$/.test(code)){ _fail('Please enter the 6-digit code sent to your email'); return; }

  /* 验证码服务端校验 */
  setFormStatus('regStatus', '⏳ Verifying your code and creating your account…', 'info');
  var otpOk = await verifyOtpRemote(email, code);
  if(!otpOk){
    setFormStatus('regStatus', '❌ Wrong or expired code. Please request a new one and try again.', 'err');
    return;
  }

  /* 检查是否已注册(防重复) */
  var users = getAllUsers();
  var existing = users.find(function(u){ return u.email === email; });
  if(!existing){
    try{
      if(DB && DB.cfg){
        if(await DB.emailExists(email)) existing = { email: email };
      }
    }catch(e){}
  }
  if(existing){
    /* 不再自动跳转：原地提示，让用户自己点下方 Log in here */
    setFormStatus('regStatus', '⚠ This email is already registered. Use "Log in here" below to sign in.', 'warn');
    toast('⚠ This email is already registered. Use "Log in here" below.', '#f59e0b', 5000);
    return;
  }

  /* 创建新用户
     注意:证件照与证件号必须分开存。之前把 base64 照片塞进了 id 字段,
     结果后台 KYC 把照片当证件号显示成 "data***xx",审核根本没法看。 */
  currentUser = {
    name: name,
    email: email,
    phone: '',
    id: '',
    idPhoto: idPhoto,
    idType: idType,
    country: cc,
    countrySource: 'manual',
    ip: '',
    isNew: true,
    ts: Date.now(),
    regTs: Date.now(),
    kycStatus: 'pending',
    kycReason: '',
    kycTs: 0,
    kycBy: ''
  };
  try{ localStorage.setItem('okad_user', JSON.stringify(currentUser)); }catch(e){}

  /* 写入本地用户表 */
  users.push({
    name: name, email: email, phone: '', id: '', idPhoto: idPhoto, idType: idType, ip: '',
    country: cc,
    regTs: currentUser.regTs,
    kycStatus: 'pending',
    kycReason: '',
    kycTs: 0,
    kycBy: '',
    orders: 0,
    totalSpent: 0
  });
  saveAllUsers(users);
  track('register_realname', { country: cc });

  /* 云端双写 */
  var cloudP = null;
  try{
    if(DB && !DB.cfg) DB.init();
    if(DB && DB.cfg){
      cloudP = DB.upsertUser({
        email: email, name: name, phone: '', id: '', idType: idType, ip: '',
        country: cc, regTs: currentUser.regTs,
        kycStatus: 'pending', kycReason: '', kycTs: 0, kycBy: ''
      }).catch(function(e){ console.warn('[doRegister upsertUser]', e); });
    }
  }catch(e){}

  /* 证件照上云:之前只存 sessionStorage,后台审核根本看不到客户传了什么。
     现在存到 KV,后台 KYC 点开就能看大图。 */
  try{
    if(idPhoto && idPhoto.indexOf('data:image') === 0){
      if(cloudP){ try{ await cloudP; }catch(e){} }   /* 等用户行建好,has_id_photo 才能标上 */
      var okPhoto = await uploadIdPhoto(email, idPhoto);
      if(!okPhoto) console.warn('[doRegister idPhoto] upload failed');
    }
  }catch(e){ console.warn('[doRegister idPhoto]', e); }

  /* 注册时顺手设了 6 位密码 → 必须等云端用户行建好(否则 set-password 会 404),再写密码并开启本机免密 */
  if(regPwd){
    if(cloudP){ try{ await cloudP; }catch(e){} }
    var pd = await authSetPassword(email, regPwd);
    if(pd && pd.ok){
      markPwdLocal(email);
      setPwdSession(email);
    } else {
      console.warn('[doRegister setPassword]', (pd && pd.error) || 'unknown');
      toast('⚠ Account created, but the password was not saved — set it in Me → Login Password', '#f59e0b', 6000);
    }
  }

  /* 清理 ID 照片临时存储 + 密码输入框 */
  try{ sessionStorage.removeItem('okad_id_photo_temp_reg'); }catch(e){}
  try{
    var rp = document.getElementById('regPwd'), rp2 = document.getElementById('regPwd2');
    if(rp) rp.value = ''; if(rp2) rp2.value = '';
  }catch(e){}

  try{ localStorage.setItem('okad_last_login_email', email); }catch(e){}
  setPwdSession(email);          /* 注册完成即视为本机已认证 */
  /* 不再跳转/关闭弹窗：原地显示成功提示，用户自己决定何时关闭 */
  setFormStatus('regStatus', '✅ Account created — welcome ' + name + '! You can close this window.', 'ok');
  toast('✓ Welcome ' + name + '! Account created.'
        + (regPwd ? ' Next time just log in with your 6-digit password.'
                  : ' KYC pending · set a 6-digit password in Me → Login Password.'),
        'var(--green)', 5000);
  try{ if(typeof loadUser === 'function') loadUser(); }catch(e){}

  /* 推荐人绑定 + GH₵50 注册成功奖励(双方各得,海运费专用) */
  try{
    var pendingRef = sessionStorage.getItem('okad_pending_ref');
    if(pendingRef){
      attachReferralToUser(email, pendingRef);
      track('referral_attached', { referrer: pendingRef, newCustomer: email });
    }
    var _regU = getAllUsers().find(function(x){ return String(x.email||'').toLowerCase() === String(email).toLowerCase(); });
    try{ grantSignupRewardBoth(email, (_regU && _regU.phone) || '', pendingRef || ''); }catch(e){}
    if(pendingRef) sessionStorage.removeItem('okad_pending_ref');
  }catch(e){}
  if(typeof renderReferralTier === 'function') renderReferralTier();
  if(wizShouldResume()){
    try{ closeModal('registerModal'); }catch(e){}
    try{ wizResumeAfterAuth(); }catch(e){ console.warn('[wiz resume after register]', e); }
  }
}

function getAllUsers(){ return Store.get('okad_users', []); }
function saveAllUsers(arr){ Store.set('okad_users', arr); }

/* 判断某 email/phone 是否为新客户(用于赠送验证) */
function isNewCustomer(identifier){
  var users = getAllUsers();
  var u = users.find(function(x){ return (x.email||x.phone) === identifier; });
  /* 没有记录 OR 记录从未下过单 = 新客户 */
  if(!u) return true;
  if(!u.orders || u.orders === 0) return true;
  return false;
}

/* 订单付款成功后,标记用户为非新客户 */
function markCustomerNotNew(identifier){
  if(!identifier) return;
  var users = getAllUsers();
  var u = users.find(function(x){ return (x.email||x.phone) === identifier; });
  if(u){
    u.orders = (u.orders || 0) + 1;
    saveAllUsers(users);
    /* 云端双写 */
    try{ if(DB && !DB.cfg){ DB.init(); } }catch(e){}
    if(DB && DB.cfg && u.email){
      DB.upsertUser(u).catch(function(e){ console.warn('[markCustomerNotNew upsertUser]', e); });
    }
  }
}

function logout(){
  var em = currentUser ? String(currentUser.email || '').trim().toLowerCase() : '';
  if(em){ try{ authLogoutRemote(em); }catch(e){} clearPwdSession(em); }
  try{ localStorage.removeItem('okad_last_login_email'); }catch(e){}
  currentUser = null;
  Store.remove('okad_user');
  loadUser();
  renderMePassword();
  toast('Logged out', 'var(--navy)');
  switchTab(document.querySelector('.tab'), 'home');
}

/* 名字下方的快捷「退出」→ 退出后直接回到登录界面
   1) 复用 logout() 清掉登录态(localStorage / 服务端会话 / 免密窗口)
   2) 切到 Me 页的未登录态(显示 Sign in to view your profile + Log In / Register)
   3) 直接弹出登录框,用户一步就能重新登录
   注意:logout() 已清掉 okad_last_login_email,所以 openLoginModal() 里
   触发的 maybeSilentLogin() 拿不到邮箱 → 不会被静默登回。 */
function logoutAndGoLogin(){
  logout();
  var meTab = document.querySelector(".tab[onclick*=\"this,'me'\"]");
  switchTab(meTab || null, 'me');
  setTimeout(function(){ openLoginModal(); }, 260);
}

/* ===== ME / PROFILE 渲染 ===== */
function countryToFlag(cc){
  if(!cc || cc.length !== 2) return '🌍';
  var A = 0x1F1E6;
  return String.fromCodePoint(A + (cc.charCodeAt(0) - 65)) + String.fromCodePoint(A + (cc.charCodeAt(1) - 65));
}

/* 证件类型 → 可读名称(中英双语) */
function idTypeName(t){
  var map = {
    national_id: 'id_national',
    passport: 'id_passport',
    drivers_license: 'id_drivers',
    voter_id: 'id_voter'
  };
  var key = map[t];
  if(key) return T(key);
  return t || '—';
}
/* ── 手机号归一: +2335xxxxxxxx / 05xxxxxxxx / 2335xxxxxxxx → 统一取后 9 位 ── */
function phoneKey(p){
  if(!p) return '';
  var d = String(p).replace(/\D/g,'');
  if(!d) return '';
  if(d.indexOf('233') === 0 && d.length >= 12) d = '0' + d.slice(3);
  if(d.length < 9) return '';
  return d.slice(-9);
}
/* ── 我的订单:兼容 customerPhone / waPhone / phone / email 多种落库字段 ── */
function getMyOrders(){
  if(!currentUser) return [];
  var myKey = phoneKey(currentUser.phone);
  var myEmail = String(currentUser.email || '').trim().toLowerCase();
  var myId = currentUser.id ? String(currentUser.id) : '';
  return getOrders().filter(function(o){
    if(!o) return false;
    var cands = [o.customerPhone, o.waPhone, o.phone, o.contactPhone, o.whatsapp, o.customerWhatsapp];
    for(var i = 0; i < cands.length; i++){
      var k = phoneKey(cands[i]);
      if(k && myKey && k === myKey) return true;
    }
    if(myEmail){
      var oe = String(o.customerEmail || o.email || o.contactEmail || '').trim().toLowerCase();
      if(oe && oe === myEmail) return true;
    }
    if(myId && String(o.customerId || o.userId || '') === myId) return true;
    return false;
  });
}

function renderMeSection(){
  var out = document.getElementById('meLoggedOut');
  var inn = document.getElementById('meLoggedIn');
  if(!out || !inn) return;
  if(!currentUser){
    out.style.display = '';
    inn.style.display = 'none';
    return;
  }
  out.style.display = 'none';
  inn.style.display = '';
  /* 头像:取姓名首字母(2字) */
  var nm = currentUser.name || '?';
  var initials = nm.split(/\s+/).map(function(s){return s[0];}).join('').slice(0,2).toUpperCase();
  var av = document.getElementById('meAvatar');
  if(av) av.textContent = initials || '?';
  var n = document.getElementById('meName'); if(n) n.textContent = nm;
  var meta = document.getElementById('meMeta');
  if(meta){
    var parts = [];
    if(currentUser.email) parts.push('📧 ' + maskEmail(currentUser.email));
    else if(currentUser.phone) parts.push('📱 ' + maskPhone(currentUser.phone));
    if(currentUser.country) parts.push(countryToFlag(currentUser.country) + ' ' + currentUser.country);
    if(currentUser.idType) parts.push(idTypeName(currentUser.idType).split(' /')[0]); /* 简写 */
    if(currentUser.regTs) parts.push('📅 ' + new Date(currentUser.regTs).toISOString().slice(0,10));
    meta.textContent = parts.join(' · ');
  }
  /* KYC 状态徽章 */
  var kycEl = document.getElementById('meKycBadge');
  if(kycEl){
    var s = currentUser.kycStatus || 'pending';
    var styles = {
      approved: { bg:'#10B981', fg:'#fff', icon:'✓', text: T('st_kyc_ok') },
      pending:  { bg:'#F59E0B', fg:'#fff', icon:'⏳', text: T('st_kyc_pend') },
      rejected: { bg:'#EF4444', fg:'#fff', icon:'✗', text: T('st_kyc_rej') },
      resubmit: { bg:'#3B82F6', fg:'#fff', icon:'📝', text: T('st_kyc_resub') }
    };
    var m = styles[s] || styles.pending;
    kycEl.style.background = m.bg;
    /* 关键:.me-verified 的 CSS 文字色是绿色,JS 又把背景改成同色 → 绿底绿字看不见,必须显式指定字色 */
    kycEl.style.color = m.fg;
    kycEl.innerHTML = '<span>' + m.icon + '</span> <span>' + m.text + '</span>';
  }
  /* 邮箱验证状态 / 入口 */
  var evEl = document.getElementById('meEmailVerify');
  if(!evEl){
    evEl = document.createElement('div');
    evEl.id = 'meEmailVerify';
    evEl.style.cssText = 'margin-top:6px;font-size:11px;line-height:1.5';
    var badge = document.getElementById('meKycBadge');
    if(badge && badge.parentNode){ badge.parentNode.appendChild(evEl); }
  }
  if(evEl){
    var myEmail = (currentUser && currentUser.email) || '';
    if(!myEmail){
      evEl.innerHTML = '';
    } else if(isEmailVerified(myEmail)){
      evEl.innerHTML = '<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;'
        + 'border-radius:6px;background:rgba(34,197,94,.14);color:var(--green);font-weight:600">'
        + '✓ Email verified</span>';
    } else {
      evEl.innerHTML = '<button onclick="startEmailVerify()" style="padding:5px 11px;border:1px solid '
        + 'var(--orange);background:transparent;color:var(--orange);border-radius:8px;font-size:11px;'
        + 'font-weight:700;font-family:inherit;cursor:pointer">📧 Verify email</button>';
    }
  }

  /* KYC 原因 + 重新提交按钮 */
  var kycNotice = document.getElementById('meKycNotice');
  if(!kycNotice){
    kycNotice = document.createElement('div');
    kycNotice.id = 'meKycNotice';
    kycNotice.style.cssText = 'margin:10px 14px 0;padding:10px 12px;border-radius:10px;font-size:11px;line-height:1.5;display:none';
    var afterMeta = document.getElementById('meMeta');
    if(afterMeta && afterMeta.parentNode){
      afterMeta.parentNode.insertBefore(kycNotice, afterMeta.nextSibling);
    }
  }
  if(kycNotice){
    var s2 = currentUser.kycStatus || 'pending';
    if(s2 === 'rejected' || s2 === 'resubmit'){
      var r = currentUser.kycReason || '';
      kycNotice.style.display = '';
      kycNotice.style.background = s2==='rejected' ? '#FEF2F2' : '#EFF6FF';
      kycNotice.style.color = s2==='rejected' ? '#991B1B' : '#1E40AF';
      kycNotice.style.border = '1px solid ' + (s2==='rejected' ? '#FECACA' : '#BFDBFE');
      kycNotice.innerHTML = '\u{1F4CB} <b>' + (s2==='rejected' ? T('ad_rej') : T('ad_need')) + '</b><br>' +
        '<div style="margin-top:4px">' + escapeHtml(r) + '</div>' +
        '<button onclick="resubmitKyc()" style="margin-top:8px;padding:6px 12px;background:var(--orange);color:#fff;border:none;border-radius:8px;font-weight:700;font-family:inherit;cursor:pointer;font-size:11px">🔄 ' + (i18n[curLang].kyc_btn_resubmit||'重新提交资料') + '</button>';
    } else {
      kycNotice.style.display = 'none';
    }
  }
  /* 统计 —— 订单归属兼容:向导单只有 waPhone/phone,下单页用 customerPhone,这里全字段比对+尾号归一 */
  var myOrders = getMyOrders();
  var stats = getReferralStats();
  var credits = Store.get('okad_credit_balance', {});
  var balance = credits[currentUser.phone] || 0;
  var oc = document.getElementById('meOrderCount'); if(oc) oc.textContent = myOrders.length;
  var cr = document.getElementById('meCredit'); if(cr) cr.textContent = fmtMoney(balance);
  var ic = document.getElementById('meInviteCount'); if(ic) ic.textContent = stats.invites;
  /* 注册成功奖励 GH₵50 明细 + 首页我的 code */
  try{ renderMeRegReward(); }catch(e){}
  try{ renderHomeMyRefCode(); }catch(e){}
  /* Tier */
  renderMeTier(stats);
  /* 可领取券 */
  renderMeCoupons();
  /* 订单历史 */
  renderMeOrders(myOrders);
  /* 货物记录中心(本机 + 云端合并,异步拉) */
  try{ loadCargoCenter(false); }catch(e){}
  /* 登录密码(6 位)状态 */
  renderMePassword();
  /* 语言 */
  var lv = document.getElementById('meLangVal');
  if(lv) lv.textContent = curLang.toUpperCase();
  /* 主题状态 */
  updateMeDarkVal(getThemePref());
  /* 云端: 代购完成单数 + 积分 */
  refreshAssistStats();
  /* 云端: 回拉后台审核结果(后台通过后客户这边不再一直 pending) */
  if(!_kycSyncing){ try{ syncMyKycFromCloud(false); }catch(e){} }
}

function maskPhone(ph){
  if(!ph) return '';
  var d = ph.replace(/\D/g,'');
  if(d.length < 6) return ph;
  return d.slice(0,4) + '****' + d.slice(-3);
}

/* 邮箱脱敏:j***@gmail.com */
function maskEmail(em){
  if(!em) return '';
  var at = em.indexOf('@');
  if(at < 1) return em;
  var local = em.slice(0, at);
  var domain = em.slice(at + 1);
  if(local.length <= 2) return local[0] + '***@' + domain;
  return local[0] + '***' + local.slice(-1) + '@' + domain;
}

/* ===== 代购完成单 + 积分: 纯云端计算, 不新增存储, 不依赖本地 ===== */
var ASSIST_POINTS_PER_ORDER = 10;   /* 每完成 1 单的积分 —— 改这一个数字即可 */
async function refreshAssistStats(){
  try{
    var u = currentUser || {};
    var my = String(u.email || '').toLowerCase();
    var ph = String(u.phone || '').replace(/\D/g, '');
    if(!my && !ph) return;
    if(DB && !DB.cfg){ DB.init(); }
    if(!DB || !DB.cfg) return;
    var rows = await DB.listAllOrders();
    var done = 0;
    (rows || []).forEach(function(r){
      if(!r) return;
      var d = assistUnpack(r);
      if(String(d.status || '') !== 'done') return;
      var m1 = my && String(d.email || '').toLowerCase() === my;
      var m2 = ph && String(d.phone || '').replace(/\D/g, '') === ph;
      if(m1 || m2) done++;
    });
    var el = document.getElementById('meAssistDone'); if(el) el.textContent = String(done);
    var pt = document.getElementById('meAssistPts'); if(pt) pt.textContent = String(done * ASSIST_POINTS_PER_ORDER);
  }catch(e){ console.warn('[assist stats]', e); }
}
function renderMeTier(stats){
  var t = (typeof i18n!=='undefined' && i18n[curLang]) ? i18n[curLang] : {};
  var n = Number(stats.invites || 0);                    /* 定级口径:首单发货人数 */
  var tier = getCurrentTierByInvites(n);
  var next = getNextTier(tier.id);
  var badge = document.getElementById('meTierBadge');
  var bar = document.getElementById('meTierBar');
  var meta = document.getElementById('meTierMeta');

  if(badge) badge.textContent = tier.badge + ' ' + tier.name;

  if(next){
    var span = next.minInvites - tier.minInvites;
    var into = n - tier.minInvites;
    var pct = span > 0 ? Math.max(0, Math.min(100, into / span * 100)) : 100;
    if(bar) bar.style.width = pct + '%';
    if(meta){
      var need = Math.max(0, next.minInvites - n);
      var invLbl = (t.ref_invites || 'invites');
      /* 真实数字: 已邀请 X · 还差 Y 解锁 Next (+GH₵奖励) */
      var rewardTxt = next.rewardGhs ? ' +GH₵' + Number(next.rewardGhs).toLocaleString('en-US') : '';
      var kgTxt = next.seaFreeKg ? ' +' + next.seaFreeKg + 'kg' : '';
      var needLbl = (curLang==='zh') ? '还差 ' : 'need ';
      meta.textContent = n + ' ' + invLbl + ' · ' + needLbl + need + ' → ' + next.name
                       + ' (' + rewardTxt + ' credit' + kgTxt + ')';
    }
  } else {
    if(bar) bar.style.width = '100%';
    if(meta){
      var rewardTxt2 = tier.rewardGhs ? '+GH₵' + Number(tier.rewardGhs).toLocaleString('en-US') + ' credit' : '';
      var kgTxt2 = tier.seaFreeKg ? tier.seaFreeKg + 'kg sea free' : '';
      meta.textContent = '👑 ' + tier.name + ' · ' + n + ' ' + (t.ref_invites||'invites')
                       + ' · ' + [rewardTxt2, kgTxt2].filter(Boolean).join(' · ');
    }
  }
}


/* 我的可领取券(过滤掉已用完 / 已过期 / 不适用 / 不限新客户但当前用户已用过) */
function renderMeCoupons(){
  var list = document.getElementById('meCouponList');
  var count = document.getElementById('meCouponCount');
  if(!list) return;
  var t = i18n[curLang];
  var coupons = getCoupons().filter(function(c){
    if(!c.active) return false;
    /* 当前用户不适用 */
    var ph = currentUser ? currentUser.phone : null;
    if(c.newCustomerOnly && ph && !isNewCustomer(ph)) return false;
    if(c.allowedCountries && currentUser.country && c.allowedCountries.indexOf(currentUser.country) < 0) return false;
    if(c.expiresAt && Date.now() > new Date(c.expiresAt).getTime()) return false;
    /* maxUses 用完 */
    if(c.maxUses){
      var uses = getCouponRedemptions().filter(function(r){return r.code === c.code;}).length;
      if(uses >= c.maxUses) return false;
    }
    return true;
  });
  if(count) count.textContent = coupons.length + ' ' + (i18n[curLang].cpn_available || 'available');
  if(coupons.length === 0){
    list.innerHTML = '<div class="me-coupon-empty">' + (t.me_no_coupons || 'No coupons available right now') + '</div>';
    return;
  }
  var html = '';
  coupons.slice(0,5).forEach(function(c){
    var amount = c.type === 'percent' ? c.value + '%' : fmtMoney(c.value);
    /* note 可能是 i18n key,先查字典再 fallback 原值 */
    var note = (c.note && i18n[curLang] && i18n[curLang][c.note]) ? i18n[curLang][c.note] : (c.note || '');
    if(c.giftable) note = '🎁 ' + note;
    if(c.newCustomerOnly) note = '🆕 ' + note;
    html += '<div class="me-coupon">' +
      '<div class="me-coupon-amount">' + amount + '</div>' +
      '<div class="me-coupon-detail">' +
        '<div class="me-coupon-code">' + c.code + '</div>' +
        '<div>' + note + '</div>' +
      '</div>' +
    '</div>';
  });
  list.innerHTML = html;
}

function renderMeOrders(myOrders){
  var list = document.getElementById('meOrderList');
  var total = document.getElementById('meOrderTotal');
  var t = i18n[curLang];
  if(!list) return;
  if(myOrders.length === 0){
    list.innerHTML = '<div class="me-order-empty">' + (t.me_no_orders || 'No orders yet') + '</div>';
    if(total) total.textContent = '';
    return;
  }
  var sumSpent = 0;
  myOrders.forEach(function(o){ sumSpent += (o.quote || 0); });
  if(total) total.textContent = (t.me_total_spent || 'Total spent') + ': ' + fmtMoney(sumSpent.toFixed(2));
  var html = '';
  myOrders.slice(0,8).forEach(function(o){
    var methodEmoji = methodIsAir(o.method) ? '✈️' : (methodIsFcl(o.method) ? '🚢' : '⛴️');
    var when = o.date ? o.date.slice(0,10) : '';
    var statusLabel = '';
    if(o.status === 'Pending') statusLabel = '<span style="font-size:10px;color:#9CA3AF;background:rgba(156,163,175,.12);padding:2px 6px;border-radius:4px">Pending Review</span>';
    else if(o.status === 'Quoted') statusLabel = '<span style="font-size:10px;color:#A78BFA;background:rgba(139,92,246,.12);padding:2px 6px;border-radius:4px">Quoted</span>';
    else if(o.status === 'Confirmed') statusLabel = '<span style="font-size:10px;color:#38BDF8;background:rgba(14,165,233,.12);padding:2px 6px;border-radius:4px">Confirmed</span>';
    else if(o.status === 'Paid') statusLabel = '<span style="font-size:10px;color:#60A5FA;background:rgba(59,130,246,.12);padding:2px 6px;border-radius:4px">Paid</span>';
    else statusLabel = '<span style="font-size:10px;color:var(--mid)">' + (o.status || '') + '</span>';
    
    var priceDisplay = o.status === 'Pending' ? '<span style="color:#9CA3AF;font-size:12px">Awaiting quote</span>' : fmtMoney((o.quote || 0).toFixed(0));
    
    html += '<div class="me-order">' +
      '<div class="me-order-icon">' + methodEmoji + '</div>' +
      '<div class="me-order-info">' +
        '<div class="me-order-route">' + (o.route || '—') + '</div>' +
        '<div class="me-order-meta">' + (o.id || '') + ' · ' + (o.method || '') + ' · ' + when + '</div>' +
        '<div style="margin-top:4px">' + statusLabel + '</div>' +
      '</div>' +
      '<div class="me-order-price">' + priceDisplay + '</div>' +
    '</div>';
  });
  list.innerHTML = html;
}

/* ══════════════════════════════════════════════════════════════════════════
   货物记录中心 (Cargo Center)
   ─────────────────────────────────────────────────────────────────────────
   客户诉求:"我发的货有多少件、什么产品、付了没付、什么时候到、现在在哪"
   数据源 = 本机 Store.orders + 云端 D1 orders(按手机号/邮箱归一匹配后合并去重)
   ETA  = 路线时效(seaDays/airDays)从"发货/入仓"当天起算;
   位置 = trackLog 最后一条 note(后台推的"现在到哪了") */
var _cargoCache = null;          /* 合并后的订单缓存 */
var _cargoLoading = false;

/* 合并本机 + 云端订单,按 id 去重(云端优先,云端更新更全) */
async function loadCargoCenter(force){
  if(!currentUser){ _cargoCache = []; renderCargoCenter(); return []; }
  if(_cargoCache && !force && !_cargoLoading) { renderCargoCenter(); return _cargoCache; }
  _cargoLoading = true;

  var map = {};
  /* 本机 */
  (getMyOrders() || []).forEach(function(o){
    if(o && o.id) map[String(o.id)] = o;
  });
  /* 云端 */
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      var rows = await DB.listAllOrders();
      (rows || []).map(orderFromCloudRow).filter(Boolean).forEach(function(o){
        if(!o || !o.id) return;
        if(!orderBelongsToMe(o)) return;
        /* 云端版本更全,但不能整块覆盖 —— 云端同步失败时本机可能多存了
           回执图片/送货单标记。所以做「字段级合并」:云端为准,本机补缺。 */
        var k = String(o.id);
        map[k] = map[k] ? mergeOrderCopies(map[k], o) : o;
      });
    }
  }catch(e){ console.warn('[cargo] cloud fetch failed', e); }

  var arr = Object.keys(map).map(function(k){ return map[k]; });
  arr.sort(function(a,b){
    var ta = a.createdAt || a.createdTs || new Date(a.date||0).getTime() || 0;
    var tb = b.createdAt || b.createdTs || new Date(b.date||0).getTime() || 0;
    return tb - ta;
  });
  _cargoCache = arr;
  _cargoLoading = false;
  renderCargoCenter();
  return arr;
}

/* 合并同一订单的两份副本(本机 + 云端)
   云端为准(跨设备更新更全),本机补上云端没有的字段(离线时存的回执图/送货单标记)。 */
function mergeOrderCopies(local, cloud){
  if(!local) return cloud;
  if(!cloud) return local;
  var out = Object.assign({}, local, cloud);
  /* 回执:两边合并去重(按 dataUrl + type) */
  var seen = {}, rc = [];
  (orderReceipts(local) || []).concat(orderReceipts(cloud) || []).forEach(function(r){
    if(!r || !r.dataUrl) return;
    var k = (r.type||'') + '|' + r.dataUrl.slice(0,80);
    if(seen[k]) return;
    seen[k] = 1; rc.push(r);
  });
  if(rc.length) out.receipts = rc;
  /* 布尔标记:任一为真即真 */
  ['deliveryNoteUploaded','deliveryCompleted'].forEach(function(k){
    if(local[k] || cloud[k]) out[k] = true;
  });
  if(cloud.trackLog && cloud.trackLog.length) out.trackLog = cloud.trackLog;
  else if(local.trackLog) out.trackLog = local.trackLog;
  if(!out.lastLocation && local.lastLocation) out.lastLocation = local.lastLocation;
  return out;
}

/* 订单是否属于当前登录用户(手机号归一 + 邮箱 + userId) */
function orderBelongsToMe(o){
  if(!o || !currentUser) return false;
  var myKey = normPhoneLocal(currentUser.phone);
  var myEmail = String(currentUser.email || '').trim().toLowerCase();
  var myId = currentUser.id ? String(currentUser.id) : '';
  var cands = [o.customerPhone, o.waPhone, o.phone, o.contactPhone, o.whatsapp, o.customerWhatsapp];
  for(var i=0;i<cands.length;i++){
    var k = normPhoneLocal(cands[i]);
    if(k && myKey && k === myKey) return true;
  }
  if(myEmail){
    var oe = String(o.customerEmail || o.email || o.contactEmail || '').trim().toLowerCase();
    if(oe && oe === myEmail) return true;
  }
  if(myId && String(o.customerId || o.userId || '') === myId) return true;
  return false;
}

/* 订单当前环节:优先 trackLog,回退状态机推导 */
function cargoMilestone(o){
  var m = null;
  try{ m = buildMilestones(o); }catch(e){ m = null; }
  if(!m || !m.steps) return null;
  var active = null, doneCount = 0;
  m.steps.forEach(function(s){
    if(s.state === 'done' || s.state === 'done-frozen') doneCount++;
    if(s.state === 'active') active = s;
  });
  /* 全部完成 */
  if(!active && doneCount >= m.steps.length) {
    var last = m.steps[m.steps.length-1];
    return { label:last.label, icon:last.icon, pct:100, done:true, location:(o.lastLocation||'') };
  }
  if(!active){
    /* 一个都没推 —— 显示"等待仓库收货" */
    return { label:T('cargo_waiting'), icon:'⏳', pct:0, done:false, location:(o.lastLocation||'') };
  }
  var idx = m.steps.indexOf(active);
  var pct = Math.round((idx / m.steps.length) * 100);
  return { label:active.label, icon:active.icon, pct:pct, done:false, location:(o.lastLocation||'') };
}

/* 预计到达时间:路线时效从"入仓/发货"当天起算 */
function cargoETA(o){
  var days = 0;
  var routeKey = String(o.route || '').replace(/ → /g,'-').replace(/ -> /g,'-');
  var tbl = getPriceTable();
  var r = tbl[routeKey];
  if(!r){
    /* 路线名对不上(客户自己填的 from→to)→ 退到第一条开通路线的时效 */
    var op = (getRoutes()||[]).filter(function(x){ return x.on; })[0];
    r = op ? tbl[op.id] : null;
  }
  if(r){
    var isAir = /air/i.test(String(o.method||''));
    days = parseInt(String(isAir ? r.airDays : r.seaDays), 10) || 0;
  }
  if(!days) return '';
  /* 起点:第一个里程碑时间(入仓)→ 退回下单日期 */
  var start = 0;
  var log = o.trackLog || [];
  for(var i=0;i<log.length;i++){
    if(log[i] && log[i].ts){ start = new Date(log[i].ts).getTime(); break; }
  }
  if(!start) start = o.createdAt || o.createdTs || new Date(o.date||0).getTime() || 0;
  if(!start) return '';
  var eta = new Date(start + days*86400000);
  return eta.toISOString().slice(0,10);
}

/* 渲染货物记录卡片 */
function cargoCardHtml(o){
  var ms = cargoMilestone(o);
  var paid = orderIsPaid(o);
  var qty = Number(o.qty || o.pcs || 0);
  var wt = Number(o.wt || 0);
  var vol = Number(o.vol || 0);
  var eta = cargoETA(o);
  var methodEmoji = /air/i.test(String(o.method||'')) ? '✈️' : '🚢';
  var cancelled = o.status === 'Cancelled';

  /* 状态徽章:由「物流阶段」决定,不由付款决定
     (以前用 paid 判在途,导致没付款的在途单被标成"已发货",逻辑是反的) */
  var badge, badgeCls;
  var hasTrack = Array.isArray(o.trackLog) && o.trackLog.some(function(l){ return l && l.key; });
  /* 是否已成正式订单(而不是还在询价阶段)
     ★ 判定不能靠 hasTrack —— 正常「下单→付款」流程创建的订单
       status=review_pending 且此时后台还没推任何里程碑(trackLog 为空),
       若用 hasTrack 判断就会把"待付款"的单误判成"还没下单",
       付款按钮消失,客户根本没法付款。
       正确口径:source=wizard / status=Pending / Quoted 且没有任何物流记录
       = 还停在询价;其余都已经是正式订单。 */
  var isEnquiryOnly = (o.source === 'wizard' || String(o.status) === 'Pending' || String(o.status) === 'Quoted')
                      && !hasTrack && !o.deliveryCompleted;
  if(cancelled){ badge = T('cargo_b_cancelled'); badgeCls = 'done'; }
  else if(ms && ms.done){ badge = T('cargo_b_delivered'); badgeCls = 'done'; }
  else if(o.deliveryCompleted){ badge = T('cargo_b_in_transit'); badgeCls = 'transit'; }
  else if(hasTrack){ badge = T('cargo_b_shipped'); badgeCls = 'transit'; }
  else if(isEnquiryOnly){ badge = T('cargo_b_awaiting'); badgeCls = 'done'; }
  else { badge = T('cargo_b_shipped'); badgeCls = 'transit'; }

  /* 付款徽章:已付 / 未付 / 尚未下单(纯询价还没成单) */
  var payBadge;
  if(paid){
    payBadge = '<span class="cargo-badge paid">💰 ' + T('cargo_paid') + '</span>';
  } else if(isEnquiryOnly){
    payBadge = '<span class="cargo-badge unpaid">🕐 ' + T('cargo_not_ordered') + '</span>';
  } else {
    payBadge = '<span class="cargo-badge unpaid">⏳ ' + T('cargo_unpaid') + '</span>';
  }

  /* 发货登记进度提示:已通知发货但还没上传送货单
     只在客户自己走的发货登记单(source=delivery)上提示;
     后台推里程碑的老订单不该被提醒"上传送货单" */
  var regHtml = '';
  if(o.source === 'delivery' && !o.deliveryNoteUploaded && !o.deliveryCompleted){
    regHtml = '<div class="cargo-loc">📤 <span>' + T('cargo_await_note') + '</span></div>';
  }

  var locHtml = '';
  if(ms && ms.location){
    locHtml = '<div class="cargo-loc">📍 ' + escapeHtml(ms.location) + '</div>';
  } else if(ms && !ms.done){
    locHtml = '<div class="cargo-loc">' + ms.icon + ' ' + escapeHtml(ms.label) + ' <span>· ' + T('cargo_now_here') + '</span></div>';
  }

  var etaHtml = eta
    ? '<div class="cargo-eta">' + T('cargo_eta') + ' <b>' + escapeHtml(eta) + '</b>' +
      (ms && ms.done ? '' : ' · ' + T('cargo_eta_note')) + '</div>'
    : '';

  var progHtml = '';
  if(ms && !cancelled && hasTrack){
    var pct = Math.max(ms.pct, 0);
    progHtml = '<div class="cargo-prog">' +
      '<div class="cargo-prog-bar"><div class="cargo-prog-fill" style="width:' + pct + '%"></div></div>' +
      '<div class="cargo-prog-txt">' + (ms.done ? T('cargo_all_done') : pct + '%') + '</div>' +
    '</div>';
  }

  return '<div class="cargo-card">' +
    '<div class="cargo-top">' +
      '<div class="cargo-ico">' + methodEmoji + '</div>' +
      '<div style="min-width:0;flex:1">' +
        '<div class="cargo-name">' + escapeHtml(o.product || o.title || T('cargo_unnamed')) + '</div>' +
        '<div class="cargo-code">' + escapeHtml(o.id || '') + (o.route ? ' · ' + escapeHtml(o.route) : '') + '</div>' +
      '</div>' +
      '<div style="display:flex;flex-direction:column;gap:4px;align-items:flex-end">' +
        '<span class="cargo-badge ' + badgeCls + '">' + escapeHtml(badge) + '</span>' +
        payBadge +
      '</div>' +
    '</div>' +
    '<div class="cargo-grid">' +
      '<div class="cargo-cell"><label data-i18n="cargo_qty">' + T('cargo_qty') + '</label><b>' + fmtNum(qty,0) + ' pcs</b></div>' +
      '<div class="cargo-cell"><label data-i18n="cargo_weight">' + T('cargo_weight') + '</label><b>' + (wt>0 ? fmtNum(wt, wt<10?2:0)+' kg' : '—') + '</b></div>' +
      '<div class="cargo-cell"><label data-i18n="cargo_volume">' + T('cargo_volume') + '</label><b>' + (vol>0 ? fmtNum(vol, vol<1?3:2)+' m³' : '—') + '</b></div>' +
    '</div>' +
    progHtml +
    locHtml +
    regHtml +
    etaHtml +
    '<div class="cargo-act">' +
      '<button class="primary" onclick="cargoTrack(\'' + escapeHtml(o.id||'') + '\')">🔍 ' + T('cargo_track') + '</button>' +
      (!paid && !isEnquiryOnly ? '<button onclick="cargoPay(\'' + escapeHtml(o.id||'') + '\')">💳 ' + T('cargo_pay_now') + '</button>' : '') +
    '</div>' +
  '</div>';
}

/* 渲染货物记录中心(Me 卡片 + 独立页面) */
function renderCargoCenter(){
  var list = _cargoCache || [];
  var meBox = document.getElementById('meCargoList');
  var pgBox = document.getElementById('cargoList');
  var empty = document.getElementById('cargoEmpty');

  /* 统计 */
  var shipped = 0, pcs = 0, unpaid = 0;
  list.forEach(function(o){
    if(o.status === 'Cancelled') return;
    shipped++;
    pcs += Number(o.qty || o.pcs || 0);
    if(!orderIsPaid(o)) unpaid++;
  });
  var s1 = document.getElementById('cargoStatShip'); if(s1) s1.textContent = String(shipped);
  var s2 = document.getElementById('cargoStatPcs');  if(s2) s2.textContent = fmtNum(pcs,0);
  var s3 = document.getElementById('cargoStatUnpaid'); if(s3) s3.textContent = String(unpaid);

  if(!list.length){
    if(meBox) meBox.innerHTML = '<div class="me-order-empty">' + T('cargo_empty_title') + '</div>';
    if(pgBox) pgBox.innerHTML = '';
    if(empty) empty.style.display = 'block';
    return;
  }
  if(empty) empty.style.display = 'none';

  var html = list.map(cargoCardHtml).join('');
  if(pgBox) pgBox.innerHTML = html;
  /* Me 卡片只展示最近 3 条 */
  if(meBox) meBox.innerHTML = list.slice(0,3).map(cargoCardHtml).join('');
}

/* 从货物记录直接跳追踪 */
function cargoTrack(code){
  var id = String(code||'').trim();
  if(!id) return;
  showPage('trackPage');
  setTimeout(function(){
    var i = document.getElementById('trackInput');
    if(i){ i.value = id; doTrack(); }
  }, 280);
}

/* 从货物记录直接跳付款 */
function cargoPay(code){
  var id = String(code||'').trim();
  if(!id) return;
  var o = (_cargoCache||[]).find(function(x){ return String(x.id)===id; });
  currentReviewOrderId = id;
  if(o) window._trackOrder = o;
  showPage('payPage');
  setTimeout(function(){
    var cb = document.getElementById('payConfirmBtn');
    var s2 = document.getElementById('payStep2');
    var s3 = document.getElementById('payStep3');
    if(o && orderIsPaid(o)){
      if(cb) cb.style.display='none';
      if(s2) s2.style.display='none';
      if(s3) s3.style.display='';
    }else{
      if(cb) cb.style.display='';
      if(s2) s2.style.display='';
      if(s3) s3.style.display='none';
    }
  }, 200);
}

/* 复制我的推荐链接 */
function copyMyRefLink(){
  if(!currentUser){ openLoginModal(); return; }
  var url = window.location.origin + window.location.pathname + '?ref=' + encodeURIComponent(currentUser.phone);
  if(navigator.clipboard){ navigator.clipboard.writeText(url); }
  toast('✓ ' + (i18n[curLang].share_copied || 'Link copied'), 'var(--green)');
  track('ref_link_copied', { phone: currentUser.phone });
}

/* 在 Me 区块切换语言 */
function switchLangFromMe(lang){
  var btn = document.querySelector('.lang-btn[onclick*="' + lang + '"]');
  setLang(lang, btn);
  renderMeSection();
}

/* ===== DARK MODE ===== */
/* 状态:'light' | 'dark' | 'auto' (默认 auto,跟随系统) */
function getThemePref(){
  return Store.get('okad_theme_pref', 'auto');
}
function applyTheme(pref){
  var html = document.documentElement;
  if(!html) return;
  var isDark = pref === 'dark' || (pref === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  if(isDark) html.setAttribute('data-theme','dark');
  else html.removeAttribute('data-theme');
  updateMeDarkVal(pref);
  /* 同步 theme-color meta (影响浏览器地址栏颜色) */
  var meta = document.querySelector ? document.querySelector('meta[name="theme-color"]') : null;
  if(meta){
    meta.setAttribute('content', isDark ? '#0F172A' : '#0B1F3A');
  }
}
function updateMeDarkVal(pref){
  var el = document.getElementById('meDarkVal');
  if(!el) return;
  var _t = function(k){ return (i18n[curLang] && i18n[curLang][k]) || k; };
  if(pref === 'dark') el.textContent = _t('me_dark_on');
  else if(pref === 'light') el.textContent = _t('me_dark_off');
  else el.textContent = _t('me_dark_auto') + ' 🌓';
}
function toggleTheme(){
  /* auto → dark → light → auto */
  var cur = getThemePref();
  var next = cur === 'auto' ? 'dark' : (cur === 'dark' ? 'light' : 'auto');
  Store.set('okad_theme_pref', next);
  applyTheme(next);
  if(typeof toast === 'function'){
    var msg = next === 'dark' ? '🌙 Dark mode on' : (next === 'light' ? '☀️ Light mode on' : '🌓 Auto mode (follows system)');
    toast(msg, 'var(--orange)');
  }
}
/* 初始化:DOM ready 后立即应用,避免 FOUC */
(function initTheme(){
  var pref = getThemePref();
  applyTheme(pref);
  /* 监听系统主题变化(仅在 auto 模式下响应) */
  if(window.matchMedia){
    var mql = window.matchMedia('(prefers-color-scheme: dark)');
    var listener = function(e){
      if(getThemePref() === 'auto') applyTheme('auto');
    };
    if(mql.addEventListener) mql.addEventListener('change', listener);
    else if(mql.addListener) mql.addListener(listener);
  }
})();

/* 打开登录框时自动填充 IP */
var _origOpenModal = openModal;
openModal = function(id){
  _origOpenModal(id);
  if(id === 'loginModal'){
    setTimeout(captureUserIP, 100);
    /* 国家/证件类型已移到注册表单,登录框不再需要初始化 */
  }
};

window.addEventListener('load', loadUser);
window.addEventListener('load', function(){
  /* 初始化支付方式列表（基于后台配置） */
  setTimeout(function(){
    if(typeof refreshPaymentOptions === 'function') refreshPaymentOptions();
  }, 100);
});

/* ===== ANALYTICS (track user behavior for early validation) ===== */
var analytics = [];
function track(event, data){
  var entry = {
    t: new Date().toISOString(),
    e: event,
    d: data || {},
    src: getTrafficSource(),
    country: resolveCountry().country,
    city: resolveCountry().city,
    geoSrc: resolveCountry().source
  };
  analytics.push(entry);
  Store.set('okad_analytics', analytics.slice(-500));
}
function getAnalytics(){ return Store.get('okad_analytics', []); }
function getTrafficSource(){
  var ref = document.referrer || '';
  if(!ref) return 'direct';
  if(ref.indexOf('google')>=0) return 'google';
  if(ref.indexOf('facebook')>=0 || ref.indexOf('fb.')>=0) return 'facebook';
  if(ref.indexOf('twitter')>=0 || ref.indexOf('t.co')>=0) return 'twitter';
  if(ref.indexOf('reddit')>=0) return 'reddit';
  if(ref.indexOf('producthunt')>=0) return 'producthunt';
  if(ref.indexOf('wechat')>=0 || ref.indexOf('weixin')>=0) return 'wechat';
  return 'other:' + (ref.length>30 ? ref.slice(0,30)+'...' : ref);
}
/* ===== COUPON SYSTEM (生产级:多码/过期/次数/区域/客户/类型/后台管理/可赠送/推荐奖励) ===== */
var couponDiscount = 0;
var appliedCouponCode = null;

/* 优惠券定义:每条 = 一个活动 */
var DEFAULT_COUPONS = [
  {
    code: 'OKAD-NEW10',
    type: 'fixed',       /* fixed=固定金额 / percent=百分比 */
    value: ghsToUsd(50),   /* 新规则:首单减 GH₵50(内部存USD) */
    minOrder: 0,
    expiresAt: null,
    maxUses: null,
    maxPerUser: 1,
    allowedCountries: null,
    allowedMethods: null,
    active: true,
    note: 'cpn_okad_new10',
    /* ===== 新增:时效/可赠送/新客户专属 ===== */
    validFrom: null,           /* null=立即,或 '2025-01-01T00:00:00Z' */
    validDaysAfterClaim: 30,   /* 领取后N天有效(优先级高于 expiresAt) */
    giftable: false,           /* 是否可赠送 */
    newCustomerOnly: true      /* 是否仅限新客户 */
  },
  {
    code: 'WELCOME20',
    type: 'percent',
    value: 20,
    minOrder: 200,
    expiresAt: null,
    maxUses: 100,
    maxPerUser: 1,
    allowedCountries: null,
    allowedMethods: null,
    active: true,
    note: 'cpn_welcome20',
    validFrom: null,
    validDaysAfterClaim: 14,
    giftable: true,            /* 可赠送给新客户 */
    newCustomerOnly: true
  },
  {
    code: 'NGONLY5',
    type: 'fixed',
    value: 5,
    minOrder: 50,
    expiresAt: null,
    maxUses: null,
    maxPerUser: 3,
    allowedCountries: ['NG'],
    allowedMethods: null,
    active: true,
    note: 'cpn_ngonly5',
    validFrom: null,
    validDaysAfterClaim: 60,
    giftable: false,
    newCustomerOnly: false
  },
  {
    code: 'BLACKFRIDAY',
    type: 'percent',
    value: 50,
    minOrder: 100,
    expiresAt: '2025-12-05T23:59:59Z',
    maxUses: 50,
    maxPerUser: 1,
    allowedCountries: null,
    allowedMethods: null,
    active: false,
    note: 'cpn_blackfriday',
    validFrom: '2025-11-25T00:00:00Z',
    validDaysAfterClaim: null,
    giftable: true,
    newCustomerOnly: false
  },
  {
    code: 'GIFT-FRIEND',
    type: 'fixed',
    value: 15,
    minOrder: 0,
    expiresAt: null,
    maxUses: null,
    maxPerUser: 1,
    allowedCountries: null,
    allowedMethods: null,
    active: true,
    note: 'cpn_gift_friend',
    validFrom: null,
    validDaysAfterClaim: 7,
    giftable: true,
    newCustomerOnly: false
  }
];

function getCoupons(){
  var arr = Store.get('okad_coupons', null);
  if(arr) return arr;
  saveCoupons(DEFAULT_COUPONS);
  return DEFAULT_COUPONS;
}
function saveCoupons(arr){ Store.set('okad_coupons', arr); }

/* ===== PAYMENT INFO (admin-managed) ===== */
var DEFAULT_PAYMENT_INFO = {
  /* 3 个支付方式：Mobile Money / Bank / USDT */
  momo: { active:true, name:'Mobile Money (MTN / M-Pesa / Airtel / Orange)', number:'After you place an order, our team will send you the official Mobile Money number (MTN / M-Pesa / Airtel / Orange) via WhatsApp. Never pay to numbers found in public pages.', country:'Pan-Africa', note:'Pay only after you receive the official payment details on WhatsApp with your order ID · OKAD Africa will never ask you to pay a public placeholder number', qrUrl:'' },
  bank: { active:true, bankName:'Bank of China', accountName:'OKAD AFRICA Logistics Ltd.', accountNo:'1234 5678 9012 3456', swift:'BKCHCNBJ45A', bankAddr:'Shanghai Branch, China', currency:'USD', note:'Include order ID · SWIFT fees borne by sender' },
  usdt: { active:true, network:'TRC20', address:'TXxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', qrUrl:'', explorer:'https://tronscan.org/#/address/', note:'Send only TRC20 USDT to this address · Include order ID in memo', rate:'1 USDT = 1 USD' }
};

function getPaymentInfo(){
  var info = Store.get('okad_payment_info', null);
  /* 迁移旧版存储（如果有 momo_mtn / bank_usd 等旧 key，重置） */
  if(info && (info.momo_mtn || info.bank_usd || info.qr_wechat || info.card)){
    info = DEFAULT_PAYMENT_INFO;
    Store.set('okad_payment_info', info);
  }
  if(info) return info;
  Store.set('okad_payment_info', DEFAULT_PAYMENT_INFO);
  return DEFAULT_PAYMENT_INFO;
}
function savePaymentInfo(info){ Store.set('okad_payment_info', info); }

/* ===== 支付信息云端同步 =====
   以前收款账号只存在管理员本机浏览器里，客户设备读到的永远是 HTML 默认值 ——
   所以「管理员改了，客户没变」。现在：管理员保存 → POST /api/payment 上云（D1）；
   客户打开支付页 → GET /api/payment 拉下来。本地存储仅作离线兜底。 */
function paymentApiUrl(){
  try{
    if(typeof apiUrl === 'function') return apiUrl('api/payment');
  }catch(e){}
  return '/api/payment';
}

/* 云端拉取到的新值 —— 比本地新时才覆盖本地 */
var _paymentCloud = null;
var _paymentCloudTs = 0;

function normalizePaymentInfo(raw){
  if(!raw || typeof raw !== 'object') return null;
  if(!raw.momo && !raw.bank && !raw.usdt) return null;
  /* 结构补全：缺字段的用默认值兜底，避免页面显示 undefined */
  var out = { momo:{}, bank:{}, usdt:{} };
  var FIELDS = {
    momo: ['active','name','number','country','note','qrUrl'],
    bank: ['active','bankName','accountName','accountNo','swift','bankAddr','currency','note'],
    usdt: ['active','network','address','qrUrl','explorer','note','rate']
  };
  for(var g in FIELDS){
    if(!Object.prototype.hasOwnProperty.call(FIELDS, g)) continue;
    var src = raw[g] || {};
    var def = DEFAULT_PAYMENT_INFO[g] || {};
    for(var i=0;i<FIELDS[g].length;i++){
      var f = FIELDS[g][i];
      if(src[f] !== undefined && src[f] !== null && src[f] !== '') out[g][f] = src[f];
      else if(def[f] !== undefined) out[g][f] = def[f];
    }
    /* active 要能正确处理 false / 0 */
    if(src.active !== undefined && src.active !== null) out[g].active = !!(src.active === true || src.active === 1 || src.active === '1');
    else out[g].active = def.active !== false;
  }
  return out;
}

/* 从云端拉取支付信息。返回 Promise<info|null> */
function fetchPaymentFromCloud(){
  return fetch(paymentApiUrl(), { method:'GET', headers:{'Accept':'application/json'} })
    .then(function(r){
      if(!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function(d){
      if(!d || !d.ok || !d.payment) return null;
      var info = normalizePaymentInfo(d.payment);
      if(!info) return null;
      _paymentCloud = info;
      _paymentCloudTs = Date.now();
      /* 云端有值就同步进本地（作为离线兜底） */
      Store.set('okad_payment_info', info);
      return info;
    })
    .catch(function(){ return null; });   /* 网络挂了静默失败，用本地值 */
}

/* 管理员保存 → 上云 */
function savePaymentToCloud(info){
  var opts = { method:'POST', headers:{'Content-Type':'application/json'} };
  var ak = adminKeyHeader();
  for(var k in ak) if(Object.prototype.hasOwnProperty.call(ak, k)) opts.headers[k] = ak[k];
  return fetch(paymentApiUrl(), Object.assign(opts, { body: JSON.stringify({ payment: info }) }))
    .then(function(r){
      if(!r.ok){
        return r.text().then(function(t){
          throw new Error('HTTP ' + r.status + ' ' + (t||'').substring(0,120));
        });
      }
      return r.json();
    });
}

/* 页面加载时拉一次云端支付信息，拉到就刷新支付区 */
function initPaymentSync(){
  fetchPaymentFromCloud().then(function(info){
    if(!info) return;
    /* 只在支付相关界面可见时才重绘，避免打扰用户 */
    try{
      var pm = document.getElementById('payMethods');
      if(pm && pm.offsetParent !== null) refreshPaymentOptions();
    }catch(e){}
  }).catch(function(){});
}
function getPaymentMethodList(){
  /* 根据 active 状态返回给前端选择 — 仅 3 个：Mobile Money / Bank / USDT */
  var info = getPaymentInfo();
  var list = [];
  if(info.momo && info.momo.active) list.push({ id:'momo', icon:'📱', label:'Mobile Money', desc:'MTN · M-Pesa · Airtel · Orange', cat:'momo' });
  if(info.bank && info.bank.active) list.push({ id:'bank', icon:'🏦', label:'Bank Transfer', desc:'SWIFT · USD', cat:'bank' });
  if(info.usdt && info.usdt.active) list.push({ id:'usdt', icon:'💰', label:'USDT', desc:'TRC20 / ERC20', cat:'usdt' });
  return list;
}
function getCouponRedemptions(){ return Store.get('okad_coupon_redemptions', []); }
function saveCouponRedemptions(arr){ Store.set('okad_coupon_redemptions', arr); }

/* 用户领取/使用券的记录(用于计算 validDaysAfterClaim) */
function getCouponClaims(){ return Store.get('okad_coupon_claims', []); }
function saveCouponClaims(arr){ Store.set('okad_coupon_claims', arr); }

/* 用户对该码的实际过期时间 = 领取时间 + validDaysAfterClaim 天 */
function getUserCouponExpiry(code){
  var coupon = getCoupons().find(function(c){return c.code===code;});
  if(!coupon) return null;
  if(coupon.expiresAt) return new Date(coupon.expiresAt).getTime();
  if(coupon.validDaysAfterClaim){
    var claims = getCouponClaims().filter(function(cl){return cl.code===code;});
    if(claims.length === 0) return null; /* 尚未领取,使用时不卡 */
    var lastClaim = claims[claims.length-1].ts;
    return lastClaim + coupon.validDaysAfterClaim * 86400000;
  }
  return null;
}

/* 验证优惠券是否可用 */
function validateCoupon(code, country, method){
  var coupons = getCoupons();
  var coupon = null;
  for(var i=0;i<coupons.length;i++){
    if(coupons[i].code === code){ coupon = coupons[i]; break; }
  }
  if(!coupon) return { ok:false, reason:'not_found', msg:T('cpn_not_exist') };
  if(!coupon.active) return { ok:false, reason:'inactive', msg:T('cpn_disabled') };

  /* ===== 时效检查(validFrom) ===== */
  if(coupon.validFrom){
    var from = new Date(coupon.validFrom).getTime();
    if(Date.now() < from) return { ok:false, reason:'not_started', msg:T('cpn_not_start') };
  }

  /* ===== 时效检查(expiresAt / validDaysAfterClaim) ===== */
  if(coupon.expiresAt){
    var exp = new Date(coupon.expiresAt).getTime();
    if(Date.now() > exp) return { ok:false, reason:'expired', msg:T('cpn_expired') };
  }
  /* 用户领取后的有效期 */
  var userExp = getUserCouponExpiry(code);
  if(userExp && Date.now() > userExp){
    return { ok:false, reason:'user_expired', msg:T('cpn_my_expired') };
  }

  /* 总使用次数 */
  if(coupon.maxUses){
    var uses = getCouponRedemptions().filter(function(r){return r.code === code}).length;
    if(uses >= coupon.maxUses) return { ok:false, reason:'max_used', msg:T('cpn_used_up') };
  }
  /* 每客户次数 */
  if(coupon.maxPerUser){
    var user = (typeof currentUser !== 'undefined' && currentUser) ? currentUser.phone || currentUser.name : 'Guest';
    var userUses = getCouponRedemptions().filter(function(r){
      return r.code === code && r.customer === user;
    }).length;
    if(userUses >= coupon.maxPerUser) return { ok:false, reason:'max_per_user', msg:T('cpn_already_used') };
  }
  /* 国家限制 */
  if(coupon.allowedCountries && coupon.allowedCountries.length > 0){
    var resolved = (typeof resolveCountry === 'function') ? resolveCountry().country : null;
    if(resolved && coupon.allowedCountries.indexOf(resolved) < 0){
      return { ok:false, reason:'country', msg:T('cpn_country') };
    }
  }
  /* 运输方式限制 */
  if(coupon.allowedMethods && coupon.allowedMethods.length > 0 && method){
    if(coupon.allowedMethods.indexOf(method) < 0){
      return { ok:false, reason:'method', msg:T('cpn_ship') };
    }
  }
  /* ===== 新客户限制 ===== */
  if(coupon.newCustomerOnly){
    var ph = (typeof currentUser !== 'undefined' && currentUser) ? currentUser.phone : null;
    if(ph && !isNewCustomer(ph)){
      return { ok:false, reason:'not_new', msg:T('cpn_new_only') };
    }
  }
  return { ok:true, coupon:coupon };
}

/* 重新计算折扣金额 */
function calcCouponDiscount(coupon, orderTotal){
  if(coupon.type === 'fixed'){
    return Math.min(coupon.value, orderTotal);
  } else if(coupon.type === 'percent'){
    return orderTotal * (coupon.value / 100);
  }
  return 0;
}

/* 应用优惠券(主入口) */
function applyCoupon(){
  var codeEl = document.getElementById('couponInput');
  var code = codeEl.value.trim().toUpperCase();
  var msg = document.getElementById('couponMsg');
  var t = i18n[curLang];
  if(!code){
    msg.style.display = 'none';
    couponDiscount = 0;
    appliedCouponCode = null;
    updateOrderTotal();
    return;
  }
  var country = (typeof resolveCountry === 'function') ? resolveCountry().country : null;
  var method = (typeof lastQuote !== 'undefined' && lastQuote) ? lastQuote.method : null;
  var result = validateCoupon(code, country, method);

  if(!result.ok){
    msg.style.display = 'block';
    msg.style.color = '#ef4444';
    msg.innerHTML = '❌ ' + (result.msg || t.coupon_invalid);
    couponDiscount = 0;
    appliedCouponCode = null;
    updateOrderTotal();
    return;
  }
  /* 检查最低订单 */
  var qty = parseInt(document.getElementById('qtyShow').textContent) || 1;
  var orderTotal = parseFloat(currentOrder.p) * qty;
  if(result.coupon.minOrder > 0 && orderTotal < result.coupon.minOrder){
    msg.style.display = 'block';
    msg.style.color = '#ef4444';
    msg.innerHTML = T('cpn_min') + result.coupon.minOrder + T('thiscode_to_use');
    couponDiscount = 0;
    appliedCouponCode = null;
    updateOrderTotal();
    return;
  }
  /* 记录领取时间(用于 validDaysAfterClaim) */
  var claims = getCouponClaims();
  claims.push({ code: code, ts: Date.now() });
  if(claims.length > 1000) claims = claims.slice(-1000);
  saveCouponClaims(claims);

  /* 通过:计算折扣 */
  couponDiscount = calcCouponDiscount(result.coupon, orderTotal);
  appliedCouponCode = code;
  msg.style.display = 'block';
  msg.style.color = 'var(--green)';
  var saveText = result.coupon.type === 'percent'
    ? '✓ -' + result.coupon.value + '% off'
    : '✓ -' + fmtMoney(couponDiscount.toFixed(2));
  /* 显示有效期提示 */
  var expNote = '';
  if(result.coupon.validDaysAfterClaim){
    var expTime = getUserCouponExpiry(code);
    if(expTime){
      var days = Math.ceil((expTime - Date.now()) / 86400000);
      expNote = ' · ' + (t.expires_in||'Expires in') + ' ' + days + ' ' + (t.expires_days||'days');
    }
  }
  msg.innerHTML = saveText + ' · ' + (result.coupon.note || '') + expNote;
  updateOrderTotal();
}

/* 订单付款成功后,记录使用情况 */
function recordCouponUsage(code, customer, orderTotal){
  if(!code) return;
  var coupon = getCoupons().find(function(c){return c.code === code;});
  if(!coupon) return;
  var redemptions = getCouponRedemptions();
  /* 优先用 phone 作 customer 键,保证与 validateCoupon 的 maxPerUser 检查一致 */
  var customerKey = currentUser ? (currentUser.phone || currentUser.name) : customer;
  redemptions.push({
    code: code,
    customer: customerKey,
    discount: couponDiscount,
    orderTotal: orderTotal,
    ts: new Date().toISOString()
  });
  if(redemptions.length > 1000) redemptions = redemptions.slice(-1000);
  saveCouponRedemptions(redemptions);
  /* 客户实际下单后,标记为非新客户 */
  markCustomerNotNew(currentUser ? (currentUser.email||currentUser.phone) : null);
  /* 自己完成一单 → 贡献积分(NEW) */
  try{ onAssistCompleted(currentUser ? (currentUser.phone||currentUser.email) : null, 'order:' + Date.now()); }catch(e){}
  /* 触发首单完成 → 推荐人获得奖励(注册+发货才算) */
  processReferralReward(currentUser ? (currentUser.email||currentUser.phone) : null);
}

/* 赠送优惠券给新客户 */
function giftCoupon(code, recipientPhone){
  var coupon = getCoupons().find(function(c){return c.code === code;});
  if(!coupon) return { ok:false, msg:'Coupon not found' };
  if(!coupon.giftable) return { ok:false, msg:'This coupon is not giftable' };
  if(!isNewCustomer(recipientPhone)) return { ok:false, msg:'gift_invalid' };
  var gifts = Store.get('okad_coupon_gifts', []);
  gifts.push({
    code: code,
    from: currentUser ? currentUser.phone : 'unknown',
    to: recipientPhone,
    ts: Date.now(),
    redeemed: false
  });
  Store.set('okad_coupon_gifts', gifts);
  /* 计入推荐人邀请数(gifter 也算 invite) */
  var fromUser = currentUser ? currentUser.phone : null;
  if(fromUser){
    var stats = Store.get('okad_share_stats', {});
    stats[fromUser] = (stats[fromUser] || 0) + 1;
    Store.set('okad_share_stats', stats);
    checkTierUpgrade(fromUser);
    syncReferralCloud(fromUser, currentUser ? currentUser.email : '');  /* ← 赠券行为上云 */
  }
  return { ok:true, msg:'gift_sent' };
}

function updateOrderTotal(){
  /* 交给 applySvcMode 统一处理(区分 Self Purchase 免费 / OKAD Assisted 7%) */
  if(typeof applySvcMode === 'function' && document.getElementById('orderTotal')){
    applySvcMode();
    return;
  }
  var qty = parseInt(document.getElementById('qtyShow').textContent);
  var cost = parseFloat(currentOrder.p) * qty;
  if(couponDiscount > 0) cost = Math.max(0, cost - couponDiscount);
  document.getElementById('orderTotal').textContent = fmtMoney(cost.toFixed)(2);
}

/* ============================================================================
   REFERRAL TIER SYSTEM  v3  (2026-11 按用户最终规则重构)
   ----------------------------------------------------------------------------
   规则(已确认):
     T0 New        : 注册即得 —— 50 cedis 海运费专用券(new start)
     T1 Friend     : 邀请 3 人(首单发货)  → 100 cedis
     T2 Connector  : 邀请 5 人           → 300 cedis
     T3 Ambassador : 邀请 10 人          → 500 cedis + 1kg 海运免费
     T4 Legend     : 邀请 20 人          → 1000 cedis + 3kg 海运免费
   设计:
     1) 定级只看「有效邀请人数」= referredBy==我 且 orders>0(首单发货) 的人数。
     2) 金额「配置用 cedis，底层存 USD」: 内部 credit 仍是 USD,显示 ×11.6 回 GH₵,
        这样海运券抵扣运费时单位一致(不会出现 11.6 倍错)。改 cedis 只改 rewardGhs。
     3) 跳级只发到达档,账本去重;海运 kg 权益取最高档(不累加)。
   ============================================================================ */

/* cedis → USD 内部换算 (显示层 fmtMoney 会 ×11.6 变回 GH₵) */
/* 等级表: minInvites=需要的有效邀请人数; rewardGhs=奖励(cedis); seaFreeKg=海运免费公斤 */
var TIER_V3 = [
  { id:'t0', name:'New',       minInvites:0,  minGifters:0, rewardGhs:0,    credit:0,          badge:'🌱', seaFreeKg:0, perks:[] },
  { id:'t1', name:'Friend',    minInvites:3,  minGifters:0, rewardGhs:100,  credit:ghsToUsd(100),  badge:'🥉', seaFreeKg:0, perks:['+GH₵100 credit'] },
  { id:'t2', name:'Connector', minInvites:5,  minGifters:0, rewardGhs:300,  credit:ghsToUsd(300),  badge:'🥈', seaFreeKg:0, perks:['+GH₵300 credit'] },
  { id:'t3', name:'Ambassador',minInvites:10, minGifters:0, rewardGhs:500,  credit:ghsToUsd(500),  badge:'🥇', seaFreeKg:1, perks:['+GH₵500 credit','1kg sea cargo free'] },
  { id:'t4', name:'Legend',    minInvites:20, minGifters:0, rewardGhs:1000, credit:ghsToUsd(1000), badge:'💎', seaFreeKg:3, perks:['+GH₵1,000 credit','3kg sea cargo free'] }
];
var REFERRAL_TIERS = TIER_V3;   /* 兼容旧引用 */
var TIER_REWARD_KEY = 'okad_tier_reward';   /* {phone: {tierId:true}} 去重账本 */
var SEA_FREE_KG_KEY = 'okad_sea_free_kg';   /* {phone: kg} 海运免费额度(取最高档) */

/* ---- 有效邀请人数: referredBy==我 且 已首单发货(orders>0) ---- */
function countShippedInvites(phone){
  if(!phone) return 0;
  var me = String(phone);
  var users = getAllUsers();
  var n = 0;
  for(var i=0;i<users.length;i++){
    var u = users[i];
    if(u.referredBy && String(u.referredBy) === me && (Number(u.orders||0) > 0)) n++;
  }
  return n;
}
/* 旧口径兼容:注册但未发货的也算(仅用于展示"已邀请"总数,不参与定级) */
function countAllInvites(phone){
  if(!phone) return 0;
  var me = String(phone), users = getAllUsers(), n=0;
  for(var i=0;i<users.length;i++) if(users[i].referredBy && String(users[i].referredBy)===me) n++;
  return n;
}

/* ---- 定级:按有效邀请人数取满足的最高档 ---- */
function getCurrentTierByInvites(n){
  n = Number(n)||0;
  var cur = TIER_V3[0];
  for(var i=0;i<TIER_V3.length;i++) if(n >= TIER_V3[i].minInvites) cur = TIER_V3[i];
  return cur;
}
/* 兼容旧调用:旧签名 getCurrentTier(invites,gifters) 或 getCurrentTierFromPoints(pts) */
function getCurrentTierFromPoints(pts){ return getCurrentTierByInvites(pts).id; }
function getCurrentTier(invites, gifters){ return getCurrentTierByInvites(invites).id; }
function getNextTier(curId){
  for(var i=0;i<TIER_V3.length;i++) if(TIER_V3[i].id===curId) return TIER_V3[i+1]||null;
  return TIER_V3[1]||null;
}
function tierById(id){
  for(var i=0;i<TIER_V3.length;i++) if(TIER_V3[i].id===id) return TIER_V3[i];
  return TIER_V3[0];
}

/* ---- 海运免费 kg 权益(取最高档,不累加) ---- */
function getSeaFreeKg(phone){
  var m = Store.get(SEA_FREE_KG_KEY, {}) || {};
  return Number(m[String(phone)]||0);
}
function grantSeaFreeKg(phone, kg){
  kg = Number(kg)||0; if(!phone || kg<=0) return;
  var m = Store.get(SEA_FREE_KG_KEY, {}) || {};
  var k = String(phone);
  if(Number(m[k]||0) < kg){ m[k]=kg; Store.set(SEA_FREE_KG_KEY, m); }
}

/* 海运免费kg → 计入计费重量抵扣:返回扣减后的计费kg(不低于0) */
function billableSeaKg(phone, kg){
  var free = getSeaFreeKg(phone || (currentUser && currentUser.phone));
  return Math.max(0, Number(kg||0) - Number(free||0));
}

/* ---- 统计:getReferralStats() 单一数据源 ---- */
function getReferralStats(){
  var empty = { invites:0, invitesAll:0, gifters:0, points:0, currentTier:'t0',
                creditBalance:0, refCode:'', seaFreeKg:0 };
  if(!currentUser || !currentUser.phone) return empty;
  var me = currentUser.phone;
  var n = countShippedInvites(me);
  var tier = getCurrentTierByInvites(n);
  var credits = Store.get('okad_credit_balance', {}) || {};
  return {
    invites: n,                       /* 定级用:首单发货人数 */
    invitesAll: countAllInvites(me),  /* 展示用:全部注册邀请 */
    gifters: 0,
    points: n,                        /* 兼容旧字段 */
    currentTier: tier.id,
    creditBalance: Number(credits[me]||0),
    seaFreeKg: getSeaFreeKg(me),
    refCode: me
  };
}

/* ---- 奖励发放:到达档一次性,账本去重,跳级只发到达档 ---- */
function checkTierUpgrade(phone){
  if(!phone) return;
  var n = countShippedInvites(phone);
  var tier = getCurrentTierByInvites(n);
  var rewards = Store.get(TIER_REWARD_KEY, {}) || {};
  var ledger = rewards[String(phone)] || (rewards[String(phone)] = {});
  if(tier.rewardGhs > 0 && !ledger[tier.id]){
    ledger[tier.id] = true;
    Store.set(TIER_REWARD_KEY, rewards);
    var credits = Store.get('okad_credit_balance', {}) || {};
    /* 配置 cedis → 存 USD(显示时 ×11.6 回 GH₵,与运费单位一致) */
    credits[phone] = Number(credits[phone]||0) + ghsToUsd(tier.rewardGhs);
    Store.set('okad_credit_balance', credits);
    grantSeaFreeKg(phone, tier.seaFreeKg);
    try{ syncReferralCloud(phone); }catch(e){}
    try{ track('tier_up', { phone:phone, tier:tier.id, bonusGhs:tier.rewardGhs, invites:n }); }catch(e){}
  }
  Store.set('okad_user_tier_' + phone, tier.id);
  if(currentUser && String(currentUser.phone)===String(phone) && typeof renderMeSection==='function'){
    try{ renderMeSection(); }catch(e){}
  }
}

/* 代理奖励触发点:新客首单发货后调用 → 重新定级并按档发奖(账本去重,安全可重复调用) */
function processReferralReward(newCustomerPhone){
  if(!newCustomerPhone) return;
  var users = getAllUsers();
  var newUser = users.find(function(u){ return (u.phone===newCustomerPhone || u.email===newCustomerPhone); });
  if(!newUser || !newUser.referredBy) return;
  if(!(Number(newUser.orders||0) > 0)) return;   /* 发货门槛 */
  checkTierUpgrade(newUser.referredBy);
  try{ syncReferralCloud(newUser.referredBy); }catch(e){}
}


/* ==================================================================
   注册成功奖励 GH₵50 USD —— 海运费奖励 / Sea Freight Reward
   规则(已确认):
     · 新用户注册成功 → 得 GH₵50;若有推荐人 → 推荐人再得 GH₵50(双方各得)
     · 一人一次,账本 okad_reg_reward 去重(幂等)
     · 只可用于海运费 sea,空运 air 完全不参与
     · 计入 okad_credit_balance → 后台「代理奖励 Agent reward」可见
     · 账本同时供个人中心「注册成功奖励」明细展示
   ================================================================== */
var REG_REWARD_AMOUNT = ghsToUsd(50);   /* 新规则:注册送 50 cedis 海运费专用券(new start) */
var REG_REWARD_KEY   = 'okad_reg_reward';

function getRegRewardLedger(){ return Store.get(REG_REWARD_KEY, {}) || {}; }
function getRegReward(phone){
  if(!phone) return null;
  return getRegRewardLedger()[String(phone)] || null;
}
/* 发放:同一手机号已发过就跳过 */
function grantRegReward(phone, email, reason, from){
  if(!phone) return false;
  var ledger = getRegRewardLedger();
  var k = String(phone);
  if(ledger[k]) return false;                       /* 幂等:一人一次 */
  ledger[k] = {
    amount: REG_REWARD_AMOUNT, currency: 'USD', kind: 'sea',
    label: '海运费奖励 Sea Freight Reward',
    reason: reason || 'signup', from: from || '',
    used: false, usedAt: 0, ts: Date.now()
  };
  Store.set(REG_REWARD_KEY, ledger);
  /* 计入通用 credit → 后台 Agent reward 主数字 + 个人中心 Credit 立即可见 */
  var credits = Store.get('okad_credit_balance', {}) || {};
  credits[k] = Number(credits[k] || 0) + REG_REWARD_AMOUNT;
  Store.set('okad_credit_balance', credits);
  try{ syncReferralCloud(k, email); }catch(e){}
  try{ track('reg_reward_granted', { phone:k, reason:reason, amount:REG_REWARD_AMOUNT }); }catch(e){}
  if(currentUser && String(currentUser.phone) === k && typeof renderMeSection === 'function'){
    try{ renderMeSection(); }catch(e){}
  }
  return true;
}
/* 注册完成后调用:新用户 GH₵50 + 推荐人 GH₵50 */
function grantSignupRewardBoth(email, phone, refCode){
  var me = phone || (currentUser && currentUser.phone) || '';
  if(me) grantRegReward(me, email, 'signup', refCode || '');
  if(refCode && String(refCode) !== String(me)){
    var users = getAllUsers();
    var refUser = users.find(function(u){ return String(u.phone||'') === String(refCode); });
    if(refUser && refUser.phone) grantRegReward(refUser.phone, refUser.email, 'invite', me);
  }
}
/* 海运奖励可用额度:未使用才返回 10;调用方只在 sea 分支使用 */
function seaRewardAvailable(phone){
  var key = phone || (currentUser && currentUser.phone) || '';
  var r = getRegReward(key);
  if(!r || r.used) return 0;
  return Number(r.amount || 0);
}
/* 核销:真实下单(海运)时调用,一次注册奖励只用一次 */
function consumeSeaReward(phone){
  var key = phone || (currentUser && currentUser.phone) || '';
  var k = String(key);
  var ledger = getRegRewardLedger();
  if(!ledger[k] || ledger[k].used) return 0;
  var amt = Number(ledger[k].amount || 0);
  ledger[k].used = true; ledger[k].usedAt = Date.now();
  Store.set(REG_REWARD_KEY, ledger);
  /* 可用 credit 减少,但账本里的「注册成功奖励 GH₵50」保留 → 后台仍可查到 */
  var credits = Store.get('okad_credit_balance', {}) || {};
  credits[k] = Math.max(0, Number(credits[k] || 0) - amt);
  Store.set('okad_credit_balance', credits);
  try{ syncReferralCloud(k); }catch(e){}
  try{ track('reg_reward_used', { phone:k, amount:amt, kind:'sea' }); }catch(e){}
  if(currentUser && String(currentUser.phone) === k && typeof renderMeSection === 'function'){
    try{ renderMeSection(); }catch(e){}
  }
  return amt;
}
/* 个人中心:注册成功奖励明细 */
function renderMeRegReward(){
  var card = document.getElementById('meRegRewardCard');
  if(!card) return;
  var r = getRegReward(currentUser && currentUser.phone);
  if(!r){ card.style.display = 'none'; return; }
  card.style.display = '';
  var amt = document.getElementById('meRegRewardAmt');
  if(amt) amt.textContent = fmtMoney(Number(r.amount || 0));
  var st = document.getElementById('meRegRewardState');
  if(st){ st.textContent = r.used ? 'Used' : 'Available'; st.style.color = r.used ? 'var(--mid)' : 'var(--green)'; }
  var note = document.getElementById('meRegRewardNote');
  if(note){
    note.textContent = '✅ 注册成功奖励已发放 · ' + new Date(r.ts || Date.now()).toLocaleDateString()
      + (r.reason === 'invite' ? ' · 邀请好友注册奖励' : ' · 注册成功奖励')
      + (r.used ? ' · 已用于海运费' : ' · 可用于下一笔海运费');
  }
}

/* 记录注册时的推荐人(用于 referral 统计) */
function setReferralFromURL(){
  /* URL ?ref=XXX 表示通过 XXX 推荐链接进入 */
  var m = window.location.search.match(/[?&]ref=([^&]+)/);
  if(!m) return null;
  var refCode = m[1].toUpperCase();
  /* 推荐码等于某个用户的手机号 OR 一个优惠券码 */
  return refCode;
}

/* URL 推荐码绑定到新注册用户 */
function attachReferralToUser(identifier, refCode){
  if(!refCode) return;
  var users = getAllUsers();
  var u = users.find(function(x){ return (x.email||x.phone) === identifier; });
  if(u && !u.referredBy){
    u.referredBy = refCode;
    saveAllUsers(users);
    /* 云端双写 */
    try{ if(DB && !DB.cfg){ DB.init(); } }catch(e){}
    if(DB && DB.cfg && u.email){ DB.upsertUser(u).catch(function(e){ console.warn('[attachReferral upsertUser]', e); }); }
    /* 推荐关系单独上云(upsertUser 不带 referredBy 列,得走专用接口) */
    syncReferralCloud(u.phone, u.email);
  }
}

function getCountryGuess(){
  /* 优先用缓存的 IP 识别结果 */
  var cached = Store.get('okad_geo', null);
  if(cached && cached.country && (Date.now() - cached.ts) < 86400000){
    return cached.country;
  }
  /* 时区映射(L1) */
  try{
    var tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    var map = {
      'Asia/Shanghai':'CN','Asia/Hong_Kong':'HK','Asia/Taipei':'TW',
      'Asia/Tokyo':'JP','Asia/Seoul':'KR','Asia/Kolkata':'IN',
      'Europe/Paris':'FR','Europe/London':'GB','Europe/Berlin':'DE','Europe/Madrid':'ES','Europe/Rome':'IT',
      'Africa/Lagos':'NG','Africa/Nairobi':'KE','Africa/Johannesburg':'ZA',
      'Africa/Accra':'GH','Africa/Cairo':'EG','Africa/Dar_es_Salaam':'TZ',
      'Africa/Kampala':'UG','Africa/Casablanca':'MA','Africa/Algiers':'DZ','Africa/Tunis':'TN',
      'America/New_York':'US','America/Los_Angeles':'US','America/Sao_Paulo':'BR',
      'America/Mexico_City':'MX','America/Toronto':'CA',
      'Asia/Singapore':'SG','Asia/Dubai':'AE','Asia/Jakarta':'ID','Asia/Bangkok':'TH',
      'Australia/Sydney':'AU'
    };
    if(map[tz]) return map[tz];
    var city = tz.split('/').pop().replace(/_/g,' ');
    var cmtz = {
      'Abidjan':'CI','Dakar':'SN','Bamako':'ML','Ouagadougou':'BF','Accra':'GH',
      'Conakry':'GN','Lome':'TG','Freetown':'SL','Monrovia':'LR','Nouakchott':'MR',
      'Windhoek':'NA','Lusaka':'ZM','Harare':'ZW','Kigali':'RW','Maputo':'MZ',
      'Khartoum':'SD','Tripoli':'LY','Luanda':'AO','Kinshasa':'CD','Brazzaville':'CG',
      'Yaounde':'CM','Douala':'CM','Libreville':'GA','Niamey':'NE','Ndjamena':'TD',
      'Bangui':'CF','Malabo':'GQ'
    };
    return cmtz[city] || city;
  }catch(e){ return 'unknown'; }
}

/* L2: IP 地理定位(异步,失败时回退到 L1) */
function fetchGeoByIP(){
  fetch('https://ipapi.co/json/')
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(d){
      if(d && d.country_code){
        Store.set('okad_geo', { country: d.country_code, city: d.city, ip: d.ip, ts: Date.now() });
        if(typeof track === 'function'){
          track('geo_resolved', { country: d.country_code, city: d.city });
        }
      }
    })
    .catch(function(){ /* 静默失败 */ });
}

/* L3: 用户手动选择国家(覆盖自动识别) */
function setCountry(code, city){
  Store.set('okad_country_override', { country: code, city: city||'', ts: Date.now() });
  track('country_manual', { country: code, city: city });
  var el = document.getElementById('userCountry');
  if(el) el.textContent = code + (city?' · '+city:'');
  toast('✓ Country set to ' + code, 'var(--green)');
}

/* 获取最终国家(优先级: 手动 > IP缓存 > 时区) */
function resolveCountry(){
  var ov = Store.get('okad_country_override', null);
  if(ov && ov.country) return { country: ov.country, city: ov.city||'', source: 'manual' };
  var cached = Store.get('okad_geo', null);
  if(cached && cached.country) return { country: cached.country, city: cached.city||'', source: 'ip' };
  return { country: getCountryGuess(), city: '', source: 'tz' };
}
/* 自动埋点 */
window.addEventListener('load', function(){
  track('page_view', { lang: typeof curLang!=='undefined'?curLang:'en' });
  /* 异步 IP 识别(失败不影响) */
  if(!localStorage.getItem('okad_geo')) fetchGeoByIP();
  setTimeout(function(){ track('first_5s_active'); }, 5000);
  /* 渲染推荐等级 */
  if(typeof renderReferralTier === 'function') renderReferralTier();
  /* 处理 ?ref= 推荐码 */
  /* 兜底：若某处把 undefined 拼进了路径(曾出现 /undefined),静默拉回首页。
     Pages 对未知路径会 fallback 到 index.html，所以页面能打开但地址栏很难看，
     且基于 pathname 生成的分享链接会一直带着它。 */
  try{
    if(/undefined|null/i.test(window.location.pathname)){
      window.history.replaceState(null, '', '/' + window.location.search + window.location.hash);
    }
  }catch(e){}
  var ref = setReferralFromURL();
  if(ref){
    /* 暂存,登录/注册时绑定 */
    try{ sessionStorage.setItem('okad_pending_ref', ref); }catch(e){}
  }
  /* 处理 ?track=OKADxxxx 追踪码(WhatsApp 消息里的链接直接落到追踪页) */
  try{
    var tp = new URLSearchParams(window.location.search).get('track');
    if(tp && /^OKAD\d{6,12}$/i.test(String(tp).trim())){
      var ti = document.getElementById('trackInput');
      if(ti) ti.value = String(tp).trim().toUpperCase();
      showPage('trackPage');
      setTimeout(function(){ try{ doTrack(); }catch(e){ console.warn('[track-url]', e); } }, 400);
    }
  }catch(e){}
});
/* 后台入口：#/admin —— 首次加载 + hashchange 都响应 */
function checkAdminHash(){
  if(window.location.hash !== '#admin') return;
  /* 检查 admin session (8 小时有效) */
  var auth = (function(){ try { return JSON.parse(localStorage.getItem('okad_admin_auth')||'null'); } catch(e){ return null; }})();
  var now = Date.now();
  if(auth && auth.exp > now){
    if(!document.getElementById('adminPanel').classList.contains('show')) openAdmin();
    else { try{ loadCloudOrdersForStats(function(){ refreshAdminBadges(false); }); }catch(e){} }
  } else {
    if(!document.getElementById('adminPwInput')) openAdminLogin();
  }
}
if(window.location.hash === '#admin'){ window.addEventListener('load', function(){ checkAdminHash(); }); }
window.addEventListener('hashchange', function(){ checkAdminHash(); });
/* 改汇率保存后会自动刷新一次:刷新回来时把后台重新打开、定位到 Price tab 并保持汇率面板解锁,
   运营可接着点 Push to Cloud,不会被刷新打断操作流。 */
window.addEventListener('load', function(){
  try{
    if(sessionStorage.getItem('okad_fx_saved_reload') === '1'){
      sessionStorage.removeItem('okad_fx_saved_reload');
      fxAdminUnlocked = true;
      setTimeout(function(){ try{ openAdmin(); adminTab(document.querySelector('.admin-tab'), 'price'); }catch(e){} }, 300);
    }
  }catch(e){}
});

var ADMIN_PW_HASH = 'okad2026'; /* 演示用：base64 哈希前的前缀; 真实部署可改 SHA-256 */
/* 为简化本地存储：用明文对照（演示项目，非生产级安全） */
var ADMIN_PW = 'okad@2026';
var ADMIN_SESSION_HOURS = 8;

function openAdminLogin(){
  /* 简易密码弹窗 */
  var html = '<div class="modal-overlay show" id="adminLoginModal" style="z-index:99999">'
    + '<div class="modal" style="max-width:380px;padding:24px;text-align:center">'
    + '<div style="font-size:48px;margin-bottom:8px">🔐</div>'
    + '<h2 style="margin:0 0 6px">OKAD Admin</h2>'
    + '<p style="color:var(--mid);font-size:12px;margin:0 0 20px">Authorized personnel only</p>'
    + '<div class="form-field" style="text-align:left"><label>Admin Password</label>'
    + '<input id="adminPwInput" type="password" placeholder="Enter password" autofocus onkeydown="if(event.key===\'Enter\')tryAdminLogin()" style="font-size:14px;padding:12px"></div>'
    + '<button class="btn-primary" onclick="tryAdminLogin()" style="margin-top:10px">Login →</button>'
    + '<div id="adminLoginErr" style="color:#ef4444;font-size:12px;margin-top:10px;display:none">❌ Wrong password</div>'
    + '<div style="font-size:10px;color:var(--light);margin-top:14px">🔒 Session expires in 8h</div>'
    + '</div></div>';
  /* 移除已存在 */
  var old = document.getElementById('adminLoginModal');
  if(old) old.remove();
  var div = document.createElement('div');
  div.innerHTML = html;
  document.body.appendChild(div.firstChild);
}
function tryAdminLogin(){
  var pw = document.getElementById('adminPwInput').value;
  if(pw === ADMIN_PW){
    var exp = Date.now() + ADMIN_SESSION_HOURS * 3600 * 1000;
    try { localStorage.setItem('okad_admin_auth', JSON.stringify({exp:exp, ts:Date.now()})); } catch(e){}
    var m = document.getElementById('adminLoginModal');
    if(m) m.remove();
    /* 登录成功后清掉 #admin，避免把后台入口链接分享出去 */
    try{
      if(window.location.hash === '#admin'){
        history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    }catch(e){}
    openAdmin();
  } else {
    var err = document.getElementById('adminLoginErr');
    if(err) err.style.display = 'block';
    var inp = document.getElementById('adminPwInput');
    if(inp){ inp.value = ''; inp.focus(); }
  }
}
function adminLogout(){
  try { localStorage.removeItem('okad_admin_auth'); } catch(e){}
  closeAdmin();
  openAdminLogin();
}

var adminCurTab = 'price';
function openAdmin(){
  document.getElementById('adminPanel').classList.add('show');
  adminTab(document.querySelector('.admin-tab'), 'price');
  try{
    refreshAdminBadges(false);
    startAdminBadgeTimer();
    loadCloudUsersThen(function(){ try{ refreshAdminBadges(false); }catch(e){} });
    loadCloudOrdersForStats(function(){ try{ refreshAdminBadges(false); }catch(e){} });
  }catch(e){}
}
function closeAdmin(){
  document.getElementById('adminPanel').classList.remove('show');
}
/* ===== 后台数据面板:Tab 徽章 / 总数概览 / 自动提醒 ===== */
var ADMIN_PREV = {}, ADMIN_TIMER = null;
/* 后台不能只看本机 localStorage —— 客户在各自手机注册/下单,数据都在云端 */
var ADMIN_CLOUD_USERS = null;
function loadCloudUsersThen(cb){
  try{
    if(typeof DB === 'undefined' || !DB || !DB.cfg){ if(cb) cb(); return; }
    DB.listAllUsers().then(function(rows){
      ADMIN_CLOUD_USERS = rows || [];
      if(cb) cb();
    }).catch(function(){ if(cb) cb(); });
  }catch(e){ if(cb) cb(); }
}
/* 云端订单也拉一份给统计徽章用 —— 否则运营换台电脑本机为空,看到的永远是 0 */
var ADMIN_CLOUD_ORDERS = null;
function loadCloudOrdersForStats(cb){
  try{
    if(typeof DB === 'undefined' || !DB || !DB.cfg){ if(DB && !DB.cfg){ try{ DB.init(); }catch(e){} } }
    if(typeof DB === 'undefined' || !DB || !DB.cfg){ if(cb) cb(); return; }
    DB.listAllOrders().then(function(rows){ ADMIN_CLOUD_ORDERS = rows || []; if(cb) cb(); })
      .catch(function(){ if(cb) cb(); });
  }catch(e){ if(cb) cb(); }
}
/* 本机用户 + 云端用户(email/phone 去重,本地记录保留) */
function adminAllUsers(){
  var users = getAllUsers().slice();
  var seen = {};
  users.forEach(function(u){
    var k = ((u.email || '') || (u.phone || '')).toLowerCase();
    if(k) seen[k] = 1;
  });
  (ADMIN_CLOUD_USERS || []).forEach(function(cu){
    if(!cu) return;
    var k = ((cu.email || '') || (cu.phone || '')).toLowerCase();
    if(!k || seen[k]) return;
    seen[k] = 1;
    /* 云端同步下来的真实统计列(Worker 会自动写入),
       不再写死 orders:0 / totalSpent:0 */
    var rawId = cu.id || '';
    users.push({
      name: cu.name || '', email: cu.email || '', phone: cu.phone || '',
      id: (rawId && rawId.indexOf('data:image') !== 0) ? rawId : '',
      idPhoto: cu.idPhoto || (rawId.indexOf('data:image') === 0 ? rawId : ''),
      idType: cu.idType || 'national_id', ip: cu.ip || '',
      country: cu.country || '', regTs: cu.regTs || Date.now(),
      kycStatus: cu.kycStatus || 'pending', kycReason: cu.kycReason || '',
      kycTs: cu.kycTs || 0, kycBy: cu.kycBy || '',
      orderCount: Number(cu.order_count || cu.orderCount || 0),
      totalSpent: Number(cu.total_spent || cu.totalSpent || 0),
      creditBalance: Number(cu.credit_balance || 0),
      refTier: cu.ref_tier || 't0',
      hasIdPhoto: Number(cu.has_id_photo || 0) === 1
    });
  });

  /* 本地已有的用户会走上面 seen[k] 去重,直接跳过云端行 ——
     于是这些人的订单数/消费额/奖励永远是本机值(通常 0)。
     这里再按 email 把云端统计补回去。 */
  var cloudStatByEmail = {};
  (ADMIN_CLOUD_USERS || []).forEach(function(c){
    if(c && c.email) cloudStatByEmail[String(c.email).toLowerCase()] = c;
  });
  users.forEach(function(u){
    var c = cloudStatByEmail[String(u.email || '').toLowerCase()];
    if(!c) return;
    if(u.orderCount == null || u.orderCount === 0) u.orderCount = Number(c.order_count || c.orderCount || 0);
    if(!u.totalSpent)  u.totalSpent  = Number(c.total_spent || c.totalSpent || 0);
    if(!u.creditBalance) u.creditBalance = Number(c.credit_balance || 0);
    if(!u.refTier || u.refTier === 't0') u.refTier = c.ref_tier || 't0';
    if(u.hasIdPhoto == null) u.hasIdPhoto = Number(c.has_id_photo || 0) === 1;
  });
  return users;
}

function adminCounts(){
  var users = adminAllUsers();
  /* 本机 + 云端订单合并去重(按 id),否则运营换设备本机为空时全 0 */
  var local = getOrders() || [];
  var orders = local.slice();
  var seen = {};
  orders.forEach(function(o){ if(o && o.id) seen[String(o.id).toUpperCase()] = 1; });
  (ADMIN_CLOUD_ORDERS || []).forEach(function(o){
    if(!o || !o.id) return;
    var k = String(o.id).toUpperCase();
    if(seen[k]) return;
    seen[k] = 1;
    orders.push(o);
  });
  var inq = [];
  try{ inq = JSON.parse(localStorage.getItem('okad_inquiries') || '[]') || []; }catch(e){ inq = []; }
  var kycWait = users.filter(function(u){
    var st = u.kycStatus || 'pending';
    return st === 'pending' || st === 'resubmit';
  }).length;
  var openOrd = orders.filter(function(o){
    var st = String(o.status || '').toLowerCase();
    return st === 'review_pending' || st === 'pending' || st === 'paid';
  }).length;
  /* 云端询价单也计入 leads —— 客户在 WhatsApp 完成的Shipping Enquiry */
  var cloudLeads = (ADMIN_CLOUD_ORDERS || []).filter(function(r){
    if(!r || !r.id || String(r.id).indexOf('OKAD') !== 0) return false;
    try{ return wizLeadUnpack(r).source !== 'warehouse'; }catch(e){ return true; }
  }).length;
  return { users: users.length, kyc: kycWait, orders: openOrd, leads: inq.length + cloudLeads };
}
function renderAdminSummary(){
  var el = document.getElementById('adminSummary');
  if(!el) return;
  var c = adminCounts();
  el.innerHTML =
     '<div class="as"><div class="v">' + c.users + '</div><div class="l">USERS</div></div>'
   + '<div class="as"><div class="v" style="color:#F59E0B">' + c.kyc + '</div><div class="l">KYC WAIT</div></div>'
   + '<div class="as"><div class="v" style="color:#7FB3FF">' + c.orders + '</div><div class="l">OPEN ORDERS</div></div>'
   + '<div class="as"><div class="v" style="color:#EF4444">' + c.leads + '</div><div class="l">LEADS</div></div>'
   + '<div class="as" id="asAssist"><div class="v" style="color:#A78BFA">-</div><div class="l">ASSIST OPEN</div></div>';
}
/* ===== 今日待办 / 日常任务 =====
   四件事全部来自后台真实数据,数量新增时 toast 提醒一次。 */
var ADMIN_DAILY_PREV = null;
function adminKeyHeader(){
  try{
    var k = localStorage.getItem('okad_admin_key') || '';
    return k ? { 'X-Admin-Key': k } : {};
  }catch(e){ return {}; }
}
function setAdminKey(){
  var cur = '';
  try{ cur = localStorage.getItem('okad_admin_key') || ''; }catch(e){}
  var k = window.prompt('管理密钥 / Admin key（服务器 ADMIN_KEY，留空清除）', cur);
  if(k === null) return;
  try{
    if(k.trim()) localStorage.setItem('okad_admin_key', k.trim());
    else localStorage.removeItem('okad_admin_key');
  }catch(e){}
  try{ toast(k && k.trim() ? '🔑 管理密钥已保存' : '🔑 已清除管理密钥', 'var(--green)', 3500); }catch(e){}
}
function hasWarehouseReceipt(o){
  try{
    var list = (typeof orderReceipts === 'function') ? orderReceipts(o) : [];
    return (list || []).some(function(r){
      return String((r && (r.key || r.type || r.category)) || '').toLowerCase().indexOf('warehouse') >= 0;
    });
  }catch(e){ return false; }
}
function adminDailyStats(){
  var s = { send:0, update:0, follow:0, warehouse:0 };
  try{
    var orders = getOrders() || [];
    var c = adminCounts();
    s.send = waPendingCount(orders);
    s.update = c.orders;
    s.follow = (c.leads || 0) + (c.kyc || 0);
    s.warehouse = orders.filter(function(o){
      if(!o) return false;
      var st = String(o.status || '').toLowerCase();
      if(st === 'delivered' || st === 'cancelled' || st === 'deleted') return false;
      if(['confirmed','pending','review_pending','quoted','paid','shipped'].indexOf(st) < 0) return false;
      return !hasWarehouseReceipt(o);
    }).length;
  }catch(e){}
  return s;
}
function adminDailyGo(tab){
  var b = document.querySelector('.admin-tab[onclick*="' + tab + '"]');
  if(b) adminTab(b, tab);
}
function renderAdminDaily(){
  var el = document.getElementById('adminDaily');
  if(!el) return;
  var s = adminDailyStats();
  var items = [
    { i:'📤', t:'发送信息',         d:'待推送 WhatsApp 进度', n:s.send,      tab:'orders',    c:'#25D366' },
    { i:'✏️', t:'更新数据',         d:'开放订单待更新节点',   n:s.update,    tab:'orders',    c:'#F59E0B' },
    { i:'📞', t:'跟进客户订单',     d:'新询价 + KYC 待审',    n:s.follow,    tab:'inquiries', c:'#7FB3FF' },
    { i:'🏭', t:'查询货物是否入库', d:'已接单但无入库照',     n:s.warehouse, tab:'orders',    c:'#A78BFA' }
  ];
  var total = items.reduce(function(a,b){ return a + b.n; }, 0);
  var h = '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">'
    + '<div style="font-size:12px;font-weight:800;color:#fff">📋 今日待办 / Daily Tasks</div>'
    + '<div style="display:flex;align-items:center;gap:8px">'
      + '<span style="font-size:11px;font-weight:800;color:' + (total ? '#F59E0B' : '#10b981') + '">'
      + (total ? total + ' 项待处理' : '✓ 全部完成') + '</span>'
      + '<button onclick="sendDailyDigest(this)" id="btnDailyDigest" style="background:none;border:1px solid #F97316;color:#F97316;border-radius:6px;font-size:10px;padding:3px 7px;cursor:pointer;font-family:inherit">📧 发提醒</button>'
      + '<button onclick="setAdminKey()" style="background:none;border:1px solid #334155;color:#8b97ad;border-radius:6px;font-size:10px;padding:3px 7px;cursor:pointer;font-family:inherit">🔑 密钥</button>'
    + '</div></div><div style="display:grid;grid-template-columns:repeat(2,1fr);gap:6px">';
  items.forEach(function(it){
    h += '<div onclick="adminDailyGo(\'' + it.tab + '\')" style="cursor:pointer;background:#16233c;border:1px solid #22314f;border-radius:10px;padding:9px 10px">'
      + '<div style="display:flex;align-items:center;justify-content:space-between;gap:4px">'
        + '<span style="font-size:11px;font-weight:700;color:#e5e7eb">' + it.i + ' ' + it.t + '</span>'
        + '<span style="font-size:14px;font-weight:900;color:' + (it.n ? it.c : '#6B7280') + '">' + it.n + '</span></div>'
      + '<div style="font-size:10px;color:#8b97ad;margin-top:3px">' + it.d + '</div></div>';
  });
  h += '</div>';
  el.innerHTML = h;
  if(typeof ADMIN_DAILY_PREV === 'number' && total > ADMIN_DAILY_PREV){
    try{ toast('🔔 有新的日常任务待处理 (+' + (total - ADMIN_DAILY_PREV) + ')', 'var(--orange)', 4500); }catch(e){}
  }
  ADMIN_DAILY_PREV = total;
}
/* 手动发一封每日待办提醒到管理员邮箱（与每天 08:00 GMT 的自动邮件同一封）。
   需管理密钥：Worker 端 /api/daily-digest 已锁,没配密钥时点「🔑 密钥」填一次。 */
async function sendDailyDigest(btn){
  if(!btn || btn.disabled) return;
  var old = btn.textContent;
  btn.disabled = true; btn.textContent = '⏳ 发送中…';
  try{
    var res = await fetch(apiUrl('/api/daily-digest?send=1'), { headers: adminKeyHeader() });
    var d = await res.json();
    if(d && d.ok){
      try{ toast('📧 提醒已发到 ' + (d.to||'管理员邮箱'), 'var(--green)', 4000); }catch(e){}
      btn.textContent = '✅ 已发送';
    } else {
      var em = (d && d.error) || ('HTTP ' + res.status);
      try{ toast('❌ 发送失败：' + em, '#ef4444', 5000); }catch(e){}
      btn.textContent = '❌ 失败';
    }
  }catch(e){
    try{ toast('❌ 网络错误：' + e.message, '#ef4444', 5000); }catch(e2){}
    btn.textContent = '❌ 失败';
  }
  setTimeout(function(){ if(btn){ btn.disabled = false; btn.textContent = old; } }, 2500);
}

function refreshAdminBadges(notify){
  var c = adminCounts();
  var map = [['orders','tb_orders',c.orders], ['customers','tb_customers',c.users],
             ['leads','tb_leads',c.leads], ['kyc','tb_kyc',c.kyc]];
  map.forEach(function(p){
    var el = document.getElementById(p[1]);
    if(el){
      if(p[2] > 0){ el.textContent = p[2] > 99 ? '99+' : String(p[2]); el.style.display = 'block'; }
      else el.style.display = 'none';
    }
    if(notify && typeof ADMIN_PREV[p[0]] === 'number' && p[2] > ADMIN_PREV[p[0]]){
      var nm = { orders:'New order', customers:'New customer registered',
                 leads:'New lead / enquiry', kyc:'New KYC waiting' }[p[0]];
      toast('\uD83D\uDD14 ' + nm + ' (+' + (p[2] - ADMIN_PREV[p[0]]) + ')', 'var(--orange)', 4000);
    }
    ADMIN_PREV[p[0]] = p[2];
  });
  renderAdminSummary();
  try{ renderAdminDaily(); }catch(e){}
  /* 代购(assist)未完成数 —— 云端异步 */
  try{
    if(typeof DB !== 'undefined' && DB && DB.cfg){
      DB.listAllOrders().then(function(rows){
        var open = (rows||[]).filter(function(r){
          if(!r || !r.id) return false;
          if(String(r.id).indexOf('CFG-') === 0) return false;
          var d = (typeof assistUnpack === 'function') ? assistUnpack(r) : null;
          var st = d ? (d.status || '') : String(r.status || '');
          return st !== 'done' && st !== 'deleted';
        }).length;
        var box = document.getElementById('asAssist');
        if(box) box.innerHTML = '<div class="v" style="color:#A78BFA">' + open + '</div><div class="l">ASSIST OPEN</div>';
      }).catch(function(){});
    }
  }catch(e){}
}
function startAdminBadgeTimer(){
  if(ADMIN_TIMER) return;
  ADMIN_TIMER = setInterval(function(){
    var p = document.getElementById('adminPanel');
    if(!p || !p.classList.contains('show')) return;
    /* 每次刷新徽章前先同步云端,保证换设备也看得到客户下的单 */
    loadCloudOrdersForStats(function(){ try{ refreshAdminBadges(true); }catch(e){} });
    loadCloudUsersThen(function(){ try{ refreshAdminBadges(false); }catch(e){} });
  }, 25000);
}

function adminTab(el, tab){
  document.querySelectorAll('.admin-tab').forEach(function(b){ b.classList.remove('on'); });
  el.classList.add('on');
  adminCurTab = tab;
  var body = document.getElementById('adminBody');
  if(tab === 'price'){ body.innerHTML = renderPriceAdmin(); }
  else if(tab === 'orders'){ body.innerHTML = renderOrdersAdmin(); }
  else if(tab === 'report'){ body.innerHTML = renderReportAdmin(); }
  else if(tab === 'customers'){ body.innerHTML = renderClientsAdmin(); }
  else if(tab === 'analytics'){ body.innerHTML = renderAnalyticsAdmin(); }
  else if(tab === 'coupons'){ body.innerHTML = renderCouponsAdmin(); }
  else if(tab === 'payment'){
    body.innerHTML = renderPaymentAdmin();
    /* 打开 Payment tab 时拉一次云端 —— 避免管理员在另一台设备登录时看到旧值 */
    setTimeout(function(){ pullPaymentFromCloud(); }, 300);
  }
  else if(tab === 'inquiries'){ body.innerHTML = renderInquiriesAdmin(); }
  else if(tab === 'ai'){ body.innerHTML = renderAIAdmin(); setTimeout(function(){ if(typeof refreshFXAdmin === 'function') refreshFXAdmin(); }, 200); }
  else if(tab === 'kyc'){ renderKycAdmin(); }
  else if(tab === 'members'){ body.innerHTML = renderMembersAdmin(); }
  try{ refreshAdminBadges(false); }catch(e){}
}

/* ===== 后台汇率调控面板 =====
   最终汇率 = 市场汇率 + 汇率差。默认 11.88 + 0.30 = 12.18。
   密码锁独立于此后台登录密码,专门保护"改全站价格"这个高敏感操作。 */
var FX_ADMIN_PW = 'Nx7@Qm3!Zp9#Vr4';
var fxAdminUnlocked = false;
function renderFxAdmin(){
  var c = getFxConfig();
  var h = '<div class="admin-sec" style="border:1.5px solid var(--orange);background:var(--orange-l)">'
    + '<div class="admin-sec-title">💱 Exchange Rate — 全站 GH₵ 价格 / 汇率调控</div>'
    + '<div style="font-size:11px;color:var(--mid);margin-bottom:10px;line-height:1.6">'
    + '页面价格以 USD 计价、按汇率换算成 GH₵ 显示。<b>最终汇率 = 市场汇率 + 汇率差</b>。'
    + '当前 <b style="color:var(--orange)">1 USD = GH₵' + c.final + '</b>（市场 ' + c.market + ' + 汇率差 ' + c.spread + '）。'
    + '改完点 Save 本机生效,再点 Push to Cloud 让所有访客看到新价格。</div>';
  if(!fxAdminUnlocked){
    h += '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
      + '<input id="fxAdminPw" type="password" placeholder="汇率管理密码 / Rate admin password" '
      + 'onkeydown="if(event.key===\'Enter\')unlockFxAdmin()" '
      + 'style="flex:1;min-width:200px;border:1px solid var(--brd);border-radius:8px;padding:10px;font-size:13px">'
      + '<button class="adm-btn small" style="background:var(--navy);color:#fff" onclick="unlockFxAdmin()">🔓 Unlock</button>'
      + '</div>'
      + '<div id="fxAdminErr" style="color:#ef4444;font-size:11px;margin-top:6px;display:none">❌ 密码错误 / Wrong password</div>';
  } else {
    h += '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">'
      + '<div><label style="font-size:11px;font-weight:700;color:var(--mid);display:block;margin-bottom:4px">市场汇率 Market (USD→GHS)</label>'
      + '<input id="fxMarket" type="number" step="0.01" min="0.01" value="' + c.market + '" oninput="calcFxFinal()" style="width:100%;border:1px solid var(--brd);border-radius:8px;padding:10px;font-size:14px"></div>'
      + '<div><label style="font-size:11px;font-weight:700;color:var(--mid);display:block;margin-bottom:4px">汇率差 Spread (利润)</label>'
      + '<input id="fxSpread" type="number" step="0.01" min="0" value="' + c.spread + '" oninput="calcFxFinal()" style="width:100%;border:1px solid var(--brd);border-radius:8px;padding:10px;font-size:14px"></div>'
      + '</div>'
      + '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:12px">'
      + '<div style="flex:1;min-width:160px;background:#fff;border:1.5px solid var(--orange);border-radius:8px;padding:10px 12px">'
      + '<div style="font-size:10px;color:var(--mid);font-weight:700">最终汇率 FINAL (市场+差)</div>'
      + '<div style="font-size:22px;font-weight:900;color:var(--orange)" id="fxFinalPreview">GH₵' + c.final + '</div>'
      + '<div style="font-size:10px;color:var(--mid);margin-top:2px" id="fxPreviewHint">$230/CBM ≈ ' + fmtMoney(230) + '</div>'
      + '</div>'
      + '</div>'
      + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:12px">'
      + '<button class="adm-btn small" style="background:var(--green);color:#fff" onclick="saveFxAdmin()">💾 Save</button>'
      + '<button class="adm-btn small" onclick="pushFxAdmin()">☁️ Push to Cloud</button>'
      + '<button class="adm-btn small" onclick="pullFxAdmin()">⬇️ Pull from Cloud</button>'
      + '<button class="adm-btn small" onclick="fxAdminUnlocked=false;adminTab(document.querySelector(\'.admin-tab\'),\'price\')">🔒 Lock</button>'
      + '</div>'
      + '<div id="fxAdminStatus" style="font-size:11px;color:var(--mid);margin-top:8px"></div>';
  }
  h += '</div>';
  return h;
}
function unlockFxAdmin(){
  var el = document.getElementById('fxAdminPw');
  var pw = el ? el.value : '';
  if(pw === FX_ADMIN_PW){
    fxAdminUnlocked = true;
    adminTab(document.querySelector('.admin-tab'), 'price');
  } else {
    var err = document.getElementById('fxAdminErr');
    if(err) err.style.display = 'block';
    if(el){ el.value = ''; el.focus(); }
  }
}
function calcFxFinal(){
  var m = Number((document.getElementById('fxMarket')||{}).value) || 0;
  var s = Number((document.getElementById('fxSpread')||{}).value) || 0;
  var final = Math.round((m + s) * 100) / 100;
  var prev = document.getElementById('fxFinalPreview');
  if(prev) prev.textContent = 'GH₵' + final;
  var hint = document.getElementById('fxPreviewHint');
  if(hint) hint.textContent = '$230/CBM ≈ GH₵' + Math.round(230 * final).toLocaleString('en-US')
    + ' · $100 ≈ GH₵' + Math.round(100 * final).toLocaleString('en-US');
  return final;
}
function saveFxAdmin(){
  var m = Number((document.getElementById('fxMarket')||{}).value) || 0;
  var s = Number((document.getElementById('fxSpread')||{}).value) || 0;
  if(m <= 0){ toast('❌ 市场汇率必须 > 0', '#ef4444'); return; }
  var final = Math.round((m + s) * 100) / 100;
  var cfg = { market:m, spread:s, final:final, ts:Date.now() };
  saveFxConfig(cfg);
  USD_TO_GHS = final;
  repaintAllPrices();
  var st = document.getElementById('fxAdminStatus');
  if(st) st.innerHTML = '✅ 已保存本机 · 1 USD = GH₵' + final + ' · 记得点 Push to Cloud 同步全站';
  try{ toast('✅ 汇率已更新:1 USD = GH₵' + final, 'var(--green)'); }catch(e){}
  /* 同步预览文案 */
  var prev = document.getElementById('fxFinalPreview'); if(prev) prev.textContent = 'GH₵' + final;
  var hint = document.getElementById('fxPreviewHint');
  if(hint) hint.textContent = '$230/CBM ≈ GH₵' + Math.round(230 * final).toLocaleString('en-US')
    + ' · $100 ≈ GH₵' + Math.round(100 * final).toLocaleString('en-US');
  /* 价格都是 JS 动态渲染的,刷新一次让全站即时按新汇率重算(一次会话只刷一次,防循环) */
  try{
    sessionStorage.removeItem('okad_fx_reloaded');
    sessionStorage.setItem('okad_fx_saved_reload', '1');
    setTimeout(function(){ try{ location.reload(); }catch(e){} }, 900);
  }catch(e){}
}
async function pushFxAdmin(){
  var c = getFxConfig();
  var st = document.getElementById('fxAdminStatus');
  if(st) st.textContent = '⏳ Pushing to cloud...';
  var ok = await pushFxConfig(c);
  if(st) st.innerHTML = ok
    ? '✅ 已同步云端 · 所有访客页面将按 1 USD = GH₵' + c.final + ' 显示价格'
    : '⚠️ 云端同步失败(可能未部署 Worker 或管理密钥未配) · 本机已生效';
  try{ toast(ok ? '☁️ 汇率已同步全站' : '⚠️ 云端未同步,本机生效', ok ? 'var(--green)' : '#F59E0B'); }catch(e){}
}
async function pullFxAdmin(){
  var st = document.getElementById('fxAdminStatus');
  if(st) st.textContent = '⏳ Pulling from cloud...';
  var fx = await pullFxConfig({ repaint:true });
  if(fx){
    adminTab(document.querySelector('.admin-tab'), 'price');
    if(st) st.innerHTML = '✅ 已拉取云端汇率:1 USD = GH₵' + fx.final + ' · 来源 ' + (fx.source||'cloud');
  } else {
    if(st) st.innerHTML = '⚠️ 拉取失败(离线或未部署 Worker) · 保留本机配置';
  }
}

/* ----- Tab 1: 路线管理(地点 / 价格 / 开关, 云端同步) ----- */
function renderPriceAdmin(){
  var list = getRoutes();
  var openN = list.filter(function(r){ return r.on; }).length;
  var h = renderFxAdmin() + '<div class="admin-sec">'
    + '<div class="admin-sec-title"> Routes — locations, prices & open/close switch</div>'
    + '<div style="font-size:11px;color:var(--mid);margin-bottom:10px;line-height:1.6">'
    + list.length + ' routes total, <b>' + openN + '</b> open. Only <b>OPEN</b> routes show to customers. '
    + 'You type the locations and the prices — customers are charged exactly what you enter here.</div>'
    + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">'
    + '<button class="adm-btn small" style="background:var(--green);color:#fff" onclick="addRouteRow()">+ Add Route</button>'
    + '<button class="adm-btn small" onclick="saveRoutesAdmin()">💾 Save</button>'
    + '<button class="adm-btn small" onclick="adminPushRoutes()">☁️ Push to Cloud</button>'
    + '<button class="adm-btn small" onclick="exportPricesCSV()">📥 Export CSV</button>'
    + '</div>';
  if(!list.length) h += '<div class="adm-empty">No routes yet — tap "+ Add Route"</div>';
  list.forEach(function(r, i){
    h += '<div class="rt-card' + (r.on ? ' on' : '') + '" data-i="' + i + '">';
    /* 第一行:路线名称(可编辑) + 开启/关闭开关(独立在右侧,不再和文字重叠) */
    h += '<div class="rt-head">';
    h += '<div class="rt-name" title="' + escapeHtml(r.id||'') + '">' + escapeHtml(r.id || (r.from||'?') + ' → ' + (r.to||'?')) + '</div>';
    h += '<label class="rt-switch' + (r.on ? ' on' : '') + '">'
      + '<input type="checkbox" ' + (r.on?'checked':'') + ' onchange="toggleRouteOn(' + i + ',this.checked)"> '
      + (r.on?'OPEN':'OFF') + '</label>';
    h += '</div>';
    /* 第二行:起点 / 终点 —— 自己填写,不是写死的 */
    h += '<div class="rt-locs">';
    h += '<input class="r-f" data-k="from" data-i="' + i + '" value="' + escapeHtml(r.from||'') + '" placeholder="From (e.g. Shenzhen)" style="flex:1;min-width:110px">';
    h += '<span style="color:var(--orange);font-weight:800">→</span>';
    h += '<input class="r-f" data-k="to" data-i="' + i + '" value="' + escapeHtml(r.to||'') + '" placeholder="To (e.g. Tema)" style="flex:1;min-width:110px">';
    h += '</div>';
    /* 第三行:价格/时效,分两行 grid 展示,不再挤成一行 */
    h += '<div class="rt-grid">';
    [['seaRate','Sea $/CBM'],['seaCost','Sea cost'],['seaTonRate','Sea $/T'],['airRate','Air $/kg'],['airCost','Air cost'],['fclRate','FCL'],['fclCost','FCL cost'],['seaDays','Sea days'],['airDays','Air days']].forEach(function(f){
      h += '<div class="rt-cell"><label>' + f[1] + '</label><input class="r-f" data-k="' + f[0] + '" data-i="' + i + '" value="' + escapeHtml(String(r[f[0]] == null ? '' : r[f[0]])) + '"></div>';
    });
    h += '</div>';
    h += '<div class="rt-foot">';
    h += '<button class="adm-btn small" style="background:#ef4444;color:#fff" onclick="deleteRoute(' + i + ')">🗑 Delete</button>';
    h += '<span style="font-size:10px;color:#6B7280;flex:1;text-align:right">ID: ' + escapeHtml(r.id||'') + '</span>';
    h += '</div>';
    h += '</div>';
  });
  h += '</div>';
  h += renderWarehouseAdmin();
  return h;
}

/* 后台仓库地址配置 —— 改一次,客户复制给供应商的内容全站同步更新 */
function renderWarehouseAdmin(){
  var w = getWarehouse();
  var h = '<div class="admin-sec">'
    + '<div class="admin-sec-title">🏭 China Warehouse Address — 客户复制给供应商</div>'
    + '<div style="font-size:11px;color:var(--mid);margin-bottom:10px;line-height:1.6">'
    + '客户在你的供应商那里下单后,把这里的地址和入仓号发给对方,货物直接到你的仓库。'
    + '<br>改完点 Save 生效,再点 Push to Cloud 同步到所有设备。</div>'
    + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">'
    + '<button class="adm-btn small" style="background:var(--green);color:#fff" onclick="saveWarehouseAdmin()">💾 Save</button>'
    + '<button class="adm-btn small" onclick="pushWarehouseCloud().then(function(ok){toast(ok?\'Pushed to cloud\':\'Push failed\',ok?\'var(--green)\':\'#ef4444\')})">☁️ Push to Cloud</button>'
    + '<button class="adm-btn small" onclick="copyText(warehouseForwardText(), this)">📋 Copy supplier message</button>'
    + '</div>'
    + '<div style="display:grid;gap:10px">';
  var fields = [
    ['cn',      '仓库地址(中文)',            'textarea'],
    ['en',      'Warehouse Address (English)','textarea'],
    ['code',    '入仓号 / Warehouse Code',     'text'],
    ['receiver','收货人 / Receiver',           'text'],
    ['hours',   '上班时间 / Working Hours',    'text'],
    ['tel',     '电话 / Tel',                  'text'],
    ['wa',      'WhatsApp',                    'text']
  ];
  fields.forEach(function(f){
    h += '<div><label style="font-size:11px;font-weight:700;color:var(--mid);display:block;margin-bottom:4px">' + f[1] + '</label>';
    if(f[2] === 'textarea'){
      h += '<textarea id="whAdmin_' + f[0] + '" rows="2" style="width:100%;border:1px solid var(--brd);border-radius:8px;padding:10px;font-size:13px;font-family:inherit">' + escapeHtml(w[f[0]]||'') + '</textarea>';
    } else {
      h += '<input id="whAdmin_' + f[0] + '" type="text" value="' + escapeHtml(w[f[0]]||'') + '" style="width:100%;border:1px solid var(--brd);border-radius:8px;padding:10px;font-size:13px;font-family:inherit">';
    }
    h += '</div>';
  });
  h += '</div></div>';
  return h;
}
function saveWarehouseAdmin(){
  var w = getWarehouse();
  ['cn','en','code','receiver','hours','tel','wa'].forEach(function(k){
    var el = document.getElementById('whAdmin_' + k);
    if(el) w[k] = el.value.trim();
  });
  if(!w.code){ toast('❌ Warehouse code is required', '#ef4444'); return; }
  saveWarehouseLocal(w);
  renderWarehousePage();
  renderWizWarehouse();
  toast('✅ Warehouse address saved', 'var(--green)');
}
function addRouteRow(){
  var list = getRoutes();
  var o = { id:'NEW-' + Date.now().toString(36).toUpperCase(), from:'', to:'', on:false };
  ROUTE_FIELDS.forEach(function(f){ o[f] = (f === 'seaDays' || f === 'airDays') ? '' : 0; });
  list.push(o); saveRoutesLocal(list);
  adminTab(document.querySelector('.admin-tab'), 'price');
}
/* 后台任何改动统一走这里:推送到云端 → 回读校验 → 才弹成功。
   之前 pushRoutesCloud() 发完就弹 "✓ Saved",就算被 403 拒绝 / 写失败也照样显示成功,
   于是"后台改了、也开了,前台却没有这条线路"成了静默故障。
   现在失败会把 Worker 返回的真实原因显示出来,不再假装保存成功。 */
async function syncRoutesAndToast(okMsg, okColor){
  toast('⏳ Syncing to cloud…', 'var(--navy)');
  var r = await pushRoutesCloud();
  if(!r.ok){ toast('❌ Not saved: ' + r.msg, '#ef4444'); return false; }
  var v = await verifyRoutesCloud(getRoutes());
  if(!v.ok){ toast('⚠ Cloud check failed: ' + v.msg, '#ef4444'); return false; }
  toast(okMsg, okColor || 'var(--green)');
  return true;
}
async function adminPushRoutes(){
  await syncRoutesAndToast('✓ Cloud synced — open routes are live on the homepage');
}
function toggleRouteOn(i, on){
  var list = getRoutes(); if(!list[i]) return;
  list[i].on = !!on; saveRoutesLocal(list);
  try{ renderPublicRoutes(); }catch(e){}
  /* 只更新开关样式,不重绘整个面板 —— 否则用户正在输入的价格会被清空 */
  try{
    var card = document.querySelector('.rt-card[data-i="' + i + '"]');
    if(card){
      card.classList.toggle('on', !!on);
      var sw = card.querySelector('.rt-switch');
      if(sw){
        sw.classList.toggle('on', !!on);
        sw.childNodes[sw.childNodes.length-1].nodeValue = on ? ' OPEN' : ' OFF';
      }
    }
  }catch(e){}
  syncRoutesAndToast(on ? '✓ Route open — now visible to customers' : 'Route closed — hidden from customers', on ? 'var(--green)' : 'var(--navy)');
}
function deleteRoute(i){
  var list = getRoutes(); if(!list[i]) return;
  if(!confirm('Delete route ' + (list[i].id || '') + '?')) return;
  list.splice(i, 1); saveRoutesLocal(list);
  try{ renderPublicRoutes(); }catch(e){}
  adminTab(document.querySelector('.admin-tab'), 'price');
  /* 删除之前只存本地,云端还留着旧的那条 —— 现在一并同步 */
  syncRoutesAndToast('✓ Deleted & synced to cloud', 'var(--orange)');
}
function saveRoutesAdmin(){
  var list = getRoutes();
  var els = document.querySelectorAll('.r-f');
  for(var n = 0; n < els.length; n++){
    var el = els[n], i = parseInt(el.getAttribute('data-i'), 10), k = el.getAttribute('data-k');
    if(isNaN(i) || !list[i] || !k) continue;
    var v = el.value;
    if(['seaRate','seaCost','seaTonRate','airRate','airCost','fclRate','fclCost'].indexOf(k) > -1) v = parseFloat(v) || 0;
    list[i][k] = v;
  }
  list.forEach(function(r){ if(r.from && r.to) r.id = r.from + '-' + r.to; });
  saveRoutesLocal(list);
  try{ renderPublicRoutes(); }catch(e){}
  /* 保存后只更新卡片标题,不重绘整页 —— 避免输入框失焦 */
  try{
    list.forEach(function(r, i){
      var card = document.querySelector('.rt-card[data-i="' + i + '"]');
      if(card){
        var nm = card.querySelector('.rt-name');
        if(nm) nm.textContent = r.id || ((r.from||'?') + ' → ' + (r.to||'?'));
        var idEl = card.querySelector('.rt-foot span');
        if(idEl) idEl.textContent = 'ID: ' + (r.id||'');
      }
    });
  }catch(e){}
  syncRoutesAndToast('✓ Saved — ' + list.filter(function(r){ return r.on; }).length + ' routes open to customers');
}
function exportPricesCSV(){
  var list = getRoutes();
  var csv = 'Route,From,To,Status,SeaRate,SeaCost,SeaTonRate,AirRate,AirCost,FCLRate,FCLCost,SeaDays,AirDays' + '\n';
  list.forEach(function(r){
    csv += [r.id, r.from, r.to, r.on ? 'OPEN' : 'off', r.seaRate, r.seaCost, r.seaTonRate, r.airRate, r.airCost, r.fclRate, r.fclCost, r.seaDays, r.airDays].join(',') + '\n';
  });
  downloadCSV('okad_routes.csv', csv);
}

/* ----- Tab 2: 订单列表 ----- */
var ORDER_STATUSES = ['Pending','Quoted','Confirmed','Paid','Shipped','Delivered','Cancelled'];
var STATUS_BADGE_CLS = {Pending:'st-pending',Quoted:'st-quoted',Confirmed:'st-confirmed',Paid:'st-paid',Shipped:'st-shipped',Delivered:'st-delivered',Cancelled:'st-cancelled'};

/* ══════════════════════════════════════════════════════════════════════════
   ☁️ 云端订单看板 —— 补上后台最大的盲区
   --------------------------------------------------------------------------
   主订单列表读的是本机 localStorage(getOrders),所以客户在另一台手机领的
   仓库追踪码 / 下的单,运营在这台设备的后台里根本看不到 —— 之前「下单后
   点接单、查询找不到链接」就是这个原因。
   这里从 D1 拉全表,只显示「本机没有」的那些单,避免和主列表重复;
   询价单(wizard)、代购单(INQ-)已各有专门看板,也排除。
   「必须上传送货单才算正式货」的口径通过筛选 + 醒目标签体现:
   未上传的单标 ⏳ 未上传送货单,不会和正式货混在一起。
   ══════════════════════════════════════════════════════════════════════════ */
var _cloudOrdersCache = null;

/* 跟进状态只保存在员工当前浏览器，不改业务状态、不写云端。 */
var ADMIN_FOLLOWUP_STORAGE_KEY = 'okad_admin_handling_v1';
function adminFollowupRead(){
  try{
    var d = JSON.parse(localStorage.getItem(ADMIN_FOLLOWUP_STORAGE_KEY) || '{}');
    return d && typeof d === 'object' ? d : {};
  }catch(e){ return {}; }
}
function adminFollowupKey(kind, id){
  var v = String(id || '').trim().toUpperCase();
  return v ? String(kind || 'record') + ':' + v : '';
}
function adminSetRawCreatedAt(target, value){
  if(!target || typeof target !== 'object') return;
  try{ Object.defineProperty(target, '_adminCreatedAtRaw', {value:value || null, enumerable:false, configurable:true}); }
  catch(e){}
}
function adminFollowupTime(value){
  if(value == null || value === '') return '时间未知 / Time unknown';
  var n = null;
  if(typeof value === 'number' || /^\d{10,13}$/.test(String(value).trim())){
    n = Number(value);
    if(n > 0 && n < 1000000000000) n *= 1000;
  }else{
    n = Date.parse(value);
  }
  if(!isFinite(n) || n <= 0) return '时间未知 / Time unknown';
  try{ return new Date(n).toLocaleString(undefined, {year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'}); }
  catch(e){ return '时间未知 / Time unknown'; }
}
function adminFollowupSource(type, d){
  d = d || {};
  if(type === 'cloud-order'){
    if(d.source === 'warehouse') return 'Cloud Orders · 仓库领码 / Warehouse code';
    if(d.source === 'wizard') return 'Cloud Orders · Shipping Enquiry';
    if(d.source === 'delivery') return 'Cloud Orders · 发货登记 / Shipment notice';
    return 'Cloud Orders · 普通订单 / Order';
  }
  if(type === 'whatsapp-enquiry') return 'WhatsApp Enquiry · Shipping Enquiry';
  if(type === 'assisted') return 'AI Find Goods · OKAD Assisted';
  if(type === 'self-purchase') return 'AI Find Goods · Self Purchase';
  if(type === 'ordinary-order'){
    if(d.source === 'warehouse') return 'Orders · 仓库领码 / Warehouse code';
    if(d.source === 'wizard') return 'Orders · Shipping Enquiry';
    if(d.serviceMode === 'okad_assisted') return 'Orders · OKAD Assisted';
    if(d.serviceMode === 'self') return 'Orders · Self Purchase';
    return 'Orders · 普通订单 / Customer order';
  }
  return '来源未记录 / Source not recorded';
}
function adminFollowupStateHtml(key){
  var map = adminFollowupRead();
  var rec = key ? map[key] : null;
  var processed = !!(rec && rec.status === 'processed');
  var color = !key ? '#64748B' : (processed ? '#3B82F6' : '#FF6B2C');
  var label = !key ? '无法标记：缺少记录编号 / MISSING ID' : (processed ? '✓ 已处理 / PROCESSED' : '⏳ 待处理 / PENDING');
  var button = processed ? '↶ 恢复待处理 / Restore' : '✓ 标记已处理 / Mark processed';
  var when = processed && rec.updatedAt ? adminFollowupTime(rec.updatedAt) : '';
  return '<span data-followup-badge style="display:inline-block;background:' + color + ';color:#fff;border-radius:5px;padding:3px 8px;font-size:10px;font-weight:800">' + label + '</span>'
    + (key ? '<button type="button" data-followup-toggle onclick="toggleAdminFollowup(this)" style="padding:4px 8px;border:1px solid ' + color + ';border-radius:6px;background:#fff;color:' + color + ';font:inherit;font-size:10px;font-weight:800;cursor:pointer">' + button + '</button>' : '')
    + '<span data-followup-updated style="font-size:10px;color:var(--mid)">' + (when ? '标记时间 / Marked: ' + escapeHtml(when) : '') + '</span>';
}
function adminFollowupMetaHtml(kind, id, source, createdAt){
  var key = adminFollowupKey(kind, id);
  var encoded = key ? encodeURIComponent(key) : '';
  return '<div data-admin-followup="1" data-followup-key="' + escapeHtml(encoded) + '" style="display:flex;gap:7px 12px;align-items:center;flex-wrap:wrap;margin:7px 0;padding:6px 8px;background:rgba(148,163,184,.08);border-radius:7px">'
    + '<span style="font-size:10px;color:var(--mid)"><b>来源 / Source:</b> ' + escapeHtml(source || '来源未记录 / Source not recorded') + '</span>'
    + '<span style="font-size:10px;color:var(--mid)"><b>创建 / Created:</b> ' + escapeHtml(adminFollowupTime(createdAt)) + '</span>'
    + '<span data-followup-state style="display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap">' + adminFollowupStateHtml(key) + '</span>'
    + '</div>';
}
function toggleAdminFollowup(button){
  var box = button && button.closest ? button.closest('[data-admin-followup]') : null;
  if(!box) return;
  var key = '';
  try{ key = decodeURIComponent(box.getAttribute('data-followup-key') || ''); }catch(e){}
  if(!key) return;
  var map = adminFollowupRead();
  var currentlyProcessed = !!(map[key] && map[key].status === 'processed');
  var next = currentlyProcessed ? null : {status:'processed', updatedAt:Date.now()};
  try{
    if(next) map[key] = next;
    else delete map[key];
    localStorage.setItem(ADMIN_FOLLOWUP_STORAGE_KEY, JSON.stringify(map));
  }catch(e){
    toast('无法保存本机跟进标记 / Could not save on this browser', '#B91C1C', 3500);
    return;
  }
  var state = box.querySelector('[data-followup-state]');
  if(state) state.innerHTML = adminFollowupStateHtml(key);
}

function cloudOrderUnpack(row){
  var d = {};
  try{ d = (row && row.notes && typeof row.notes === 'string') ? JSON.parse(row.notes) : {}; }catch(e){ d = {}; }
  if(!d || typeof d !== 'object') d = {};
  adminSetRawCreatedAt(d, (row && (row.createdTs || row.created_at)) || d.createdAt || d.createdTs || d.date || null);
  if(!d.id) d.id = (row && row.id) || '';
  if(!d.product) d.product = (row && row.product) || '';
  if(!d.customer) d.customer = (row && row.name) || '';
  if(!d.email) d.email = (row && row.email) || '';
  if(!d.status) d.status = (row && row.status) || 'Pending';
  if(!d.quote && !d.cost) d.quote = (row && row.total) || 0;
  if(!d.route) d.route = (row && row.route) || '';
  if(!d.method) d.method = (row && row.method) || '';
  if(!d.date) d.date = (row && (row.createdTs || row.updatedTs)) || Date.now();
  if(!d.phone && !d.waPhone) d.phone = (row && row.phone) || '';
  return d;
}

function cloudOrderTs(d){
  var t = (d && (d.createdAt || d.createdTs || d.date)) || 0;
  var n = new Date(t).getTime();
  return isNaN(n) ? (Number(t) || 0) : n;
}

function cloudOrderHasNote(d){
  if(d && d.deliveryNoteUploaded) return true;
  try{
    var list = orderReceipts(d) || [];
    for(var i=0;i<list.length;i++){ if(list[i] && list[i].type === 'delivery') return true; }
  }catch(e){}
  return false;
}

function cloudOrderCardHtml(d){
  var code = String(d.id || '');
  var st = String(d.status || 'Pending');
  var phone = String(d.waPhone || d.customerPhone || d.phone || '').replace(/[^0-9]/g,'');
  var hasNote = cloudOrderHasNote(d);
  var isWh = (d.source === 'warehouse');

  var h = '<div style="background:#fff;border:1px solid var(--border);border-left:3px solid '
    + (hasNote ? 'var(--green)' : 'var(--orange)') + ';border-radius:10px;padding:12px;margin-bottom:9px">';
  h += '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:baseline">'
    + '<div style="font-size:13.5px;font-weight:900;color:var(--navy);font-family:ui-monospace,Menlo,Consolas,monospace">' + escapeHtml(code) + '</div></div>';
  h += adminFollowupMetaHtml('cloud-order', code, adminFollowupSource('cloud-order', d), d._adminCreatedAtRaw);
  h += '<div style="display:flex;gap:6px;flex-wrap:wrap;margin:8px 0">'
    + '<span class="st-badge ' + (STATUS_BADGE_CLS[st] || '') + '">' + escapeHtml(st) + '</span>'
    + '<span style="font-size:10px;font-weight:800;padding:2px 7px;border-radius:4px;background:rgba(11,31,58,.07);color:var(--navy)">'
      + (isWh ? '🏭 仓库领码' : '📦 订单') + '</span>'
    + '<span style="font-size:10px;font-weight:800;padding:2px 7px;border-radius:4px;'
      + (hasNote ? 'background:rgba(16,185,129,.12);color:#047857' : 'background:rgba(245,158,11,.14);color:#B45309') + '">'
      + (hasNote ? '✅ 已上传送货单 · 正式货' : '⏳ 未上传送货单 · 待入仓') + '</span>'
    + '</div>';
  h += '<div style="font-size:11.5px;color:var(--mid);line-height:1.65">'
    + '👤 ' + escapeHtml(d.customer || d.name || 'Guest') + ' · 📱 ' + escapeHtml(phone || '—') + '<br>'
    + '📦 ' + escapeHtml(d.product || '—') + (d.qty ? ' · ' + fmtNum(d.qty, 0) + ' pcs' : '')
    + (d.route ? ' · ' + escapeHtml(d.route) : '') + '</div>';
  /* 商品来源 + 可分享追踪链接(发给客户自查进度) */
  h += adminOrderLinksHtml(d, code);
  /* 接单 / 处理 / 完成 —— submitOrderAction() 会写回云端 D1 */
  h += actionBarHtml(d);
  h += '<div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap">'
    + '<button class="adm-btn small" onclick="wizAdminTrack(\'' + escapeHtml(code) + '\')">🔍 Track 查单</button>'
    + (phone ? '<button class="adm-btn small" style="background:#25D366;border-color:#25D366;color:#fff" onclick="window.open(\'https://wa.me/' + phone
        + '?text=' + encodeURIComponent('Hi! This is OKAD AFRICA about your shipment ' + code + '.') + '\',\'_blank\')">📲 WhatsApp</button>' : '')
    + '</div>';
  h += '</div>';
  return h;
}

async function loadCloudOrders(force){
  var box = document.getElementById('cloudOrderList');
  if(!box) return false;
  try{
    if(!_cloudOrdersCache || force){
      if(DB && !DB.cfg){ DB.init(); }
      if(!DB || !DB.cfg) throw new Error('Cloud DB not configured');
      _cloudOrdersCache = await DB.listAllOrders();
    }
    renderCloudOrders();
    return true;
  }catch(e){
    box.innerHTML = '<div style="padding:8px 0;color:#B91C1C">Cloud unavailable: ' + escapeHtml(String(e && e.message || e)) + '</div>';
    var c = document.getElementById('cloudOrderCount'); if(c) c.textContent = '(—)';
    return false;
  }
}

async function refreshCloudOrders(button){
  if(button && button.disabled) return;
  var label = button ? button.textContent : '';
  if(button){ button.disabled = true; button.textContent = '⏳ Refreshing…'; }
  var box = document.getElementById('cloudOrderList');
  if(box) box.innerHTML = '<div style="padding:8px 0;color:var(--mid)">Refreshing cloud orders…</div>';
  _cloudOrdersCache = null;
  var ok = await loadCloudOrders(true);
  if(button){ button.disabled = false; button.textContent = label || '🔄 Refresh from cloud'; }
  if(!ok) toast('Cloud refresh failed — see the message in the list', '#B91C1C', 3500);
}

function renderCloudOrders(){
  var box = document.getElementById('cloudOrderList');
  var cnt = document.getElementById('cloudOrderCount');
  var sel = document.getElementById('cloudOrderFilter');
  if(!box) return;
  var filter = sel ? sel.value : 'all';
  var localIds = {};
  try{ (getOrders() || []).forEach(function(o){ localIds[String(o.id || '').toUpperCase()] = 1; }); }catch(e){}

  var rows = (_cloudOrdersCache || []).map(cloudOrderUnpack).filter(function(d){
    var id = String(d.id || '').toUpperCase();
    if(!id || localIds[id]) return false;                 /* 本机已有 → 主列表已显示 */
    if(id.indexOf('INQ-') === 0) return false;            /* 代购单 → Assisted Purchase */
    if(d.source === 'wizard') return false;               /* 询价单 → WhatsApp Enquiries */
    if(String(d.status) === 'cfg' || id.indexOf('WH-') === 0) return false;
    return true;
  });
  var all = rows.length;
  if(filter === 'received') rows = rows.filter(cloudOrderHasNote);
  else if(filter === 'pending') rows = rows.filter(function(d){ return !cloudOrderHasNote(d); });
  rows.sort(function(a,b){ return cloudOrderTs(b) - cloudOrderTs(a); });

  if(cnt) cnt.textContent = '(' + rows.length + (filter === 'all' ? '' : ' / ' + all) + ')';
  if(!rows.length){
    box.innerHTML = '<div style="padding:8px 0;color:var(--mid)">No cloud orders in this view. Orders created on other devices appear here.</div>';
    return;
  }
  box.innerHTML = rows.map(cloudOrderCardHtml).join('');
}

function joColHead(icon, zh, en, sub, cls){
  return '<div class="jo-col-head ' + (cls||'') + '">'
    + '<div class="jo-col-ico">' + icon + '</div>'
    + '<div style="min-width:0"><div class="jo-col-zh">' + zh + ' <span class="jo-col-en">' + en + '</span></div>'
    + '<div class="jo-col-sub">' + sub + '</div></div></div>';
}
function renderOrdersAdmin(){
  var orders = getOrders();
  var h = '';


  /* ===== 统一 Job Order 双栏框架 =====
     左=自己下单(客户自助) · 右=OKAD 协助下单(代购) · 顶部=财务审核(跨栏待办)
     各区块内部 id / onclick / 异步加载全部原样保留,此处只做布局重排。 */
  h += '<style>'
    + '.jo-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;align-items:start}'
    + '.jo-col{min-width:0;display:flex;flex-direction:column;gap:12px}'
    + '.jo-col-head{display:flex;align-items:center;gap:10px;padding:12px 14px;border-radius:12px;border:1.5px solid}'
    + '.jo-head-self{background:linear-gradient(135deg,rgba(245,158,11,.13),rgba(245,158,11,.04));border-color:var(--orange)}'
    + '.jo-head-assist{background:linear-gradient(135deg,rgba(37,99,235,.13),rgba(37,99,235,.04));border-color:rgba(37,99,235,.45)}'
    + '.jo-col-ico{font-size:26px;line-height:1}'
    + '.jo-col-zh{font-size:14px;font-weight:900;color:var(--navy)}'
    + '.jo-col-en{font-size:10px;font-weight:700;color:var(--mid);letter-spacing:.5px}'
    + '.jo-col-sub{font-size:10.5px;color:var(--mid);margin-top:2px}'
    + '.jo-col .admin-sec{margin-bottom:0}'
    + '@media(max-width:900px){.jo-grid{grid-template-columns:1fr}}'
    + '</style>';

  /* ===== 全局搜索:本机 + 云端一起搜 =====
     运营反馈:客户在自己手机下的单,运营后台"本机订单"里搜不到。
     这个搜索框统一搜本机 + D1 云端,输入单号/邮箱/电话/商品都能命中。 */
  h += '<div class="admin-sec" style="background:rgba(37,99,235,.06);border:1.5px solid rgba(37,99,235,.35);border-radius:10px;padding:13px 14px;margin-bottom:14px">'
    + '<div class="admin-sec-title" style="color:var(--navy)">🔍 Search ALL orders (this device + cloud) · 搜索全部订单</div>'
    + '<div style="font-size:11px;color:var(--mid);margin:6px 0 9px">客户在自己手机下的单不在本机列表里 —— 用这个框按单号 / 邮箱 / 电话 / 商品搜索，会同时查云端。</div>'
    + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
    +   '<input id="adminGlobalSearch" class="adm-search" placeholder="Order no. / email / phone / product…" onkeydown="if(event.key===\'Enter\'){adminGlobalSearch();}" style="flex:1;min-width:220px">'
    +   '<button class="adm-btn small" style="background:var(--navy);color:#fff" onclick="adminGlobalSearch()">🔍 Search</button>'
    + '</div>'
    + '<div id="adminGlobalSearchResult" style="margin-top:10px"></div>'
    + '</div>';

  /* --- 顶部通栏:财务审核 --- */
  /* ===== 财务审核区(置顶) ===== */
  var pending = orders.filter(function(o){ return o.status === 'review_pending'; });
  if(pending.length){
    h += '<div class="admin-sec" style="background:rgba(245,158,11,.08);border:1.5px solid var(--orange);border-radius:10px;padding:14px;margin-bottom:14px">'
      + '<div class="admin-sec-title" style="color:var(--orange)">💰 Payment Reviews (' + pending.length + ' pending)</div>'
      + '<div style="font-size:11px;color:var(--mid);margin-bottom:10px">Approve to mark as Paid · Reject to ask customer to resubmit.</div>';
    pending.forEach(function(o){
      var payLabel = (o.paymentMethod||'').replace(/_/g, ' ');
      h += '<div class="ord-row" style="border-left:3px solid var(--orange);padding-left:10px">'
        + '<div class="ol">'
        +   '<div class="ord-no">' + o.id + '</div>'
        +   '<div class="ord-info">' + fmtDate(o.date) + ' · ' + (o.customer||'Guest') + ' · ' + payLabel + '</div>'
        + '</div>'
        + '<div class="or">'
        +   '<div class="ord-money">'
        +     '<div class="om-cell"><label>Amount</label><b>' + fmtMoney(o.quote) + '</b></div>'
        +     '<div class="om-cell" style="grid-column:span 2"><label>Ref</label><b>' + escapeHtml(String(o.paymentRef||'—')) + '</b></div>'
        +   '</div>'
        +   '<div class="ord-actions">'
        +     '<button class="adm-btn small" style="background:var(--green);color:#fff" onclick="approveReview(\'' + o.id + '\')">✓ Approve</button>'
        +     '<button class="adm-btn small" onclick="viewPaymentProof(\'' + o.id + '\')">📷 Screenshot</button>'
        +     '<button class="adm-btn small" style="background:#ef4444;color:#fff" onclick="rejectReview(\'' + o.id + '\')">✗ Reject</button>'
        +   '</div>'
        + '</div></div>';
    });
    h += '</div>';
  }

  /* --- 双栏 --- */
  h += '<div class="jo-grid">';

  /* ===== 左栏:自己下单 ===== */
  h += '<div class="jo-col">';
  h += joColHead('🛒', '自己下单', 'SELF SERVICE', '客户自助填单 / 发货 · 生成 OKAD 专属追踪码', 'jo-head-self');
  /* ===== ☁️ 云端订单(本机看不到的单):运营第一眼看到 ===== */
  h += '<div class="admin-sec" id="cloudOrderSection" style="background:rgba(11,31,58,.05);border:1.5px solid var(--navy);border-radius:10px;padding:14px;margin-bottom:14px">'
    + '<div class="admin-sec-title" style="color:var(--navy)">☁️ Cloud Orders 云端订单 <span id="cloudOrderCount" style="font-size:13px;color:var(--mid)">loading…</span></div>'
    + '<div style="font-size:11px;color:var(--mid);margin-bottom:9px;line-height:1.55">Orders created on other devices. ⏳ = customer has not uploaded the delivery note yet, not a confirmed cargo. Click 接单 to write the status straight back to the cloud.</div>'
    + '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:10px">'
    +   '<select id="cloudOrderFilter" onchange="renderCloudOrders()" style="padding:6px 9px;border:1px solid var(--border);border-radius:7px;font-size:11px;font-family:inherit;background:#fff">'
    +     '<option value="all">All 全部</option>'
    +     '<option value="received">✅ 已上传送货单(正式货)</option>'
    +     '<option value="pending">⏳ 未上传 / 待入仓</option>'
    +   '</select>'
    +   '<button class="adm-btn small" onclick="refreshCloudOrders(this)">🔄 Refresh from cloud</button>'
    + '</div>'
    + '<div id="cloudOrderList" style="font-size:12px;color:var(--mid)">Pulling from cloud…</div>'
    + '</div>';
  try{ setTimeout(function(){ loadCloudOrders(); }, 0); }catch(e){ console.warn('[cloud orders]', e); }

  /* ===== WhatsApp 询价单(向导页提交):云端 D1,运营第一眼看到 =====
     向导提交的单 source='wizard',字段结构与普通订单一致,
     所以复用同一套 order 对象,Admin 订单页/追踪页/状态机全部零改动。 */
  h += '<div class="admin-sec" id="wizLeadSection" style="background:rgba(245,158,11,.08);border:1.5px solid var(--orange);border-radius:10px;padding:14px;margin-bottom:14px">'
    + '<div class="admin-sec-title" style="color:var(--orange)">📲 WhatsApp Enquiries <span id="wizLeadCount" style="font-size:13px;color:var(--mid)">loading…</span></div>'
    + '<div style="font-size:11px;color:var(--mid);margin-bottom:8px;line-height:1.5">Customers who completed the 4-step enquiry form. Click a code to track, click WhatsApp to reply with their details pre-filled.</div>'
    + '<div id="wizLeadList" style="font-size:12px;color:var(--mid)">Pulling from cloud…</div>'
    + '</div>';
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      DB.listAllOrders().then(function(rows){
        var leads = (rows||[]).filter(function(r){
          if(!r || !r.id || String(r.id).indexOf('OKAD') !== 0) return false;
          /* 仓库地址页生成的「待入仓」占位单也以 OKAD 开头,但不是询价单,别混进这个看板 */
          try{ return wizLeadUnpack(r).source !== 'warehouse'; }catch(e){ return true; }
        });
        var box = document.getElementById('wizLeadList');
        var cnt = document.getElementById('wizLeadCount');
        if(!box) return;
        if(cnt) cnt.textContent = '(' + leads.length + ')';
        if(!leads.length){ box.innerHTML = '<div style="padding:8px 0;color:var(--mid)">No enquiries yet — share the Shipping Enquiry link with customers</div>'; return; }
        leads.sort(function(a,b){ return (b.createdTs||0) - (a.createdTs||0); });
        box.innerHTML = leads.map(wizLeadCardHtml).join('');
      }).catch(function(e){ console.warn('[wizard lead fetch]', e); });
    }
  }catch(e){ console.warn('[wizard lead section]', e); }

  h += '<div class="admin-sec"><div class="admin-sec-title"> Orders (Quote vs Cost vs Profit · Edit Status)</div>';
  orders.forEach(function(o){
    syncOrderTrackLog(o);
    var st = ORDER_STATUSES.indexOf(o.status) >= 0 ? o.status : 'Pending';
    var opts = ORDER_STATUSES.map(function(s){
      return '<option value="' + s + '"' + (s === st ? ' selected' : '') + '>' + s + '</option>';
    }).join('');
    /* 追踪里程碑：已推的置灰，后台点一下即写 trackLog */
    var msDone = {};
    /* 过滤已废弃节点，否则历史单的 confirmed/arrived 会让 x/6 计数失真 */
    (o.trackLog||[]).forEach(function(l){
      if(l && l.key && TRACK_STEPS_RETIRED.indexOf(l.key) < 0) msDone[l.key] = true;
    });
    var msOpts = '<option value="">' + escapeHtml(T('tk_push_ms')) + '</option>';
    TRACK_STEPS.forEach(function(s){
      msOpts += '<option value="' + s.key + '"' + (msDone[s.key] ? ' disabled' : '') + '>'
        + s.icon + ' ' + escapeHtml(trackStepLabel(s.key)) + (msDone[s.key] ? ' ✓' : '') + '</option>';
    });
    var doneCount = Object.keys(msDone).length;
    h += '<div class="ord-row" data-oid="' + o.id + '"><div class="ol">'
      + '<div class="ord-no">' + o.id + '</div>'
      + '<div class="ord-info">' + fmtDate(o.date) + ' · ' + o.route + ' · ' + o.method
      + ' · ' + o.wt + 'kg/' + o.vol + 'CBM · ' + (o.customer||'Guest') + '</div>'
      + adminFollowupMetaHtml('ordinary-order', o.id, adminFollowupSource('ordinary-order', o), o.createdAt || o.createdTs || o.date)
      + '<div class="ord-actions">'
      +   '<span style="font-size:10px;color:var(--mid);font-weight:700">🚢 ' + doneCount + '/' + TRACK_STEPS.length + '</span>'
      +   '<select id="msSel_' + o.id + '" class="ord-status-sel" style="max-width:170px" onchange="advanceOrderStep(\'' + o.id + '\', this.value)">' + msOpts + '</select>'
      +   (doneCount ? '<button class="adm-btn small" onclick="clearOrderMilestones(\'' + o.id + '\')">↺</button>' : '')
      + '</div>'
      + '</div><div class="or">'
      + '<div class="ord-money">'
      +   '<div class="om-cell"><label>Quote</label><b>' + fmtMoney(o.quote) + '</b></div>'
      +   '<div class="om-cell"><label>Cost</label><b>' + fmtMoney(o.cost) + '</b></div>'
      +   '<div class="om-cell profit"><label>Profit</label><b>+' + fmtMoney(o.profit) + '</b></div>'
      + '</div>'
      + '<div class="ord-status-wrap">'
      + '<span class="st-badge ' + (STATUS_BADGE_CLS[st]||'') + '">' + st + '</span>'
      + '<select class="ord-status-sel" onchange="updateOrderStatus(\'' + o.id + '\', this.value)">'
      + opts
      + '</select>'
      + '</div>'
      + adminOrderLinksHtml(o, o.id)
      + rcptAdminBlock(o)
      + '</div></div>';
  });
  h += '</div>';
  h += '</div><!-- /左栏 -->';

  /* ===== 右栏:OKAD 协助下单 ===== */
  h += '<div class="jo-col">';
  h += joColHead('🤝', 'OKAD 协助下单', 'ASSISTED', 'OKAD 代采购 · INQ- 询价单 · 7% 服务费', 'jo-head-assist');
  /* ===== 代购闭环看板(云端 D1): lead → contacted → quoted → purchased → shipped → done ===== */
  h += '<div class="admin-sec" id="leadSection" style="background:rgba(37,99,235,.06);border:1.5px solid rgba(37,99,235,.25);border-radius:10px;padding:14px;margin-bottom:14px">'
    + '<div class="admin-sec-title" style="color:var(--navy)">🤝 Assisted Purchase <span id="leadCount" style="font-size:13px;color:var(--mid)">loading…</span></div>'
    + '<div style="font-size:11px;color:var(--mid);margin-bottom:8px;line-height:1.5">New → WhatsApp customer → quote (7% fee, min GH₵58) → purchased → shipped → done</div>'
    + '<div id="leadList" style="font-size:12px;color:var(--mid)">Pulling from cloud…</div>'
    + '<div style="display:flex;gap:6px;margin-top:10px"><button class="adm-btn small" onclick="exportAssistCSV()">📥 Export Assisted CSV</button></div>'
    + '</div>';
  /* 异步拉 D1 lead 订单 */
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      DB.listAllOrders().then(function(rows){
        var leads = (rows||[]).filter(function(r){ return r && r.id && (String(r.id).indexOf('INQ-') === 0 || r.status === 'lead'); });
        var box = document.getElementById('leadList');
        var cnt = document.getElementById('leadCount');
        if(!box) return;
        if(cnt) cnt.textContent = '(' + leads.length + ')';
        if(!leads.length){ box.innerHTML = '<div style="padding:8px 0;color:var(--mid)">No assisted purchase requests yet</div>'; return; }
        /* 未完成的排前面,按时间倒序 */
        leads.sort(function(a,b){ return (assistStepIdx((assistUnpack(a).status)) === 5 ? 1 : 0) - (assistStepIdx((assistUnpack(b).status)) === 5 ? 1 : 0) || (b.createdTs||0) - (a.createdTs||0); });
        box.innerHTML = leads.map(assistCardHtml).join('');
      }).catch(function(e){ console.warn('[lead fetch]', e); });
    }
  }catch(e){ console.warn('[lead section]', e); }


  h += '</div><!-- /右栏 -->';
  h += '</div><!-- /jo-grid -->';

  return h;
}

/* ===== 全局搜索:本机 + 云端一起搜（运营找不到客户下的单时的统一入口）===== */
async function adminGlobalSearch(){
  var box = document.getElementById('adminGlobalSearch');
  var out = document.getElementById('adminGlobalSearchResult');
  if(!box || !out) return;
  var q = String(box.value || '').trim().toLowerCase();
  if(!q){ out.innerHTML = '<div style="font-size:11px;color:var(--mid)">Enter a keyword to search.</div>'; return; }
  out.innerHTML = '<div style="font-size:11px;color:var(--mid)">Searching this device + cloud…</div>';

  /* 本机 */
  var local = [];
  try{ local = (getOrders() || []).filter(function(o){
    return o && [o.id,o.email,o.phone,o.customer,o.product].some(function(v){ return String(v||'').toLowerCase().indexOf(q) >= 0; });
  }); }catch(e){}

  /* 云端 D1 —— 双保险:
     ① 看起来像订单号(OKAD 开头)时,先按 id 精确查云端(GetOrderById),不受"扫全表/排序/条数"影响;
     ② 再扫全表做字段匹配(邮箱/电话/商品)。
     任何一步失败都要显式记录,不能静默吞掉后误报"没找到"(客户手机下的单就在云端)。 */
  var cloud = [];
  var cloudErr = null;
  var cloudTried = false;
  try{
    if(DB && !DB.cfg){ DB.init(); }
    if(DB && DB.cfg){
      cloudTried = true;
      /* ① 订单号精确查 */
      if(/^okad/i.test(q) && typeof DB.getOrderById === 'function'){
        try{
          var one = await DB.getOrderById(q.toUpperCase());
          if(one) cloud.push(one);
        }catch(e1){ console.warn('[global search by id]', e1); }
      }
      /* ② 全表字段匹配 */
      var rows = await DB.listAllOrders();
      var seenC = {}; cloud.forEach(function(o){ seenC[String(o.id).toUpperCase()] = 1; });
      (rows || []).forEach(function(o){
        if(!o) return;
        if(seenC[String(o.id||'').toUpperCase()]) return;
        if([o.id,o.email,o.phone,o.name,o.customer,o.product,o.notes].some(function(v){ return String(v||'').toLowerCase().indexOf(q) >= 0; })){
          cloud.push(o);
          seenC[String(o.id||'').toUpperCase()] = 1;
        }
      });
    }
  }catch(e){ cloudErr = e; console.warn('[global search cloud]', e); }

  /* 合并去重(云端为准) */
  var seen = {}, all = [];
  cloud.concat(local).forEach(function(o){
    if(!o || !o.id || seen[o.id]) return;
    seen[o.id] = 1;
    all.push(o);
  });

  if(!all.length){
    /* 云端没查成功 ≠ 没这单。给出可操作的提示,别再误报"没找到"。 */
    if(cloudErr || !cloudTried){
      out.innerHTML = '<div style="font-size:11.5px;color:#b91c1c">⚠️ 云端连接失败，暂时无法确认是否有单。'
        + '请检查网络后点右上角 <b>Refresh from cloud</b> 重试，或稍后再搜。</div>';
    } else {
      out.innerHTML = '<div style="font-size:11.5px;color:#b91c1c">❌ 本机和云端都没有匹配的单。请确认单号是否完整（如 OKAD81863305）。</div>';
    }
    return;
  }

  var h = '<div style="font-size:11px;color:var(--mid);margin-bottom:7px">找到 ' + all.length + ' 单：</div>';
  all.slice(0,30).forEach(function(o){
    var src = o.source === 'wizard' ? 'WhatsApp Enquiry' : (o.source === 'warehouse' ? 'Warehouse code' : (o.id && String(o.id).indexOf('INQ-')===0 ? 'Assisted' : 'Order'));
    var est = (o.notes && String(o.notes).indexOf('kg_est') >= 0) ? ' · ⚠️ wt estimated' : '';
    h += '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--line);border-radius:8px;margin-bottom:6px;background:#fff">'
      +   '<div style="min-width:0;flex:1">'
      +     '<div style="font-weight:800;font-size:12px">'+ escapeHtml(String(o.id||'')) +' <span style="font-size:10px;color:var(--mid);font-weight:600">['+ src +']</span></div>'
      +     '<div style="font-size:10.5px;color:var(--mid)">'+ escapeHtml(String(o.product||'')) +' · '+ escapeHtml(String(o.email||o.phone||'')) +' · '+(o.status||'')+ est +'</div>'
      +   '</div>'
      +   '<button class="adm-btn small" onclick="showPage(\'trackPage\');setTimeout(function(){var i=document.getElementById(\'trackInput\');if(i){i.value=\''+escapeHtml(String(o.id||''))+'\';doTrack();}},260)">🔍 Track</button>'
      + '</div>';
  });
  out.innerHTML = h;
}

/* ===== 代购闭环: 状态机 + WhatsApp + 7% 服务费 ===== */
var ASSIST_STEPS = [
  {k:'lead',      label:'New',       emoji:'🆕', btn:'📞 Contact customer'},
  {k:'contacted', label:'Contacted', emoji:'💬', btn:'📋 Send quote'},
  {k:'quoted',    label:'Quoted',    emoji:'📋', btn:'🛒 Mark purchased'},
  {k:'purchased', label:'Purchased', emoji:'🛒', btn:'🚢 Mark shipped'},
  {k:'shipped',   label:'Shipped',   emoji:'🚢', btn:'✅ Mark done'},
  {k:'done',      label:'Done',      emoji:'✅', btn:''}
];
/* 云端行 → 订单对象: notes 残缺时用行字段回填, 绝不覆盖成空壳 */
function assistUnpack(row){
  var d = {};
  try{ d = (row && row.notes && typeof row.notes === 'string') ? JSON.parse(row.notes) : {}; }catch(e){ d = {}; }
  if(!d || typeof d !== 'object') d = {};
  adminSetRawCreatedAt(d, (row && (row.createdTs || row.created_at)) || d.createdAt || d.createdTs || d.date || null);
  if(!d.id) d.id = row.id || '';
  if(!d.title) d.title = row.product || '';
  if(!d.customer) d.customer = row.name || '';
  if(!d.email) d.email = row.email || '';
  if(!d.qty) d.qty = row.qty || 1;
  if(!d.createdAt) d.createdAt = row.createdTs || Date.now();
  if(!d.status) d.status = row.status || 'lead';
  if(!d.type) d.type = 'okad_assisted';
  return d;
}
function assistStepIdx(st){ var i = 0; ASSIST_STEPS.forEach(function(s,n){ if(s.k === String(st)) i = n; }); return i; }

/* ===== 后台:WhatsApp 询价单卡片 =====
   云端行 → notes JSON 还原完整订单(waPhone/phone/wt/vol/quote/source 都在里面) */
function wizLeadUnpack(row){
  var d = {};
  try{ d = (row && row.notes && typeof row.notes === 'string') ? JSON.parse(row.notes) : {}; }catch(e){ d = {}; }
  if(!d || typeof d !== 'object') d = {};
  if(!d.id) d.id = row.id || '';
  adminSetRawCreatedAt(d, (row && (row.createdTs || row.created_at)) || d.createdAt || d.createdTs || d.date || null);
  if(!d.product && row.product) d.product = row.product;
  if(!d.phone && !d.waPhone) d.phone = row.phone || '';
  if(!d.route && row.route) d.route = row.route;
  if(!d.method && row.method) d.method = row.method;
  if(!d.status && row.status) d.status = row.status;
  if(!d.quote && row.total) d.quote = row.total;
  if(!d.date) d.date = row.createdTs || Date.now();
  return d;
}

function wizLeadCardHtml(row){
  var d = wizLeadUnpack(row);
  var phone = String(d.waPhone || d.phone || '').replace(/[^\d]/g, '');
  var code = String(d.id || '');
  var h = '';
  h += '<div style="background:#fff;border:1px solid var(--border);border-left:3px solid var(--orange);border-radius:10px;padding:12px;margin-bottom:9px">';
  h += '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:baseline">';
  h += '<div style="font-size:13px;font-weight:800;color:var(--navy)">' + escapeHtml(d.product || '—') + '</div>';
  h += '</div>';
  h += adminFollowupMetaHtml('whatsapp-enquiry', code, adminFollowupSource('whatsapp-enquiry', d), d._adminCreatedAtRaw);
  h += '<div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:7px;font-size:11.5px;color:var(--mid)">';
  h += '<span><b style="color:var(--navy)">Code:</b> <code style="font-size:10.5px;color:var(--orange)">' + escapeHtml(code) + '</code></span>';
  h += '<span><b style="color:var(--navy)">Qty:</b> ' + fmtNum(d.qty || 0, 0) + ' pcs</span>';
  h += '<span><b style="color:var(--navy)">Wt:</b> ' + fmtNum(d.wt || 0, (d.wt||0) < 10 ? 2 : 0) + ' kg</span>';
  h += '<span><b style="color:var(--navy)">Vol:</b> ' + fmtNum(d.vol || 0, (d.vol||0) < 1 ? 3 : 2) + ' m³</span>';
  h += '<span><b style="color:var(--navy)">Route:</b> ' + escapeHtml(d.route || '—') + '</span>';
  h += '<span><b style="color:var(--navy)">Est:</b> ' + fmtMoney(fmtNum(d.quote || 0, 0)) + '</span>';
  h += '</div>';
  if(d.notes || d.note){
    h += '<div style="font-size:11px;color:var(--mid);margin-top:6px;font-style:italic">📝 ' + escapeHtml(String(d.notes || d.note).slice(0,200)) + '</div>';
  }
  /* 🔗 链接区：商品来源(采购用) + 可分享追踪链接(发给客户) */
  h += adminOrderLinksHtml(d, code);
  /* 回执区：云端单的回执图片 / 当前位置 / 一键要回执 —— 与普通订单共用同一块渲染 */
  h += rcptAdminBlock(d);
  h += '<div style="display:flex;gap:6px;margin-top:9px;flex-wrap:wrap">';
  if(phone){
    var waMsg = 'Hi! This is OKAD AFRICA about your enquiry ' + code +
                (d.product ? ' (' + d.product + ')' : '') + '.';
    h += '<button class="adm-btn small" style="background:#25D366;border-color:#25D366;color:#fff" onclick="window.open(\'https://wa.me/' + phone + '?text=' + encodeURIComponent(waMsg) + '\',\'_blank\')">📲 WhatsApp</button>';
  }
  h += '<button class="adm-btn small" onclick="wizAdminTrack(\'' + escapeHtml(code) + '\')">🔍 Track</button>';
  h += '</div>';
  h += '</div>';
  return h;
}

/* 后台点"Track" → 直接查这单并跳转追踪页 */
function wizAdminTrack(code){
  if(!code) return;
  var inp = document.getElementById('trackInput');
  if(inp) inp.value = code;
  /* 后台面板真实 id 是 adminPanel（不是 adminOverlay）——用错 id 关不掉面板,
     追踪页会被 .admin-overlay(10003) 整层盖住,看起来像"点了没反应"。 */
  closeAdmin();
  showPage('trackPage');
  setTimeout(function(){ try{ doTrack(); }catch(e){} }, 250);
}
function assistCardHtml(row){
  var d = assistUnpack(row);
  var code = String(d.id || '');
  var idx = assistStepIdx(d.status), step = ASSIST_STEPS[idx] || ASSIST_STEPS[0], next = ASSIST_STEPS[idx+1];
  var phone = String(d.phone||''), email = String(d.email||'');
  var contact = phone || email || '';
  var goods = Number(d.goodsAmount||0);
  var pct = Number(d.serviceFeePct||0) || Math.round(OKAD_SVC_PCT * 100);
  var fee = Number(d.serviceFee||0) || Math.max(goods * pct / 100, OKAD_SVC_MIN);
  var total = Number(d.totalUSD||0) || (goods + fee);
  var isMail = contact.indexOf('@') > -1;
  var trackUrl = (/^INQ-/i.test(String(d.id||''))) ? trackShareUrl(d.id) : '';
  var talk = 'Hi ' + (d.customer||'there') + ', this is OKAD Africa.\n'
    + 'Order: ' + (d.id||'') + '\n'
    + 'Your request: ' + (d.title||'product') + ' x' + (d.qty||1) + '\n'
    + (d.status === 'lead' ? 'We received it and are verifying the China supplier - confirmed quote within 24-48h.'
      : d.status === 'quoted' ? 'Your quote: goods ' + fmtMoney(goods.toFixed(2)) + ' + OKAD service fee ' + pct + '% ' + fmtMoney(fee.toFixed(2)) + ' = ' + fmtMoney(total.toFixed(2)) + '.\nPayment: we will send the official Mobile Money / bank / USDT details on WhatsApp after you confirm. Never pay to public numbers.\nPlease confirm to proceed.'
      : d.status === 'purchased' ? 'Your item has been purchased. We will ship it to our Ghana warehouse soon.'
      : d.status === 'shipped' ? 'Your item has shipped. We will update you when it arrives at our warehouse.'
      : d.status === 'done' ? 'Done! Your goods are ready. Thank you for using OKAD.'
      : 'Status update: ' + step.label + '.')
    + (trackUrl ? '\n\nTrack your order anytime: ' + trackUrl : '');
  var href = !contact ? '' : (isMail ? 'mailto:' + contact + '?subject=' + encodeURIComponent('OKAD update: ' + d.id) + '&body=' + encodeURIComponent(talk) : 'https://wa.me/' + contact.replace(/\D/g,'') + '?text=' + encodeURIComponent(talk));
  var h = '<div class="ord-row" data-oid="' + escapeHtml(d.id) + '" style="border-left:3px solid var(--blue);padding-left:10px;margin-bottom:10px">';
  h += '<div class="ol">';
  h += '<div class="ord-no">' + escapeHtml(d.id) + ' <span style="font-size:10px;background:' + (d.status==='done'?'var(--green)':'var(--navy)') + ';color:#fff;padding:1px 6px;border-radius:4px;font-weight:700">' + step.emoji + ' ' + step.label + '</span></div>';
  h += '<div class="ord-info">' + escapeHtml(d.title||'Product') + ' · qty ' + (d.qty||1) + ' · ' + escapeHtml(d.customer||'Guest') + (d.isGuest?' <span style="font-size:9px;background:var(--orange);color:#000;padding:1px 5px;border-radius:4px;font-weight:700">GUEST</span>':'') + '</div>';
  h += adminFollowupMetaHtml('assisted', d.id, adminFollowupSource('assisted', d), d._adminCreatedAtRaw);
  if(d.note) h += '<div class="ord-info" style="font-size:11px;color:var(--mid);margin-top:3px">' + escapeHtml(String(d.note)).slice(0,120) + '</div>';
  if((d.qty||1) >= 10) h += '<div class="ord-info" style="font-size:10px;color:var(--orange);margin-top:3px">💡 Bulk order (qty ' + (d.qty||1) + ') — consider 5% rate</div>';
  h += '</div><div class="or">';
  /* 联系人单独一行,不和金额/按钮挤在一起 */
  h += '<div class="ord-info" style="word-break:break-all">' + (contact ? '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener" style="color:var(--blue)">' + escapeHtml(contact) + '</a>' : '<span style="color:#ef4444">no contact</span>') + '</div>';
  /* 金额三列:货物 / 服务费 / 合计 */
  h += '<div class="ord-money">';
  h += '<div class="om-cell"><label>Goods</label><b>' + fmtMoney(goods.toFixed(2)) + '</b></div>';
  h += '<div class="om-cell"><label>Fee ' + pct + '%</label><b>' + fmtMoney(fee.toFixed(2)) + '</b></div>';
  h += '<div class="om-cell profit"><label>Total</label><b>' + fmtMoney(total.toFixed(2)) + '</b></div>';
  h += '</div>';
  /* 操作按钮:整行自动换行 */
  h += '<div class="ord-actions">';
  if(!isMail && contact) h += '<a class="adm-btn small" style="background:#25D366;color:#fff" href="' + escapeHtml(href) + '" target="_blank" rel="noopener">💬 WhatsApp</a>';
  if(d.url) h += '<a class="adm-btn small" href="' + escapeHtml(d.url) + '" target="_blank" rel="noopener">🔗 Source</a>';
  h += '<input id="goods_' + escapeHtml(d.id) + '" type="number" min="0" step="0.01" placeholder="Goods $" value="' + (goods||'') + '" style="width:88px;padding:5px 6px;border:1px solid var(--brd);border-radius:6px;font-family:inherit;font-size:11px;background:#0F1A30;color:#fff">';
  h += '<select id="rate_' + escapeHtml(d.id) + '" class="ord-status-sel" style="max-width:72px" title="Service fee rate">';
  [7,5,3].forEach(function(pp){ h += '<option value="' + pp + '"' + (pp === pct ? ' selected' : '') + '>' + pp + '%</option>'; });
  h += '</select>';
  h += '<button class="adm-btn small" onclick="saveAssistGoods(\'' + escapeHtml(d.id) + '\')">💾 Quote</button>';
  if(next) h += '<button class="adm-btn small" style="background:var(--green);color:#fff" onclick="advanceAssist(\'' + escapeHtml(d.id) + '\')">' + next.btn + '</button>';
  h += '</div>';
  /* 状态下拉独立一行 */
  h += '<div class="ord-status-wrap">';
  h += '<select class="ord-status-sel" onchange="setAssistStatus(\'' + escapeHtml(d.id) + '\',this.value)">';
  ASSIST_STEPS.forEach(function(s2){ h += '<option value="' + s2.k + '"' + (s2.k === d.status ? ' selected' : '') + '>' + s2.emoji + ' ' + s2.label + '</option>'; });
  h += '</select>';
  h += '</div>';
  /* 采购链接 + 可分享追踪链接(发给客户自助查进度) —— 与云端订单/询价单共用同一块渲染 */
  h += adminOrderLinksHtml(d, code);
  return h;
}
/* 局部更新: 先 GET 原行 → 合并 patch → 整行覆盖(保留全部原始字段) */
async function updateAssistOrder(orderId, patch){
  if(!orderId) return false;
  if(DB && !DB.cfg){ DB.init(); }
  if(!DB || !DB.cfg){ toast('DB not ready', '#ef4444'); return false; }
  /* 老 Worker 的 GET 忽略 id=eq. 过滤(返回全表), 必须拉全表后本地匹配 */
  var rows = await DB.listAllOrders();
  var row = (rows||[]).filter(function(x){ return x && x.id === orderId; })[0] || null;
  if(!row){ toast('Lead not found in cloud', '#ef4444'); return false; }
  var d = assistUnpack(row);
  Object.keys(patch||{}).forEach(function(k){ d[k] = patch[k]; });
  d.statusUpdatedAt = Date.now();
  return await DB.createOrder(d);
}
async function setAssistStatus(id, status){
  if(!id || !status) return;
  var ok = await updateAssistOrder(id, {status: status});
  if(ok){
    var lbl = ASSIST_STEPS.filter(function(s){ return s.k === status; })[0];
    toast('✓ ' + (lbl ? lbl.emoji + ' ' + lbl.label : status) + ' · 点 💬 WhatsApp 发通知给客户', 'var(--green)', 5000);
    renderOrdersAdmin();
    /* 已报价/已采购 等关键节点:滚动到该卡片并高亮 WhatsApp 按钮,提醒运营发通知 */
    setTimeout(function(){
      try{
        var card = document.querySelector('.ord-row[data-oid="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
        if(card){
          card.scrollIntoView({block:'center', behavior:'smooth'});
          var wa = card.querySelector('a[href*="wa.me"]');
          if(wa){ wa.style.outline='2px solid #25D366'; wa.style.outlineOffset='2px';
            setTimeout(function(){ wa.style.outline=''; wa.style.outlineOffset=''; }, 4000); }
        }
      }catch(e){}
    }, 350);
  }
  else toast('Update failed, please retry', '#ef4444');
}
async function advanceAssist(id){
  if(!id) return;
  if(DB && !DB.cfg){ DB.init(); }
  if(!DB || !DB.cfg){ toast('DB not ready','#ef4444'); return; }
  var rows = await DB.listAllOrders();
  var row = (rows||[]).filter(function(x){ return x && x.id === id; })[0] || null;
  if(!row){ toast('Lead not found','#ef4444'); return; }
  var d = assistUnpack(row);
  var next = ASSIST_STEPS[assistStepIdx(d.status) + 1];
  if(!next){ toast('Already done','var(--navy)'); return; }
  if(next.k === 'quoted' && !Number(d.goodsAmount||0)){ toast('Enter goods amount and click 💾 Quote first','#ef4444'); return; }
  await setAssistStatus(id, next.k);
}
/* 存货值 + 自动算 7% 服务费(最低 GH₵58) */
async function saveAssistGoods(id){
  var el = document.getElementById('goods_' + id);
  var goods = parseFloat(el ? el.value : 0) || 0;
  if(goods <= 0){ toast('Enter the goods amount first', '#ef4444'); return; }
  var rEl = document.getElementById('rate_' + id);
  var pct = parseFloat(rEl ? rEl.value : 0) || Math.round(OKAD_SVC_PCT * 100);
  var fee = Math.max(goods * pct / 100, OKAD_SVC_MIN);   /* 费率可选, 但保留最低 GH₵58 */
  var ok = await updateAssistOrder(id, {goodsAmount: goods, serviceFeePct: pct, serviceFee: Number(fee.toFixed(2)), totalUSD: Number((goods+fee).toFixed(2)), status: 'quoted'});
  if(ok){ toast('✓ Quoted: goods ' + fmtMoney(goods.toFixed(2)) + ' + ' + pct + '% fee ' + fmtMoney(fee.toFixed(2)) + ' = ' + fmtMoney((goods+fee)).toFixed(2), 'var(--green)'); renderOrdersAdmin(); }
  else toast('Save failed', '#ef4444');
}
/* 导出代购单 CSV(含服务费) */
async function exportAssistCSV(){
  if(DB && !DB.cfg){ DB.init(); }
  if(!DB || !DB.cfg){ toast('DB not ready','#ef4444'); return; }
  var rows = await DB.listAllOrders();
  var list = (rows||[]).filter(function(r){ return r && r.id && String(r.id).indexOf('INQ-') === 0; });
  if(!list.length){ toast('No assisted purchase requests yet', 'var(--navy)'); return; }
  var csv = 'ID,Date,Customer,Contact,Product,Qty,Goods USD,Fee Pct,Service Fee USD,Total USD,Status\n';
  list.forEach(function(r){
    var d = assistUnpack(r);
    var goods = Number(d.goodsAmount||0), fee = Number(d.serviceFee||0) || calcSvcFee(goods);
    var total = Number(d.totalUSD||0) || (goods+fee);
    var dt = new Date(d.createdAt||Date.now()).toISOString().slice(0,10);
    csv += [d.id, dt, d.customer||'', d.phone||d.email||'', String(d.title||'').replace(/,/g,' '), d.qty||1, goods.toFixed(2), (d.serviceFeePct||Math.round(OKAD_SVC_PCT*100)) + '%', fee.toFixed(2), total.toFixed(2), d.status||'lead'].join(',') + '\n';
  });
  downloadCSV('okad_assisted_purchase.csv', csv);
  toast('✓ Exported ' + list.length + ' requests', 'var(--green)');
}
async function updateOrderStatus(orderId, newStatus){
  /* ★ 本机优先 + 云端兜底(客户手机端下的单只存在于 D1) */
  var o = await adminFindOrder(orderId);
  if(!o){ toast('Order not found', '#ef4444'); return; }
  var old = o.status || 'Pending';
  o.status = newStatus;
  o.statusUpdatedAt = new Date().toISOString();
  if(newStatus === 'Paid' && !o.paidAt) o.paidAt = new Date().toISOString();
  /* 状态推进 → 自动补齐隐含里程碑，追踪页立即可见 */
  syncOrderTrackLog(o);

  /* 本机有就同步写本机 */
  try{
    var arr = getOrders() || [];
    for(var i=0;i<arr.length;i++){
      if(arr[i] && String(arr[i].id) === String(orderId)){
        arr[i].status = newStatus;
        arr[i].statusUpdatedAt = o.statusUpdatedAt;
        if(o.paidAt) arr[i].paidAt = o.paidAt;
        arr[i].trackLog = o.trackLog;
        saveOrders(arr); break;
      }
    }
  }catch(e){}

  /* 云端同步（原先只改本地，跨设备看不到） */
  var cloud = false;
  try{
    if(DB && !DB.cfg) DB.init();
    if(DB && DB.cfg){
      cloud = await DB.mutateOrder(orderId, function(x){
        x.status = newStatus;
        x.statusUpdatedAt = o.statusUpdatedAt;
        if(o.paidAt) x.paidAt = o.paidAt;
        x.trackLog = o.trackLog;
      });
    }
  }catch(e){ console.warn('[status cloud]', e); }
  toast('✓ ' + orderId + ' · ' + old + ' → ' + newStatus + (cloud ? ' · ☁ synced' : ''), 'var(--green)');
  /* 只刷新状态徽章，不重渲染（保留滚动位置） */
  var row = document.querySelector('.ord-row[data-oid="' + orderId + '"]');
  if(row){
    var badge = row.querySelector('.st-badge');
    if(badge){
      badge.className = 'st-badge ' + (STATUS_BADGE_CLS[newStatus]||'');
      badge.textContent = newStatus;
      badge.classList.add('flash');
      setTimeout(function(){ badge.classList.remove('flash'); }, 1200);
      }
  }
}

/* ===== 财务审核 ===== */
async function approveReview(orderId){
  if(!confirm('Approve ' + orderId + ' ?\nMark as Paid and notify customer.')) return;
  var o = await adminFindOrder(orderId);
  if(!o){ toast('Order not found', '#ef4444'); return; }
  o.status = 'Paid';
  o.paidAt = new Date().toISOString();
  o.reviewedBy = 'finance';
  o.reviewedAt = new Date().toISOString();
  o.reviewNote = '';
  if(o.flags) { o.flags.rejected = false; }
  syncOrderTrackLog(o);
  try{
    var arr = getOrders() || [];
    for(var i=0;i<arr.length;i++){
      if(arr[i] && String(arr[i].id) === String(orderId)){
        arr[i].status = 'Paid'; arr[i].paidAt = o.paidAt;
        arr[i].reviewedBy = o.reviewedBy; arr[i].reviewedAt = o.reviewedAt;
        arr[i].trackLog = o.trackLog;
        saveOrders(arr); break;
      }
    }
  }catch(e){}
  var cloud = false;
  try{
    if(DB && !DB.cfg) DB.init();
    if(DB && DB.cfg){
      cloud = await DB.mutateOrder(orderId, function(x){
        x.status = 'Paid'; x.paidAt = o.paidAt;
        x.reviewedBy = o.reviewedBy; x.reviewedAt = o.reviewedAt;
        x.statusUpdatedAt = o.paidAt;
        x.trackLog = o.trackLog;
      });
    }
  }catch(e){ console.warn('[approve cloud]', e); }
  track('payment_approved', { order_id: orderId });
  toast('✓ ' + orderId + ' approved · marked Paid' + (cloud ? ' · ☁ synced' : ''), 'var(--green)');
  /* 刷新后台 */
  var body = document.getElementById('adminBody');
  if(body) body.innerHTML = renderOrdersAdmin();
}

async function rejectReview(orderId){
  var note = prompt('Optional note to customer (will be shown):', '');
  if(note === null) return;
  var o = await adminFindOrder(orderId);
  if(!o){ toast('Order not found', '#ef4444'); return; }
  /* status 保持 review_pending,加 rejected flag */
  o.flags = o.flags || {};
  o.flags.rejected = true;
  o.flags.rejectedAt = new Date().toISOString();
  o.flags.rejectedNote = note || '';
  o.reviewedBy = 'finance';
  o.reviewedAt = new Date().toISOString();
  try{
    var arr = getOrders() || [];
    for(var i=0;i<arr.length;i++){
      if(arr[i] && String(arr[i].id) === String(orderId)){
        arr[i].flags = o.flags;
        arr[i].reviewedBy = o.reviewedBy; arr[i].reviewedAt = o.reviewedAt;
        saveOrders(arr); break;
      }
    }
  }catch(e){}
  try{
    if(DB && !DB.cfg) DB.init();
    if(DB && DB.cfg){
      await DB.mutateOrder(orderId, function(x){
        x.flags = o.flags; x.reviewedBy = o.reviewedBy; x.reviewedAt = o.reviewedAt;
      });
    }
  }catch(e){ console.warn('[reject cloud]', e); }
  track('payment_rejected', { order_id: orderId, note: note });
  toast('✓ ' + orderId + ' · customer notified to resubmit', 'var(--orange)');
  var body = document.getElementById('adminBody');
  if(body) body.innerHTML = renderOrdersAdmin();
}

function viewPaymentProof(orderId){
  var o = getOrders().find(function(x){ return x.id === orderId; });
  if(!o){ toast('Order not found', '#ef4444'); return; }
  var html = '<div style="padding:14px;max-width:520px">';
  html += '<div style="font-weight:700;margin-bottom:6px">' + orderId + ' · ' + (o.customer||'Guest') + '</div>';
  html += '<div style="font-size:11px;color:var(--mid);margin-bottom:10px">Ref: ' + (o.paymentRef||'—') + ' · ' + fmtDate(o.paymentSubmittedAt||o.date) + '</div>';
  if(o.paymentProof){
    html += '<img src="' + o.paymentProof + '" alt="Payment proof 付款凭证" style="width:100%;border-radius:8px;background:#fff">';
  } else {
    html += '<div style="padding:30px;text-align:center;color:var(--mid);background:#f3f4f6;border-radius:8px">No screenshot uploaded</div>';
  }
  html += '<div style="display:flex;gap:8px;margin-top:14px">';
  html += '<button class="btn-primary" style="background:var(--green)" onclick="approveReview(\'' + orderId + '\');closeModal(\'proofModal\')">✓ Approve</button>';
  html += '<button class="btn-primary" style="background:#ef4444" onclick="rejectReview(\'' + orderId + '\');closeModal(\'proofModal\')">✗ Reject</button>';
  html += '<button class="btn-primary" style="background:#6B7280" onclick="closeModal(\'proofModal\')">Close</button>';
  html += '</div></div>';
  /* 用通用 modal。后台面板 .admin-overlay 是 10003,这里原来写死 999 会被整层盖住,
     与 okadModal() 同规则取 10007(见文件顶部「全局 z-index 层级表」)。
     另外:closeModal() 只移除 show class、不删 DOM,而这里每次都新建同 id 节点,
     重复打开会堆积 → getElementById 拿到旧节点,第二次点「📷 Screenshot」关不掉。
     先清掉旧节点,保证 DOM 里始终只有一个 #proofModal。 */
  var oldProof = document.getElementById('proofModal');
  if(oldProof && oldProof.parentNode) oldProof.parentNode.removeChild(oldProof);
  var modal = document.createElement('div');
  modal.className = 'modal-overlay show';
  modal.id = 'proofModal';
  modal.style.zIndex = 10007;
  modal.innerHTML = '<div class="modal-card" onclick="event.stopPropagation()" style="max-width:520px">' + html + '</div>';
  modal.onclick = function(){ closeModal('proofModal'); };
  document.body.appendChild(modal);
}

/* ----- Tab 3: 日/周/月报表 ----- */
function renderReportAdmin(){
  var orders = getOrders();
  var now = new Date();
  var today = [], week = [], month = [];
  orders.forEach(function(o){
    var d = new Date(o.date);
    if(sameDay(d, now)) today.push(o);
    if(withinDays(d, now, 7)) week.push(o);
    if(d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear()) month.push(o);
  });
  var sumUp = function(arr){
    var q=0,c=0,p=0;
    arr.forEach(function(o){ q+=o.quote; c+=o.cost; p+=o.profit; });
    return {q:q, c:c, p:p, n:arr.length};
  };
  var td = sumUp(today), wk = sumUp(week), mo = sumUp(month), all = sumUp(orders);
  var statBox = function(lbl, s){
    return '<div class="stat-box"><div class="lbl">' + lbl + '</div>'
      + '<div class="val">' + fmtMoney(fmtN(s.p)) + '</div>'
      + '<div class="sub">' + s.n + ' orders · Quote ' + fmtMoney(fmtN(s.q)) + '</div>'
      + '<div class="sub">Cost ' + fmtMoney(fmtN(s.c)) + ' · Margin '
      + (s.q ? Math.round(s.p/s.q*100) : 0) + '%</div></div>';
  };
  var h = '<div class="admin-sec">'
    + '<div class="admin-sec-title"> Profit Report (Today / Week / Month)</div>'
    + '<div class="stat-grid">' + statBox('Today', td) + statBox('This Week', wk) + '</div>'
    + '<div class="stat-grid">' + statBox('This Month', mo) + statBox('All Time', all) + '</div>';
  /* 按服务类型拆分（method 归一化：小写 sea/air 与大写 Sea/Aix 都要算进去） */
  var byMethod = {Sea:{q:0,c:0,p:0,n:0}, Air:{q:0,c:0,p:0,n:0}, FCL:{q:0,c:0,p:0,n:0}};
  orders.forEach(function(o){
    var m = normMethod(o.method);
    if(!byMethod[m]) byMethod[m] = {q:0,c:0,p:0,n:0};
    byMethod[m].q += o.quote; byMethod[m].c += o.cost; byMethod[m].p += o.profit; byMethod[m].n++;
  });
  h += '<div class="admin-sec-title"> By Service Type</div>'
    + '<table class="adm-table"><thead><tr><th>Service</th><th class="r">Orders</th>'
    + '<th class="r">Quote</th><th class="r">Cost</th><th class="r">Profit</th>'
    + '<th class="r">Margin</th></tr></thead><tbody>';
  ['Sea','Air','FCL'].forEach(function(m){
    var s = byMethod[m];
    h += '<tr><td>' + m + '</td><td class="r">' + s.n + '</td>'
      + '<td class="r">' + fmtMoney(fmtN(s.q)) + '</td><td class="r">' + fmtMoney(fmtN(s.c)) + '</td>'
      + '<td class="r tl">+' + fmtMoney(fmtN(s.p)) + '</td>'
      + '<td class="r">' + (s.q?Math.round(s.p/s.q*100):0) + '%</td></tr>';
  });
  h += '</tbody></table>';
  h += '<button class="adm-export" style="margin-top:14px" onclick="exportOrdersCSV()">Export Orders CSV</button>';
  h += '</div>';
  return h;
}

/* ----- Tab 4: 每客户利润汇总 ----- */
/* 注册客户名单:按注册顺序 1..N 编号,一眼看清真实客户数据 */
var _cloudStatsFetched = false;
function renderRegisteredUsers(){
  /* 订单数/消费额/奖励都在云端,本机 admin 通常没订单 → 先补一次统计再重画 */
  if(!_cloudStatsFetched){
    _cloudStatsFetched = true;
    mergeCloudStats(getAllUsers());
  }
  setTimeout(function(){ loadWaLoginRequests(); }, 60);
  return '<div id="regUsersBox">' + registeredUsersInner() + '</div>' + waLoginReqBoxHtml();
}

/* ══ 后台:WhatsApp 登录请求(客服把一次性链接发给客户) ══ */
function waLoginReqBoxHtml(){
  return '<div class="admin-sec" id="waLoginReqSec" style="margin-top:14px">'
       + '<div class="admin-sec-title">💬 WhatsApp sign-in requests</div>'
       + '<div style="font-size:11px;color:var(--mid);margin-bottom:10px;line-height:1.6">'
       + 'Customers who asked for a one-time sign-in link. Copy the link and send it to them on WhatsApp '
       + '— it works once and expires in 30 minutes. <b>Pending</b> = not used yet.</div>'
       + '<div id="waLoginReqList"><div class="adm-empty">Loading…</div></div>'
       + '</div>';
}

async function loadWaLoginRequests(){
  var box = document.getElementById('waLoginReqList');
  if(!box) return;
  var cfg = {};
  try{ cfg = (typeof getAIConfig === 'function') ? getAIConfig() : {}; }catch(e){ cfg = {}; }
  var base = apiBase();
  if(!apiReady()){ box.innerHTML = '<div class="adm-empty">No server configured</div>'; return; }
  try{
    var r = await fetch(base + '/api/auth/wa-requests', { headers: adminKeyHeader() });
    var d = await r.json().catch(function(){ return {}; });
    var list = (d && d.requests) || [];
    if(!list.length){ box.innerHTML = '<div class="adm-empty">No WhatsApp sign-in request yet</div>'; return; }
    var h = '';
    list.forEach(function(x){
      var used = x.status === 'used';
      var dt = x.createdAt ? new Date(Number(x.createdAt)).toISOString().slice(0,16).replace('T',' ') : '—';
      var link = x.link || '';
      var waNum = '233565015533';
      try{ if(cfg && cfg.whatsapp && cfg.whatsapp.number) waNum = String(cfg.whatsapp.number); }catch(e){}
      var waUrl = 'https://wa.me/' + String(x.phone || '').replace(/\D/g,'') + '?text='
                + encodeURIComponent('Hi ' + (x.email||'') + ', here is your OKAD AFRICA sign-in link (valid 30 min, works once): ' + link);
      h += '<div class="cli-row" style="align-items:flex-start;padding:9px 10px">'
         + '<div class="ol" style="flex:1;min-width:0">'
         + '<div class="nm">' + escapeHtml(x.email || '—')
         + ' <span style="font-size:9px;font-weight:700;color:' + (used ? 'var(--mid)' : 'var(--green)') + '">'
         + (used ? 'USED' : 'PENDING') + '</span></div>'
         + '<div class="ct">📱 ' + escapeHtml(x.phone || '—') + ' · ' + dt + '</div>'
         + '<div class="ct" style="margin-top:4px;word-break:break-all;font-size:10px">'
         + '<a href="' + escapeHtml(link) + '" target="_blank" rel="noopener" style="color:var(--orange)">' + escapeHtml(link) + '</a></div>'
         + '<div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap">'
         + '<button class="adm-btn small" style="background:#25D366;border-color:#25D366;color:#fff" onclick="window.open(\'' + waUrl + '\',\'_blank\')">📲 Send on WhatsApp</button>'
         + '<button class="adm-btn small" onclick="navigator.clipboard?navigator.clipboard.writeText(\'' + link + '\'):null;toast(\'✓ Link copied\',\'var(--green)\')">📋 Copy</button>'
         + '</div>'
         + '</div></div>';
    });
    box.innerHTML = h;
  }catch(e){
    console.warn('[loadWaLoginRequests]', e);
    box.innerHTML = '<div class="adm-empty">Could not load requests</div>';
  }
}
function registeredUsersInner(){
  var users = adminAllUsers().sort(function(a,b){ return (a.regTs||0) - (b.regTs||0); });
  var orders = getOrders();
  var h = '<div class="admin-sec"><div class="admin-sec-title"> Registered customers \u2014 total ' + users.length + '</div>';
  h += '<div style="font-size:11px;color:var(--mid);margin-bottom:10px;line-height:1.6">'
     + 'Listed oldest \u2192 newest, numbered <b>1,2,3\u2026</b> so you can read them in order.</div>';
  if(!users.length){
    h += '<div class="adm-empty">No registered customer yet</div>';
    /* 必须闭合最外层 admin-sec:否则后面的 WhatsApp 请求块 / 客户利润块
       会被浏览器当成子节点嵌进这里,再被 regUsersBox.innerHTML 覆盖掉 */
    h += '</div>';
    return h;
  }
  users.forEach(function(u, i){
    var st = u.kycStatus || 'pending';
    var col = st === 'approved' ? 'var(--green)' : (st === 'rejected' ? '#ef4444' : (st === 'resubmit' ? '#3B82F6' : '#F59E0B'));
    /* 订单归属归一:customerPhone / waPhone / phone 都能对上(向导单只有 waPhone) */
    var up = normPhoneLocal(u.phone);
    var oc = orders.filter(function(o){
      if(up){
        var cand = [o.customerPhone, o.waPhone, o.phone, o.contactPhone];
        for(var ci=0; ci<cand.length; ci++){
          if(cand[ci] && normPhoneLocal(cand[ci]) === up) return true;
        }
      }
      return !!(u.name && o.customer === u.name);
    }).length;
    /* 云端聚合出来的数字优先(本机只存本机订单,云端才是全量) */
    var ocShow = (u.orderCount != null && u.orderCount > 0) ? u.orderCount : oc;
    var spent = Number(u.totalSpent || 0);
    var credit = Number(u.creditBalance || 0);
    var dt = u.regTs ? new Date(u.regTs).toISOString().slice(0,10) : '\u2014';
    var uKey = escapeHtml(u.email || u.phone || '');
    h += '<div class="cli-row" style="align-items:flex-start;padding:9px 10px;cursor:pointer" '
       + 'onclick="openKycUserDetail(\'' + uKey + '\')" title="Click to view full customer data">'
       + '<span class="cust-no">' + (i + 1) + '</span>'
       + '<div class="ol" style="flex:1;min-width:0">'
       + '<div class="nm" style="text-decoration:underline;text-decoration-style:dotted">'
       + escapeHtml(u.name || '\u2014') + ' ' + countryToFlag(u.country || '')
       + ' <span style="font-size:9px;font-weight:700;color:' + col + '">' + st.toUpperCase() + '</span>'
       + (u.hasIdPhoto ? ' <span title="ID photo uploaded">🖼</span>' : '') + '</div>'
       + '<div class="ct">' + escapeHtml(u.phone || 'no phone') + ' \u00B7 ' + escapeHtml(u.email || 'no email') + ' \u00B7 ' + dt + '</div>'
       + '<div class="ct" style="margin-top:2px">'
       + '\uD83D\uDCE6 ' + ocShow + ' order' + (ocShow === 1 ? '' : 's')
       + ' \u00B7 \uD83D\uDCB0 <b style="color:var(--green)">' + fmtMoney(spent) + '</b>'
       + ' \u00B7 \uD83C\uDF81 <b style="color:var(--orange)">' + fmtMoney(credit) + '</b>'
       + '</div>'
       + '</div>'
       + '<button class="adm-btn small" style="background:#ef4444;border-color:#ef4444;color:#fff;flex:0 0 auto" title="删除客户（云端+本机）" onclick="event.stopPropagation();deleteCustomerAdmin(\'' + escapeHtml(uKey) + '\')">🗑 删除</button>'
       + '</div>';
  });
  h += '</div>';
  return h;
}

/* 删除客户：云端 D1 + 本机 localStorage 两处都删，带二次确认。
   identifier 是 email 或 phone（与 uKey 一致）。用户数据在 D1 users 表按 email/phone 存。 */
async function deleteCustomerAdmin(identifier){
  identifier = String(identifier || '').trim();
  if(!identifier){ toast('⚠️ 无法识别客户', '#ef4444'); return; }
  var who = identifier.indexOf('@') > 0 ? 'email' : 'phone';
  var ok = window.confirm('确定删除客户 ' + identifier + ' 吗？\n\n将同时删除云端数据库和本机记录，不可恢复。\n（该客户的订单记录会保留，仅删除客户档案）');
  if(!ok) return;

  var ak = (typeof adminKeyHeader === 'function') ? adminKeyHeader() : {};
  var headers = Object.assign({}, ak);
  var result = { cloud:false, local:false };

  /* 1) 云端 D1：DELETE /api/db/users?email=eq.xxx 或 ?phone=eq.xxx */
  try{
    var q = '/api/db/users?' + who + '=' + encodeURIComponent('eq.' + identifier);
    var r = await fetch(pwdWorkerUrl() + q, { method:'DELETE', headers: headers });
    var d = await r.json().catch(function(){ return {}; });
    if(r.ok && d.ok) result.cloud = true;
    else if(r.status === 401){
      toast('⚠️ 云端删除失败：请先在「今日待办 → 🔑 密钥」填写管理密钥', '#ef4444', 6000);
      return;
    }
  }catch(e){}

  /* 2) 本机 localStorage：从 okad_users 里剔除 */
  try{
    var users = getAllUsers().filter(function(u){
      var k = String((u && (u.email || u.phone)) || '').toLowerCase();
      return k !== identifier.toLowerCase();
    });
    saveAllUsers(users);
    result.local = true;
  }catch(e){}

  /* 3) 云端缓存变量也剔除，避免列表刷新后仍显示 */
  try{
    if(Array.isArray(ADMIN_CLOUD_USERS)){
      ADMIN_CLOUD_USERS = ADMIN_CLOUD_USERS.filter(function(c){
        var k = String((c && (c.email || c.phone)) || '').toLowerCase();
        return k !== identifier.toLowerCase();
      });
    }
  }catch(e){}

  if(result.cloud || result.local){
    toast('✓ 已删除客户 ' + identifier + (result.cloud ? '（云端+本机）' : '（仅本机，云端未删除）'), 'var(--green)', 4000);
    /* 刷新客户列表和计数：重新拉云端再重渲染 Clients 页 */
    try{
      loadCloudUsersThen(function(){
        try{
          var bodyEl = document.querySelector('#adminPanel .adm-body') || document.querySelector('#adminBody');
          if(bodyEl && typeof renderClientsAdmin === 'function') bodyEl.innerHTML = renderClientsAdmin();
        }catch(e){}
      });
    }catch(e){}
    try{
      var tabEl = document.querySelector('.admin-tab[data-tab="customers"]');
      if(tabEl) adminTab(tabEl, 'customers');
    }catch(e){}
  }else{
    toast('⚠️ 删除失败，请重试', '#ef4444');
  }
}

/* ══ 后台 Clients 页 · 第二块:客户利润汇总 ══
   数据源必须是云端:后台这台机器通常没有本地订单(全在 D1),
   之前用 getOrders() 算 → 永远是 0 条 / GH₵0,和第一块真实数据自相矛盾。
   订单从 D1 拉,notes 列存着完整订单 JSON(quote/cost/profit/customerPhone 都在里面)。 */
function clientProfitRows(orders, users){
  /* 用归一手机号匹配(带 + / 不带 + / 00 前缀都能对上),
     否则 "+233…" 和 "233…" 会算成两个客户 */
  var userByPhone = {};
  users.forEach(function(u){
    var k = normPhoneLocal(u.phone);
    if(k) userByPhone[k] = u;
  });
  var map = {};
  (orders || []).forEach(function(o){
    if(!o) return;
    var phone = o.customerPhone || o.waPhone || o.phone || '';
    var key = normPhoneLocal(phone) || (o.customer || o.name || 'Guest');
    var u = phone ? (userByPhone[normPhoneLocal(phone)] || null) : null;
    if(!map[key]) map[key] = {
      n:0, q:0, c:0, p:0, last:'',
      name: u ? (u.name || o.customer || 'Guest') : (o.customer || o.name || 'Guest'),
      phone: phone,
      country: u ? (u.country || '') : '',
      regTs: u ? (u.regTs || '') : '',
      email: u ? (u.email || '') : (o.email || ''),
      tier: u ? (tierNameOf(u.refTier) || 'Friend') : 'Friend'
    };
    map[key].n++;
    map[key].q += Number(o.quote || 0);
    map[key].c += Number(o.cost || 0);
    map[key].p += Number(o.profit || 0);
    var d = o.date || o.createdAt || o.createdTs || 0;
    if(d > map[key].last) map[key].last = d;
  });
  var arr = Object.keys(map).map(function(k){ map[k]._key = k; return map[k]; });
  arr.sort(function(a,b){ return b.p - a.p; });
  var totalP = 0, totalQ = 0;
  arr.forEach(function(c){ totalP += c.p; totalQ += c.q; });
  return { rows: arr, totalProfit: totalP, totalQuote: totalQ };
}

/* 云端 refTier(id) → 展示名 */
function tierNameOf(tid){
  if(!tid) return '';
  var t = REFERRAL_TIERS.find(function(x){ return x.id === tid; });
  if(t) return t.name;
  /* 老数据可能直接存了名字 */
  if(/^(Friend|Connector|Ambassador|Legend)$/i.test(String(tid))) return String(tid);
  return '';
}

/* 解析 D1 订单行 → 订单本体(notes 存的是完整 JSON) */
function orderFromCloudRow(row){
  if(!row) return null;
  if(row.notes && typeof row.notes === 'string'){
    try{
      var d = JSON.parse(row.notes);
      if(d && typeof d === 'object'){
        if(!d.id) d.id = row.id;
        if(!d.date) d.date = row.created_at || row.createdTs || 0;
        return d;
      }
    }catch(e){}
  }
  if(row.data && typeof row.data === 'object') return row.data;
  return { id: row.id, customer: row.name, quote: row.total, date: row.created_at || 0 };
}

/* ============================================================
 * OKAD ADMIN — Members（会员管理：查余额/采购、改密码、加积分）
 * 敏感操作走双重验证：先发 OTP 到 admin 邮箱 → 输入 6 位码 → 执行
 * ============================================================ */
var MEM_ADMIN_EMAIL = 'Sammy71777@gmail.com';
var memCache = [];

function memHeaders(){
  try{
    var h = Object.assign({ 'Content-Type':'application/json' }, adminKeyHeader());
    return h;
  }catch(e){ return { 'Content-Type':'application/json' }; }
}
function memApi(path){ return apiBase() + path; } /* 同源 /api */

function renderMembersAdmin(){
  var h = '<div class="admin-sec" id="memRoot">'
    + '<div class="admin-sec-title">👥 Member wallet overview · 会员余额总览</div>'
    + '<div style="font-size:11px;color:var(--mid);margin-bottom:10px;line-height:1.7">'
    + 'Live data from D1. Each row shows balance (credit), purchases and password status.'
    + '<br>中文：数据显示客户余额、累计消费与密码状态。客户可自行在登录页重置密码（无需管理员代改）。'
    + '</div>'
    + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">'
    + '<button class="adm-btn small" style="background:var(--green);color:#fff" onclick="memLoad()">🔄 Refresh 刷新</button>'
    + '</div>'
    + '<div id="memList"><div class="adm-empty">Loading members from cloud…</div></div>'
    + '</div>';
  setTimeout(function(){ memLoad(); }, 40);
  return h;
}

async function memLoad(){
  var box = document.getElementById('memList');
  if(!box) return;
  box.innerHTML = '<div class="adm-empty">⏳ Loading…</div>';
  try{
    var res = await fetch(memApi('/api/db/users?limit=500'), { headers: adminKeyHeader() });
    var d = await res.json().catch(function(){ return {}; });
    if(!d.ok || !d.rows){ box.innerHTML = '<div class="adm-empty">⚠ Could not load members</div>'; return; }
    memCache = d.rows.slice();
    memPaint();
  }catch(e){
    box.innerHTML = '<div class="adm-empty">⚠ Network error: ' + (e && e.message || e) + '</div>';
  }
}

function memPaint(){
  var box = document.getElementById('memList');
  if(!box) return;
  if(!memCache.length){ box.innerHTML = '<div class="adm-empty">No members yet</div>'; return; }
  var h = '<table class="adm-table"><thead><tr>'
    + '<th>Member</th><th class="r">Balance 余额</th><th class="r">Orders 采购</th>'
    + '<th class="r">Spent 消费</th><th>Password 密码</th><th class="r">Actions</th>'
    + '</tr></thead><tbody>';
  memCache.forEach(function(u, i){
    var em = String(u.email || '').trim();
    var nm = u.name || '—';
    var credit = Number(u.credit_balance || 0);
    var orders = Number(u.order_count || 0);
    var spent = Number(u.total_spent || 0);
    var hasPw = !!(u.password_hash || u.pw_set_at);
    h += '<tr>'
      + '<td><div style="font-weight:700;color:#fff">' + escapeHtml(nm) + '</div>'
      + '<div style="font-size:10px;color:#94A3B8">' + escapeHtml(em) + '</div></td>'
      + '<td class="r"><b style="color:var(--orange)">' + fmtMoney(credit) + '</b></td>'
      + '<td class="r">' + orders + '</td>'
      + '<td class="r">' + fmtMoney(fmtN(spent)) + '</td>'
      + '<td><span style="font-size:10px;font-weight:700;color:' + (hasPw?'var(--green)':'#F59E0B') + '">'
      + (hasPw ? '✓ Set 已设置' : '— None 未设置') + '</span></td>'
      + '<td class="r" style="white-space:nowrap">—</td></tr>';
  });
  h += '</tbody></table>';
  box.innerHTML = h;
}

/* 打开操作弹窗：选择动作后进入双重验证 */
function memOpen(idx, action){
  var u = memCache[idx];
  if(!u) return;
  var em = String(u.email || '').trim();
  var title = action === 'credit' ? '➕ Adjust credit 调整积分' : '🔑 Set login password 设置登录密码';
  var body;
  if(action === 'credit'){
    body = '<div style="font-size:12px;color:var(--mid);margin-bottom:8px">Account 账户: <b style="color:#fff">' + escapeHtml(em) + '</b> · Current 当前: <b style="color:var(--orange)">' + fmtMoney(Number(u.credit_balance||0)) + '</b></div>'
      + '<label style="font-size:11px;color:#94A3B8;display:block;margin-bottom:4px">Amount 增减（正数增加，负数扣减，如 10 或 -5）</label>'
      + '<input id="memVal" class="adm-search" type="number" step="1" placeholder="e.g. 10" style="width:100%">';
  } else {
    body = '<div style="font-size:12px;color:var(--mid);margin-bottom:8px">Account 账户: <b style="color:#fff">' + escapeHtml(em) + '</b></div>'
      + '<label style="font-size:11px;color:#94A3B8;display:block;margin-bottom:4px">New 6-digit login password 新 6 位数字密码</label>'
      + '<input id="memVal" class="adm-search" type="text" inputmode="numeric" maxlength="6" placeholder="6 digits" style="width:100%;letter-spacing:4px;font-size:18px">'
      + '<div style="font-size:11px;color:#F59E0B;margin-top:6px">⚠ This replaces the customer\'s current password. They must use the new one next login.</div>';
  }
  memModal(title, em, action, body);
}

function memModal(title, email, action, inner){
  var old = document.getElementById('memModal');
  if(old) old.remove();
  var wrap = document.createElement('div');
  wrap.id = 'memModal';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:16px';
  wrap.innerHTML = '<div style="background:#0B1526;border:1px solid #1a2942;border-radius:16px;padding:20px;width:100%;max-width:440px;color:#fff">'
    + '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">'
    + '<div style="font-size:15px;font-weight:800">' + title + '</div>'
    + '<button onclick="memClose()" style="background:none;border:0;color:#94A3B8;font-size:22px;cursor:pointer">×</button></div>'
    + inner
    + '<div id="memOtpBox" style="display:none;margin-top:14px;border-top:1px solid #1a2942;padding-top:14px">'
    + '<div style="font-size:12px;color:var(--green);margin-bottom:8px">✅ 验证码已发送到 ' + MEM_ADMIN_EMAIL + ' — 请查收（含垃圾箱）</div>'
    + '<label style="font-size:11px;color:#94A3B8;display:block;margin-bottom:4px">6-digit verification code 邮箱验证码</label>'
    + '<input id="memOtp" class="adm-search" type="text" inputmode="numeric" maxlength="6" placeholder="6-digit code" style="width:100%;letter-spacing:4px;font-size:18px">'
    + '<div id="memOtpHint" style="font-size:11px;color:#94A3B8;margin-top:6px"></div>'
    + '</div>'
    + '<div style="display:flex;gap:8px;margin-top:16px">'
    + '<button id="memStepBtn" class="adm-btn small" style="flex:1;background:var(--orange);color:#fff;font-weight:800" onclick="memSendOtp()">🔐 Send verification code 发送验证码</button>'
    + '</div>'
    + '<div id="memMsg" style="font-size:12px;margin-top:10px;min-height:16px"></div>'
    + '</div>';
  document.body.appendChild(wrap);
  wrap._email = email; wrap._action = action;
}

function memClose(){ var m=document.getElementById('memModal'); if(m) m.remove(); }
function memSetMsg(t, c){ var e=document.getElementById('memMsg'); if(e){ e.textContent=t; e.style.color=c||'#94A3B8'; } }

async function memSendOtp(){
  var val = (document.getElementById('memVal')||{}).value;
  var m = document.getElementById('memModal');
  if(!m) return;
  if(m._action === 'password' && !/^\d{6}$/.test(String(val||'').trim())){
    memSetMsg('⚠ 请输入 6 位数字密码 / Enter 6 digits','#F59E0B'); return;
  }
  if(m._action === 'credit' && (!val || !isFinite(Number(val)) || Number(val)===0)){
    memSetMsg('⚠ 请输入有效数额 / Enter a valid amount','#F59E0B'); return;
  }
  m._val = String(val||'').trim();
  var btn = document.getElementById('memStepBtn');
  if(btn){ btn.disabled=true; btn.textContent='⏳ Sending…'; }
  memSetMsg('Sending verification code to ' + MEM_ADMIN_EMAIL + '…');
  try{
    var res = await fetch(memApi('/api/admin/send-otp'), {
      method:'POST', headers: memHeaders(), body: JSON.stringify({})
    });
    var d = await res.json().catch(function(){ return {}; });
    if(!d.ok && !d.alreadySent){ memSetMsg('⚠ ' + (d.error||'Send failed'),'#ef4444'); if(btn){btn.disabled=false;btn.textContent='🔐 Send verification code 发送验证码';} return; }
    /* 进入第二步：输入 OTP + 确认 */
    document.getElementById('memOtpBox').style.display='block';
    var hint = document.getElementById('memOtpHint');
    if(hint) hint.textContent = d.alreadySent ? ('已发送过，请用收到的码（' + (d.expiresIn||300) + 's 内有效）') : ('Valid ' + (d.expiresIn||300) + 's');
    if(btn){ btn.disabled=false; btn.textContent='✅ Confirm 确认执行'; btn.onclick = memConfirm; }
    var otp = document.getElementById('memOtp'); if(otp) otp.focus();
    memSetMsg('输入邮箱收到的 6 位码后点确认 / Enter the code then confirm','var(--green)');
  }catch(e){
    memSetMsg('⚠ Network error: ' + (e&&e.message||e),'#ef4444');
    if(btn){btn.disabled=false;btn.textContent='🔐 Send verification code 发送验证码';}
  }
}

async function memConfirm(){
  var m = document.getElementById('memModal');
  if(!m) return;
  var otp = String((document.getElementById('memOtp')||{}).value||'').trim();
  if(!/^\d{6}$/.test(otp)){ memSetMsg('⚠ 请输入 6 位邮箱验证码 / Enter the 6-digit code','#F59E0B'); return; }
  var btn = document.getElementById('memStepBtn');
  if(btn){ btn.disabled=true; btn.textContent='⏳ Processing…'; }
  var isCredit = m._action === 'credit';
  var path = isCredit ? '/api/admin/adjust-credit' : '/api/admin/set-password';
  var payload = isCredit
    ? { email:m._email, delta:Number(m._val), otp:otp }
    : { email:m._email, password:m._val, otp:otp };
  try{
    var res = await fetch(memApi(path), {
      method:'POST', headers: memHeaders(), body: JSON.stringify(payload)
    });
    var d = await res.json().catch(function(){ return {}; });
    if(!d.ok){ memSetMsg('⚠ ' + (d.error||'Failed'),'#ef4444'); if(btn){btn.disabled=false;btn.textContent='✅ Confirm 确认执行';} return; }
    var msg = isCredit
      ? ('✅ 积分已调整：' + fmtMoney(d.oldCredit) + ' → ' + fmtMoney(d.newCredit))
      : '✅ 登录密码已重置';
    memSetMsg(msg + ' · 通知已发至 ' + MEM_ADMIN_EMAIL,'var(--green)');
    try{ toast(msg,'var(--green)',4500); }catch(e){}
    setTimeout(function(){ memClose(); memLoad(); }, 1400);
  }catch(e){
    memSetMsg('⚠ Network error: ' + (e&&e.message||e),'#ef4444');
    if(btn){btn.disabled=false;btn.textContent='✅ Confirm 确认执行';}
  }
}

async function memShowLogs(){
  var box = document.getElementById('memList');
  if(!box) return;
  box.innerHTML = '<div class="adm-empty">⏳ Loading action log…</div>';
  try{
    var res = await fetch(memApi('/api/admin/logs'), { headers: adminKeyHeader() });
    var d = await res.json().catch(function(){ return {}; });
    var rows = d.rows || [];
    if(!rows.length){ box.innerHTML = '<div class="adm-empty">No admin actions logged yet</div>'; return; }
    var h = '<table class="adm-table"><thead><tr><th>Time</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead><tbody>';
    rows.forEach(function(r){
      h += '<tr><td>' + (r.ts?new Date(r.ts).toLocaleString():'—') + '</td>'
        + '<td>' + escapeHtml(r.action||'') + '</td>'
        + '<td>' + escapeHtml(r.target||'') + '</td>'
        + '<td>' + escapeHtml(r.detail||'') + '</td></tr>';
    });
    h += '</tbody></table><div style="margin-top:10px"><button class="adm-btn small" onclick="memPaint()">← Back 返回列表</button></div>';
    box.innerHTML = h;
  }catch(e){ box.innerHTML = '<div class="adm-empty">⚠ Network error</div>'; }
}

function renderClientsAdmin(){
  var users = adminAllUsers();
  var h = renderRegisteredUsers();

  /* 第二块先占位,云端订单回来后再填真实数字 */
  h += '<div class="admin-sec" id="cliProfitSec">'
    + '<div class="admin-sec-title"> Customer Profit Summary</div>'
    + '<div class="adm-empty" id="cliProfitBody">Loading orders from cloud…</div>'
    + '</div>';

  /* 异步:拉云端订单 → 算利润 → 填充第二块 */
  setTimeout(function(){
    loadCloudUsersThen(function(){
      var box = document.getElementById('regUsersBox');
      if(box) box.innerHTML = registeredUsersInner();
      try{ refreshAdminBadges(false); }catch(e){}

      var body = document.getElementById('cliProfitBody');
      if(!body) return;
      var users2 = adminAllUsers();
      var done = false;
      var paint = function(orders){
        if(done) return;
        done = true;
        var r = clientProfitRows(orders, users2);
        body.innerHTML = renderClientProfitBody(r);
      };
      if(DB && DB.cfg && typeof DB.listAllOrders === 'function'){
        DB.listAllOrders().then(function(rows){
          paint((rows || []).map(orderFromCloudRow).filter(Boolean));
        }).catch(function(){
          paint([]);
        });
      } else {
        paint(getOrders());
      }
    });
  }, 40);
  return h;
}

/* 第二块内容:每个客户一行的利润汇总 */
function renderClientProfitBody(r){
  var arr = r.rows || [];
  var h = '<div style="font-size:11px;color:var(--mid);margin-bottom:10px;line-height:1.6">'
    + 'From cloud orders · ' + arr.length + ' customer' + (arr.length === 1 ? '' : 's')
    + '. Click a row to see their orders.</div>'
    + '<input id="cliSearch" class="adm-search" placeholder="🔍 Search by name, phone, country…" oninput="filterClients()">';
  if(!arr.length){
    h += '<div class="adm-empty">No cloud order yet — orders appear here as soon as customers place them.</div>';
    return h;
  }
  /* 订单里没有真实成本字段(cost 要么缺失要么等于 quote),
     所以 profit 恒为 0 —— 这时候显示 "+0" 会让人以为真的赚了 0,
     改成 "—" 并注明未录入成本,避免冒充真实利润 */
  var noCost = (r.totalProfit || 0) <= 0 && (r.totalQuote || 0) > 0;
  arr.forEach(function(c){
    var key = String(c._key || '');
    var pf = (c.p > 0) ? ('+' + fmtMoney(fmtN(c.p))) : '—';
    h += '<div class="cli-row" data-ckey="' + encodeURIComponent(key) + '"'
      + ' onclick="openUserDetail(\'' + key.replace(/'/g, "\\'") + '\')">'
      + '<div class="ol">'
      + '<div class="nm">' + escapeHtml(c.name || 'Guest')
      + (c.country ? ' <span class="cli-flag">' + countryToFlag(c.country) + '</span>' : '') + '</div>'
      + '<div class="ct">' + c.n + ' order' + (c.n === 1 ? '' : 's')
      + ' · Last ' + fmtDate(c.last)
      + ' · Tier <b>' + escapeHtml(c.tier || 'Friend') + '</b>'
      + (c.phone ? ' · ' + escapeHtml(c.phone) : '')
      + '</div></div>'
      + '<div class="pf">' + pf + '<span>Quote ' + fmtMoney(fmtN(c.q)) + '</span></div></div>';
  });
  h += '<div class="stat-box" style="margin-top:14px"><div class="lbl">Total Customer Profit</div>'
    + '<div class="val" style="color:var(--green)">'
    + (noCost ? '—' : ('+' + fmtMoney(fmtN(r.totalProfit || 0)))) + '</div>'
    + '<div class="lbl" style="margin-top:8px">Total Quote</div>'
    + '<div class="val">' + fmtMoney(fmtN(r.totalQuote || 0)) + '</div></div>';
  if(noCost){
    h += '<div style="font-size:11px;color:var(--mid);margin-top:8px;line-height:1.6;'
      + 'background:rgba(245,158,11,.08);padding:8px 10px;border-radius:8px">'
      + '⚠️ 利润显示为「—」是因为订单里<b>没有成本数据</b>(下单时只记了报价,没记采购/运费成本)。'
      + '要看到真实利润,需要在下单流程或这里补录每单的实际成本。</div>';
  }
  return h;
}
function filterClients(){
  var q = (document.getElementById('cliSearch').value || '').toLowerCase();
  document.querySelectorAll('.cli-row').forEach(function(r){
    var txt = r.textContent.toLowerCase();
    r.style.display = (!q || txt.indexOf(q) >= 0) ? '' : 'none';
  });
}
function openUserDetail(key){
  var phone = key.replace(/\+/g, '%2B');
  try { phone = decodeURIComponent(phone); } catch(e){}
  /* 客户名单用归一手机号做 key,所以要同时按归一口径匹配 */
  var nk = normPhoneLocal(phone);
  /* 用 adminAllUsers()(本机 + 云端),不能用 getAllUsers()——
     后台这台机器本机通常一个客户都没有,getAllUsers() 会让详情整片空白 */
  var users = adminAllUsers();
  var u = users.find(function(x){ return x.phone === phone || x.name === phone; });
  if(!u && nk){
    u = users.find(function(x){ return normPhoneLocal(x.phone) === nk; });
    if(u) phone = u.phone || phone;
  }
  /* 兜底：尝试纯数字手机号 (前缀有 +) */
  if(!u && /^\d{8,}$/.test(phone)){
    var withPlus = '+' + phone;
    u = users.find(function(x){ return x.phone === withPlus; });
    if(u) phone = withPlus;
  }
  /* 订单同理:本机没有就拉云端 */
  var allOrders = getOrders();
  if(!allOrders.length && DB && DB.cfg && typeof DB.listAllOrders === 'function'){
    allOrders = [];
    DB.listAllOrders().then(function(rows){
      var os = (rows || []).map(orderFromCloudRow).filter(Boolean);
      renderUserDetailModal(phone, u, os);
    }).catch(function(){ renderUserDetailModal(phone, u, []); });
    return;
  }
  renderUserDetailModal(phone, u, allOrders);
}
function renderUserDetailModal(phone, u, allOrders){
  var myOrders = (allOrders || []).filter(function(o){
    var n = normPhoneLocal(o.customerPhone || o.waPhone || o.phone || '');
    if(n && normPhoneLocal(phone)) return n === normPhoneLocal(phone);
    return !!(u && o.customer === u.name);
  });
  var allCoupons = getCoupons();
  var myCoupons = u ? getMyAvailableCoupons(phone) : [];
  var balance = u ? Number(u.creditBalance || 0) : getBalance(phone);
  var tier = (u && tierNameOf(u.refTier)) || getUserTier(phone);
  var referralCount = 0;
  if(u && u.refCode){
    var refBy = (allOrders || []).filter(function(o){ return o.refCode === u.refCode; });
    referralCount = refBy.length;
  }
  var m = document.getElementById('userDetailModal');
  if(!m){
    m = document.createElement('div');
    m.id = 'userDetailModal';
    m.className = 'modal-overlay';
    document.body.appendChild(m);
  }
  var html = '<div class="modal" onclick="event.stopPropagation()">'
    + '<button class="modal-close" onclick="closeUserDetail()">×</button>'
    + '<div class="modal-title">👤 Customer Detail</div>'
    + '<div class="cli-detail-grid">'
    + '<div class="cli-detail-row"><span class="lbl">Name</span><span class="val">' + (u?escapeHtml(u.name):'<i>Guest</i>') + '</span></div>'
    + '<div class="cli-detail-row"><span class="lbl">Phone</span><span class="val">' + (u?escapeHtml(u.phone||'—'):'—') + '</span></div>'
    + '<div class="cli-detail-row"><span class="lbl">Email</span><span class="val">' + (u?escapeHtml(u.email||'—'):'—') + '</span></div>'
    + '<div class="cli-detail-row"><span class="lbl">Country</span><span class="val">' + (u && u.country ? countryToFlag(u.country)+' '+escapeHtml(u.country) : '—') + '</span></div>'
    + '<div class="cli-detail-row"><span class="lbl">ID Type</span><span class="val">' + (u && u.idType ? idTypeName(u.idType) : '<i>not set</i>') + '</span></div>'
    + '<div class="cli-detail-row"><span class="lbl">ID Number</span><span class="val">' + (u && u.id ? '<code style="font-size:11px">'+escapeHtml(u.id)+'</code>' : '—') + '</span></div>'
    + '<div class="cli-detail-row"><span class="lbl">Registered</span><span class="val">' + (u && u.regTs ? new Date(u.regTs).toISOString().slice(0,10) : '—') + '</span></div>'
    + '<div class="cli-detail-row"><span class="lbl">Tier</span><span class="val"><b style="color:var(--orange)">' + escapeHtml(tier) + '</b></span></div>'
    + '<div class="cli-detail-row"><span class="lbl">Credit Balance</span><span class="val" style="color:var(--green)">' + fmtMoney(balance) + '</span></div>'
    + '<div class="cli-detail-row"><span class="lbl">Referrals</span><span class="val">' + referralCount + '</span></div>'
    + '</div>'
    + '<div class="cli-detail-sub">📦 Orders (' + myOrders.length + ')</div>';
  if(myOrders.length){
    myOrders.slice(0, 8).forEach(function(o){
      html += '<div class="cli-detail-ord"><span>' + escapeHtml(o.id) + ' · ' + escapeHtml(o.route||'') + ' · ' + escapeHtml(o.method||'') + '</span><span style="color:var(--green)">+' + fmtMoney(Number(o.profit||0)) + '</span></div>';
    });
    if(myOrders.length > 8) html += '<div class="cli-detail-ord"><i>+' + (myOrders.length-8) + ' more…</i></div>';
  } else {
    html += '<div class="cli-detail-empty">No orders</div>';
  }
  html += '<div class="cli-detail-sub">🎁 Available Coupons (' + myCoupons.length + ')</div>';
  if(myCoupons.length){
    myCoupons.slice(0, 6).forEach(function(c){
      html += '<div class="cli-detail-coupon"><b>' + escapeHtml(c.code) + '</b> · ' + (c.type==='percent'?(c.value+'% off'):(fmtMoney(c.value) + ' off')) + (c.minOrder?' · Min ' + fmtMoney(c.minOrder):'') + '</div>';
    });
  } else {
    html += '<div class="cli-detail-empty">No coupons</div>';
  }
  html += '</div>';
  m.innerHTML = html;
  m.classList.add('show');
  m.onclick = function(e){ if(e.target === m) closeUserDetail(); };
}
function closeUserDetail(){ document.getElementById('userDetailModal').classList.remove('show'); }

/* Admin 辅助函数 */
function getBalance(phone){
  if(!phone) return 0;
  var credits = Store.get('okad_credit_balance', {});
  return credits[phone] || 0;
}
function getUserTier(phone){
  if(!phone) return 'Friend';
  var tierId = Store.get('okad_user_tier_' + phone, 't0');
  var tier = REFERRAL_TIERS.find(function(t){ return t.id === tierId; });
  return tier ? tier.name : 'Friend';
}
function getMyAvailableCoupons(phone){
  if(!phone) return [];
  var all = getCoupons();
  var claims = Store.get('okad_coupon_claims', {});
  var out = [];
  all.forEach(function(c){
    var userClaims = claims[c.code] || [];
    var myClaim = userClaims.find(function(cl){ return cl.phone === phone; });
    if(myClaim) out.push(c);
  });
  return out;
}

/* ----- 新建优惠券模态框 ----- */
function addNewCoupon(){
  var m = document.getElementById('newCouponModal');
  if(!m){
    m = document.createElement('div');
    m.id = 'newCouponModal';
    m.className = 'modal-overlay';
    document.body.appendChild(m);
  }
  var tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate()+30);
  var html = '<div class="modal" onclick="event.stopPropagation()">'
    + '<button class="modal-close" onclick="closeNewCoupon()">×</button>'
    + '<div class="modal-title">🎟️ New Coupon</div>'
    + '<div class="form-row"><label>Code *</label>'
    +   '<input id="nc_code" style="text-transform:uppercase" placeholder="e.g. WELCOME10" maxlength="20">'
    +   '<div class="form-hint">Customer will type this in checkout</div></div>'
    + '<div class="form-row"><label>Type</label><select id="nc_type">'
    +   '<option value="percent">Percent (%)</option>'
    +   '<option value="fixed">Fixed ($)</option>'
    + '</select></div>'
    + '<div class="form-row"><label>Value</label><input id="nc_value" type="number" step="0.01" min="0" value="10"></div>'
    + '<div class="form-row"><label>Min Order ($)</label><input id="nc_minOrder" type="number" min="0" value="0"></div>'
    + '<div class="form-row"><label>Max Uses (0=∞)</label><input id="nc_maxUses" type="number" min="0" value="100"></div>'
    + '<div class="form-row"><label>Per User Limit (0=∞)</label><input id="nc_maxPerUser" type="number" min="0" value="1"></div>'
    + '<div class="form-row"><label>Valid For (days)</label><input id="nc_validDays" type="number" min="1" value="30"></div>'
    + '<div class="form-row"><label>Expires At</label><input id="nc_expiresAt" type="date" value="' + tomorrow.toISOString().slice(0,10) + '"></div>'
    + '<div class="form-row"><label>Note (optional)</label><input id="nc_note" placeholder="e.g. Welcome offer" maxlength="80"></div>'
    + '<div class="form-row checkbox-row"><label><input type="checkbox" id="nc_active" checked> Active immediately</label></div>'
    + '<div class="form-row checkbox-row"><label><input type="checkbox" id="nc_giftable"> 🎁 Allow sharing as gift</label></div>'
    + '<div class="form-row checkbox-row"><label><input type="checkbox" id="nc_newOnly"> 🆕 New customers only</label></div>'
    + '<button class="form-submit" onclick="submitNewCoupon()">Create Coupon</button>'
    + '</div>';
  m.innerHTML = html;
  m.classList.add('show');
  m.onclick = function(e){ if(e.target === m) closeNewCoupon(); };
}
function closeNewCoupon(){ document.getElementById('newCouponModal').classList.remove('show'); }
function submitNewCoupon(){
  var code = (document.getElementById('nc_code').value || '').trim().toUpperCase();
  if(!code){ toast('Code is required', '#ef4444'); return; }
  if(!/^[A-Z0-9_-]{3,20}$/.test(code)){ toast('Code must be 3-20 chars (letters/numbers/_/-)', '#ef4444'); return; }
  var coupons = getCoupons();
  if(coupons.find(function(c){ return c.code === code; })){
    toast('Code "' + code + '" already exists', '#ef4444'); return;
  }
  var newCoupon = {
    code: code,
    type: document.getElementById('nc_type').value,
    value: parseFloat(document.getElementById('nc_value').value) || 0,
    minOrder: parseFloat(document.getElementById('nc_minOrder').value) || 0,
    maxUses: parseInt(document.getElementById('nc_maxUses').value) || 0,
    maxPerUser: parseInt(document.getElementById('nc_maxPerUser').value) || 0,
    validDaysAfterClaim: parseInt(document.getElementById('nc_validDays').value) || 30,
    expiresAt: document.getElementById('nc_expiresAt').value ? new Date(document.getElementById('nc_expiresAt').value).toISOString() : null,
    note: document.getElementById('nc_note').value || '',
    active: document.getElementById('nc_active').checked,
    giftable: document.getElementById('nc_giftable').checked,
    newCustomerOnly: document.getElementById('nc_newOnly').checked,
    createdAt: new Date().toISOString()
  };
  coupons.push(newCoupon);
  saveCoupons(coupons);
  track('coupon_created', { code: code });
  closeNewCoupon();
  toast('✓ Coupon "' + code + '" created', 'var(--green)');
  adminTab(document.querySelectorAll('.admin-tab')[5], 'coupons');
}

/* ----- 工具函数 ----- */
function fmtN(n){ return Math.round(n).toLocaleString(); }
function fmtDate(iso){
  if(!iso) return '—';
  var d = new Date(iso);
  return (d.getMonth()+1) + '/' + d.getDate() + ' ' + d.getHours() + ':' + d.getMinutes();
}
function sameDay(a, b){
  return a.getFullYear()===b.getFullYear() && a.getMonth()===b.getMonth() && a.getDate()===b.getDate();
}
function withinDays(d, now, n){
  return (now - d) <= n * 86400000 && d <= now;
}
function downloadCSV(name, content){
  var blob = new Blob([content], {type:'text/csv;charset=utf-8;'});
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

/* ----- Tab 5: Analytics (用户行为埋点) ----- */
function renderAnalyticsAdmin(){
  var events = getAnalytics();
  if(!events.length) return '<div class="adm-empty"><div class="empty-icon">📊</div>'
    + '<div class="empty-title">No analytics yet</div>'
    + '<div class="empty-sub">Data appears after people visit your site.</div></div>';

  /* 关键指标 */
  var pv = events.filter(function(e){return e.e==='page_view'}).length;
  var searches = events.filter(function(e){return e.e==='search'});
  var compares = events.filter(function(e){return e.e==='compare'});
  var pays = events.filter(function(e){return e.e==='payment'});
  var active5s = events.filter(function(e){return e.e==='first_5s_active'}).length;
  var cvr = pv ? Math.round(pays.length / pv * 100) : 0;

  var h = '<div class="admin-sec"><div class="admin-sec-title"> Traffic Snapshot</div>';
  h += '<div class="stat-grid">'
    + '<div class="stat-box"><div class="lbl">Page Views</div><div class="val">' + pv + '</div><div class="sub">' + active5s + ' stayed 5s+</div></div>'
    + '<div class="stat-box"><div class="lbl">Searches</div><div class="val">' + searches.length + '</div><div class="sub">' + Math.round(searches.length/pv*100||0) + '% of visitors</div></div>'
    + '<div class="stat-box"><div class="lbl">Comparisons</div><div class="val">' + compares.length + '</div><div class="sub">' + Math.round(compares.length/pv*100||0) + '% engagement</div></div>'
    + '<div class="stat-box"><div class="lbl">Orders</div><div class="val" style="color:var(--green)">' + pays.length + '</div><div class="sub">' + cvr + '% conversion</div></div>'
    + '</div>';

  /* 国家分布 */
  var countryMap = {};
  events.forEach(function(e){ if(e.country){ countryMap[e.country]=(countryMap[e.country]||0)+1; } });
  var countries = Object.keys(countryMap).map(function(k){ return {k:k, n:countryMap[k]}; })
    .sort(function(a,b){ return b.n - a.n; });
  h += '<div class="admin-sec-title"> Visitors by Country</div>';
  if(countries.length){
    h += '<table class="adm-table"><thead><tr><th>Country/Region</th><th class="r">Visits</th><th class="r">%</th></tr></thead><tbody>';
    countries.slice(0,15).forEach(function(c){
      h += '<tr><td>' + c.k + '</td><td class="r">' + c.n + '</td><td class="r">' + Math.round(c.n/pv*100) + '%</td></tr>';
    });
    h += '</tbody></table>';
  } else { h += '<div style="color:#6B7280;font-size:12px">No geo data yet</div>'; }

  /* 流量来源 */
  var srcMap = {};
  events.forEach(function(e){ if(e.src){ srcMap[e.src]=(srcMap[e.src]||0)+1; } });
  var srcs = Object.keys(srcMap).map(function(k){ return {k:k, n:srcMap[k]}; })
    .sort(function(a,b){ return b.n - a.n; });
  h += '<div class="admin-sec-title" style="margin-top:24px"> Traffic Sources</div>';
  h += '<table class="adm-table"><thead><tr><th>Source</th><th class="r">Visits</th><th class="r">%</th></tr></thead><tbody>';
  srcs.forEach(function(s){
    h += '<tr><td>' + s.k + '</td><td class="r">' + s.n + '</td><td class="r">' + Math.round(s.n/pv*100) + '%</td></tr>';
  });
  h += '</tbody></table>';

  /* 搜索词 */
  if(searches.length){
    var qMap = {};
    searches.forEach(function(e){ var q=(e.d&&e.d.query)||''; if(q) qMap[q]=(qMap[q]||0)+1; });
    var qs = Object.keys(qMap).map(function(k){ return {k:k, n:qMap[k]}; })
      .sort(function(a,b){ return b.n - a.n; });
    h += '<div class="admin-sec-title" style="margin-top:24px"> Top Search Queries</div>';
    h += '<table class="adm-table"><thead><tr><th>Query</th><th class="r">Count</th></tr></thead><tbody>';
    qs.slice(0,10).forEach(function(q){
      h += '<tr><td>' + q.k + '</td><td class="r">' + q.n + '</td></tr>';
    });
    h += '</tbody></table>';
  }

  /* 航线热度 */
  if(compares.length){
    var routeMap = {};
    compares.forEach(function(e){ var r=(e.d&&e.d.from)+'→'+(e.d&&e.d.to); if(r) routeMap[r]=(routeMap[r]||0)+1; });
    var routes = Object.keys(routeMap).map(function(k){ return {k:k, n:routeMap[k]}; })
      .sort(function(a,b){ return b.n - a.n; });
    h += '<div class="admin-sec-title" style="margin-top:24px"> Top Routes Compared</div>';
    h += '<table class="adm-table"><thead><tr><th>Route</th><th class="r">Quotes</th></tr></thead><tbody>';
    routes.slice(0,10).forEach(function(r){
      h += '<tr><td>' + r.k + '</td><td class="r">' + r.n + '</td></tr>';
    });
    h += '</tbody></table>';
  }

  h += '<button class="adm-export" style="margin-top:14px" onclick="exportAnalyticsCSV()">Export Analytics CSV</button>';
  h += '</div>';
  return h;
}
function exportAnalyticsCSV(){
  var events = getAnalytics();
  var csv = 'Time,Event,Source,Country,Data\n';
  events.forEach(function(e){
    csv += (e.t||'') + ',' + (e.e||'') + ',' + (e.src||'') + ',' + (e.country||'') + ',"' + JSON.stringify(e.d||{}).replace(/"/g,'""') + '"\n';
  });
  downloadCSV('okad_analytics.csv', csv);
}

/* ----- Tab 6: Coupons (优惠券管理) ----- */
function renderPaymentAdmin(){
  var info = getPaymentInfo();
  var h = '<div class="admin-sec">';
  h += '<div class="admin-sec-title"> 💳 Payment Methods (3 options · Mobile Money / Bank / USDT)</div>';
  h += '<div style="font-size:11px;color:#9CA3AF;margin-bottom:14px">Edit details customers see at checkout. Toggle active/inactive. Save once — applies immediately.</div>';

  /* 1. Mobile Money (统一) */
  var momoD = info.momo || {};
  h += '<div class="admin-sec-title" style="margin-top:18px;color:var(--orange)">📱 Mobile Money</div>';
  h += paymentFieldRow('momo', 'Mobile Money (MTN / M-Pesa / Airtel / Orange)', [
    ['name','Operator / Brand', momoD.name||'', 'text'],
    ['number','Phone / Wallet #', momoD.number||'', 'text'],
    ['country','Coverage', momoD.country||'', 'text'],
    ['qrUrl','QR Code (optional · upload base64 below)', momoD.qrUrl||'', 'text'],
    ['note','Customer Note', momoD.note||'', 'text']
  ], momoD.active !== false);

  /* Mobile Money QR 上传 */
  h += '<div style="margin-top:8px;padding:10px;background:#0F1A30;border-radius:8px;display:flex;align-items:center;gap:10px">';
  h += '<input type="file" accept="image/*" onchange="uploadPaymentQR(\'' + 'momo' + '\', this)" style="font-size:11px;color:#fff;flex:1">';
  h += '<span id="qrPreview_momo" style="font-size:10px;color:#9CA3AF">' + (momoD.qrUrl ? '✓ QR 已上传' : '未上传') + '</span>';
  h += '</div>';

  /* 2. Bank Transfer */
  var bankD = info.bank || {};
  h += '<div class="admin-sec-title" style="margin-top:18px;color:var(--orange)">🏦 Bank Transfer (SWIFT · USD)</div>';
  h += paymentFieldRow('bank', 'Bank (USD)', [
    ['bankName','Bank Name', bankD.bankName||'', 'text'],
    ['accountName','Account Name', bankD.accountName||'', 'text'],
    ['accountNo','Account No / IBAN', bankD.accountNo||'', 'text'],
    ['swift','SWIFT / BIC', bankD.swift||'', 'text'],
    ['bankAddr','Bank Address', bankD.bankAddr||'', 'text'],
    ['currency','Currency', bankD.currency||'USD', 'text'],
    ['note','Customer Note', bankD.note||'', 'text']
  ], bankD.active !== false);

  /* 3. USDT */
  var usdtD = info.usdt || {};
  h += '<div class="admin-sec-title" style="margin-top:18px;color:var(--orange)">💰 USDT (Crypto)</div>';
  h += paymentFieldRow('usdt', 'USDT · TRC20/ERC20', [
    ['network','Network (TRC20 / ERC20 / BEP20)', usdtD.network||'TRC20', 'text'],
    ['address','Wallet Address (TRX starts with T · ETH with 0x)', usdtD.address||'', 'text'],
    ['rate','Exchange Rate Note', usdtD.rate||'1 USDT = 1 USD', 'text'],
    ['note','Customer Note', usdtD.note||'', 'text']
  ], usdtD.active !== false);

  /* USDT QR 上传 */
  h += '<div style="margin-top:8px;padding:10px;background:#0F1A30;border-radius:8px;display:flex;align-items:center;gap:10px">';
  h += '<input type="file" accept="image/*" onchange="uploadPaymentQR(\'' + 'usdt' + '\', this)" style="font-size:11px;color:#fff;flex:1">';
  h += '<span id="qrPreview_usdt" style="font-size:10px;color:#9CA3AF">' + (usdtD.qrUrl ? '✓ QR 已上传' : '未上传') + '</span>';
  h += '</div>';

  h += '<button class="adm-save" style="width:100%;margin-top:14px;padding:13px" onclick="savePaymentAdmin()" data-pay-save>💾 Save All Payment Info</button>';

  /* 云端同步状态 + 手动拉取 */
  h += '<div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">';
  h += '<button onclick="pullPaymentFromCloud()" style="flex:1;min-width:140px;padding:9px;border:1.5px solid #2a3952;background:#0F1A30;color:#9CA3AF;border-radius:8px;font-size:11px;font-family:inherit;cursor:pointer">☁️ Pull from Cloud</button>';
  h += '<span id="paySyncStatus" style="font-size:10px;color:#6b7a99">' + paymentSyncStatusText() + '</span>';
  h += '</div>';
  h += '</div>';
  return h;
}

/* 云端同步状态文案 */
function paymentSyncStatusText(){
  if(_paymentCloudTs){
    var d = new Date(_paymentCloudTs);
    var hh = String(d.getHours()).padStart(2,'0');
    var mm = String(d.getMinutes()).padStart(2,'0');
    return '☁️ Cloud synced ' + hh + ':' + mm;
  }
  return '☁️ Not synced yet';
}

/* 手动从云端拉取并覆盖本地（后台用） */
function pullPaymentFromCloud(){
  toast('☁️ Pulling from cloud…', '#3B82F6', 1500);
  fetchPaymentFromCloud().then(function(info){
    if(!info){
      toast('⚠️ Cloud unreachable or empty', '#f59e0b');
      return;
    }
    /* 重新渲染后台表单，让管理员看到云端的值 */
    try{
      var body = document.querySelector('#adminPanel .adm-body') || document.querySelector('#adminBody');
      if(body && typeof renderPaymentAdmin === 'function'){
        adminTab(document.querySelector('.admin-tab[data-tab="payment"]') || document.querySelector('.admin-tab'), 'payment');
      }
    }catch(e){}
    toast('✓ Pulled from cloud · ' + paymentSyncStatusText(), 'var(--green)');
  }).catch(function(){
    toast('⚠️ Cloud unreachable', '#f59e0b');
  });
}

/* 上传支付二维码(转 base64 存到 Store) */
function uploadPaymentQR(methodKey, input){
  var file = input.files && input.files[0];
  if(!file) return;
  if(file.size > 3 * 1024 * 1024){ toast('Image too large (max 3MB)', '#ef4444'); input.value=''; return; }
  var reader = new FileReader();
  reader.onload = function(e){
    var img = new Image();
    img.onload = function(){
      var maxW = 600;
      var scale = Math.min(1, maxW / img.width);
      var w = Math.round(img.width * scale);
      var h = Math.round(img.height * scale);
      var c2 = document.createElement('canvas');
      c2.width = w; c2.height = h;
      var ctx = c2.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      var dataUrl = c2.toDataURL('image/jpeg', 0.8);
      /* 写入 Store */
      var info = getPaymentInfo();
      if(!info[methodKey]) info[methodKey] = {};
      info[methodKey].qrUrl = dataUrl;
      savePaymentInfo(info);
      /* 显示预览标记 */
      var tag = document.getElementById('qrPreview_' + methodKey);
      if(tag){ tag.textContent = '✓ QR uploaded (' + Math.round(dataUrl.length/1024) + ' KB)'; tag.style.color = 'var(--green)'; }
      /* 同步刷新到 qrUrl input (用 data URL 占位) */
      var qrInput = document.querySelector('[data-pay-group="' + methodKey + '"][data-pay-field="qrUrl"]');
      if(qrInput){ qrInput.value = '(base64 uploaded, see preview above)'; qrInput.disabled = true; }
      toast('✓ QR uploaded · ' + Math.round(dataUrl.length/1024) + ' KB', 'var(--green)');
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function paymentFieldRow(groupKey, groupTitle, fields, active){
  var h = '<div class="price-card">';
  h += '<div class="pc-route">' + groupTitle;
  h += '<label style="float:right;display:flex;align-items:center;gap:6px;font-size:11px;color:#9CA3AF;cursor:pointer">';
  h += '<input type="checkbox" data-pay-toggle="' + groupKey + '"' + (active?' checked':'') + ' style="width:16px;height:16px;accent-color:var(--orange)"> Active';
  h += '</label></div>';
  h += '<div class="pc-grid">';
  fields.forEach(function(f){
    var id = 'pay_' + groupKey + '_' + f[0];
    h += '<div><label style="font-size:10px;color:#9CA3AF;font-weight:600">' + f[1] + '</label>';
    var safeVal = (f[2]||'').replace(/"/g,'"').replace(/</g,'<');
    h += '<input type="' + (f[3]||'text') + '" id="' + id + '" data-pay-group="' + groupKey + '" data-pay-field="' + f[0] + '" value="' + safeVal + '" style="width:100%;border:1.5px solid #2a3952;background:#0F1A30;color:#fff;border-radius:8px;padding:8px 10px;font-size:12px;font-family:inherit;outline:none;margin-top:4px"></div>';
  });
  h += '</div></div>';
  return h;
}

function savePaymentAdmin(){
  var info = Store.get('okad_payment_info', {}) || {};
  document.querySelectorAll('[data-pay-group]').forEach(function(inp){
    var g = inp.getAttribute('data-pay-group');
    var f = inp.getAttribute('data-pay-field');
    if(!info[g]) info[g] = {};
    info[g][f] = inp.value;
  });
  document.querySelectorAll('[data-pay-toggle]').forEach(function(cb){
    var g = cb.getAttribute('data-pay-toggle');
    if(!info[g]) info[g] = {};
    info[g].active = cb.checked;
  });
  savePaymentInfo(info);
  refreshPaymentOptions();

  /* ★ 关键:写到云端 D1,客户才能看到。以前只存本机 → 客户永远看不到改动 */
  var btn = document.querySelector('[data-pay-save]');
  if(btn) btn.disabled = true;

  /* 安全检查:旧版页面(没有 savePaymentToCloud 函数)只存本地,不报错 */
  if(typeof savePaymentToCloud !== 'function'){
    if(btn) btn.disabled = false;
    toast('⚠️ 页面版本过旧,请强制刷新 (Ctrl+Shift+R) 后再保存', '#ef4444', 6000);
    console.error('[Payment] savePaymentToCloud 未定义 — SW 缓存了旧版 HTML,请强制刷新');
    return;
  }

  savePaymentToCloud(info).then(function(d){
    if(btn) btn.disabled = false;
    if(d && d.ok){
      _paymentCloud = info;
      _paymentCloudTs = Date.now();
      /* 更新同步状态显示 */
      var st = document.getElementById('paySyncStatus');
      if(st) st.textContent = paymentSyncStatusText();
      toast('✓ Saved & synced to cloud · customers see it now', 'var(--green)');
    }else{
      toast('⚠️ Saved locally, cloud sync failed: ' + (d && d.error ? d.error : 'unknown'), '#f59e0b', 5000);
    }
  }).catch(function(e){
    if(btn) btn.disabled = false;
    var msg = e && e.message ? e.message : 'network error';
    toast('⚠️ Saved locally, cloud failed: ' + msg, '#f59e0b', 5000);
    console.error('[Payment] cloud save error:', e);
  });
}

function refreshPaymentOptions(){
  var list = getPaymentMethodList();
  var html = '';
  if(!list.length){
    html = '<div style="padding:20px;text-align:center;color:var(--mid);font-size:12px">⚠️ No payment methods enabled. Admin → Payment tab to activate.</div>';
  }
  list.forEach(function(m, i){
    html += '<div class="pay-opt' + (i===0?' selected':'') + '" onclick="selectPay(this)" data-method="' + m.id + '">'
      + '<div class="po-icon" style="background:var(--soft)">' + m.icon + '</div>'
      + '<div class="po-info"><div class="po-name">' + m.label + '</div>'
      + '<div class="po-desc">' + m.desc + '</div></div>'
      + '<div class="po-check"></div></div>';
  });
  var pm = document.getElementById('payMethods');
  if(pm){
    pm.innerHTML = html;
    if(list.length > 0) showPaymentDetails(list[0].id);
  }
}

function showPaymentDetails(methodId){
  var info = getPaymentInfo();
  var d = info[methodId];
  if(!d) return;
  var box = document.getElementById('payDetails');
  if(!box) return;
  var h = '<div style="background:var(--soft);border:1.5px solid var(--border);border-radius:12px;padding:14px;margin-top:12px">';
  h += '<div style="font-size:11px;color:var(--mid);font-weight:700;text-transform:uppercase;margin-bottom:8px">📋 Payment Instructions</div>';
  if(methodId === 'momo'){
    if(d.name)   h += rowKV('Operator', d.name);
    if(d.number) h += rowKV('Phone / Wallet', '<b style="color:var(--orange);font-family:monospace;font-size:15px">' + d.number + '</b>');
    if(d.country) h += rowKV('Coverage', d.country);
    if(d.qrUrl)  h += '<div style="text-align:center;margin:8px 0"><img src="' + d.qrUrl + '" alt="QR" style="width:160px;height:160px;border-radius:8px;background:#fff;padding:8px"></div>';
  } else if(methodId === 'bank'){
    if(d.bankName)    h += rowKV('Bank', d.bankName);
    if(d.accountName) h += rowKV('Account Name', d.accountName);
    if(d.accountNo)   h += rowKV('Account No / IBAN', '<b style="color:var(--orange);font-family:monospace">' + d.accountNo + '</b>');
    if(d.swift)       h += rowKV('SWIFT / BIC', '<b style="font-family:monospace">' + d.swift + '</b>');
    if(d.bankAddr)    h += rowKV('Bank Address', d.bankAddr);
    if(d.currency)    h += rowKV('Currency', d.currency);
  } else if(methodId === 'usdt'){
    if(d.network) h += rowKV('Network', '<b style="color:var(--orange)">' + d.network + '</b>');
    if(d.address) h += rowKV('Wallet', '<b style="color:var(--orange);font-family:monospace;font-size:13px;word-break:break-all">' + d.address + '</b>');
    if(d.rate)    h += rowKV('Rate', d.rate);
    if(d.qrUrl){
      h += '<div style="text-align:center;margin:10px 0"><img src="' + d.qrUrl + '" alt="USDT QR" style="width:180px;height:180px;border-radius:8px;background:#fff;padding:8px"></div>';
      h += '<div style="text-align:center"><button class="btn-primary" style="background:var(--green);font-size:12px;padding:6px 14px" onclick="copyUSDTAddress()">📋 Copy Address</button></div>';
    } else {
      h += '<div style="text-align:center;color:var(--mid);padding:8px;font-size:11px">QR code not uploaded yet.<br>Admin can upload in Admin → Payment tab.</div>';
    }
    if(d.explorer) h += '<div style="text-align:center;margin-top:6px"><a href="' + d.explorer + d.address + '" target="_blank" style="font-size:11px;color:var(--blue);text-decoration:underline">🔗 View on TronScan</a></div>';
  }
  if(d.note) h += '<div style="margin-top:10px;padding:10px;background:rgba(245,158,11,.08);border-radius:8px;font-size:11px;color:var(--mid);line-height:1.5">💡 ' + d.note + '</div>';
  h += '</div>';
  box.innerHTML = h;
  box.style.display = 'block';
}

function copyUSDTAddress(){
  var info = getPaymentInfo();
  var addr = info.usdt && info.usdt.address;
  if(!addr){ toast('Address not set', '#ef4444'); return; }
  if(navigator.clipboard){
    navigator.clipboard.writeText(addr).then(function(){ toast('✓ Address copied', 'var(--green)'); });
  } else {
    var ta = document.createElement('textarea'); ta.value = addr; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
    toast('✓ Address copied', 'var(--green)');
  }
}

function rowKV(k, v){
  return '<div style="display:flex;justify-content:space-between;gap:10px;padding:5px 0;border-bottom:1px dashed var(--border);font-size:12px">'
    + '<span style="color:var(--mid)">' + k + '</span>'
    + '<span style="text-align:right;color:var(--navy);font-weight:600">' + v + '</span></div>';
}

function renderCouponsAdmin(){
  var coupons = getCoupons();
  var redemptions = getCouponRedemptions();
  var h = '<div class="admin-sec">';
  h += '<div class="admin-sec-title"> Coupon Campaigns (' + coupons.length + ')</div>';
  h += '<button class="adm-export" onclick="addNewCoupon()">+ New Coupon</button>';

  /* 每个码一张 */
  coupons.forEach(function(c, idx){
    var uses = redemptions.filter(function(r){return r.code === c.code;}).length;
    var remain = c.maxUses ? Math.max(0, c.maxUses - uses) : '∞';
    var expired = c.expiresAt && (Date.now() > new Date(c.expiresAt).getTime());
    var status = c.active ? (expired ? 'expired' : 'active') : 'inactive';

    h += '<div class="price-card">';
    h += '<div class="pc-route">';
    h += c.code;
    h += ' <span style="font-size:10px;color:#6B7280;font-weight:600">· ' + c.type + ' ' + c.value + (c.type==='percent'?'%':'$') + '</span>';
    h += ' <span style="float:right;font-size:10px;padding:2px 8px;border-radius:6px;background:' + (status==='active'?'rgba(34,197,94,.15)':'rgba(239,68,68,.15)') + ';color:' + (status==='active'?'var(--green)':'#ef4444') + '">' + status + '</span>';
    h += '</div>';
    h += '<div style="font-size:11px;color:#9CA3AF;margin-bottom:8px">' + (c.note||'') + '</div>';
    h += '<table class="adm-table" style="font-size:11px">';
    h += '<tr><td>Uses</td><td class="r">' + uses + (c.maxUses?' / '+c.maxUses:' / ∞') + ' <span style="color:#6B7280">(left: ' + remain + ')</span></td></tr>';
    if(c.minOrder > 0) h += '<tr><td>Min order</td><td class="r">' + fmtMoney(c.minOrder) + '</td></tr>';
    if(c.maxPerUser) h += '<tr><td>Per user limit</td><td class="r">' + c.maxPerUser + '</td></tr>';
    if(c.allowedCountries) h += '<tr><td>Countries</td><td class="r">' + c.allowedCountries.join(', ') + '</td></tr>';
    if(c.allowedMethods) h += '<tr><td>Methods</td><td class="r">' + c.allowedMethods.join(', ') + '</td></tr>';
    if(c.validFrom) h += '<tr><td>Valid from</td><td class="r">' + c.validFrom.slice(0,10) + '</td></tr>';
    if(c.validDaysAfterClaim) h += '<tr><td>Validity</td><td class="r">' + c.validDaysAfterClaim + ' days after claim</td></tr>';
    if(c.expiresAt) h += '<tr><td>Expires</td><td class="r">' + c.expiresAt.slice(0,10) + '</td></tr>';
    /* 新增字段标签 */
    var flags = [];
    if(c.giftable) flags.push('<span style="background:rgba(236,72,153,.15);color:#ec4899;padding:1px 6px;border-radius:4px;font-size:9px">🎁 GIFTABLE</span>');
    if(c.newCustomerOnly) flags.push('<span style="background:rgba(34,197,94,.15);color:var(--green);padding:1px 6px;border-radius:4px;font-size:9px">NEW ONLY</span>');
    if(flags.length) h += '<tr><td>Flags</td><td class="r">' + flags.join(' ') + '</td></tr>';
    h += '</table>';
    h += '<div style="margin-top:10px;display:flex;gap:6px">';
    h += '<button onclick="toggleCoupon(' + idx + ')" class="adm-export" style="flex:1;margin:0">' + (c.active ? 'Disable' : 'Enable') + '</button>';
    h += '<button onclick="resetCouponUsage(' + idx + ')" class="adm-export" style="flex:1;margin:0">Reset Uses</button>';
    h += '<button onclick="deleteCoupon(' + idx + ')" class="adm-export" style="flex:1;margin:0;color:#ef4444">Delete</button>';
    h += '</div>';
    h += '</div>';
  });

  /* 使用记录 */
  h += '<div class="admin-sec-title" style="margin-top:24px"> Recent Redemptions (' + redemptions.length + ')</div>';
  if(redemptions.length){
    h += '<table class="adm-table"><thead><tr><th>Code</th><th>Customer</th><th class="r">Discount</th><th class="r">Order</th><th>When</th></tr></thead><tbody>';
    redemptions.slice(-15).reverse().forEach(function(r){
      h += '<tr><td><b style="color:var(--orange)">' + r.code + '</b></td><td>' + r.customer + '</td><td class="r">-' + fmtMoney((r.discount||0)).toFixed(2) + '</td><td class="r">' + fmtMoney((r.orderTotal||0)).toFixed(0) + '</td><td style="font-size:10px;color:#6B7280">' + (r.ts||'').slice(0,16).replace('T',' ') + '</td></tr>';
    });
    h += '</tbody></table>';
  } else {
    h += '<div style="color:#6B7280;font-size:12px;padding:10px 0">No redemptions yet.</div>';
  }

  /* 赠送记录 */
  var gifts = JSON.parse(localStorage.getItem('okad_coupon_gifts')||'[]');
  if(gifts.length){
    h += '<div class="admin-sec-title" style="margin-top:24px"> Gift Events (' + gifts.length + ')</div>';
    h += '<table class="adm-table"><thead><tr><th>Code</th><th>From</th><th>To</th><th>When</th></tr></thead><tbody>';
    gifts.slice(-10).reverse().forEach(function(g){
      h += '<tr><td><b style="color:#ec4899">' + g.code + '</b></td><td>' + (g.from||'').slice(0,12) + '</td><td>' + (g.to||'').slice(0,12) + '</td><td style="font-size:10px;color:#6B7280">' + new Date(g.ts).toISOString().slice(0,16).replace('T',' ') + '</td></tr>';
    });
    h += '</tbody></table>';
  }

  /* 推荐统计 */
  var users = getAllUsers();
  var referredCount = users.filter(function(u){return u.referredBy;}).length;
  if(referredCount){
    h += '<div class="admin-sec-title" style="margin-top:24px"> Referral Stats</div>';
    h += '<div class="stat-box"><div class="lbl">Users via referral</div><div class="val">' + referredCount + '</div><div class="sub">of ' + users.length + ' total users</div></div>';
  }

  /* 总节省 */
  var totalSaved = redemptions.reduce(function(s,r){ return s + (r.discount||0); }, 0);
  h += '<div class="stat-box" style="margin-top:14px"><div class="lbl">Total Customer Savings</div>';
  h += '<div class="val" style="color:var(--green)">-' + fmtMoney(totalSaved.toFixed(2)) + '</div>';
  h += '<div class="sub">' + redemptions.length + ' redemptions across ' + coupons.length + ' campaigns</div></div>';

  h += '</div>';
  return h;
}
function toggleCoupon(idx){
  var coupons = getCoupons();
  coupons[idx].active = !coupons[idx].active;
  saveCoupons(coupons);
  adminTab(document.querySelectorAll('.admin-tab')[5], 'coupons');
  toast('✓ Coupon ' + (coupons[idx].active ? 'enabled' : 'disabled'), 'var(--green)');
}
function resetCouponUsage(idx){
  if(!confirm('Reset usage history for this coupon? Customers can use it again.')) return;
  var coupon = getCoupons()[idx];
  var redemptions = getCouponRedemptions().filter(function(r){ return r.code !== coupon.code; });
  saveCouponRedemptions(redemptions);
  adminTab(document.querySelectorAll('.admin-tab')[5], 'coupons');
  toast('✓ Usage reset for ' + coupon.code, 'var(--green)');
}
function deleteCoupon(idx){
  if(!confirm('Delete this coupon? Cannot be undone.')) return;
  var coupons = getCoupons();
  coupons.splice(idx, 1);
  saveCoupons(coupons);
  adminTab(document.querySelectorAll('.admin-tab')[5], 'coupons');
  toast('✓ Coupon deleted', 'var(--green)');
}
function addNewCoupon(){
  var code = prompt('Enter new coupon code (uppercase, no spaces):');
  if(!code) return;
  code = code.trim().toUpperCase().replace(/\s/g,'');
  var value = parseFloat(prompt('Discount value (4.31 = GH₵50 off OR 10 = 10% off):'));
  if(isNaN(value) || value <= 0) return;
  var type = prompt('Type: "fixed" or "percent":');
  if(type !== 'fixed' && type !== 'percent') return;
  var minOrder = parseFloat(prompt('Minimum order amount (0 = no limit):')) || 0;
  var maxUses = prompt('Max total uses (blank = unlimited):');
  maxUses = maxUses ? parseInt(maxUses) : null;
  var validDays = prompt('Validity in days after claim (blank = forever, e.g. 30 = expires 30d after first use):');
  validDays = validDays ? parseInt(validDays) : null;
  var giftable = confirm('Make this coupon GIFTABLE? (Can be sent to new customers only)');
  var newOnly = confirm('Restrict to NEW CUSTOMERS ONLY? (First-time buyers)');
  var countries = prompt('Limit to countries (blank = all, e.g. NG,KE,ZA):');
  countries = countries ? countries.split(',').map(function(c){return c.trim().toUpperCase();}) : null;

  var coupons = getCoupons();
  coupons.push({
    code: code, type: type, value: value,
    minOrder: minOrder,
    expiresAt: null,
    maxUses: maxUses, maxPerUser: 1,
    allowedCountries: countries, allowedMethods: null,
    active: true,
    note: 'Created ' + new Date().toISOString().slice(0,10),
    /* 新增字段 */
    validFrom: null,
    validDaysAfterClaim: validDays,
    giftable: giftable,
    newCustomerOnly: newOnly
  });
  saveCoupons(coupons);
  adminTab(document.querySelectorAll('.admin-tab')[5], 'coupons');
  toast('✓ Created ' + code + (giftable ? ' (giftable)' : '') + (newOnly ? ' (new only)' : ''), 'var(--green)');
}
/* ----- Tab: Cooperation Inquiries (商务合作咨询) ----- */
var BC_TYPE_LABEL = {
  supplier:'🏭 Supplier', logistics:'🚚 Logistics', clearance:'🛃 Clearance',
  warehouse:'🏢 Warehouse', lastmile:'🚐 Last-mile', other:'💼 Other'
};

/* ----- AI 采购线索(来自 Exa 搜索结果的两种选择) ----- */
function getProcureLeads(){
  var arr = [];
  try { arr = JSON.parse(localStorage.getItem('okad_inquiries')||'[]'); } catch(e){ arr=[]; }
  return arr.slice().reverse();   /* 新的在前 */
}

function renderProcureLeads(){
  var leads = getProcureLeads();
  var assisted = leads.filter(function(x){ return x.type === 'okad_assisted'; });
  var self_ = leads.filter(function(x){ return x.type === 'self_purchase'; });
  var guestCnt = leads.filter(function(x){ return x.isGuest; }).length;
  /* 潜在收入:7% 服务费, 按 GH₵9,280 货值粗估 */
  var potential = assisted.length * 40;

  var h = '<div class="admin-sec">';
  h += '<div class="admin-sec-title">📦 AI Procurement Leads (' + leads.length + ')</div>';

  /* 概览 */
  h += '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:14px">';
  h += '<div style="background:var(--navy);color:#fff;border-radius:10px;padding:12px;text-align:center">'
     + '<div style="font-size:20px;font-weight:800">' + leads.length + '</div>'
     + '<div style="font-size:10px;opacity:.75;margin-top:2px">Total Leads</div></div>';
  h += '<div style="background:#fff;border:2px solid var(--green);border-radius:10px;padding:12px;text-align:center">'
     + '<div style="font-size:20px;font-weight:800;color:var(--green)">' + assisted.length + '</div>'
     + '<div style="font-size:10px;color:var(--mid);margin-top:2px">🤝 Assisted (7% fee)</div></div>';
  h += '<div style="background:#fff;border:2px solid var(--navy);border-radius:10px;padding:12px;text-align:center">'
     + '<div style="font-size:20px;font-weight:800;color:var(--navy)">' + self_.length + '</div>'
     + '<div style="font-size:10px;color:var(--mid);margin-top:2px">🛒 Self Purchase</div></div>';
  h += '<div style="background:#fff;border:2px solid var(--orange);border-radius:10px;padding:12px;text-align:center">'
     + '<div style="font-size:20px;font-weight:800;color:var(--orange)">' + fmtMoney(potential) + '+</div>'
     + '<div style="font-size:10px;color:var(--mid);margin-top:2px">Est. Fee Value</div></div>';
  h += '</div>';

  h += '<div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap">';
  h += '<button class="adm-export" onclick="exportProcureLeadsCSV()">📥 Export Leads CSV</button>';
  h += '<button class="adm-export" style="background:#EF4444" onclick="clearProcureLeads()">🗑 Clear All</button>';
  h += '</div>';

  h += '<div style="font-size:11px;color:var(--mid);margin-bottom:12px;line-height:1.6;background:rgba(37,99,235,.06);border-left:3px solid #3B82F6;padding:8px 10px;border-radius:6px">'
     + 'Source: submitted by customers after searching <b>AI Find Goods</b>. 🛒 = customer buys direct from the supplier (no service fee, but useful for repeat-business recall);'
     + '🤝 = customer entrusts OKAD to purchase on their behalf (7% service fee). Of these, <b>' + guestCnt + '</b> came from unregistered guests.</div>';

  if(!leads.length){
    h += '<div class="adm-empty"><div class="empty-icon">📦</div>'
       + '<div>No procurement leads yet</div>'
       + '<div style="font-size:11px;color:var(--mid);margin-top:6px">Appears here after a customer searches in AI Find Goods and clicks the button</div></div>';
    h += '</div>';
    return h;
  }

  h += '<input id="leadSearch" class="adm-search" placeholder="🔍 Search product, customer, contact…" oninput="filterProcureLeads()" style="margin-bottom:12px">';

  h += '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">';
  h += '<span class="adm-pill on" data-ltype="all" onclick="filterLeadType(this,\'all\')">All (' + leads.length + ')</span>';
  h += '<span class="adm-pill" data-ltype="okad_assisted" onclick="filterLeadType(this,\'okad_assisted\')">🤝 Assisted (' + assisted.length + ')</span>';
  h += '<span class="adm-pill" data-ltype="self_purchase" onclick="filterLeadType(this,\'self_purchase\')">🛒 Self Purchase (' + self_.length + ')</span>';
  h += '</div>';

  leads.forEach(function(e, idx){
    var isAssisted = e.type === 'okad_assisted';
    var contact = e.phone || e.email || '';
    var link = e.contactLink || (e.email ? 'mailto:' + e.email : (contact ? 'https://wa.me/' + contact.replace(/\D/g,'') : ''));
    var host = ''; try{ host = new URL(e.url).hostname.replace('www.',''); }catch(e){ host = e.domain || ''; }
    var followupKind = isAssisted ? 'assisted' : 'self-purchase';

    h += '<div class="inq-card lead-card" data-ltype="' + e.type + '" data-lkey="' + idx + '" style="border-left:4px solid ' + (isAssisted ? 'var(--orange)' : 'var(--navy)') + '">';
    h += '<div class="inq-head">';
    h += '<div class="inq-co">' + (isAssisted ? '🤝 OKAD Assisted · 7% fee' : '🛒 Self Purchase · no fee')
       + ' · <b>' + (e.title||'—').slice(0,46) + '</b></div>';
    h += '</div>';
    h += adminFollowupMetaHtml(followupKind, e.id, adminFollowupSource(isAssisted ? 'assisted' : 'self-purchase', e), e.date || e.ts || e.createdAt || null);
    h += '<div class="inq-grid">';
    h += '<div><span class="lbl">👤 Customer</span><span class="val">' + (e.customer||'Guest')
       + (e.isGuest ? ' <span style="font-size:9px;background:var(--orange);color:#000;padding:1px 5px;border-radius:4px;font-weight:700">GUEST</span>' : '') + '</span></div>';
    h += '<div><span class="lbl">📞 Contact</span><span class="val">'
       + (contact ? '<a href="' + link + '" target="_blank" style="color:var(--blue);text-decoration:none;font-weight:600">' + contact + '</a>' : '—') + '</span></div>';
    h += '<div><span class="lbl">🔢 Qty</span><span class="val">' + (e.qty || '—') + '</span></div>';
    h += '<div><span class="lbl">🌍 Geo</span><span class="val">' + (e.geo || '—') + '</span></div>';
    h += '<div><span class="lbl">🏭 Supplier</span><span class="val">' + (host || '—') + '</span></div>';
    h += '<div><span class="lbl">🌐 IP</span><span class="val" style="font-family:monospace;font-size:10px">' + (e.ip || '—') + '</span></div>';
    h += '</div>';
    if(e.note){
      h += '<div class="inq-note">📝 ' + (e.note.length>300 ? e.note.slice(0,300)+'…' : e.note) + '</div>';
    }
    h += '<div style="display:flex;gap:8px;margin-top:8px">';
    h += '<a href="' + e.url + '" target="_blank" style="flex:1;text-align:center;padding:7px;background:var(--bg);border:1px solid var(--brd);border-radius:8px;font-size:11px;font-weight:700;color:var(--navy);text-decoration:none">🔗 Open Supplier Page</a>';
    if(link){
      h += '<a href="' + link + '" target="_blank" style="flex:1;text-align:center;padding:7px;background:var(--green);border-radius:8px;font-size:11px;font-weight:700;color:#fff;text-decoration:none">💬 Contact Customer</a>';
    }
    h += '</div>';
    h += '</div>';
  });

  h += '</div>';
  return h;
}

function filterProcureLeads(){
  var q = (document.getElementById('leadSearch') ? document.getElementById('leadSearch').value : '').toLowerCase();
  document.querySelectorAll('.lead-card').forEach(function(c){
    c.style.display = (!q || c.textContent.toLowerCase().indexOf(q)>=0) ? '' : 'none';
  });
}
function filterLeadType(el, t){
  document.querySelectorAll('.adm-pill').forEach(function(p){ p.classList.remove('on'); });
  el.classList.add('on');
  document.querySelectorAll('.lead-card').forEach(function(c){
    c.style.display = (t==='all' || c.dataset.ltype === t) ? '' : 'none';
  });
}
function exportProcureLeadsCSV(){
  var arr = getProcureLeads();
  var csv = 'ID,Time,Type,Customer,IsGuest,Contact,Qty,Product,SupplierURL,Fee,Note,IP,Geo\n';
  arr.forEach(function(e){
    var note = (e.note||'').replace(/\n/g,' ').replace(/,/g,';').replace(/"/g,'""');
    var host = ''; try{ host = new URL(e.url).hostname; }catch(x){ host = e.domain||''; }
    csv += (e.id||'') + ',' + (e.date||'') + ',' + (e.type||'') + ','
      + '"' + (e.customer||'').replace(/"/g,'""') + '",'
      + (e.isGuest ? 'YES' : 'NO') + ','
      + '"' + ((e.phone||'')+' '+(e.email||'')).trim().replace(/"/g,'""') + '",'
      + (e.qty||'') + ','
      + '"' + (e.title||'').replace(/"/g,'""') + '",'
      + '"' + host + ' ' + (e.url||'') + '",'
      + (e.fee||'0') + ','
      + '"' + note + '",'
      + (e.ip||'') + ',' + (e.geo||'') + '\n';
  });
  downloadCSV('okad_procurement_leads.csv', csv);
  toast('✓ Exported ' + arr.length + ' leads', 'var(--green)');
}
function clearProcureLeads(){
  if(!confirm('Clear all procurement leads? This cannot be undone.')) return;
  localStorage.removeItem('okad_inquiries');
  adminTab(document.querySelector('.admin-tab[onclick*="inquiries"]'), 'inquiries');
  toast('🗑 Cleared', 'var(--orange)');
}

function renderInquiriesAdmin(){
  var arr = [];
  try { arr = JSON.parse(localStorage.getItem('okad_partner_inquiries')||'[]'); } catch(e){ arr=[]; }

  /* 先渲染 AI 采购线索 */
  var h = renderProcureLeads();

  h += '<div class="admin-sec">';
  h += '<div class="admin-sec-title">🤝 Business Cooperation Inquiries (' + arr.length + ')</div>';
  h += '<div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap">';
  h += '<button class="adm-export" onclick="exportInquiriesCSV()">📥 Export CSV</button>';
  h += '<button class="adm-export" style="background:#EF4444" onclick="clearInquiries()">🗑 Clear All</button>';
  h += '</div>';

  if(!arr.length){
    h += '<div class="adm-empty"><div class="empty-icon">🤝</div>'
       + '<div>No inquiries yet</div>'
       + '<div style="font-size:11px;color:var(--mid);margin-top:6px">Clients submit via Connect → Business Cooperation card</div></div>';
    h += '</div>';
    return h;
  }

  h += '<input id="inqSearch" class="adm-search" placeholder="🔍 Search company, phone, country…" oninput="filterInquiries()" style="margin-bottom:12px">';

  /* 类型筛选 */
  var types = {};
  arr.forEach(function(x){ types[x.type] = (types[x.type]||0) + 1; });
  h += '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">';
  h += '<span class="adm-pill on" data-ftype="all" onclick="filterInqType(this,\'all\')">All (' + arr.length + ')</span>';
  Object.keys(BC_TYPE_LABEL).forEach(function(t){
    h += '<span class="adm-pill" data-ftype="' + t + '" onclick="filterInqType(this,\'' + t + '\')">' + BC_TYPE_LABEL[t] + ' (' + (types[t]||0) + ')</span>';
  });
  h += '</div>';

  arr.forEach(function(e, idx){
    var d = new Date(e.ts);
    var dStr = d.toISOString().slice(0,10) + ' ' + d.toTimeString().slice(0,5);
    h += '<div class="inq-card" data-itype="' + e.type + '" data-ikey="' + idx + '">';
    h += '<div class="inq-head">';
    h += '<div class="inq-co">' + (BC_TYPE_LABEL[e.type]||e.type) + ' · <b>' + (e.company||'').slice(0,40) + '</b></div>';
    h += '<div class="inq-date">' + dStr + '</div>';
    h += '</div>';
    h += '<div class="inq-grid">';
    h += '<div><span class="lbl">📞 Phone</span><span class="val">' + (e.phone||'—') + '</span></div>';
    h += '<div><span class="lbl">🌍 Country</span><span class="val">' + (e.country||'—') + (e.userCountry ? ' <span style="opacity:.5">(user: ' + e.userCountry + ')</span>' : '') + '</span></div>';
    h += '<div><span class="lbl">🏷 ID</span><span class="val"><code style="font-size:10px">' + (e.id||'—') + '</code></span></div>';
    h += '<div><span class="lbl">🌐 IP</span><span class="val" style="font-family:monospace;font-size:10px">' + (e.ip||'—') + '</span></div>';
    h += '</div>';
    if(e.note){
      h += '<div class="inq-note">📝 ' + (e.note.length>300 ? e.note.slice(0,300)+'…' : e.note) + '</div>';
    }
    h += '</div>';
  });

  h += '</div>';
  return h;
}

function filterInquiries(){
  var q = (document.getElementById('inqSearch').value||'').toLowerCase();
  document.querySelectorAll('.inq-card').forEach(function(c){
    c.style.display = (!q || c.textContent.toLowerCase().indexOf(q)>=0) ? '' : 'none';
  });
}
function filterInqType(el, t){
  document.querySelectorAll('.adm-pill').forEach(function(p){ p.classList.remove('on'); });
  el.classList.add('on');
  document.querySelectorAll('.inq-card').forEach(function(c){
    c.style.display = (t==='all' || c.dataset.itype === t) ? '' : 'none';
  });
}
function exportInquiriesCSV(){
  var arr = [];
  try { arr = JSON.parse(localStorage.getItem('okad_partner_inquiries')||'[]'); } catch(e){ arr=[]; }
  var csv = 'ID,Time,Type,Company,Phone,Country,Note,IP,UserCountry\n';
  arr.forEach(function(e){
    var note = (e.note||'').replace(/\n/g,' ').replace(/,/g,';').replace(/"/g,'""');
    csv += (e.id||'') + ',' + new Date(e.ts).toISOString() + ',' + (e.type||'') + ','
      + '"' + (e.company||'').replace(/"/g,'""') + '",'
      + (e.phone||'') + ',' + '"' + (e.country||'').replace(/"/g,'""') + '",'
      + '"' + note + '",'
      + (e.ip||'') + ',' + (e.userCountry||'') + '\n';
  });
  downloadCSV('okad_cooperation_inquiries.csv', csv);
  toast('✓ Exported ' + arr.length + ' inquiries', 'var(--green)');
}
function clearInquiries(){
  if(!confirm('Clear all cooperation inquiries? This cannot be undone.')) return;
  localStorage.removeItem('okad_partner_inquiries');
  adminTab(document.querySelector('.admin-tab[onclick*="inquiries"]'), 'inquiries');
  toast('🗑 Cleared', 'var(--orange)');
}

function exportOrdersCSV(){
  var orders = getOrders();
  var csv = 'ID,Date,Route,Method,Weight,Volume,Quote,Cost,Profit,Customer\n';
  orders.forEach(function(o){
    csv += o.id + ',' + o.date + ',' + (o.route||'') + ',' + (o.method||'') + ','
      + (o.wt||0) + ',' + (o.vol||0) + ',' + (o.quote||0) + ',' + (o.cost||0) + ','
      + (o.profit||0) + ',' + (o.customer||'Guest') + '\n';
  });
  downloadCSV('okad_orders.csv', csv);
}

/* ===== 实时汇率(Worker /api/exchange-rates 代理, 1 小时缓存) ===== */
async function fetchExchangeRates(force){
  var CACHE_KEY = 'okad_exchange_rates';
  try{
    var cached = JSON.parse(localStorage.getItem(CACHE_KEY)||'null');
    if(!force && cached && Date.now() - cached.ts < 3600000){
      return cached;
    }
  }catch(e){}
  var cfg = {};
  try{ cfg = (typeof getAIConfig==='function') ? getAIConfig() : {}; }catch(e){ cfg = {}; }
  var workerUrl = apiBase();
  if(!apiReady()){
    /* 没配 Worker → 用硬编码兜底 */
    return {
      base:'USD', ts:Date.now(), source:'hardcoded',
      rates:{ GHS:12.5, NGN:1580, KES:129, ZAR:18.2, EGP:49.5, TZS:2510, UGX:3700, XOF:605, MAD:9.9, CNY:7.2, USD:1 }
    };
  }
  try{
    var res = await fetch(workerUrl + '/api/exchange-rates', {
      method: 'POST', headers: { 'Content-Type':'application/json' }, body: '{}'
    });
    var data = await res.json();
    if(data && data.ok){
      try{ localStorage.setItem(CACHE_KEY, JSON.stringify(data)); }catch(e){}
      return data;
    }
  }catch(e){ console.warn('[exchange-rates]', e); }
  /* 网络失败:返回 stale cache 或 fallback */
  try{
    var stale = JSON.parse(localStorage.getItem(CACHE_KEY)||'null');
    if(stale) return stale;
  }catch(e){}
  return { base:'USD', ts:Date.now(), source:'fallback', rates:{ GHS:12.5, NGN:1580, KES:129, ZAR:18.2, EGP:49.5, CNY:7.2, USD:1 }};
}

/* 把 USD 价格转成某国货币 (用于客户看到的「折合本地币」) */
function convertFromUSD(usdAmount, currency){
  currency = (currency||'USD').toUpperCase();
  if(currency === 'USD') return { amount: usdAmount, symbol:'$', display: fmtMoney(usdAmount.toFixed)(2) };
  var cached = null;
  try{ cached = JSON.parse(localStorage.getItem('okad_exchange_rates')||'null'); }catch(e){}
  var rate = (cached && cached.rates && cached.rates[currency]) ? cached.rates[currency] : null;
  if(!rate){
    /* fallback 静态汇率 */
    var fb2 = { GHS:12.5, NGN:1580, KES:129, ZAR:18.2, EGP:49.5, TZS:2510, UGX:3700, XOF:605, MAD:9.9, CNY:7.2 };
    rate = fb2[currency] || 1;
  }
  var symbolMap = { GHS:'₵', NGN:'₦', KES:'KSh', ZAR:'R', EGP:'E£', TZS:'TSh', UGX:'USh', XOF:'CFA', MAD:'DH', CNY:'¥', EUR:'€', GBP:'£' };
  var sym = symbolMap[currency] || (currency + ' ');
  var local = usdAmount * rate;
  return { amount: local, symbol: sym, display: sym + ' ' + local.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, ',') };
}

/* ===== 汇率配置云端同步:后台改一次,全站所有访客生效 ===== */
/* 云端拉取:GET /api/fx-config → 覆盖本地缓存 → 重算全站价格。
   拉取失败(离线/未部署 Worker)时保留本地配置,不影响页面。 */
async function pullFxConfig(opts){
  opts = opts || {};
  try{
    var res = await fetch(apiUrl('/api/fx-config'), { method:'GET' });
    var data = await res.json();
    if(data && data.ok && data.fx && typeof data.fx.final === 'number' && data.fx.final > 0){
      var prev = null;
      try{ prev = JSON.parse(localStorage.getItem('okad_fx_config')||'null'); }catch(e){}
      var localTs = (prev && Number(prev.ts)) || 0;
      var cloudTs = Number(data.fx.ts) || 0;
      /* 谁新听谁的:只有云端比本机新才覆盖。
         后台刚 Save 的配置 ts 是最新的 → 刷新后保留本机值,不会被云端旧值冲掉;
         别的设备 Push 了新汇率 → 云端 ts 更新 → 覆盖本机并刷新生效。 */
      if(cloudTs > localTs){
        var changed = !prev || Math.abs(Number(prev.final) - Number(data.fx.final)) > 0.001;
        saveFxConfig(data.fx);
        if(typeof USD_TO_GHS !== 'undefined') USD_TO_GHS = data.fx.final;
        if(opts.repaint !== false && typeof repaintAllPrices === 'function') repaintAllPrices();
        if(changed && !opts.noReload){
          try{
            if(!sessionStorage.getItem('okad_fx_reloaded')){
              sessionStorage.setItem('okad_fx_reloaded', '1');
              setTimeout(function(){ try{ location.reload(); }catch(e){} }, 300);
            }
          }catch(e){}
        }
        data.fx.source = data.source || 'cloud';
        return data.fx;
      }
      /* 本机更新:以本机为准,并把 ts 带出去给 Pull 显示用 */
      if(prev){ data.fx = Object.assign({}, prev, {source:'local'}); return data.fx; }
      data.fx.source = data.source || 'cloud';
      return data.fx;
    }
  }catch(e){ /* 离线:用本地配置兜底 */ }
  return null;
}
/* 云端写入:后台保存汇率差/最终汇率 → POST(带管理密钥) → 同步全站。 */
async function pushFxConfig(cfg){
  var payload = { fx: { market: cfg.market, spread: cfg.spread, final: cfg.final, ts: Date.now() } };
  try{
    var headers = Object.assign({ 'Content-Type':'application/json' }, (typeof adminKeyHeader==='function')?adminKeyHeader():{});
    var res = await fetch(apiUrl('/api/fx-config'), { method:'POST', headers: headers, body: JSON.stringify(payload) });
    var data = await res.json();
    return !!(data && data.ok);
  }catch(e){ return false; }
}
/* 汇率变更后重算全站可见价格:报价卡、运费表等带 data-usd 的节点。
   价格源仍是 USD(data-usd),这里统一用新汇率刷新显示文字。 */
function repaintAllPrices(){
  try{
    document.querySelectorAll('[data-usd]').forEach(function(el){
      var usd = Number(el.getAttribute('data-usd'));
      if(isFinite(usd) && el.textContent) el.textContent = fmtMoney(usd);
    });
  }catch(e){}
}

/* 启动时拉一次汇率(若 Worker 已配) */
try{
  var aiCfg = {};
  try{ aiCfg = JSON.parse(localStorage.getItem('okad_ai_config')||'{}'); }catch(e){}
  if(aiCfg.workerUrl){
    fetchExchangeRates(false).catch(function(){});
  }
  /* 汇率配置:无论是否配 Worker,同源 /api 都尝试拉一次,拿后台最新值 */
  if(typeof pullFxConfig === 'function') pullFxConfig().catch(function(){});
}catch(e){}
function saveAIConfig(partial){
  var cfg = {};
  try { cfg = JSON.parse(localStorage.getItem('okad_ai_config')||'{}'); } catch(e){ cfg = {}; }
  Object.keys(partial).forEach(function(k){ cfg[k] = partial[k]; });
  try { localStorage.setItem('okad_ai_config', JSON.stringify(cfg)); } catch(e){}
}

function renderAIAdmin(){
  var cfg = { workerUrl:'', mockMode:true, dailyQuota:5 };
  try { cfg = Object.assign(cfg, JSON.parse(localStorage.getItem('okad_ai_config')||'{}')); } catch(e){}
  var dbCfg = (DB && DB.cfg) ? DB.cfg : (function(){try{return JSON.parse(localStorage.getItem('okad_db_config')||'null');}catch(e){return null;}})();
  var recCount = 0;
  try { recCount = JSON.parse(localStorage.getItem('okad_muse_records')||'[]').length; } catch(e){}

  /* recent records */
  var records = [];
  try { records = JSON.parse(localStorage.getItem('okad_muse_records')||'[]').slice(0, 30); } catch(e){}
  var recHtml = '';
  if(records.length === 0){
    recHtml = '<div style="text-align:center;color:var(--mid);padding:20px;font-size:12px">No generations yet</div>';
  } else {
    recHtml = '<div style="font-size:11px;font-weight:700;color:var(--mid);margin:14px 0 8px">Recent generations (' + recCount + ' total)</div>';
    records.forEach(function(r){
      var dt = new Date(r.ts).toISOString().slice(0,16).replace('T',' ');
      var modeBadge = r.mode === 'live'
        ? '<span style="background:#10B981;color:#fff;padding:1px 6px;border-radius:6px;font-size:9px;font-weight:700">LIVE</span>'
        : '<span style="background:#F59E0B;color:#fff;padding:1px 6px;border-radius:6px;font-size:9px;font-weight:700">MOCK</span>';
      recHtml += '<div style="display:flex;gap:8px;padding:8px;border-bottom:1px solid var(--brd);font-size:11px;align-items:center">' +
        '<span style="color:var(--mid);font-family:monospace;min-width:120px">' + dt + '</span>' +
        '<span style="flex:1;color:var(--navy);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escapeHtml(r.product) + '</span>' +
        '<span style="color:var(--mid);font-size:10px">' + escapeHtml(r.scene) + '</span>' +
        modeBadge +
        '</div>';
    });
  }

  /* live status */
  var liveStatus = (apiBase() && !cfg.mockMode)
    ? '<span style="color:var(--green);font-weight:700">● Live API (Worker connected)</span>'
    : '<span style="color:var(--orange);font-weight:700">● Mock Mode (deploy Worker to enable real images)</span>';

  var dbStatus = dbCfg && dbCfg.workerUrl
    ? '<span style="color:var(--green);font-weight:700">● Cloud DB connected (via Worker → D1)</span>'
    : '<span style="color:var(--mid);font-weight:700">○ Not configured (data stays in localStorage)</span>';

  return '<div style="padding:14px">' +
    '<div style="font-size:14px;font-weight:700;color:var(--navy);margin-bottom:4px">🎨 AI Marketing Image (Meta Muse)</div>' +
    '<div style="font-size:11px;color:var(--mid);margin-bottom:14px">Status: ' + liveStatus + '</div>' +

    '<div class="form-field"><label>Cloudflare Worker URL</label>' +
    '<input id="aiWorkerUrl" type="text" placeholder="https://okad-unified.YOUR-SUBDOMAIN.workers.dev" value="' + escapeHtml(cfg.workerUrl) + '" style="font-family:monospace;font-size:11px">' +
    '<div style="font-size:10px;color:var(--mid);margin-top:4px">Paste your deployed Worker URL here. See README in /workspace/deploy/ai-worker/ for setup.</div>' +
    '</div>' +

    '<div class="form-field"><label>Daily quota per user</label>' +
    '<input id="aiQuota" type="number" min="1" max="50" value="' + cfg.dailyQuota + '" style="width:120px">' +
    '</div>' +

    '<div class="form-field"><label style="display:flex;align-items:center;gap:6px;cursor:pointer">' +
    '<input id="aiMock" type="checkbox" ' + (cfg.mockMode?'checked':'') + '> ' +
    '<span>Force Demo Mode (always show mock, ignore Worker)</span>' +
    '</label></div>' +

    '<button class="btn-primary" onclick="saveAISettings()" style="margin-top:8px">💾 Save AI Settings</button>' +

    /* ============ Cloud DB (D1 via Worker) ============ */
    '<div style="border-top:1px dashed var(--brd);margin:24px 0 16px;padding-top:18px">' +
    '<div style="font-size:14px;font-weight:700;color:var(--navy);margin-bottom:4px">☁️ Cloud Database (Cloudflare D1)</div>' +
    '<div style="font-size:11px;color:var(--mid);margin-bottom:14px">Status: ' + dbStatus + '</div>' +

    '<div style="font-size:11px;color:var(--navy);margin-bottom:8px;background:var(--orange-l);padding:10px;border-radius:8px;line-height:1.5">' +
    '💡 <b>Option B:</b> All data stored in Cloudflare D1 (SQLite), accessed via the Worker URL above.' +
    'No Supabase, no extra accounts needed. <b>1 Worker = AI + DB + Email + SMS</b>.' +
    '</div>' +

    '<div class="form-field"><label>Worker URL (shares config with the database above)</label>' +
    '<input id="dbUrl" type="text" placeholder="https://okad-unified.YOUR-SUBDOMAIN.workers.dev" value="' + escapeHtml((dbCfg && dbCfg.workerUrl) || '') + '" style="font-family:monospace;font-size:11px">' +
    '<div style="font-size:10px;color:var(--mid);margin-top:4px">DB config and AI config share the same Worker URL. This only shows the current value — to change it, edit "Cloudflare Worker URL" above.</div>' +
    '</div>' +

    '<div style="display:flex;gap:8px">' +
    '<button class="btn-primary" onclick="saveDBSettings()" style="flex:1">💾 Sync from Worker URL</button>' +
    '<button class="btn-secondary" onclick="testDBConnection()" style="flex:1">🔌 Test Connection</button>' +
    '</div>' +
    '<div style="display:flex;gap:8px;margin-top:8px">' +
    '<button class="btn-secondary" onclick="syncLocalToCloud()" style="flex:1">⬆️ Sync Local → Cloud</button>' +
    '<button class="btn-secondary" onclick="syncCloudToLocal()" style="flex:1">⬇️ Pull Cloud → Local</button>' +
    '</div>' +
    '<div id="dbSyncStatus" style="margin-top:8px;font-size:11px;color:var(--mid)\"></div>' +
    '</div>' +

    /* ============ Live Exchange Rates ============ */
    '<div style="border-top:1px dashed var(--brd);margin:24px 0 16px;padding-top:18px">' +
    '<div style="font-size:14px;font-weight:700;color:var(--navy);margin-bottom:4px">Live Exchange Rates</div>' +
    '<div id="fxStatus" style="font-size:11px;color:var(--mid);margin-bottom:14px">Loading...</div>' +
    '<div id="fxRatesTable">Fetching from Worker...</div>' +
    '<button class="btn-secondary" onclick="refreshFXAdmin()" style="margin-top:8px">Refresh Now</button>' +
    '<div style="font-size:10px;color:var(--mid);margin-top:6px">Auto-updates every 1 hour via Worker proxy.</div>' +
    '</div>' +

    /* ============ 部署指引 ============ */
    '<div style="background:var(--orange-l);border-radius:10px;padding:12px;margin-top:14px;font-size:11px;line-height:1.6;color:var(--navy)">' +
    '<b>📦 Quick Setup (Option B - All Cloudflare):</b><br>' +
    '1. Sign up for <a href="https://dash.cloudflare.com/sign-up" target="_blank" style="color:#2563EB">Cloudflare</a> (free, no card required)<br>' +
    '2. <code>cd /workspace/deploy/ai-worker && bash setup.sh</code> one-click deploy script<br>' +
    '3. Script auto-creates D1 → runs schema → sets 3 API keys → deploys Worker<br>' +
    '4. Copy the Worker URL → paste it above → turn off Demo Mode → Save<br>' +
    '5. Click ⬆️ Sync Local → Cloud to push existing data to D1 in one click' +
    '</div>' +

    recHtml +
    '</div>';
}

function saveAISettings(){
  var workerUrl = (document.getElementById('aiWorkerUrl')||{}).value || '';
  var quota = parseInt((document.getElementById('aiQuota')||{}).value)||5;
  var mock  = !!(document.getElementById('aiMock')||{}).checked;
  workerUrl = workerUrl.trim();
  saveAIConfig({ workerUrl: workerUrl, dailyQuota: quota, mockMode: mock });
  /* DB 配置同步(共用同一 Worker URL — B 方案) */
  if(workerUrl) DB.saveConfig(workerUrl);
  toast('✓ AI settings saved' + (workerUrl ? ' · DB also configured' : ''), 'var(--green)');
  /* refresh + kick off FX fetch */
  adminTab(document.querySelectorAll('.admin-tab')[8], 'ai');
  setTimeout(function(){ if(typeof refreshFXAdmin === 'function') refreshFXAdmin(); }, 200);
}

function saveDBSettings(){
  var url = ((document.getElementById('dbUrl')||{}).value || '').trim();
  if(url && !url.startsWith('https://')){
    toast('❌ URL must start with https://', '#ef4444'); return;
  }
  if(url && url.indexOf('.workers.dev') < 0 && url.indexOf('.pages.dev') < 0){
    /* 警告但不阻止 — 允许自定义域名 */
    console.warn('[DB.save] URL does not look like a Cloudflare Worker URL');
  }
  var ok = DB.saveConfig(url);
  toast(ok ? '✓ DB config synced from Worker URL' : '✓ DB config cleared (local-only mode)', 'var(--green)');
  adminTab(document.querySelectorAll('.admin-tab')[8], 'ai');
}

async function testDBConnection(){
  if(!DB.cfg || !DB.cfg.workerUrl){
    toast('❌ Save config first', '#ef4444'); return;
  }
  toast('🔌 Testing...', '#3B82F6');
  try{
    /* 调用 Worker health 端点,确认 Worker + D1 都在 */
    var healthBase = (DB.cfg && DB.cfg.workerUrl) ? DB.cfg.workerUrl.replace(/\/$/, '') : apiBase();
    var res = await fetch(healthBase + '/api/db/users?limit=1');
    if(res.ok){
      var data = await res.json();
      toast('✓ Worker + D1 connected! Found ' + (data.count||0) + ' users.', 'var(--green)');
    } else {
      var errText = await res.text();
      toast('❌ HTTP ' + res.status + ' — ' + errText.slice(0, 80), '#ef4444');
    }
  } catch(e){
    toast('❌ Network error: ' + (e.message||''), '#ef4444');
  }
}

/* 把 localStorage 里的所有数据批量推送到 Cloudflare D1 (首次部署时用) */
async function syncLocalToCloud(){
  if(!DB.cfg){ toast('❌ Configure DB first', '#ef4444'); return; }
  var status = document.getElementById('dbSyncStatus');
  if(status) status.textContent = '⏳ Starting upload...';
  var okU=0, failU=0, okO=0, failO=0, okC=0, failC=0;

  /* users */
  try{
    var users = getAllUsers();
    for(var i=0;i<users.length;i++){
      var u = users[i];
      if(!u.email && !u.phone){ failU++; continue; }
      var ok = await DB.upsertUser({
        email: u.email || ('phone_' + u.phone + '@okad.local'),
        name: u.name, phone: u.phone, country: u.country,
        idType: u.idType||'national_id', id: u.id, ip: u.ip,
        kycStatus: u.kycStatus||'pending', kycReason: u.kycReason||'',
        kycTs: u.kycTs||0, kycBy: u.kycBy||'',
        regTs: u.regTs||Date.now()
      });
      ok ? okU++ : failU++;
      if(status) status.textContent = '⏳ Users: ' + (okU+failU) + '/' + users.length;
    }
  }catch(e){ console.warn('[sync users]', e); }

  /* orders */
  try{
    var orders = getOrders();
    for(var j=0;j<orders.length;j++){
      var o = orders[j];
      if(!o.id){ failO++; continue; }
      var ok2 = await DB.createOrder(o);
      ok2 ? okO++ : failO++;
    }
  }catch(e){ console.warn('[sync orders]', e); }

  /* cooperation */
  try{
    var arr = JSON.parse(localStorage.getItem('okad_partner_inquiries')||'[]');
    for(var k=0;k<arr.length;k++){
      var ok3 = await DB.createInquiry(arr[k]);
      ok3 ? okC++ : failC++;
    }
  }catch(e){ console.warn('[sync coop]', e); }

  if(status){
    status.innerHTML = '✅ Done · Users ' + okU + '/' + (okU+failU)
      + ' · Orders ' + okO + '/' + (okO+failO)
      + ' · Coop ' + okC + '/' + (okC+failC);
  }
  toast('✓ Sync complete: ' + okU + ' users, ' + okO + ' orders, ' + okC + ' coop', 'var(--green)');
}

/* 从 Cloudflare D1 拉最新数据覆盖 localStorage(换设备时用) */
async function syncCloudToLocal(){
  if(!DB.cfg){ toast('❌ Configure DB first', '#ef4444'); return; }
  var status = document.getElementById('dbSyncStatus');
  if(status) status.textContent = '⏳ Downloading from cloud...';
  try{
    var users = await DB.listAllUsers();
    if(users && users.length){
      var local = users.map(function(r){
        return {
          email: r.email, name: r.name, phone: r.phone,
          country: r.country, idType: r.id_type, id: r.id_number,
          ip: r.ip, kycStatus: r.kyc_status||'pending',
          kycReason: r.kyc_reason||'', kycTs: r.kyc_ts||0,
          kycBy: r.kyc_by||'', regTs: r.reg_ts||Date.now(),
          lastLogin: r.last_login||Date.now()
        };
      });
      saveAllUsers(local);
      if(status) status.textContent = '✅ Pulled ' + users.length + ' users from cloud. Refresh page.';
      toast('✓ ' + users.length + ' users pulled · refresh page to see KYC sync', 'var(--green)');
    } else {
      if(status) status.textContent = 'ℹ️ Cloud is empty';
      toast('Cloud is empty — nothing to pull', '#3B82F6');
    }
  }catch(e){
    if(status) status.textContent = '❌ Pull failed: ' + e.message;
    toast('❌ Pull failed: ' + e.message, '#ef4444');
  }
}

/* 拉取并渲染汇率表到 Admin AI Tab */
async function refreshFXAdmin(){
  var tbl = document.getElementById('fxRatesTable');
  var sts = document.getElementById('fxStatus');
  if(sts) sts.textContent = '⏳ Fetching...';
  try{
    var data = await fetchExchangeRates(true);
    if(!data || !data.rates){
      if(sts) sts.innerHTML = '<span style="color:#EF4444">Failed to load</span>';
      return;
    }
    var ageMin = Math.round((Date.now() - data.ts) / 60000);
    var ageStr = ageMin < 60 ? (ageMin + ' min ago') : (Math.round(ageMin/60) + ' hr ago');
    var sourceBadge = data.fallback
      ? '<span style="background:#EF4444;color:#fff;padding:2px 6px;border-radius:4px;font-size:9px">FALLBACK</span>'
      : (data.cached
        ? '<span style="background:#10B981;color:#fff;padding:2px 6px;border-radius:4px;font-size:9px">CACHED</span>'
        : '<span style="background:#3B82F6;color:#fff;padding:2px 6px;border-radius:4px;font-size:9px">FRESH</span>');
    if(sts) sts.innerHTML = 'Last updated: ' + ageStr + ' · Source: ' + escapeHtml(data.source||'unknown') + ' ' + sourceBadge;
    var rates = data.rates;
    var symbols = { GHS:'GHS', NGN:'NGN', KES:'KES', ZAR:'ZAR', EGP:'EGP', TZS:'TZ', UGX:'UGX', XOF:'XOF', MAD:'MAD', MZN:'MZN', CNY:'CNY', EUR:'EUR', GBP:'GBP', USD:'USD' };
    var html = '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">';
    Object.keys(rates).forEach(function(k){
      var sym = symbols[k] || k;
      html += '<div style="background:#F7F8FA;border:1px solid var(--brd);border-radius:6px;padding:6px 8px;font-size:11px">' +
        '<span style="color:var(--mid)">' + k + '</span> <b style="color:var(--navy)">' + (typeof rates[k]==='number' ? rates[k].toFixed(2) : rates[k]) + '</b>' +
        '</div>';
    });
    html += '</div>';
    if(tbl) tbl.innerHTML = html;
  }catch(e){
    if(sts) sts.innerHTML = '<span style="color:#EF4444">Error: ' + e.message + '</span>';
  }
}

function escapeHtml(s){
  return String(s||'').replace(/[&<>"']/g, function(c){
    return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c];
  });
}

/* ===== KYC REVIEW ===== */
function kycBadgeHtml(status){
  var map = {
    pending:    { txt:'⏳ Pending',     bg:'#F59E0B', fg:'#fff' },
    approved:   { txt:'✓ Approved',    bg:'#10B981', fg:'#fff' },
    rejected:   { txt:'✗ Rejected',    bg:'#EF4444', fg:'#fff' },
    resubmit:   { txt:'📝 Resubmit',   bg:'#3B82F6', fg:'#fff' }
  };
  var m = map[status] || map.pending;
  return '<span style="background:' + m.bg + ';color:' + m.fg + ';padding:2px 8px;border-radius:6px;font-size:10px;font-weight:700">' + m.txt + '</span>';
}

function renderKycAdmin(){
  /* 先渲染本地数据(秒出),再异步拉云端合并 */
  var localUsers = getAllUsers();
  renderKycList(localUsers, true);

  /* 异步拉云端用户,合并后重新渲染 */
  if(DB && DB.cfg){
    DB.listAllUsers().then(function(cloudRows){
      if(!cloudRows || !cloudRows.length){
        /* 云端没数据,保持本地列表 */
        return;
      }
      /* 把云端用户合并到本地 (email 去重,云端优先) */
      var users = getAllUsers();
      var localByEmail = {};
      users.forEach(function(u){ if(u.email) localByEmail[u.email.toLowerCase()] = u; });

      var changed = false;
      cloudRows.forEach(function(cu){
        var email = (cu.email||'').toLowerCase();
        if(!email) return;
        var local = localByEmail[email];
        if(!local){
          /* 云端有但本地没有 → 新增到本地 */
          users.push({
            name: cu.name||'', email: cu.email, phone: cu.phone||'',
            id: cu.id||'', idType: cu.idType||'national_id',
            ip: cu.ip||'', country: cu.country||'',
            regTs: cu.regTs||Date.now(),
            kycStatus: cu.kycStatus||'pending',
            kycReason: cu.kycReason||'', kycTs: cu.kycTs||0, kycBy: cu.kycBy||'',
            orders: 0, totalSpent: 0
          });
          changed = true;
        } else {
          /* 本地有 → 用云端状态覆盖(云端是 admin 审核后的最新) */
          if(cu.kycStatus && local.kycStatus !== cu.kycStatus){
            local.kycStatus = cu.kycStatus;
            local.kycReason = cu.kycReason||'';
            local.kycTs = cu.kycTs||0;
            local.kycBy = cu.kycBy||'';
            changed = true;
          }
        }
      });

      if(changed){
        saveAllUsers(users);
        /* 重新渲染 KYC tab */
        renderKycList(users, false);
      }
      ADMIN_CLOUD_USERS = cloudRows;
      try{ refreshAdminBadges(false); }catch(e){}
      /* 补一次全量统计:订单数/消费额/代理奖励都在云端,
         本机 admin 通常没有订单数据,不补这里就一直是 "0 orders · GH₵0" */
      mergeCloudStats(users);
    }).catch(function(e){
      console.warn('[KYC cloud fetch]', e);
    });
  }
}

/* 把云端的订单数/总消费/代理奖励合并进用户列表并刷新 KYC 视图 */
async function mergeCloudStats(localUsers){
  try{
    var r = await fetch(pwdWorkerUrl() + '/api/users/stats', { method:'GET', headers: adminKeyHeader() });
    var d = await r.json().catch(function(){ return {}; });
    if(!d || !d.ok || !d.rows) return;
    var map = {};
    d.rows.forEach(function(x){ if(x && x.email) map[String(x.email).toLowerCase()] = x; });

    function apply(u){
      var m = map[String(u.email || '').toLowerCase()];
      if(!m) return false;
      var before = (u.orderCount||0) + '/' + (u.totalSpent||0) + '/' + (u.creditBalance||0);
      u.orderCount     = m.orderCount || 0;
      u.totalSpent     = m.totalSpent || 0;
      u.creditBalance  = m.creditBalance || 0;
      u.refTier        = m.refTier || 't0';
      u.referredBy     = m.referredBy || '';
      u.hasIdPhoto     = !!m.hasIdPhoto;
      return before !== ((u.orderCount||0) + '/' + (u.totalSpent||0) + '/' + (u.creditBalance||0));
    }
    var dirty = false;
    (localUsers || []).forEach(function(u){ if(apply(u)) dirty = true; });
    (ADMIN_CLOUD_USERS || []).forEach(function(c){
      var m = map[String(c.email || '').toLowerCase()];
      if(!m) return;
      c.order_count = m.orderCount; c.total_spent = m.totalSpent;
      c.credit_balance = m.creditBalance; c.ref_tier = m.refTier;
      c.has_id_photo = m.hasIdPhoto ? 1 : 0; c.referred_by = m.referredBy;
      dirty = true;
    });
    if(dirty){
      try{ saveAllUsers(getAllUsers()); }catch(e){}
      /* 只刷新「当前正看着的那个视图」:
         无条件 renderKycList 会把正在看客户名单的人强行踢回 KYC 页 */
      var bodyEl = document.getElementById('adminBody');
      var onKyc = !!(bodyEl && bodyEl.innerHTML.indexOf('KYC Identity') > -1);
      if(onKyc){
        try{ renderKycList(adminAllUsers(), false); }catch(e){}
      }
      var rb = document.getElementById('regUsersBox');
      if(rb && typeof registeredUsersInner === 'function'){
        try{ rb.innerHTML = registeredUsersInner(); }catch(e){}
      }
    }
  }catch(e){}
}

/* 手机号归一:与 Worker 的 normPhone() 保持完全一致(取后 9 位),
   这样 +2335… / 2335… / 05… 三种写法都能对上同一客户 */
function normPhoneLocal(p){
  var s = String(p || '').replace(/\D+/g, '');
  if(!s) return '';
  return s.length > 9 ? s.slice(-9) : s;
}

/* ===== 后台:点客户姓名 → 该客户全部绑定数据 =====
   之前后台只能看到姓名/邮箱掩码/证件号掩码,看不到客户上传的照片,
   也看不到他到底下了多少单、花了多少钱、代理奖励有多少。
   这里一次性拉齐:档案 + 证件照 + 订单 + 总货物/总消费 + 代理奖励。 */
async function openKycUserDetail(identifier){
  var em = String(identifier || '').trim();
  var m = document.getElementById('kycUserDetailModal');
  if(!m){
    m = document.createElement('div');
    m.id = 'kycUserDetailModal';
    m.className = 'modal-overlay';
    document.body.appendChild(m);
  }
  m.innerHTML = '<div class="modal" onclick="event.stopPropagation()">'
    + '<button class="modal-close" onclick="closeKycUserDetail()">×</button>'
    + '<div class="modal-title">👤 Customer Detail</div>'
    + '<div style="padding:20px;text-align:center;color:var(--mid);font-size:12px">Loading…</div></div>';
  m.classList.add('show');
  m.onclick = function(e){ if(e.target === m) closeKycUserDetail(); };

  var d = null;
  try{
    var r = await fetch(pwdWorkerUrl() + '/api/users/detail?email=' + encodeURIComponent(em), { method:'GET', headers: adminKeyHeader() });
    d = await r.json();
  }catch(e){}
  if(!d || !d.ok){
    m.innerHTML = '<div class="modal" onclick="event.stopPropagation()">'
      + '<button class="modal-close" onclick="closeKycUserDetail()">×</button>'
      + '<div class="modal-title">👤 Customer Detail</div>'
      + '<div style="padding:16px;font-size:12px;color:#ef4444">❌ ' + escapeHtml((d && d.error) || 'Failed to load') + '</div></div>';
    return;
  }

  var u = d.user || {}, st = d.stats || {}, rf = d.referral || {}, orders = d.orders || [];
  var kycColor = u.kycStatus === 'approved' ? 'var(--green)' : (u.kycStatus === 'rejected' ? '#ef4444' : '#F59E0B');

  function row(l, v){
    return '<div class="cli-detail-row"><span class="lbl">' + l + '</span><span class="val">' + v + '</span></div>';
  }

  var html = '<div class="modal" onclick="event.stopPropagation()" style="max-height:82vh;overflow-y:auto">'
    + '<button class="modal-close" onclick="closeKycUserDetail()">×</button>'
    + '<div class="modal-title">👤 ' + escapeHtml(u.name || '—') + '</div>'
    + '<div style="font-size:11px;color:var(--mid);margin-bottom:10px">KYC: '
    + '<b style="color:' + kycColor + '">' + String(u.kycStatus || 'pending').toUpperCase() + '</b></div>'
    + '<div class="cli-detail-grid">'
    + row('Email', escapeHtml(u.email || '—'))
    + row('Phone', escapeHtml(u.phone || '—'))
    + row('Country', escapeHtml(u.country || '—'))
    + row('ID Type', escapeHtml(u.idType || '—'))
    + row('ID Number', u.id ? '<code style="font-size:11px">' + escapeHtml(u.id) + '</code>' : '<i>not provided</i>')
    + row('IP', escapeHtml(u.ip || '—'))
    + row('Registered', u.regTs ? new Date(u.regTs).toISOString().slice(0,10) : '—')
    + '</div>'
    + '<div id="kycDetailPhoto" style="margin-top:10px;text-align:center;color:var(--mid);font-size:11px">Loading ID photo…</div>'
    /* 三项核心统计 */
    + '<div class="cli-detail-sub">📊 汇总 / Totals</div>'
    + '<div class="cli-detail-grid">'
    + row('📦 总货物 Total goods', '<b>' + st.orderCount + '</b> orders · <b>' + (st.totalQty||0) + '</b> pcs · <b>' + (st.totalWt||0) + '</b> kg')
    + row('💰 总消费 Total spent', '<b style="color:var(--green)">' + fmtMoney((st.totalSpent||0)) + '</b>')
    + row('🎁 代理奖励 Agent reward', '<b style="color:var(--orange)">' + fmtMoney((rf.credit||0)) + '</b> credit · ' + escapeHtml(rf.tierName||'New'))
    + row('👥 邀请 / 赠券', (rf.invites||0) + ' invites · ' + (rf.gifters||0) + ' gifters')
    + '</div>';

  html += '<div class="cli-detail-sub">📦 Orders (' + orders.length + ')</div>';
  if(orders.length){
    orders.slice(0, 10).forEach(function(o){
      html += '<div class="cli-detail-ord"><span>' + escapeHtml(o.code) + ' · ' + escapeHtml(o.route || '') + ' · '
        + escapeHtml(o.method || '') + ' · ' + (o.qty||0) + 'pcs</span>'
        + '<span style="color:var(--green)">' + fmtMoney((o.total||0)) + '</span></div>';
    });
    if(orders.length > 10) html += '<div class="cli-detail-ord"><i>+' + (orders.length-10) + ' more…</i></div>';
  } else {
    html += '<div class="cli-detail-empty">No orders</div>';
  }
  html += '</div>';
  m.innerHTML = html;

  /* 证件照异步加载 */
  var box = document.getElementById('kycDetailPhoto');
  var photo = await fetchIdPhoto(u.email);
  if(box){
    if(photo){
      /* 图片由 Worker 返回 data:image URL。不要直接把 data URL 当新标签顶层地址，
         用安全空白页承载 img 元素；图片和说明文字均可点开。 */
      var photoTrigger = document.createElement('button');
      photoTrigger.type = 'button';
      photoTrigger.setAttribute('aria-label', 'Open full-size ID photo in a new tab');
      photoTrigger.style.cssText = 'display:inline-flex;flex-direction:column;align-items:center;padding:0;border:0;background:transparent;font:inherit;color:inherit;cursor:zoom-in';
      var photoThumb = document.createElement('img');
      photoThumb.src = photo;
      photoThumb.alt = 'KYC ID photo';
      photoThumb.title = 'Click to open full size';
      photoThumb.style.cssText = 'max-width:100%;max-height:220px;border-radius:10px;border:1px solid var(--brd)';
      var photoCaption = document.createElement('span');
      photoCaption.textContent = '🖼 ID photo — click to enlarge';
      photoCaption.style.cssText = 'font-size:10px;color:var(--mid);margin-top:4px';
      photoTrigger.appendChild(photoThumb);
      photoTrigger.appendChild(photoCaption);
      photoTrigger.addEventListener('click', function(){
        var photoTab = window.open('about:blank', '_blank');
        if(!photoTab){
          toast('Please allow pop-ups to view the full ID photo.', '#B45309', 3500);
          return;
        }
        try{
          photoTab.opener = null;
          var photoDoc = photoTab.document;
          photoDoc.title = 'KYC ID photo';
          photoDoc.documentElement.style.cssText = 'height:100%;background:#111';
          photoDoc.body.style.cssText = 'margin:0;min-height:100%;display:grid;place-items:center;background:#111';
          var fullPhoto = photoDoc.createElement('img');
          fullPhoto.src = photo;
          fullPhoto.alt = 'KYC ID photo';
          fullPhoto.style.cssText = 'display:block;max-width:100vw;max-height:100vh;width:auto;height:auto;object-fit:contain';
          photoDoc.body.replaceChildren(fullPhoto);
        }catch(e){
          try{ photoTab.close(); }catch(ignore){}
          toast('Unable to open the ID photo. Please try again.', '#B91C1C', 3500);
        }
      });
      box.replaceChildren(photoTrigger);
    } else {
      box.innerHTML = '<div style="font-size:11px;color:var(--mid);padding:10px;background:#F7F8FA;border-radius:8px">'
        + '⚠️ No ID photo uploaded for this customer</div>';
    }
  }
}
function closeKycUserDetail(){
  var m = document.getElementById('kycUserDetailModal');
  if(m) m.classList.remove('show');
}

/* 从 KYC 客户详情弹窗直接改密码 / 调积分 —— 复用会员管理的双重验证弹窗 */
function kycDetailSetPw(email){
  email = String(email||'').trim();
  if(!email){ toast('⚠ 该客户没有邮箱，无法改密码','#B45309',3500); return; }
  var body = '<div style="font-size:12px;color:var(--mid);margin-bottom:8px">Account 账户: <b style="color:#fff">' + escapeHtml(email) + '</b></div>'
    + '<label style="font-size:11px;color:#94A3B8;display:block;margin-bottom:4px">New 6-digit login password 新 6 位数字密码</label>'
    + '<input id="memVal" class="adm-search" type="text" inputmode="numeric" maxlength="6" placeholder="6 digits" style="width:100%;letter-spacing:4px;font-size:18px">'
    + '<div style="font-size:11px;color:#F59E0B;margin-top:6px">⚠ This replaces the customer\'s current password. They must use the new one next login.</div>';
  memModal('🔑 Set login password 设置登录密码', email, 'password', body);
}
function kycDetailAdjustCredit(email){
  email = String(email||'').trim();
  if(!email){ toast('⚠ 该客户没有邮箱，无法调积分','#B45309',3500); return; }
  var body = '<div style="font-size:12px;color:var(--mid);margin-bottom:8px">Account 账户: <b style="color:#fff">' + escapeHtml(email) + '</b></div>'
    + '<label style="font-size:11px;color:#94A3B8;display:block;margin-bottom:4px">Amount 增减（正数增加，负数扣减，如 10 或 -5）</label>'
    + '<input id="memVal" class="adm-search" type="number" step="1" placeholder="e.g. 10" style="width:100%">';
  memModal('➕ Adjust credit 调整积分', email, 'credit', body);
}

/* 后台:直接放大看证件照 */
async function viewIdPhoto(identifier){
  var em = String(identifier || '').trim();
  var photo = await fetchIdPhoto(em);
  var m = document.getElementById('idPhotoModal');
  if(!m){
    m = document.createElement('div');
    m.id = 'idPhotoModal';
    m.className = 'modal-overlay';
    document.body.appendChild(m);
  }
  m.innerHTML = '<div class="modal" onclick="event.stopPropagation()" style="max-width:420px;text-align:center">'
    + '<button class="modal-close" onclick="closeIdPhotoModal()">×</button>'
    + '<div class="modal-title">🖼 ID Photo</div>'
    + '<div style="font-size:11px;color:var(--mid);margin-bottom:10px">' + escapeHtml(em) + '</div>'
    + (photo
        ? '<img src="' + photo + '" alt="ID document photo 证件照片" style="max-width:100%;border-radius:10px;border:1px solid var(--brd)">'
        : '<div style="padding:24px;color:var(--mid);font-size:12px;background:#F7F8FA;border-radius:10px">'
          + '⚠️ No ID photo uploaded yet.<br><span style="font-size:11px">This customer registered before photo upload went live, or skipped it.</span></div>')
    + '</div>';
  m.classList.add('show');
  m.onclick = function(e){ if(e.target === m) closeIdPhotoModal(); };
}
function closeIdPhotoModal(){
  var m = document.getElementById('idPhotoModal');
  if(m) m.classList.remove('show');
}

/* 实际渲染 KYC 列表的函数 */
function renderKycList(users, showCloudHint){
  var body = document.getElementById('adminBody');
  if(!body) return;
  /* 按状态分组 */
  var pending  = users.filter(function(u){ return !u.kycStatus || u.kycStatus==='pending'; });
  var approved = users.filter(function(u){ return u.kycStatus==='approved'; });
  var rejected = users.filter(function(u){ return u.kycStatus==='rejected' || u.kycStatus==='resubmit'; });

  function userCard(u, showActions){
    var flag = countryToFlag(u.country||'');
    var dt = u.regTs ? new Date(u.regTs).toISOString().slice(0,16).replace('T',' ') : '—';
    var emailMask = u.email ? (typeof maskEmail==='function' ? maskEmail(u.email) : u.email) : '—';
    var phoneMask = u.phone ? (typeof maskPhone==='function' ? maskPhone(u.phone) : u.phone) : '';
    var idMask = u.id ? u.id.slice(0,3) + '***' + u.id.slice(-2) : '—';
    var userKey = escapeHtml(u.email || u.phone || '');
    /* 证件照:优先 idPhoto 字段;兼容历史数据(照片被塞进 id 字段的旧记录) */
    var rawId = u.id || '';
    var photoUrl = u.idPhoto || (rawId.indexOf('data:image') === 0 ? rawId : '');
    var idNo = (rawId && rawId.indexOf('data:image') !== 0) ? rawId : '';
    var photoBtn = '';
    if(photoUrl || u.hasIdPhoto || u.has_id_photo){
      photoBtn = '<div style="margin-top:8px"><img src="' + photoUrl + '" alt="Customer ID photo 客户证件照" '
        + 'onclick="viewIdPhoto(\'' + userKey + '\')" '
        + 'onerror="this.style.display=\'none\'" '
        + 'style="max-width:100%;max-height:90px;border-radius:8px;border:1px solid var(--brd);cursor:pointer;display:block" '
        + 'title="Click to enlarge"></div>';
    } else {
      photoBtn = '<div style="margin-top:8px"><button class="btn-secondary" style="font-size:10px;padding:5px 8px" '
        + 'onclick="viewIdPhoto(\'' + userKey + '\')">🖼 查看证件照 / View ID photo</button></div>';
    }
    var actions = '';
    if(showActions){
      actions = '<div style="display:flex;gap:6px;margin-top:10px">' +
        '<button class="btn-primary" style="background:#10B981;flex:1;font-size:11px;padding:7px" onclick="kycApprove(\'' + userKey + '\')">✓ Approve</button>' +
        '<button class="btn-primary" style="background:#EF4444;flex:1;font-size:11px;padding:7px" onclick="kycReject(\'' + userKey + '\')">✗ Reject</button>' +
        '<button class="btn-secondary" style="flex:1;font-size:11px;padding:7px" onclick="kycResubmit(\'' + userKey + '\')">🔄 Resubmit</button>' +
        '</div>';
    }
    var reasonHtml = u.kycReason ? '<div style="margin-top:8px;padding:8px;background:#FEF2F2;border-left:3px solid #EF4444;border-radius:6px;color:#991B1B;font-size:11px">📋 Reason: ' + escapeHtml(u.kycReason) + '</div>' : '';
    var reviewHtml = u.kycBy ? '<div style="font-size:10px;color:var(--mid);margin-top:4px">Reviewed by: ' + escapeHtml(u.kycBy) + ' · ' + new Date(u.kycTs).toISOString().slice(0,16).replace('T',' ') + '</div>' : '';
    var phoneLine = phoneMask ? ' · <span style="opacity:.7">' + phoneMask + '</span>' : '';
    return '<div style="background:#F7F8FA;border:1px solid var(--brd);border-radius:12px;padding:14px;margin-bottom:8px">' +
      '<div style="display:flex;justify-content:space-between;align-items:start;gap:10px">' +
        '<div style="flex:1">' +
          '<div style="font-size:14px;font-weight:700;color:var(--navy);cursor:pointer;text-decoration:underline;text-decoration-style:dotted" '
            + 'onclick="openKycUserDetail(\'' + userKey + '\')" title="Click to view this customer\'s full data">'
            + flag + ' ' + escapeHtml(u.name) + ' <span style="font-size:10px;opacity:.6">▸</span></div>' +
          '<div style="font-size:11px;color:var(--mid);margin-top:2px;word-break:break-all">' +
            '📧 ' + emailMask + phoneLine +
          '</div>' +
          '<div style="font-size:11px;color:var(--mid);margin-top:2px">' +
            '🌍 ' + escapeHtml(u.country||'') + ' · ' + dt +
          '</div>' +
          '<div style="font-size:11px;color:var(--mid);margin-top:2px">' +
            '🆔 ' + escapeHtml(u.idType||'national_id') + ': '
            + '<span style="font-family:monospace;color:var(--navy);font-weight:600">'
            + (idNo ? escapeHtml(idNo.slice(0,3) + '***' + idNo.slice(-2)) : (photoUrl ? '<i>photo only</i>' : '—'))
            + '</span>' +
          '</div>' +
          photoBtn +
          reviewHtml +
        '</div>' +
        '<div>' + kycBadgeHtml(u.kycStatus) + '</div>' +
      '</div>' +
      reasonHtml +
      actions +
      '</div>';
  }

  var html = '<div style="padding:14px">' +
    '<div style="font-size:14px;font-weight:700;color:var(--navy);margin-bottom:4px">🛂 KYC Identity Verification</div>' +
    '<div style="font-size:11px;color:var(--mid);margin-bottom:14px">Manually verify name + email + ID + country + IP consistency.</div>' +

    /* Pending section */
    '<div style="display:flex;align-items:center;gap:8px;margin:14px 0 8px">' +
      '<div style="font-size:12px;font-weight:700;color:#F59E0B">⏳ Pending Review</div>' +
      '<div style="background:#F59E0B;color:#fff;padding:1px 8px;border-radius:10px;font-size:10px;font-weight:700">' + pending.length + '</div>' +
    '</div>';

  if(pending.length === 0){
    html += '<div style="text-align:center;color:var(--mid);padding:20px;background:#F7F8FA;border-radius:12px;font-size:12px">✅ No pending users</div>';
  } else {
    pending.sort(function(a,b){ return (a.regTs||0) - (b.regTs||0); }); /* 最早的在前 */
    pending.forEach(function(u){ html += userCard(u, true); });
  }

  /* Rejected section */
    html += '<div style="display:flex;align-items:center;gap:8px;margin:18px 0 8px">' +
      '<div style="font-size:12px;font-weight:700;color:#EF4444">✗ Rejected / Resubmit</div>' +
      '<div style="background:#EF4444;color:#fff;padding:1px 8px;border-radius:10px;font-size:10px;font-weight:700">' + rejected.length + '</div>' +
    '</div>';
  if(rejected.length === 0){
    html += '<div style="text-align:center;color:var(--mid);padding:12px;background:#F7F8FA;border-radius:12px;font-size:11px">None</div>';
  } else {
    rejected.forEach(function(u){ html += userCard(u, true); });
  }

  /* Approved section */
    html += '<div style="display:flex;align-items:center;gap:8px;margin:18px 0 8px">' +
      '<div style="font-size:12px;font-weight:700;color:#10B981">✓ Approved</div>' +
      '<div style="background:#10B981;color:#fff;padding:1px 8px;border-radius:10px;font-size:10px;font-weight:700">' + approved.length + '</div>' +
    '</div>';
  if(approved.length === 0){
    html += '<div style="text-align:center;color:var(--mid);padding:12px;background:#F7F8FA;border-radius:12px;font-size:11px">None</div>';
  } else {
    approved.slice(0, 10).forEach(function(u){ html += userCard(u, false); }); /* 只显示最近 10 个 */
    if(approved.length > 10){
      html += '<div style="text-align:center;font-size:11px;color:var(--mid);padding:6px">Showing latest 10 / ' + approved.length + ' total</div>';
    }
  }

  html += '</div>';
  body.innerHTML = html;
}

/* ===== 云端 KYC 回拉:客户自己的设备也要看到后台审核结果 ===== */
var _kycSyncAt = 0, _kycSyncing = false;
function syncMyKycFromCloud(force){
  if(!currentUser || typeof DB === 'undefined' || !DB || !DB.cfg) return Promise.resolve(false);
  var now = Date.now();
  if(!force && now - _kycSyncAt < 20000) return Promise.resolve(false);
  _kycSyncAt = now;
  var em = (currentUser.email||'').toLowerCase();
  var ph = (currentUser.phone||'').replace(/\s+/g,'');
  if(!em && !ph) return Promise.resolve(false);
  /* 只查自己这一条(按邮箱/手机过滤),不再拉全表 */
  return DB.getKycStatus(em, ph).then(function(hit){
    if(!hit || !hit.kycStatus) return false;
    if(hit.kycStatus === (currentUser.kycStatus||'pending')) return false;
    currentUser.kycStatus  = hit.kycStatus;
    currentUser.kycReason  = hit.kycReason || '';
    currentUser.kycTs      = hit.kycTs || 0;
    currentUser.kycBy      = hit.kycBy || '';
    try{ localStorage.setItem('okad_user', JSON.stringify(currentUser)); }catch(e){}
    _kycSyncing = true;
    try{ if(typeof renderMeSection === 'function') renderMeSection(); }catch(e){}
    _kycSyncing = false;
    return true;
  }).catch(function(){ return false; });
}

/* 后台审核结果推送云端 —— 失败要看得见,不再静默吞掉 */
function pushKycCloud(email, status, reason, op){
  if(typeof DB === 'undefined' || !DB || !DB.cfg || !email){
    toast('\u26A0\uFE0F Saved on this device only \u2014 cloud offline', '#f59e0b', 3500);
    return;
  }
  DB.updateKyc(email, status, reason||'', op||'admin').then(function(ok){
    toast(ok ? '\u2601\uFE0F Synced to cloud' : '\u26A0\uFE0F Local saved, cloud push failed',
          ok ? 'var(--green)' : '#f59e0b', 3000);
  }).catch(function(){
    toast('\u26A0\uFE0F Local saved, cloud push failed', '#f59e0b', 3000);
  });
}

/* 审核结果同步进云端缓存(免得本机列表还显示旧状态) */
function kycCacheUpdate(email, status, reason){
  if(!email) return;
  try{
    (ADMIN_CLOUD_USERS || []).forEach(function(c){
      if(c && (c.email||'').toLowerCase() === email.toLowerCase()){
        c.kycStatus = status; c.kycReason = reason || ''; c.kycTs = Date.now(); c.kycBy = 'admin';
      }
    });
  }catch(e){}
  try{ refreshAdminBadges(false); }catch(e){}
}

function kycApprove(identifier){
  if(!confirm('Approve identity for ' + identifier + '?')) return;
  var users = adminAllUsers();
  var u = users.find(function(x){ return (x.email||x.phone) === identifier; });
  if(!u){ toast('❌ User not found', '#ef4444'); return; }
  u.kycStatus = 'approved';
  u.kycReason = '';
  u.kycTs = Date.now();
  u.kycBy = 'admin';
  saveAllUsers(users);
  kycCacheUpdate(u.email, 'approved', '');
  /* 同步到 currentUser */
  if(typeof currentUser!=='undefined' && currentUser && (currentUser.email||currentUser.phone) === identifier){
    currentUser.kycStatus = 'approved';
    currentUser.kycReason = '';
    try{ localStorage.setItem('okad_user', JSON.stringify(currentUser)); }catch(e){}
    if(typeof loadUser === 'function') loadUser();
  }
  /* 云端双写 */
  pushKycCloud(u.email, 'approved', '', 'admin');
  track('kyc_approved', { identifier: identifier });
  toast('✓ KYC approved', 'var(--green)');
  adminTab(document.querySelectorAll('.admin-tab')[9], 'kyc');
}

function kycReject(identifier){
  var reason = prompt('Rejection reason (visible to customer):', 'ID info does not match name/email');
  if(reason === null) return; /* 取消 */
  reason = (reason||'').slice(0, 200);
  if(!reason.trim()){ toast('❌ Please provide a rejection reason', '#ef4444'); return; }
  var users = adminAllUsers();
  var u = users.find(function(x){ return (x.email||x.phone) === identifier; });
  if(!u){ toast('❌ User not found', '#ef4444'); return; }
  u.kycStatus = 'rejected';
  u.kycReason = reason;
  u.kycTs = Date.now();
  u.kycBy = 'admin';
  saveAllUsers(users);
  kycCacheUpdate(u.email, 'rejected', reason);
  if(typeof currentUser!=='undefined' && currentUser && (currentUser.email||currentUser.phone) === identifier){
    currentUser.kycStatus = 'rejected';
    currentUser.kycReason = reason;
    try{ localStorage.setItem('okad_user', JSON.stringify(currentUser)); }catch(e){}
    if(typeof loadUser === 'function') loadUser();
  }
  pushKycCloud(u.email, 'rejected', reason, 'admin');
  track('kyc_rejected', { identifier: identifier, reason: reason });
  toast('Rejected — customer notified', 'var(--orange)');
  adminTab(document.querySelectorAll('.admin-tab')[9], 'kyc');
}

function kycResubmit(identifier){
  var note = prompt('What materials are needed? (visible to customer):', 'Please resubmit a clear photo of your ID');
  if(note === null) return;
  note = (note||'').slice(0, 200);
  if(!note.trim()){ toast('❌ Please provide instructions', '#ef4444'); return; }
  var users = getAllUsers();
  var u = users.find(function(x){ return (x.email||x.phone) === identifier; });
  if(!u){ toast('❌ User not found', '#ef4444'); return; }
  u.kycStatus = 'resubmit';
  u.kycReason = note;
  u.kycTs = Date.now();
  u.kycBy = 'admin';
  saveAllUsers(users);
  if(typeof currentUser!=='undefined' && currentUser && (currentUser.email||currentUser.phone) === identifier){
    currentUser.kycStatus = 'resubmit';
    currentUser.kycReason = note;
    try{ localStorage.setItem('okad_user', JSON.stringify(currentUser)); }catch(e){}
    if(typeof loadUser === 'function') loadUser();
  }
  pushKycCloud(u.email, 'resubmit', note, 'admin');
  track('kyc_resubmit', { identifier: identifier, note: note });
  toast('Customer notified to resubmit', 'var(--orange)');
  adminTab(document.querySelectorAll('.admin-tab')[9], 'kyc');
}

/** 客户端检查 KYC 状态(下单/付款前调用) */
function checkKycOrBlock(){
  if(!currentUser){
    toast(T('kyc_need_login'), '#f59e0b', 6000);
    if(typeof openLoginModal === 'function') openLoginModal();
    return false;
  }
  var s = currentUser.kycStatus || 'pending';
  if(s === 'approved') return true;
  if(s === 'pending'){
    toast(T('kyc_pending'), '#f59e0b', 5000);
    return false;
  }
  if(s === 'rejected' || s === 'resubmit'){
    var reason = currentUser.kycReason || T('kyc_rejected');
    toast(T('kyc_rejected_toast', {reason: reason}), '#ef4444', 5000);
    return false;
  }
  return true;
}

/** 用户重新提交资料 → 重置为 pending */
function resubmitKyc(){
  if(!currentUser){ return; }
  var users = getAllUsers();
  var u = users.find(function(x){ return (x.email||x.phone) === (currentUser.email||currentUser.phone); });
  if(!u) return;
  u.kycStatus = 'pending';
  u.kycReason = '';
  u.kycTs = 0;
  u.kycBy = '';
  saveAllUsers(users);
  currentUser.kycStatus = 'pending';
  currentUser.kycReason = '';
  try{ localStorage.setItem('okad_user', JSON.stringify(currentUser)); }catch(e){}
  /* 云端双写 */
  if(DB && DB.cfg && u.email){ DB.updateKyc(u.email, 'pending', '', 'user_resubmit').catch(function(){}); }
  track('kyc_user_resubmit', { identifier: (currentUser.email||currentUser.phone) });
  toast(T('kyc_resubmitted'), 'var(--green)');
  if(typeof renderMeSection === 'function') renderMeSection();
}
