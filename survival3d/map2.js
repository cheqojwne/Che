/* ==========================================================================
 * 荒原幸存者 3D · 第二关地图 v4（程序化地形 + P0/P1 画面增强 + 雪山滑雪场）
 * --------------------------------------------------------------------------
 * v4 新增（2027-01-01）：
 *   - 雪山：盆地北侧雪原上叠加一座椭圆雪峰（中心 33,-50，高约 16.5，南坡为天然滑雪道），
 *     直接并入 heightAt()，地形网格 / 着色 / 敌人贴地自动生效；北坡连入外围山环。
 *   - 滑雪场装饰：山顶起点门（横幅「雪山滑雪道」）+ 沿途 4 组红蓝旗门 + 山脚入口门（「滑雪场」）。
 *   - 对外新增 MAP2.mountH(x,z)（仅山体自身高度，雪痕/扬雪/滑雪判定用）与 MAP2.ski（雪道方位）。
 * v2 基础（保持不变）：
 *   - 可活动盆地半径 ARENA_R=80，盆地内地面≈0，既有 y 逻辑不用改。
 *   - 四大群系：北雪地 / 东岩地（石阵）/ 东南丛林 / 西南草原 / 中央营地。
 *   - 溪流（雪泉→丛林湖）、4 个水塘/湖、冰湖、外围锯齿山环、实例化植被。
 *
 * v3 画面增强（P0 全档默认 + P1 仅高配档，低端自动回退 Lambert）：
 *   P0  [噪点]  地形高频细节贴图、逐实例色差抖动、调色颗粒
 *       [AO]    地形高度场烘焙顶点 AO（谷底/陡崖/水岸）+ 接触 AO 盖章（树根/巨石/篝火）
 *               + 植被/石块顶点 AO
 *       [粒子]  2 个 Points 批次：火星 / 烟 / 萤火虫 / 丛林落叶 / 草原花瓣 / 湖面雾 / 光尘
 *       [体积光] 篝火与灯柱的加性光锥 + 丛林/草原的斜射日光光柱（InstancedMesh，跟太阳转）
 *       [水面]   Fresnel + 程序化天空反射 + 流动法线 + 日月波光 + 雨面碎光
 *       [SSS]    叶片/雪/冰的 wrap 漫射 + 逆光透射 + 边缘透光（P1 材质上生效）
 *       [调色]   index.html 的 WEATHER_SHADER 末尾加入 lift/gamma/gain + 分离色调 + 对比/饱和 + 颗粒，
 *                由 MAP2.tunePost(wu, info) 驱动（无后期插件时自动失效，不报错）
 *   P1  [材质]  地形/道具换 MeshPhongMaterial（逐像素光照）
 *       [法线]  程序化可平铺法线 DataTexture（地面/岩石/雪）
 *       [粗糙度] 以 specularMap 近似：地面/岩石用稀疏亮点粗糙度贴图，雪/冰/水高光
 *       [HDRI]  程序化 HDRI 天空光：按 11 个昼夜关键帧解析天空函数，逐像素反射 + 天空漫射补光
 *       [阴影]  阴影贴图 1024→2048（桌面高配），bias / normalBias 重调
 *
 * 档位：桌面默认 high（P0+P1）；触屏默认 low（仅 P0，Lambert 回退）。
 *       可用 window.__MAP2_TIER__ = 'high' | 'low' 强制（在进入第二关前设置）。
 *
 * 对外接口（window.MAP2）：
 *   VERSION, ARENA_R, ready, tier
 *   build({ THREE, group, rnd, waterPools, getEnv, sun, touch }) -> stats
 *   heightAt(x,z) / isWater(x,z) / isBlocked(x,z) / biomeAt(x,z)
 *   update(dt, t) / dispose() / tunePost(uniforms, info)
 * ========================================================================== */
(function () {
  'use strict';

  var VERSION = '4.0';
  var ARENA_R = 80;
  var HALF = 124;            // 地面半边长（方形 248×248）
  var SEG = 224;             // 地形分段：约 1.1 单位一格
  var N = SEG + 1, CELL = (HALF * 2) / SEG;
  var DEG = Math.PI / 180;
  var PEAK_START = 81.5;     // 山体起坡半径
  var WATER_Y = -0.03;       // 水面高度
  var ICE_Y = -0.10;         // 冰湖面高度
  var FIRE = { x: 3.6, z: -3.4 };
  var LANTERNS = [[-2.9, -5.4], [3.2, -6.6], [-1.4, 2.0]];

  /* ======================================================================
   *  数学 / 噪声
   * ====================================================================== */
  var SEED = 1;
  function ihash(ix, iz) {
    var h = Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(SEED, 144665);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  }
  function vnoise(x, z) {
    var ix = Math.floor(x), iz = Math.floor(z);
    var fx = x - ix, fz = z - iz;
    fx = fx * fx * (3 - 2 * fx); fz = fz * fz * (3 - 2 * fz);
    var a = ihash(ix, iz), b = ihash(ix + 1, iz), c = ihash(ix, iz + 1), d = ihash(ix + 1, iz + 1);
    return a + (b - a) * fx + (c - a) * fz + (a - b - c + d) * fx * fz;
  }
  function fbm(x, z, oct) {
    var s = 0, amp = 0.5, f = 1, tot = 0;
    for (var i = 0; i < oct; i++) { s += vnoise(x * f, z * f) * amp; tot += amp; amp *= 0.5; f *= 2.03; }
    return s / tot;
  }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function sstep(a, b, x) { var t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
  function angDist(a, b) { var d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; }
  function C(hex) { return [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255]; }
  function mixTo(o, a, b, t) { o[0] = a[0] + (b[0] - a[0]) * t; o[1] = a[1] + (b[1] - a[1]) * t; o[2] = a[2] + (b[2] - a[2]) * t; return o; }
  function addTo(o, a, w) { o[0] += a[0] * w; o[1] += a[1] * w; o[2] += a[2] * w; return o; }

  /* ======================================================================
   *  配色（暮色篝火童话：地面走低饱和青绿 / 雪 / 暖砂小径，山体偏冷紫灰）
   * ====================================================================== */
  var COL = {
    meadowA: C(0x3b7059), meadowB: C(0x4d8365), meadowDry: C(0x748a60),
    jungleA: C(0x234c3f), jungleB: C(0x33634c), jungleSoil: C(0x2c3a34),
    snowA: C(0x8792a8), snowB: C(0x76829b), snowC: C(0x7f8ba5),
    rockA: C(0x7f7a86), rockB: C(0x938d98), rockGrass: C(0x5a7a60), rockDark: C(0x655f72),
    camp: C(0x48795f),
    trail: C(0xb28f67), trailD: C(0x8f7252),
    sand: C(0x93886f), wet: C(0x66604f), bed: C(0x4d5e5c),
    mRockA: C(0x565078), mRockB: C(0x726b8e), mRockC: C(0x8a82a8),
    mForest: C(0x2f5349), mSnow: C(0x93a0b6), mSnowBlue: C(0x7a86a2),
    snowHi: C(0xd0dcf0), snowHi2: C(0xbccbe6), snowPeak: C(0xecf2fb)   // v4 雪山：新雪亮面 / 峰顶积雪
  };

  /* ======================================================================
   *  布局（固定方位 + 每局细节随机）
   * ====================================================================== */
  var TRAILS = [
    [[0, 1.2], [0, -6.2]],
    [[0, -7], [-2.2, -15], [-6, -28], [-9.5, -42], [-10, -53]],
    [[0, -4], [12, -6], [26, -8], [40.5, -8]],
    [[0, -1], [6, 7], [13, 18], [21, 29], [29.5, 36], [34, 39]],
    [[0, 0], [-8, 4], [-18, 12], [-28, 22], [-37, 25]]
  ];
  var TSEGS = [];
  (function () {
    for (var i = 0; i < TRAILS.length; i++) {
      var t = TRAILS[i];
      for (var k = 0; k < t.length - 1; k++) TSEGS.push([t[k][0], t[k][1], t[k + 1][0], t[k + 1][1]]);
    }
  })();

  var STREAM_CTRL = [[-10, -54.2], [-13, -46], [-9, -37], [-6, -28], [-10, -19], [-15, -10], [-17, -1], [-13, 9], [-8, 19], [-5, 29], [2, 38], [10, 45], [17, 50], [22, 53]];
  var STREAM = [];

  var PONDS = [
    { x: -10, z: -56, r: 2.5 },            // 雪泉（溪流源头）
    { x: 40, z: 22, r: 2.9 },              // 丛林小塘
    { x: -30, z: 10, r: 2.4 },             // 草原小塘
    { x: 26, z: 54, r: 6.2, lake: true }   // 丛林湖
  ];
  var TARN = { x: 12, z: -50, rx: 5.6, rz: 3.9 };

  function catmull(pts, per) {
    var out = [], n = pts.length;
    for (var i = 0; i < n - 1; i++) {
      var p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(n - 1, i + 2)];
      for (var k = 0; k < per; k++) {
        var t = k / per, t2 = t * t, t3 = t2 * t;
        var x = 0.5 * (2 * p1[0] + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
        var z = 0.5 * (2 * p1[1] + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
        out.push([x, z]);
      }
    }
    out.push([pts[n - 1][0], pts[n - 1][1]]);
    return out;
  }

  function buildStream() {
    STREAM = [];
    var raw = catmull(STREAM_CTRL, 10), len = 0;
    for (var i = 0; i < raw.length; i++) {
      if (i) len += Math.hypot(raw[i][0] - raw[i - 1][0], raw[i][1] - raw[i - 1][1]);
      var t = i / (raw.length - 1);
      var w = 1.05 + 0.5 * Math.pow(Math.sin(t * 7.4 + 0.55), 2) * (1 - 0.45 * t) + 0.55 * t;
      STREAM.push({ x: raw[i][0], z: raw[i][1], w: w, len: len, t: t });
    }
  }

  /* ---------- 距离查询（结果写模块变量，避免热路径分配） ---------- */
  var _sd = 99, _sw = 1, _si = 0;
  function streamQuery(x, z) {
    var bd = 1e18, bw = 1, bi = 0;
    for (var i = 0; i < STREAM.length; i++) {
      var s = STREAM[i], dx = x - s.x, dz = z - s.z, d2 = dx * dx + dz * dz;
      if (d2 < bd) { bd = d2; bw = s.w; bi = i; }
    }
    _sd = Math.sqrt(bd); _sw = bw; _si = bi;
  }
  var _td = 99;
  function trailQuery(x, z) {
    var best = 1e18;
    for (var i = 0; i < TSEGS.length; i++) {
      var s = TSEGS[i], vx = s[2] - s[0], vz = s[3] - s[1], wx = x - s[0], wz = z - s[1];
      var l2 = vx * vx + vz * vz || 1, t = (wx * vx + wz * vz) / l2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      var dx = wx - vx * t, dz = wz - vz * t, d2 = dx * dx + dz * dz;
      if (d2 < best) best = d2;
    }
    _td = Math.sqrt(best);
  }
  var _pe = 99, _pr = 2, _pt = 99;
  function pondQuery(x, z) {
    _pe = 99; _pr = 2;
    for (var i = 0; i < PONDS.length; i++) {
      var p = PONDS[i], d = Math.hypot(x - p.x, z - p.z) - p.r;
      if (d < _pe) { _pe = d; _pr = p.r; }
    }
    var tx = (x - TARN.x) / TARN.rx, tz = (z - TARN.z) / TARN.rz;
    _pt = (Math.hypot(tx, tz) - 1) * Math.min(TARN.rx, TARN.rz);
  }

  /* ======================================================================
   *  山环生成 + 地形高度
   * ====================================================================== */
  var PEAKS = [];
  var READY = false;

  /* ======================================================================
   *  v4 雪山（滑雪场）：椭圆山体，叠加在北岭雪原上（盆地内）
   *   中心 (33,-50)，rx 19.5 / rz 26 / 高 16.5，长轴朝南——南坡为可滑雪道。
   *   mountainH 在椭圆边界处严格归零，不改变盆地其余地面与水系。
   * ====================================================================== */
  var MT = { x: 33, z: -50, rx: 19.5, rz: 26, h: 16.5, rot: -0.12 };
  MT.c = Math.cos(MT.rot); MT.s = Math.sin(MT.rot);
  function mountainH(x, z) {
    var dx = x - MT.x, dz = z - MT.z;
    if (dx < -27 || dx > 27 || dz < -31 || dz > 31) return 0;
    var ux = (dx * MT.c - dz * MT.s) / MT.rx;
    var uz = (dx * MT.s + dz * MT.c) / MT.rz;
    var rr = ux * ux + uz * uz;
    if (rr >= 1) return 0;
    var rad = Math.sqrt(rr);
    var t = 1 - rad;
    var prof = t * t * (3 - 2 * t);                    // 平滑钟形：顶缓、腰陡、脚缓
    var bump = (vnoise(x * 0.22 + 41.3, z * 0.22 - 13.7) - 0.5) * 1.15
             + (vnoise(x * 0.55 - 7.1, z * 0.55 + 21.3) - 0.5) * 0.4;
    return prof * (MT.h + bump * prof);
  }

  /* 雪道方位：dir = 山顶→正南的单位向量（沿椭圆局部 +z），perp = 右手侧向 */
  var MT_DIR = { x: MT.s, z: MT.c, px: MT.c, pz: -MT.s };
  // 滑雪道走廊：山顶 → 山脚（沿 MT_DIR 方向，横向半宽 4.2）；走廊内不摆树/雪堆/岩石/冰晶，保证滑行通畅
  function inSkiCorridor(x, z) {
    var dx = x - MT.x, dz = z - MT.z;
    var al = dx * MT_DIR.x + dz * MT_DIR.z;
    var ac = dx * MT_DIR.px + dz * MT_DIR.pz;
    return al > -3.6 && al < MT.rz + 5.5 && Math.abs(ac) < 4.3;
  }

  function genPeaks(rnd) {
    PEAKS = [];
    var n = 26;
    for (var i = 0; i < n; i++) {
      var a = (i / n) * Math.PI * 2 + (rnd() - 0.5) * 0.24 - Math.PI / 2;
      var deg = Math.atan2(Math.sin(a), Math.cos(a)) / DEG;
      var wS = 1 - sstep(46, 76, angDist(deg, -90));
      var wR = 1 - sstep(24, 46, angDist(deg, 6));
      var wJ = 1 - sstep(36, 62, angDist(deg, 98));
      var base = 12 + rnd() * 6 + wS * (14 + rnd() * 12) + wR * (6 + rnd() * 6) - wJ * 3.5;
      var rr = 93 + rnd() * 13;
      PEAKS.push({ x: Math.cos(a) * rr, z: Math.sin(a) * rr, h: base, w: 6.5 + rnd() * 5 });
    }
    for (var k = 0; k < 16; k++) {
      var ak = (k / 16) * Math.PI * 2 + rnd() * 0.32;
      var rk = 85 + rnd() * 6;
      PEAKS.push({ x: Math.cos(ak) * rk, z: Math.sin(ak) * rk, h: 4 + rnd() * 5, w: 4.5 + rnd() * 3.5 });
    }
  }

  function heightAt(x, z) {
    var r = Math.sqrt(x * x + z * z);
    if (r > HALF - 0.5) return -15;
    var flat = sstep(8, 20, r);
    // v3.1：盆地微起伏大幅收平（±0.1 以内）——原先 ±0.2 的起伏在斜射光下会让地面像"坑坑洼洼"的斑块
    var h = ((vnoise(x * 0.09 + 31.7, z * 0.09 - 12.3) - 0.5) * 0.16 + (vnoise(x * 0.31 - 7.1, z * 0.31 + 5.7) - 0.5) * 0.05) * flat;
    // v4 雪山：先算山体高度；山体内无水系，直接走热路径返回（滑雪/雪痕每帧多次查询）
    var mh = (r < 86) ? mountainH(x, z) : 0;
    if (mh > 0.3) return h + mh;
    streamQuery(x, z);
    var cs = 1 - sstep(_sw * 0.5, _sw + 0.9, _sd);
    if (cs > 0) h = lerp(h, -0.56, cs);
    pondQuery(x, z);
    if (_pe < 2.6) {
      var cp = 1 - sstep(-0.5 * _pr, 2.1, _pe);
      if (cp > 0) h = lerp(h, -0.62, cp);
    }
    if (_pt < 2.4) {
      var ct = 1 - sstep(-2.2, 1.8, _pt);
      if (ct > 0) h = lerp(h, -0.34, ct);
    }
    if (r > PEAK_START - 3) {
      var mw = sstep(PEAK_START - 2, PEAK_START + 7.5, r);
      if (mw > 0) {
        var m = 0;
        for (var i = 0; i < PEAKS.length; i++) {
          var p = PEAKS[i], dx = x - p.x, dz = z - p.z, d2 = (dx * dx + dz * dz) / (p.w * p.w);
          if (d2 < 9) m += p.h * Math.exp(-d2);
        }
        var rg = fbm(x * 0.055 + 3.3, z * 0.055 - 9.1, 3);
        m += (rg - 0.42) * (2.2 + (r - 80) * 0.30);
        var rd = 0, amp = 1, fr = 0.07, tot = 0;
        for (var o = 0; o < 3; o++) {
          var rn = vnoise(x * fr + 13.1, z * fr - 4.7); rn = 1 - Math.abs(rn * 2 - 1);
          rd += rn * amp; tot += amp; amp *= 0.5; fr *= 2.13;
        }
        rd /= tot;
        m += (rd - 0.45) * (3.0 + (r - 80) * 0.38);
        m += Math.max(0, r - PEAK_START) * 0.22;
        h += m * mw;
      }
      if (r > 107) h -= sstep(107, HALF, r) * 15;
    }
    return h + mh;
  }

  /* ======================================================================
   *  地表着色
   * ====================================================================== */
  var TMP = [0, 0, 0], M1 = [0, 0, 0], M2 = [0, 0, 0];
  function sectorW(ang, c, hw) { return 1 - sstep(hw - 8, hw + 8, angDist(ang, c)); }

  function terrainColor(x, z, y, out) {
    var r = Math.sqrt(x * x + z * z);
    var n1 = vnoise(x * 0.11 + 17.3, z * 0.11 - 5.2);
    var n2 = vnoise(x * 0.37 - 3.1, z * 0.37 + 8.8);
    var n3 = vnoise(x * 0.055 + 11.0, z * 0.055 + 2.0);
    var n4 = vnoise(x * 0.9 + 5.0, z * 0.9 - 2.0);
    var n5 = vnoise(x * 2.3 - 9.4, z * 2.3 + 4.1);          // v3: 高频噪点层

    var ang = Math.atan2(z, x) / DEG + (n3 - 0.5) * 24;
    var rawS = sectorW(ang, -90, 62), rawR = sectorW(ang, 6, 36), rawJ = sectorW(ang, 98, 50), rawM = sectorW(ang, 181, 32);
    var gateS = sstep(15, 30, r + (n1 - 0.5) * 14);
    var gateR = sstep(20, 34, r + (n1 - 0.5) * 12);
    var wS = rawS * gateS, wR = rawR * gateR;
    var wJ = rawJ, wM = rawM + rawS * (1 - gateS) + rawR * (1 - gateR);
    var sum = wS + wR + wJ + wM;
    if (sum < 0.08) { wM += 0.5; sum += 0.5; }
    wS /= sum; wR /= sum; wJ /= sum; wM /= sum;

    out[0] = out[1] = out[2] = 0;
    if (wM > 0.001) {
      mixTo(TMP, COL.meadowA, COL.meadowB, sstep(0.34, 0.72, n1));
      mixTo(TMP, TMP, COL.meadowDry, sstep(0.6, 0.92, n2) * 0.34);
      addTo(out, TMP, wM);
    }
    if (wJ > 0.001) {
      mixTo(TMP, COL.jungleA, COL.jungleB, sstep(0.3, 0.72, n1));
      mixTo(TMP, TMP, COL.jungleSoil, sstep(0.66, 0.95, n2) * 0.55);
      addTo(out, TMP, wJ);
    }
    if (wS > 0.001) {
      mixTo(TMP, COL.snowA, COL.snowB, sstep(0.35, 0.78, n1));
      mixTo(TMP, TMP, COL.snowC, sstep(0.7, 0.95, n2) * 0.5);
      mixTo(TMP, TMP, COL.rockA, sstep(0.8, 0.97, n1) * 0.45);
      addTo(out, TMP, wS);
    }
    if (wR > 0.001) {
      mixTo(TMP, COL.rockA, COL.rockB, sstep(0.3, 0.7, n1));
      mixTo(TMP, TMP, COL.rockGrass, sstep(0.45, 0.72, n3) * 0.6);
      mixTo(TMP, TMP, COL.rockDark, sstep(0.66, 0.92, n2) * 0.5);
      addTo(out, TMP, wR);
    }

    trailQuery(x, z);
    var tw = 1.05 + (n2 - 0.5) * 0.5 + (n4 - 0.5) * 0.25;
    var ta = (1 - sstep(tw * 0.5, tw + 0.3, _td)) * (0.86 - 0.25 * wS);
    if (ta > 0.001) { mixTo(TMP, COL.trail, COL.trailD, sstep(0.35, 0.8, n2)); mixTo(out, out, TMP, ta); }

    streamQuery(x, z);
    pondQuery(x, z);
    var edge = Math.min(_sd - _sw, _pe, _pt);
    if (edge < 2.8) {
      var bankW = 1 - sstep(0.0, 1.0 + (n2 - 0.5) * 0.5, edge);
      var wetW = 1 - sstep(0.0, 0.35, edge);
      var bedW = sstep(0.0, -0.5, edge);
      mixTo(TMP, COL.sand, COL.wet, clamp(0.25 + n2 * 0.4, 0, 1));
      mixTo(out, out, TMP, bankW * 0.85);
      mixTo(out, out, COL.bed, bedW * 0.75);
      mixTo(out, out, COL.wet, wetW * 0.35);
      if (_pt < 2.2) { var tw2 = 1 - sstep(-0.2, 1.4, _pt); mixTo(out, out, COL.snowC, tw2 * 0.65); }
    }

    var campW = 1 - sstep(9, 21, r + (n3 - 0.5) * 8);
    if (campW > 0.001) mixTo(out, out, COL.camp, campW * 0.55);

    if (r > 80) {
      var mW = sstep(80.2, 85.5, r);
      if (mW > 0.001) {
        var e = 0.9;
        var dhx = (heightAt(x + e, z) - heightAt(x - e, z)) / (2 * e);
        var dhz = (heightAt(x, z + e) - heightAt(x, z - e)) / (2 * e);
        var slope = Math.sqrt(dhx * dhx + dhz * dhz);
        var rawSum = rawS + rawR + rawJ + rawM || 1, snowDir = rawS / rawSum;
        mixTo(M1, COL.mForest, COL.mRockA, sstep(0.28, 0.75, n3));
        mixTo(M2, COL.mRockA, COL.mRockB, sstep(0.3, 0.72, n1));
        mixTo(M2, M2, COL.mRockC, sstep(0.55, 0.9, n2) * 0.6);
        mixTo(M1, M1, M2, sstep(1.2, 6.0, y + (n1 - 0.5) * 2.5));
        var snowLine = 4.2 + (1 - snowDir) * 11.5 - (rawR / rawSum) * 1.2 + (n1 - 0.5) * 3.2 + (n2 - 0.5) * 1.2;
        var sn = sstep(snowLine, snowLine + 4.6, y + (n2 - 0.5) * 1.5);
        sn *= sstep(2.6, 0.95, slope);
        sn *= 0.82 + 0.18 * sstep(13, 21, y);
        mixTo(M1, M1, COL.mSnow, clamp(sn, 0, 1));
        mixTo(M1, M1, COL.mSnowBlue, clamp(sn, 0, 1) * sstep(0.55, 0.15, n1) * 0.35);
        var jit0 = 1 + (n4 - 0.5) * 0.12 + (r - 80) * 0.001;
        M1[0] *= jit0; M1[1] *= jit0; M1[2] *= jit0;
        mixTo(out, out, M1, mW);
      }
    }

    // v4 雪山：山体新雪更亮偏冷白；陡处/噪点处透出岩石纹，峰顶积雪最白
    var smh = (r < 86) ? mountainH(x, z) : 0;
    if (smh > 0.02) {
      var mtW = sstep(0.2, 4.2, smh);
      mixTo(TMP, COL.snowHi, COL.snowHi2, sstep(0.3, 0.75, n1 + (n3 - 0.5) * 0.5));
      mixTo(out, out, TMP, mtW * 0.86);
      var rkW = sstep(0.60, 0.86, n3) * sstep(0.6, 7.5, smh) * 0.4 + sstep(0.74, 0.95, n5) * 0.14;
      mixTo(out, out, COL.rockB, clamp(rkW, 0, 0.48));
      mixTo(out, out, COL.snowPeak, sstep(9.5, 15.5, smh) * 0.42);
    }

    // 顶点微抖动 + 高频噪点
    var j = 1 + (n4 - 0.5) * 0.08 + (n5 - 0.5) * 0.055;
    out[0] = clamp(out[0] * j, 0, 1); out[1] = clamp(out[1] * j, 0, 1); out[2] = clamp(out[2] * j, 0, 1);
  }

  /* ======================================================================
   *  资源登记（dispose 用）
   * ====================================================================== */
  var owned = { geo: [], mat: [], tex: [] };
  function ownGeo(g) { owned.geo.push(g); return g; }
  function ownMat(m) { owned.mat.push(m); return m; }
  function ownTex(t) { owned.tex.push(t); return t; }

  /* ======================================================================
   *  模块状态
   * ====================================================================== */
  var groupRef = null;
  var getEnv = null;
  var RND = Math.random;
  var HIGH = false, TOUCH = false;
  var SUN = null, origShadow = null;
  var flowTex = null, stillTex = null, terrainMat = null, streamMat = null, stillMat = null, iceMat = null;
  var detailNormal = null, detailSpec = null;
  var snowPts = null, snowVel = null, snowSeed = null;
  var flames = [], glowSprites = [];
  var _cW = null, _cTmp = null, _stormC = null, _cA = null;

  // 地形 AO 相关
  var HGT = null, TCOL = null, TGEO = null;
  var gridAO = null;

  // 共享 uniform（颜色 / 天空 / 时间）
  var ENVU = null, WU = null, PUI = null, VU = null;
  var addPts = null, normPts = null, shaftMesh = null, shaftLX = null, shaftLY = null, fireConeMat = null, lanConeMat = null;
  var shaftDefs = [];
  var UP = null, _q = null, _p = null, _s = null, _m4 = null;

  /* ======================================================================
   *  纹理
   * ====================================================================== */
  // 地表细节贴图：低频可平铺值噪声（柔和土色斑驳，替代高频笔触 —— 高频细线在掠射角会出摩尔纹）
  var ANISO = 1;
  function makeDetailTex(T) {
    var S = 128;
    var c = document.createElement('canvas'); c.width = c.height = S;
    var g = c.getContext('2d');
    var img = g.createImageData(S, S);
    var seed = 987654321;
    var rr = function () { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    var octs = [{ n: 8, a: 0.46 }, { n: 16, a: 0.34 }, { n: 32, a: 0.20 }];
    var grids = [];
    for (var k = 0; k < octs.length; k++) {
      var nn = octs[k].n, gr = new Float32Array(nn * nn);
      for (var q = 0; q < nn * nn; q++) gr[q] = rr();
      grids.push(gr);
    }
    var samp = function (gr, n, u, v) {
      var x = u * n, y = v * n;
      var x0 = Math.floor(x), y0 = Math.floor(y);
      var fx = x - x0, fy = y - y0;
      fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
      var x1 = (x0 + 1) % n, y1 = (y0 + 1) % n;
      x0 = ((x0 % n) + n) % n; y0 = ((y0 % n) + n) % n;
      var a = gr[y0 * n + x0], b = gr[y0 * n + x1];
      var c2 = gr[y1 * n + x0], d = gr[y1 * n + x1];
      var ab = a + (b - a) * fx, cd = c2 + (d - c2) * fx;
      return ab + (cd - ab) * fy;
    };
    for (var y = 0; y < S; y++) {
      for (var x2 = 0; x2 < S; x2++) {
        var u = x2 / S, v = y / S, s = 0;
        for (var o = 0; o < octs.length; o++) s += octs[o].a * samp(grids[o], octs[o].n, u, v);
        var val = Math.round(clamp(0.905 + s * 0.115, 0, 1) * 255);
        var iv = (y * S + x2) * 4;
        img.data[iv] = img.data[iv + 1] = img.data[iv + 2] = val; img.data[iv + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    var t = ownTex(new T.CanvasTexture(c));
    t.wrapS = t.wrapT = T.RepeatWrapping; t.repeat.set(46, 46);
    t.magFilter = T.LinearFilter; t.minFilter = T.LinearMipmapLinearFilter; t.generateMipmaps = true;
    t.anisotropy = ANISO;
    return t;
  }

  // 程序化可平铺法线贴图（整数频率平面波叠加 → 天然无缝；128×128 DataTexture）
  // 注：r128 里法线贴图复用 map 的 uvTransform（地形 repeat=46 → 微起伏波长 1~2.7 单位），
  // str 必须很小（0.36），否则起伏反差过强会在地面形成豹纹状光斑
  function makeDetailNormal(T) {
    var S = 128, h = new Float32Array(S * S);
    var waves = [];
    var rs = 1234567;
    var rr = function () { rs = (rs * 1664525 + 1013904223) >>> 0; return rs / 4294967296; };
    var wdef = [[2, 1], [1, 3], [3, -1], [2, -3], [4, 2], [1, -2]];
    for (var k = 0; k < wdef.length; k++) {
      waves.push({ fx: wdef[k][0], fy: wdef[k][1], a: (0.55 + rr() * 0.35) / (1 + 0.35 * Math.abs(wdef[k][0]) + 0.35 * Math.abs(wdef[k][1])), p: rr() * 6.283 });
    }
    for (var y = 0; y < S; y++) {
      for (var x = 0; x < S; x++) {
        var u = x / S, v = y / S, s = 0;
        for (var w = 0; w < waves.length; w++) {
          var wv = waves[w];
          s += wv.a * Math.sin(6.2831853 * (wv.fx * u + wv.fy * v) + wv.p);
        }
        h[y * S + x] = s;
      }
    }
    var data = new Uint8Array(S * S * 4);
    var str = 0.36;
    for (var y2 = 0; y2 < S; y2++) {
      for (var x2 = 0; x2 < S; x2++) {
        var hl = h[y2 * S + ((x2 + S - 1) % S)], hr = h[y2 * S + ((x2 + 1) % S)];
        var hu = h[((y2 + S - 1) % S) * S + x2], hd = h[((y2 + 1) % S) * S + x2];
        var nx = -(hr - hl) * str, nz = -(hd - hu) * str, ny = 1.0;
        var il = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
        var i4 = (y2 * S + x2) * 4;
        data[i4] = Math.round((nx * il * 0.5 + 0.5) * 255);
        data[i4 + 1] = Math.round((ny * il * 0.5 + 0.5) * 255);
        data[i4 + 2] = Math.round((nz * il * 0.5 + 0.5) * 255);
        data[i4 + 3] = 255;
      }
    }
    var t = ownTex(new T.DataTexture(data, S, S, T.RGBAFormat));
    t.wrapS = t.wrapT = T.RepeatWrapping;
    t.magFilter = T.LinearFilter; t.minFilter = T.LinearMipmapLinearFilter; t.generateMipmaps = true;
    t.anisotropy = ANISO;
    t.needsUpdate = true;
    return t;
  }

  // 程序化"粗糙度"近似贴图（Phong 的 specularMap）：整体偏哑光，点缀稀疏露珠/矿物亮点
  function makeDetailSpec(T) {
    var S = 128, data = new Uint8Array(S * S * 4);
    var rs = 7654321;
    var rr = function () { rs = (rs * 1664525 + 1013904223) >>> 0; return rs / 4294967296; };
    for (var i = 0; i < S * S; i++) {
      var val = 0.05 + rr() * 0.05;
      data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = Math.round(clamp(val, 0, 1) * 255);
      data[i * 4 + 3] = 255;
    }
    for (var k = 0; k < 150; k++) {
      var cx = Math.floor(rr() * S), cy = Math.floor(rr() * S), rad = rr() < 0.85 ? 1 : 2;
      var b = 0.38 + rr() * 0.4;
      for (var dy = -rad; dy <= rad; dy++) for (var dx = -rad; dx <= rad; dx++) {
        if (dx * dx + dy * dy > rad * rad) continue;
        var px = (cx + dx + S) % S, py = (cy + dy + S) % S;
        var iv = (py * S + px) * 4, v0 = Math.max(data[iv] / 255, b * (1 - 0.35 * Math.sqrt(dx * dx + dy * dy) / (rad + 0.5)));
        data[iv] = data[iv + 1] = data[iv + 2] = Math.round(clamp(v0, 0, 1) * 255);
      }
    }
    var t = ownTex(new T.DataTexture(data, S, S, T.RGBAFormat));
    t.wrapS = t.wrapT = T.RepeatWrapping;
    t.magFilter = T.LinearFilter; t.minFilter = T.LinearMipmapLinearFilter; t.generateMipmaps = true;
    t.anisotropy = ANISO;
    t.needsUpdate = true;
    return t;
  }

  function makeWaterCanvas() {
    var W = 128, H = 256, c = document.createElement('canvas'); c.width = W; c.height = H;
    var g = c.getContext('2d');
    g.fillStyle = '#e8f5f6'; g.fillRect(0, 0, W, H);
    for (var i = 0; i < 50; i++) {
      var x = Math.random() * W, w = 2 + Math.random() * 9, y0 = Math.random() * H, len = 30 + Math.random() * 95;
      var gr = g.createLinearGradient(0, y0, 0, y0 + len);
      var light = Math.random() < 0.6;
      var c0 = light ? '255,255,255' : '92,146,166';
      gr.addColorStop(0, 'rgba(' + c0 + ',0)');
      gr.addColorStop(0.5, 'rgba(' + c0 + ',' + (light ? 0.36 : 0.24) + ')');
      gr.addColorStop(1, 'rgba(' + c0 + ',0)');
      g.fillStyle = gr; g.fillRect(x, y0, w, len);
    }
    for (var k = 0; k < 150; k++) {
      g.fillStyle = 'rgba(255,255,255,' + (0.25 + Math.random() * 0.4) + ')';
      g.fillRect(Math.random() * W, Math.random() * H, 1 + Math.random() * 2.5, 1 + Math.random() * 4);
    }
    return c;
  }

  function makeGlowTex(T) {
    var S = 64, c = document.createElement('canvas'); c.width = c.height = S;
    var g = c.getContext('2d');
    var gr = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    gr.addColorStop(0, 'rgba(255,255,255,1)');
    gr.addColorStop(0.35, 'rgba(255,255,255,0.55)');
    gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, S, S);
    return ownTex(new T.CanvasTexture(c));
  }

  /* ======================================================================
   *  几何工具（无 BufferGeometryUtils 依赖）
   * ====================================================================== */
  // 顶点 AO 烘焙：底部/根部偏暗，顶部回到 1.0
  function bakeAO(geo, lo, hi) {
    var pos = geo.attributes.position, n = pos.count;
    var colors = new Float32Array(n * 3);
    var yMin = 1e9, yMax = -1e9;
    for (var i = 0; i < n; i++) { var y = pos.getY(i); if (y < yMin) yMin = y; if (y > yMax) yMax = y; }
    var span = Math.max(1e-4, yMax - yMin);
    for (var k = 0; k < n; k++) {
      var t = (pos.getY(k) - yMin) / span;
      var f = lo + (hi - lo) * sstep(0.0, 0.62, t);
      colors[k * 3] = f; colors[k * 3 + 1] = f; colors[k * 3 + 2] = f;
    }
    geo.setAttribute('color', new T_BufferAttr(colors, 3, geo));
    return geo;
  }
  // bakeAO 里需要 T 的构造器：用一个可变引用避免到处传 T
  var _T = null;
  function T_BufferAttr(arr, itemSize, geo) { return new _T.BufferAttribute(arr, itemSize); }

  function flat(T, g, lo, hi) {
    var n = g.index ? g.toNonIndexed() : g;
    n.computeVertexNormals();
    bakeAO(n, lo == null ? 0.62 : lo, hi == null ? 1.0 : hi);
    return ownGeo(n);
  }
  function mergeGeos(T, items) {
    var pos = [], nor = [];
    var m4 = new T.Matrix4(), q = new T.Quaternion(), e = new T.Euler(), p = new T.Vector3(), s = new T.Vector3();
    for (var k = 0; k < items.length; k++) {
      var it = items[k];
      var g = it.geo.index ? it.geo.toNonIndexed() : it.geo.clone();
      e.set(it.rx || 0, it.ry || 0, it.rz || 0); q.setFromEuler(e);
      p.set(it.x || 0, it.y || 0, it.z || 0); s.set(it.sx || 1, it.sy || 1, it.sz || 1);
      m4.compose(p, q, s);
      g.applyMatrix4(m4);
      g.computeVertexNormals();
      var gp = g.attributes.position.array, gn = g.attributes.normal.array;
      for (var i = 0; i < gp.length; i++) pos.push(gp[i]);
      for (var j = 0; j < gn.length; j++) nor.push(gn[j]);
      g.dispose();
    }
    var out = ownGeo(new T.BufferGeometry());
    out.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
    out.setAttribute('normal', new T.Float32BufferAttribute(nor, 3));
    return out;
  }

  /* ======================================================================
   *  高配档：Phong 材质补丁（HDRI 天空光 + 菲涅尔环境反射 + SSS）
   * ====================================================================== */
  var PHONG_PARS = [
    'uniform vec3 uM2SkyTop; uniform vec3 uM2SkyMid; uniform vec3 uM2SkyBot; uniform vec3 uM2SkyGnd;',
    'uniform vec3 uM2SunDir; uniform vec3 uM2SunGlow; uniform vec3 uM2SunCol;',
    'uniform float uM2Day; uniform float uM2Night; uniform float uM2Rain;',
    'uniform float uM2Spec; uniform float uM2F0; uniform float uM2Irr;',
    'uniform float uSssAmt; uniform vec3 uSssTint;',
    'uniform vec2 uM2NFade;'
  ].join('\n');

  // 法线贴图按距离衰减：近处保留微观起伏，远处回到几何法线（掠射角不再出现波纹条带）
  var PHONG_NFADE = [
    '  normal = normalize( mix( normal, normalize( vNormal ), smoothstep( uM2NFade.x, uM2NFade.y, length( vViewPosition ) ) ) );'
  ].join('\n');

  var PHONG_BODY = [
    '{',
    '  vec3 m2N = normalize( normal );',
    '  vec3 m2V = normalize( vViewPosition );',
    '  vec3 m2R = reflect( - m2V, m2N );',
    '  vec3 m2Rw = normalize( ( vec4( m2R, 0.0 ) * viewMatrix ).xyz );',
    '  vec3 m2Nw = normalize( ( vec4( m2N, 0.0 ) * viewMatrix ).xyz );',
    '  float m2y = m2Rw.y;',
    '  vec3 m2Sky = mix( uM2SkyBot, uM2SkyMid, smoothstep( 0.0, 0.30, m2y ) );',
    '  m2Sky = mix( m2Sky, uM2SkyTop, smoothstep( 0.24, 0.92, m2y ) );',
    '  m2Sky = mix( m2Sky, uM2SkyGnd, smoothstep( 0.02, - 0.26, m2y ) );',
    '  float m2sd = max( dot( m2Rw, uM2SunDir ), 0.0 );',
    '  m2Sky += uM2SunGlow * ( pow( m2sd, 5.0 ) * 0.22 + pow( m2sd, 48.0 ) * 0.55 ) * ( 0.25 + 0.75 * uM2Day );',
    '  float m2ndv = clamp( dot( m2N, m2V ), 0.0, 1.0 );',
    '  float m2fres = uM2F0 + ( 1.0 - uM2F0 ) * pow( 1.0 - m2ndv, 4.0 );',
    '  reflectedLight.indirectSpecular += m2Sky * m2fres * uM2Spec * ( 0.55 + 0.45 * specularStrength );',
    '  float m2up = 0.5 + 0.5 * m2Nw.y;',
    '  vec3 m2Irr = mix( uM2SkyGnd * 0.9, mix( uM2SkyMid, uM2SkyTop, 0.4 ), m2up );',
    '  reflectedLight.indirectDiffuse += m2Irr * uM2Irr * ( 0.45 + 0.55 * m2up ) * ( 1.0 - 0.25 * uM2Rain );',
    '  if ( uSssAmt > 0.001 ) {',
    '    vec3 m2L = normalize( ( viewMatrix * vec4( uM2SunDir, 0.0 ) ).xyz );',
    '    float m2wrap = clamp( ( dot( m2N, m2L ) + 0.62 ) / 1.62, 0.0, 1.0 );',
    '    float m2back = pow( clamp( dot( - m2V, m2L ), 0.0, 1.0 ), 3.0 );',
    '    float m2rim = pow( 1.0 - m2ndv, 2.6 );',
    '    float m2glow = ( m2back * 0.92 + m2rim * 0.34 * m2wrap + m2wrap * 0.10 ) * uSssAmt * ( 0.22 + 0.78 * uM2Day );',
    '    reflectedLight.directDiffuse += diffuseColor.rgb * uSssTint * uM2SunCol * m2glow;',
    '  }',
    '}'
  ].join('\n');

  function patchPhong(T, m, cfg, sss) {
    cfg = cfg || {};
    m.onBeforeCompile = function (shader) {
      shader.uniforms.uM2SkyTop = ENVU.uM2SkyTop; shader.uniforms.uM2SkyMid = ENVU.uM2SkyMid;
      shader.uniforms.uM2SkyBot = ENVU.uM2SkyBot; shader.uniforms.uM2SkyGnd = ENVU.uM2SkyGnd;
      shader.uniforms.uM2SunDir = ENVU.uM2SunDir; shader.uniforms.uM2SunGlow = ENVU.uM2SunGlow;
      shader.uniforms.uM2SunCol = ENVU.uM2SunCol; shader.uniforms.uM2Day = ENVU.uM2Day;
      shader.uniforms.uM2Night = ENVU.uM2Night; shader.uniforms.uM2Rain = ENVU.uM2Rain;
      shader.uniforms.uM2Spec = { value: cfg.spec != null ? cfg.spec : 0.16 };
      shader.uniforms.uM2F0 = { value: cfg.f0 != null ? cfg.f0 : 0.035 };
      shader.uniforms.uM2Irr = { value: cfg.irr != null ? cfg.irr : 0.09 };
      shader.uniforms.uSssAmt = { value: sss ? sss[0] : 0.0 };
      var tint = sss ? sss[1] : [1, 1, 1];
      shader.uniforms.uSssTint = { value: new T.Vector3(tint[0], tint[1], tint[2]) };
      var nf = cfg.nfade || [14, 40];
      shader.uniforms.uM2NFade = { value: new T.Vector2(nf[0], nf[1]) };
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\n' + PHONG_PARS)
        .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + PHONG_NFADE)
        .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n' + PHONG_BODY);
    };
    return m;
  }

  /* ---------- 道具材质工厂 ---------- */
  var KIND_CFG = {
    leaf: { spec: 0.06, f0: 0.028, irr: 0.05 },
    flower: { spec: 0.07, f0: 0.03, irr: 0.05 },
    snow: { spec: 0.15, f0: 0.05, irr: 0.06 },
    ice: { spec: 0.24, f0: 0.05, irr: 0.02 },
    rock: { spec: 0.12, f0: 0.04, irr: 0.045 },
    wood: { spec: 0.03, f0: 0.03, irr: 0.035 }
  };
  function makePropMat(T, kind, hex, o) {
    o = o || {};
    if (kind === 'basic') return ownMat(new T.MeshBasicMaterial({ color: hex }));
    if (!HIGH) {
      var lm = new T.MeshLambertMaterial({ color: hex, vertexColors: true });
      if (o.emissive != null) lm.emissive = new T.Color(o.emissive);
      return ownMat(lm);
    }
    var m = new T.MeshPhongMaterial({
      color: hex, vertexColors: true,
      specular: o.spec != null ? o.spec : 0x1b2129,
      shininess: o.shin != null ? o.shin : 10,
      emissive: o.emissive != null ? o.emissive : 0x000000
    });
    if (o.nrm) { m.normalMap = detailNormal; m.normalScale = new T.Vector2(o.nrm, o.nrm); }
    if (o.specMap) m.specularMap = detailSpec;
    patchPhong(T, m, KIND_CFG[kind] || KIND_CFG.rock, o.sss || null);
    return ownMat(m);
  }

  /* ======================================================================
   *  实例化辅助（含逐实例色差抖动）
   * ====================================================================== */
  var _m4i = null, _qi = null, _ei = null, _pi = null, _siv = null, _ci = null;
  function makeInstances(T, parent, geo, mat, list, cast) {
    if (!list || !list.length) return null;
    var mesh = new T.InstancedMesh(geo, mat, list.length);
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      _ei.set(it.rx || 0, it.ry || 0, it.rz || 0);
      _qi.setFromEuler(_ei);
      _pi.set(it.x, it.y, it.z);
      _siv.set(it.sx, it.sy, it.sz);
      _m4i.compose(_pi, _qi, _siv);
      mesh.setMatrixAt(i, _m4i);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.setColorAt && _ci) {
      for (var j = 0; j < list.length; j++) {
        var v = 0.88 + RND() * 0.24;
        _ci.setRGB(v * (0.97 + RND() * 0.06), v * (0.97 + RND() * 0.06), v * (0.97 + RND() * 0.06));
        mesh.setColorAt(j, _ci);
      }
      mesh.instanceColor.needsUpdate = true;
    }
    mesh.frustumCulled = false;
    mesh.castShadow = !!cast;
    mesh.receiveShadow = false;
    parent.add(mesh);
    return mesh;
  }

  /* ======================================================================
   *  植被 / 物件摆放
   * ====================================================================== */
  var L = {};
  function push(name, x, y, z, sx, sy, sz, ry, rx, rz) {
    var a = L[name] || (L[name] = []);
    if (sx == null) sx = 1; if (sy == null) sy = sx; if (sz == null) sz = sx;
    a.push({ x: x, y: y, z: z, sx: sx, sy: sy, sz: sz, ry: ry || 0, rx: rx || 0, rz: rz || 0 });
  }
  function rndR(a, b) { return a + RND() * (b - a); }

  /* ======================================================================
   *  v1.44 可砍伐登记表：实例化树石登记为可逐实例隐藏的节点（供 index.html 砍伐）
   * ====================================================================== */
  var CHOP_MESH = {}, CHOPS = [], CHOP_BUILT = false, _chopT = null, _cm4 = null;
  var CHOP_TREE_PARTS = ['cSnowLow', 'cSnowMid', 'cSnowTop', 'cGreenLow', 'cGreenMid', 'cGreenTop', 'bLeaf1', 'bLeaf2', 'bPink1', 'bPink2', 'bJungle1', 'bJungle2', 'bJungle3'];
  function buildChopRegistry() {
    if (CHOP_BUILT) return;
    CHOP_BUILT = true;
    var id = 0;
    var trunks = L['trunk'] || [];
    for (var i = 0; i < trunks.length; i++) {
      CHOPS.push({ id: id++, kind: 'tree', x: trunks[i].x, z: trunks[i].z, s: Math.max(trunks[i].sx || 1, trunks[i].sz || 1), parts: [{ name: 'trunk', idx: i, saved: null }], rr: 2.0 * (trunks[i].sx || 1) });
    }
    var ROCKS = ['rockA', 'rockB', 'rockSnow', 'rockDark'];
    for (var rn = 0; rn < ROCKS.length; rn++) {
      var rl = L[ROCKS[rn]] || [];
      for (var j = 0; j < rl.length; j++) {
        CHOPS.push({ id: id++, kind: 'rock', x: rl[j].x, z: rl[j].z, s: Math.max(rl[j].sx || 1, rl[j].sz || 1), parts: [{ name: ROCKS[rn], idx: j, saved: null }], rr: 0 });
      }
    }
    for (var pi = 0; pi < CHOP_TREE_PARTS.length; pi++) {
      var pl = L[CHOP_TREE_PARTS[pi]] || [];
      for (var k = 0; k < pl.length; k++) {
        var best = null, bd = 1e9;
        for (var t = 0; t < CHOPS.length; t++) {
          if (CHOPS[t].kind !== 'tree') continue;
          var dx = pl[k].x - CHOPS[t].x, dz = pl[k].z - CHOPS[t].z, d = dx * dx + dz * dz;
          if (d < bd) { bd = d; best = CHOPS[t]; }
        }
        if (best && bd <= best.rr * best.rr) best.parts.push({ name: CHOP_TREE_PARTS[pi], idx: k, saved: null });
      }
    }
  }
  function setChopVisible(id, vis) {
    if (!_chopT) return;
    buildChopRegistry();
    var c = CHOPS[id]; if (!c) return;
    var touched = {};
    for (var i = 0; i < c.parts.length; i++) {
      var p = c.parts[i], mesh = CHOP_MESH[p.name];
      if (!mesh) continue;
      if (!vis) {
        if (!p.saved) { p.saved = new _chopT.Matrix4(); mesh.getMatrixAt(p.idx, p.saved); }
        _cm4.makeScale(0.0001, 0.0001, 0.0001);
        _cm4.setPosition(0, -999, 0);
        mesh.setMatrixAt(p.idx, _cm4);
      } else if (p.saved) {
        mesh.setMatrixAt(p.idx, p.saved);
      }
      touched[p.name] = mesh;
    }
    for (var nm in touched) touched[nm].instanceMatrix.needsUpdate = true;
  }

  function nearWater(x, z, m) {
    streamQuery(x, z);
    if (_sd - _sw < m) return true;
    pondQuery(x, z);
    if (_pe < m || _pt < m) return true;
    return false;
  }
  function freeSpot(x, z, mWater, mTrail, rMax) {
    if (x * x + z * z > (rMax || 79) * (rMax || 79)) return false;
    if (nearWater(x, z, mWater == null ? 1.0 : mWater)) return false;
    trailQuery(x, z);
    if (_td < (mTrail == null ? 1.3 : mTrail)) return false;
    return true;
  }
  function scatter(n, degC, degHalf, rMin, rMax, mWater, mTrail, tries) {
    var out = [], lim = tries || n * 22;
    for (var i = 0; i < lim && out.length < n; i++) {
      var a = (degC + (RND() * 2 - 1) * degHalf) * DEG;
      var r = Math.sqrt(rMin * rMin + RND() * (rMax * rMax - rMin * rMin));
      var x = Math.cos(a) * r, z = Math.sin(a) * r;
      if (freeSpot(x, z, mWater, mTrail, rMax + 0.4)) out.push([x, z]);
    }
    return out;
  }

  function addPine(x, z, s, kind) {
    var y = heightAt(x, z), ry = RND() * 6.283, lean = (RND() - 0.5) * 0.07;
    push('trunk', x, y + 0.72 * s, z, s, s, s, ry, lean, lean);
    if (kind === 'snow') {
      push('cSnowLow', x, y + 1.5 * s, z, 1.18 * s, 0.95 * s, 1.18 * s, ry);
      push('cSnowMid', x, y + 2.42 * s, z, 0.9 * s, 0.8 * s, 0.9 * s, ry + 0.5);
      push('cSnowTop', x, y + 3.24 * s, z, 0.58 * s, 0.74 * s, 0.58 * s, ry + 1.0);
    } else if (kind === 'dark') {
      push('cGreenLow', x, y + 1.5 * s, z, 1.12 * s, 0.95 * s, 1.12 * s, ry);
      push('cGreenMid', x, y + 2.44 * s, z, 0.82 * s, 0.82 * s, 0.82 * s, ry + 0.5);
      push('cGreenTop', x, y + 3.24 * s, z, 0.52 * s, 0.7 * s, 0.52 * s, ry + 1.0);
    } else {
      push('cGreenLow', x, y + 0.95 * s, z, 0.96 * s, 0.9 * s, 0.96 * s, ry);
      push('cGreenMid', x, y + 1.8 * s, z, 0.68 * s, 0.8 * s, 0.68 * s, ry + 0.6);
    }
  }
  function addRoundTree(x, z, s, pink) {
    var y = heightAt(x, z), ry = RND() * 6.283, lean = (RND() - 0.5) * 0.06;
    push('trunk', x, y + 0.9 * s, z, s * 0.92, s * 1.2, s * 0.92, ry, lean, 0);
    var top = y + 2.1 * s;
    if (pink) {
      push('bPink1', x, top, z, 1.55 * s, 1.28 * s, 1.55 * s, ry);
      push('bPink2', x + 0.95 * s, top - 0.35 * s, z + 0.3 * s, 1.0 * s, 0.9 * s, 1.0 * s, ry + 1);
      push('bPink2', x - 0.9 * s, top - 0.2 * s, z - 0.45 * s, 1.12 * s, 0.96 * s, 1.12 * s, ry + 2);
      push('bPink1', x + 0.1 * s, top + 0.9 * s, z - 0.5 * s, 1.02 * s, 0.86 * s, 1.02 * s, ry + 3);
    } else {
      push('bLeaf1', x, top, z, 1.36 * s, 1.12 * s, 1.36 * s, ry);
      push('bLeaf2', x + 0.82 * s, top - 0.38 * s, z + 0.35 * s, 0.92 * s, 0.8 * s, 0.92 * s, ry + 1);
      push('bLeaf2', x - 0.74 * s, top - 0.3 * s, z - 0.42 * s, 0.86 * s, 0.76 * s, 0.86 * s, ry + 2);
    }
  }
  function addJungleTree(x, z, s) {
    var y = heightAt(x, z), ry = RND() * 6.283;
    push('jTrunk', x, y + 1.5 * s, z, s * 1.05, s * 1.25, s * 1.05, ry, (RND() - 0.5) * 0.07, (RND() - 0.5) * 0.07);
    var top = y + 3.25 * s;
    push('bJungle1', x, top, z, 1.85 * s, 1.25 * s, 1.85 * s, ry);
    push('bJungle2', x + (RND() - 0.5) * 1.6 * s, top - 0.45 * s, z + (RND() - 0.5) * 1.6 * s, 1.25 * s, 0.95 * s, 1.25 * s, ry + 1);
    if (RND() < 0.6) push('bJungle3', x + (RND() - 0.5) * 1.4 * s, top + 0.55 * s, z + (RND() - 0.5) * 1.4 * s, 1.05 * s, 0.85 * s, 1.05 * s, ry + 2);
  }

  /* ======================================================================
   *  构建：地形（高度场 + 顶点 AO + 地表色 + 材质）
   * ====================================================================== */
  function computeGridAO() {
    gridAO = new Float32Array(N * N);
    var D = CELL;
    var dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
    for (var gz = 0; gz < N; gz++) {
      for (var gx = 0; gx < N; gx++) {
        var h0 = HGT[gz * N + gx], occ = 0;
        for (var k = 0; k < 8; k++) {
          var dx = dirs[k][0], dz = dirs[k][1];
          for (var st = 1; st <= 3; st++) {
            var nx = clamp(gx + dx * st, 0, N - 1), nz = clamp(gz + dz * st, 0, N - 1);
            var hN = HGT[nz * N + nx];
            var d = st * D * (dx && dz ? 1.4142 : 1.0);
            var diff = hN - h0 - d * 0.32;
            if (diff > 0) occ += diff / d;
            else break;
          }
        }
        // 水底/河岸：不能从高度差看出，补一点洼地 AO
        gridAO[gz * N + gx] = clamp(1 - occ * 0.36, 0.52, 1.0);
      }
    }
    // 3×3 平滑
    var sm = new Float32Array(N * N);
    for (var z2 = 0; z2 < N; z2++) for (var x2 = 0; x2 < N; x2++) {
      var s = 0, c = 0;
      for (var a = -1; a <= 1; a++) for (var b = -1; b <= 1; b++) {
        var px = clamp(x2 + a, 0, N - 1), pz = clamp(z2 + b, 0, N - 1);
        s += gridAO[pz * N + px]; c++;
      }
      sm[z2 * N + x2] = s / c;
    }
    gridAO = sm;
  }

  function buildTerrain(T, parent) {
    var geo = ownGeo(new T.PlaneGeometry(HALF * 2, HALF * 2, SEG, SEG).rotateX(-Math.PI / 2));
    var pos = geo.attributes.position;
    var n = pos.count;
    var colors = new Float32Array(n * 3);
    HGT = new Float32Array(N * N);
    var col = [0, 0, 0];
    // Pass 1：高度场
    for (var i = 0; i < n; i++) {
      var x = pos.getX(i), z = pos.getZ(i);
      var y = heightAt(x, z);
      pos.setY(i, y);
      HGT[i] = y;                  // PlaneGeometry 行列顺序与 (gx,gz) 网格一致
    }
    // Pass 2：AO 网格
    computeGridAO();
    // Pass 3：地表色 × AO（AO 阴影略带冷紫）
    for (var k = 0; k < n; k++) {
      var x2 = pos.getX(k), z2 = pos.getZ(k), y2 = HGT[k];
      terrainColor(x2, z2, y2, col);
      var ao = gridAO[k];
      var aoR = ao, aoG = ao * 0.96 + 0.04, aoB = ao * 0.86 + 0.14;
      colors[k * 3] = col[0] * aoR; colors[k * 3 + 1] = col[1] * aoG; colors[k * 3 + 2] = col[2] * aoB;
    }
    TCOL = colors;
    geo.setAttribute('color', new T.BufferAttribute(colors, 3));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    var detailTex = makeDetailTex(T);
    if (HIGH) {
      terrainMat = ownMat(new T.MeshPhongMaterial({
        vertexColors: true, map: detailTex,
        normalMap: detailNormal, normalScale: new T.Vector2(0.24, 0.24),
        specularMap: detailSpec, specular: new T.Color(0x5d6b80), shininess: 22
      }));
      patchPhong(T, terrainMat, { spec: 0.09, f0: 0.03, irr: 0.02, nfade: [9, 26] });
    } else {
      terrainMat = ownMat(new T.MeshLambertMaterial({ vertexColors: true, map: detailTex }));
    }
    var mesh = new T.Mesh(geo, terrainMat);
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    TGEO = geo;
    parent.add(mesh);
    return mesh;
  }

  // 接触 AO：把树根 / 巨石 / 石柱 / 篝火脚下的地面顶点色压暗（略偏冷）
  function stampGroundAO(x, z, r, str) {
    if (!TCOL) return;
    var gx0 = Math.max(0, Math.floor((x - r + HALF) / CELL)), gx1 = Math.min(N - 1, Math.ceil((x + r + HALF) / CELL));
    var gz0 = Math.max(0, Math.floor((z - r + HALF) / CELL)), gz1 = Math.min(N - 1, Math.ceil((z + r + HALF) / CELL));
    for (var gz = gz0; gz <= gz1; gz++) {
      for (var gx = gx0; gx <= gx1; gx++) {
        var vx = -HALF + gx * CELL, vz = -HALF + gz * CELL;
        var d = Math.sqrt((vx - x) * (vx - x) + (vz - z) * (vz - z)) / r;
        if (d >= 1) continue;
        var f = 1 - str * (1 - sstep(0.2, 1.0, d));
        var i3 = (gz * N + gx) * 3;
        TCOL[i3] *= f; TCOL[i3 + 1] *= f; TCOL[i3 + 2] *= f + (1 - f) * 0.10;
      }
    }
  }

  /* ======================================================================
   *  构建：水面（自定义着色器：Fresnel + 天空反射 + 流动法线 + 波光）
   * ====================================================================== */
  var WATER_VS = [
    'varying vec2 vUv; varying vec3 vWPos; varying vec3 vNrm; varying vec3 vCol;',
    'void main() {',
    '  vUv = uv; vCol = color;',
    '  vec4 wp = modelMatrix * vec4( position, 1.0 );',
    '  vWPos = wp.xyz;',
    '  vNrm = normalize( mat3( modelMatrix ) * normal );',
    '  gl_Position = projectionMatrix * viewMatrix * wp;',
    '}'
  ].join('\n');

  var WATER_FS = [
    'uniform sampler2D tTex;',
    'uniform float uTime, uFlow, uRipple, uBump, uOpacity, uReflK, uSpecK, uTexScale, uNight, uRain, uFogNear, uFogFar;',
    'uniform vec3 uWat, uTop, uMid, uBot, uSunDir, uSunCol, uGlow, uFogCol;',
    'varying vec2 vUv; varying vec3 vWPos; varying vec3 vNrm; varying vec3 vCol;',
    'float m2h( vec2 q ) { return texture2D( tTex, q ).r; }',
    'void main() {',
    '  float t = uTime;',
    '  vec2 q = vUv * uTexScale;',
    '  vec2 fl = vec2( sin( t * 0.23 + vUv.y * 2.3 ) * 0.035 + sin( t * 0.11 + vUv.x * 5.0 ) * 0.02,',
    '                  cos( t * 0.19 + vUv.x * 2.7 ) * 0.03 );',
    '  vec2 fq = q + vec2( fl.x * uRipple, - t * uFlow + fl.y );',
    '  float a0 = m2h( fq );',
    '  float ax = m2h( fq + vec2( 0.035, 0.0 ) );',
    '  float az = m2h( fq + vec2( 0.0, 0.05 ) );',
    '  vec3 N = normalize( vec3( ( a0 - ax ) * uBump, 1.0, ( a0 - az ) * uBump ) );',
    '  vec3 V = normalize( cameraPosition - vWPos );',
    '  float ndv = clamp( dot( N, V ), 0.0, 1.0 );',
    '  float fres = 0.025 + 0.975 * pow( 1.0 - ndv, 4.0 );',
    '  vec3 R = reflect( - V, N );',
    '  float ry = clamp( R.y, 0.0, 1.0 );',
    '  vec3 sky = mix( uBot, uMid, smoothstep( 0.0, 0.24, ry ) );',
    '  sky = mix( sky, uTop, smoothstep( 0.20, 0.72, ry ) );',
    '  float sd = max( dot( R, uSunDir ), 0.0 );',
    '  sky += uGlow * ( pow( sd, 64.0 ) * 0.85 + pow( sd, 10.0 ) * 0.12 );',
    '  vec3 wcol = uWat * ( 0.5 + 0.5 * vCol ) * ( 0.78 + 0.34 * a0 );',
    '  float rf = clamp( uReflK * ( fres + 0.07 ), 0.0, 0.78 );',
    '  vec3 col = mix( wcol, sky, rf );',
    '  float gl = pow( sd, 18.0 ) * ( 0.35 + 0.65 * pow( a0, 2.0 ) );',
    '  col += uSunCol * gl * uSpecK * ( 0.35 + 0.65 * ( 1.0 - uNight ) );',
    '  col += vec3( 0.45, 0.55, 0.72 ) * uRain * 0.25 * pow( m2h( q * 2.3 + vec2( t * 0.7, t * 0.5 ) ), 4.0 );',
    '  float al = clamp( uOpacity * ( 0.82 + 0.18 * a0 ) + rf * 0.22, 0.0, 1.0 );',
    '  float fd = length( vWPos - cameraPosition );',
    '  float ff = smoothstep( uFogNear, uFogFar, fd );',
    '  col = mix( col, uFogCol, ff );',
    '  gl_FragColor = vec4( col, al );',
    '}'
  ].join('\n');

  function makeWaterMat(T, tex, o) {
    return ownMat(new T.ShaderMaterial({
      uniforms: {
        tTex: { value: tex },
        uTime: WU.uTime, uWat: WU.uWat, uTop: WU.uTop, uMid: WU.uMid, uBot: WU.uBot,
        uSunDir: WU.uSunDir, uSunCol: WU.uSunCol, uGlow: WU.uGlow, uNight: WU.uNight, uRain: WU.uRain,
        uFogCol: WU.uFogCol, uFogNear: WU.uFogNear, uFogFar: WU.uFogFar,
        uFlow: { value: o.flow }, uRipple: { value: o.ripple }, uBump: { value: o.bump },
        uOpacity: { value: o.opacity }, uReflK: { value: o.refl }, uSpecK: { value: o.spec }, uTexScale: { value: o.scale }
      },
      vertexShader: WATER_VS, fragmentShader: WATER_FS,
      vertexColors: true, transparent: true, depthWrite: false, side: T.DoubleSide
    }));
  }

  function buildWater(T, parent) {
    var wc = makeWaterCanvas();
    flowTex = ownTex(new T.CanvasTexture(wc));
    flowTex.wrapS = flowTex.wrapT = T.RepeatWrapping;
    flowTex.anisotropy = ANISO;
    stillTex = ownTex(new T.CanvasTexture(wc));
    stillTex.wrapS = stillTex.wrapT = T.RepeatWrapping;
    stillTex.anisotropy = ANISO;

    WU = {
      uTime: { value: 0 }, uWat: { value: new T.Color(0x53c4cf) },
      uTop: { value: new T.Color(0x2a3a6a) }, uMid: { value: new T.Color(0xb57f9e) }, uBot: { value: new T.Color(0x6a5c9a) },
      uSunDir: { value: new T.Vector3(-0.3, 0.6, -0.7) }, uSunCol: { value: new T.Color(0xffffff) }, uGlow: { value: new T.Color(0xffb070) },
      uNight: { value: 0 }, uRain: { value: 0 },
      uFogCol: { value: new T.Color(0x744e97) }, uFogNear: { value: 40 }, uFogFar: { value: 140 }
    };

    // ---- 溪流条带 ----
    var pos = [], uv = [], col = [], idx = [];
    var nS = STREAM.length;
    for (var i = 0; i < nS; i++) {
      var s = STREAM[i];
      var a = STREAM[Math.max(0, i - 1)], b = STREAM[Math.min(nS - 1, i + 1)];
      var tx = b.x - a.x, tz = b.z - a.z, tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      var nx = -tz, nz = tx, half = s.w + 1.15;
      for (var k = 0; k < 3; k++) {
        var f = k - 1;
        pos.push(s.x + nx * half * f, WATER_Y, s.z + nz * half * f);
        uv.push(k * 0.5, s.len / 2.6);
        var e = Math.abs(f);
        col.push(0.84 + 0.14 * e, 0.94 + 0.06 * e, 0.97 + 0.03 * e);
      }
      if (i < nS - 1) {
        var r0 = i * 3, r1 = (i + 1) * 3;
        for (var q = 0; q < 2; q++) idx.push(r0 + q, r1 + q, r0 + q + 1, r0 + q + 1, r1 + q, r1 + q + 1);
      }
    }
    var sgeo = ownGeo(new T.BufferGeometry());
    sgeo.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
    sgeo.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
    sgeo.setAttribute('color', new T.Float32BufferAttribute(col, 3));
    sgeo.setIndex(idx);
    sgeo.computeVertexNormals();
    streamMat = makeWaterMat(T, flowTex, { flow: 0.36, ripple: 0.55, bump: 2.4, opacity: 0.90, refl: 0.40, spec: 1.0, scale: 1.0 });
    var sMesh = new T.Mesh(sgeo, streamMat);
    sMesh.frustumCulled = false; sMesh.renderOrder = 2;
    parent.add(sMesh);

    // ---- 池塘 / 湖 ----
    var ppos = [], puv = [], pcol = [], pidx = [];
    for (var pi = 0; pi < PONDS.length; pi++) {
      var p = PONDS[pi], R0 = p.r + 2.5, seg = 30;
      var base = ppos.length / 3;
      ppos.push(p.x, WATER_Y, p.z); puv.push(p.x / 4.2, p.z / 4.2); pcol.push(0.74, 0.9, 0.95);
      for (var ai = 0; ai <= seg; ai++) {
        var ang2 = ai / seg * Math.PI * 2;
        var rr = R0 + (vnoise(Math.cos(ang2) * 1.7 + p.x * 0.31, Math.sin(ang2) * 1.7 + p.z * 0.27) - 0.5) * 0.9;
        var vx = p.x + Math.cos(ang2) * rr, vz = p.z + Math.sin(ang2) * rr;
        ppos.push(vx, WATER_Y, vz); puv.push(vx / 4.2, vz / 4.2); pcol.push(0.93, 0.99, 1.0);
        if (ai > 0) pidx.push(base, base + ai, base + ai + 1);
      }
    }
    var pgeo = ownGeo(new T.BufferGeometry());
    pgeo.setAttribute('position', new T.Float32BufferAttribute(ppos, 3));
    pgeo.setAttribute('uv', new T.Float32BufferAttribute(puv, 2));
    pgeo.setAttribute('color', new T.Float32BufferAttribute(pcol, 3));
    pgeo.setIndex(pidx);
    pgeo.computeVertexNormals();
    stillMat = makeWaterMat(T, stillTex, { flow: 0.035, ripple: 0.30, bump: 1.5, opacity: 0.88, refl: 0.46, spec: 0.8, scale: 0.62 });
    var pMesh = new T.Mesh(pgeo, stillMat);
    pMesh.frustumCulled = false; pMesh.renderOrder = 2;
    parent.add(pMesh);

    // ---- 冰湖 ----
    var ipos = [], icol = [], iidx = [];
    var iseg = 28, ibase = 0;
    ipos.push(TARN.x, ICE_Y, TARN.z); icol.push(0.27, 0.42, 0.52);
    for (var ii = 0; ii <= iseg; ii++) {
      var ia = ii / iseg * Math.PI * 2;
      var kx = 1.0 + (vnoise(Math.cos(ia) * 1.5 + 3.1, Math.sin(ia) * 1.5 + 7.7) - 0.5) * 0.10;
      ipos.push(TARN.x + Math.cos(ia) * TARN.rx * 1.24 * kx, ICE_Y, TARN.z + Math.sin(ia) * TARN.rz * 1.24 * kx);
      icol.push(0.40, 0.57, 0.67);
      if (ii > 0) iidx.push(ibase, ibase + ii, ibase + ii + 1);
    }
    var igeo = ownGeo(new T.BufferGeometry());
    igeo.setAttribute('position', new T.Float32BufferAttribute(ipos, 3));
    igeo.setAttribute('color', new T.Float32BufferAttribute(icol, 3));
    igeo.setIndex(iidx);
    igeo.computeVertexNormals();
    if (HIGH) {
      iceMat = makePropMat(T, 'ice', 0xb9cfe2, { emissive: 0x06121c, spec: 0x6fa8d0, shin: 70, sss: [0.20, [0.42, 0.70, 1.0]] });
      iceMat.transparent = true; iceMat.opacity = 0.93; iceMat.side = T.DoubleSide;
    } else {
      iceMat = ownMat(new T.MeshLambertMaterial({ vertexColors: true, emissive: 0x0a1a2a, transparent: true, opacity: 0.93, side: T.DoubleSide }));
    }
    var iMesh = new T.Mesh(igeo, iceMat);
    iMesh.frustumCulled = false; iMesh.renderOrder = 1;
    parent.add(iMesh);
  }

  /* ======================================================================
   *  构建：植被 / 石头 / 冰晶 / 石阵
   * ====================================================================== */
  function buildProps(T, parent, glowTex) {
    L = {};

    /* ---------- 雪山（北） ---------- */
    (function () {
      var pts = scatter(64, -90, 56, 27, 79, 1.6, 1.6);
      for (var i = 0; i < pts.length; i++) { if (inSkiCorridor(pts[i][0], pts[i][1])) continue; addPine(pts[i][0], pts[i][1], rndR(0.85, 1.6), 'snow'); }
      var pts2 = scatter(10, -90, 50, 34, 78, 1.8, 1.8);
      for (var j = 0; j < pts2.length; j++) { if (inSkiCorridor(pts2[j][0], pts2[j][1])) continue; addPine(pts2[j][0], pts2[j][1], rndR(0.8, 1.25), 'dark'); }
      var mound = scatter(58, -90, 58, 26, 78, 1.4, 1.0, 3000);
      for (var m = 0; m < mound.length; m++) {
        var mx = mound[m][0], mz = mound[m][1];
        if (inSkiCorridor(mx, mz)) continue;
        var sc = rndR(0.9, 1.9), sy = rndR(0.22, 0.42);
        push(m % 3 === 0 ? 'moundB' : 'moundW', mx, heightAt(mx, mz) + sy * 0.12, mz, sc, sy, sc * rndR(0.75, 1.1), RND() * 6.283);
      }
      var rocks = scatter(24, -90, 58, 26, 78, 1.3, 1.2, 2400);
      for (var rk = 0; rk < rocks.length; rk++) {
        var rx = rocks[rk][0], rz = rocks[rk][1];
        if (inSkiCorridor(rx, rz)) continue;
        var rs = rndR(0.45, 1.15), rsy = rs * rndR(0.5, 0.85);
        push('rockSnow', rx, heightAt(rx, rz) + rsy * 0.28, rz, rs, rsy, rs * rndR(0.8, 1.2), RND() * 6.283, RND() * 0.4, RND() * 0.4);
      }
      for (var ic = 0; ic < 26; ic++) {
        var ang = RND() * 6.283, rad = ic < 16 ? rndR(1.25, 2.0) : rndR(0.2, 1.1);
        var ix = TARN.x + Math.cos(ang) * TARN.rx * rad, iz = TARN.z + Math.sin(ang) * TARN.rz * rad;
        if (ic >= 16) { var sp = scatter(1, -90, 52, 30, 76, 1.2, 1.4, 60)[0]; if (!sp) continue; ix = sp[0]; iz = sp[1]; }
        if (nearWater(ix, iz, 0.3)) continue;
        if (ic >= 16 && inSkiCorridor(ix, iz)) continue;
        var isc = rndR(0.5, 1.45);
        push('ice', ix, heightAt(ix, iz) + 0.28 * isc, iz, isc * rndR(0.7, 1.1), isc * rndR(1.0, 1.9), isc * rndR(0.7, 1.1), RND() * 6.283, rndR(-0.25, 0.25), rndR(-0.25, 0.25));
      }
    })();

    /* ---------- 岩地（东） ---------- */
    (function () {
      var pts = scatter(34, 6, 32, 28, 79, 1.5, 1.6);
      for (var i = 0; i < pts.length; i++) addPine(pts[i][0], pts[i][1], i % 3 === 0 ? rndR(0.7, 1.0) : rndR(0.95, 1.5), i % 3 === 0 ? 'small' : 'dark');
      var rocks = scatter(42, 6, 34, 24, 78, 1.2, 1.4, 3600);
      for (var k = 0; k < rocks.length; k++) {
        var rx = rocks[k][0], rz = rocks[k][1], rs = k % 5 === 0 ? rndR(1.0, 1.8) : rndR(0.45, 1.05), rsy = rs * rndR(0.5, 0.82);
        push(k % 2 ? 'rockA' : 'rockB', rx, heightAt(rx, rz) + rsy * 0.26, rz, rs, rsy, rs * rndR(0.8, 1.2), RND() * 6.283, RND() * 0.4, RND() * 0.4);
      }
      var cx = 46, cz = -8;
      for (var m = 0; m < 5; m++) {
        var a = m / 5 * 6.283 + 0.35, rr = 4.7;
        var mx = cx + Math.cos(a) * rr, mz = cz + Math.sin(a) * rr, ms = rndR(0.86, 1.08);
        push('pillar', mx, heightAt(mx, mz), mz, ms, ms * rndR(0.92, 1.12), ms, RND() * 6.283, rndR(-0.06, 0.06), rndR(-0.06, 0.06));
      }
      push('pillar', cx + 9.5, heightAt(cx + 9.5, cz - 6), cz - 6, 0.72, 0.55, 0.72, 0.6, 0.5, 0.2);
      push('pillar', cx - 8.2, heightAt(cx - 8.2, cz + 7.5), cz + 7.5, 0.66, 0.5, 0.66, 1.3, -0.4, 0.3);
      push('altar', cx, heightAt(cx, cz) + 0.16, cz, 1.25, 1, 1.25, 0.4);
      push('ice', cx, heightAt(cx, cz) + 0.85, cz, 0.55, 1.15, 0.55, 0.3);
    })();

    /* ---------- 丛林（东南） ---------- */
    (function () {
      var pts = scatter(46, 98, 47, 19, 79, 1.7, 1.5);
      for (var i = 0; i < pts.length; i++) addJungleTree(pts[i][0], pts[i][1], rndR(0.88, 1.32));
      (function () {
        var gx = 34, gz = 42, gy = heightAt(gx, gz);
        push('jTrunk', gx, gy + 3.4, gz, 3.5, 2.25, 3.5, 0.6);
        push('bJungle1', gx, gy + 7.4, gz, 4.6, 2.9, 4.6, 0.2);
        push('bJungle2', gx + 2.6, gy + 6.9, gz + 1.4, 3.1, 2.2, 3.1, 1.1);
        push('bJungle3', gx - 2.7, gy + 6.7, gz - 1.6, 3.0, 2.1, 3.0, 2.0);
        push('bJungle2', gx - 1.2, gy + 8.6, gz + 1.8, 2.6, 1.9, 2.6, 0.7);
        push('bJungle3', gx + 1.8, gy + 8.7, gz - 1.8, 2.4, 1.8, 2.4, 1.7);
      })();
      var ferns = scatter(160, 98, 48, 16, 79, 1.2, 1.1, 6000);
      for (var f = 0; f < ferns.length; f++) {
        var fx = ferns[f][0], fz = ferns[f][1], fs = rndR(0.8, 1.6);
        push(f % 3 === 0 ? 'fernB' : 'fernA', fx, heightAt(fx, fz) + 0.02, fz, fs, fs * rndR(0.85, 1.2), fs, RND() * 6.283);
      }
      var caps = ['mushC', 'mushP', 'mushY'];
      var ms = scatter(42, 98, 46, 20, 78, 1.0, 1.1, 3000);
      for (var m = 0; m < ms.length; m++) {
        var nm = 1 + Math.floor(RND() * 3);
        for (var t = 0; t < nm; t++) {
          var mx = ms[m][0] + (RND() - 0.5) * 1.3, mz = ms[m][1] + (RND() - 0.5) * 1.3, sc = rndR(0.7, 1.5);
          push(caps[(m + t) % 3], mx, heightAt(mx, mz) + 0.02, mz, sc, sc, sc, RND() * 6.283);
        }
      }
      for (var g = 0; g < 14; g++) {
        var ga = g / 14 * 6.283 + 0.2, gr = rndR(3.0, 5.2);
        var gmx = 34 + Math.cos(ga) * gr, gmz = 42 + Math.sin(ga) * gr, gs = rndR(1.1, 1.9);
        push(caps[g % 3], gmx, heightAt(gmx, gmz) + 0.02, gmz, gs, gs, gs, RND() * 6.283);
      }
      var rocks = scatter(14, 98, 44, 22, 78, 1.1, 1.2, 1600);
      for (var rk = 0; rk < rocks.length; rk++) {
        var rx = rocks[rk][0], rz = rocks[rk][1], rs = rndR(0.4, 0.95), rsy = rs * rndR(0.45, 0.75);
        push(rk % 2 ? 'rockA' : 'rockDark', rx, heightAt(rx, rz) + rsy * 0.26, rz, rs, rsy, rs, RND() * 6.283);
      }
    })();

    /* ---------- 草原（西南） ---------- */
    (function () {
      var pts = scatter(20, 181, 30, 15, 78, 1.5, 1.4);
      for (var i = 0; i < pts.length; i++) addRoundTree(pts[i][0], pts[i][1], rndR(0.9, 1.4), false);
      addRoundTree(-37, 25, 2.15, true);
      var fcol = ['flY', 'flP', 'flC', 'flW'];
      var fzone = scatter(62, 181, 32, 12, 78, 1.0, 0.9, 5000);
      for (var f = 0; f < fzone.length; f++) {
        var cnt = 3 + Math.floor(RND() * 4);
        for (var k = 0; k < cnt; k++) {
          var fx = fzone[f][0] + (RND() - 0.5) * 2.0, fz = fzone[f][1] + (RND() - 0.5) * 2.0, fs = rndR(0.8, 1.35);
          push(fcol[(f + k) % 4], fx, heightAt(fx, fz) + 0.02, fz, fs, fs, fs, RND() * 6.283);
        }
      }
      var ferns = scatter(26, 181, 30, 14, 78, 1.1, 1.0, 1600);
      for (var q = 0; q < ferns.length; q++) {
        var qx = ferns[q][0], qz = ferns[q][1], qs = rndR(0.7, 1.2);
        push(q % 2 ? 'fernA' : 'fernB', qx, heightAt(qx, qz) + 0.02, qz, qs, qs, qs, RND() * 6.283);
      }
      var rocks = scatter(14, 181, 32, 16, 78, 1.2, 1.2, 1600);
      for (var rk = 0; rk < rocks.length; rk++) {
        var rx = rocks[rk][0], rz = rocks[rk][1], rs = rndR(0.4, 1.0), rsy = rs * rndR(0.5, 0.8);
        push(rk % 2 ? 'rockA' : 'rockB', rx, heightAt(rx, rz) + rsy * 0.26, rz, rs, rsy, rs, RND() * 6.283);
      }
    })();

    /* ---------- 全图草簇 ---------- */
    (function () {
      var tuftCols = ['tuftA', 'tuftB', 'tuftC'];
      var zones = [
        { c: 181, hw: 44, r0: 6, r1: 79, n: 250 },
        { c: 98, hw: 48, r0: 14, r1: 79, n: 90 },
        { c: 6, hw: 34, r0: 18, r1: 79, n: 70 },
        { c: 0, hw: 180, r0: 5, r1: 24, n: 46 }
      ];
      for (var z = 0; z < zones.length; z++) {
        var zn = zones[z];
        var pts = scatter(zn.n, zn.c, zn.hw, zn.r0, zn.r1, 0.9, 1.1, zn.n * 14);
        for (var i = 0; i < pts.length; i++) {
          var x = pts[i][0], zz = pts[i][1];
          if (z === 3 && Math.hypot(x, zz - 8) < 8) continue;
          var s = rndR(0.7, 1.5);
          push(tuftCols[(i + z) % 3], x, heightAt(x, zz) + 0.16 * s, zz, s, s, s, RND() * 6.283);
        }
      }
    })();

    /* ---------- 溪流石 / 湖岸石 / 芦苇 / 睡莲 ---------- */
    (function () {
      for (var i = 4; i < STREAM.length - 4; i += 3) {
        if (RND() < 0.35) continue;
        var s = STREAM[i], side = RND() < 0.5 ? -1 : 1;
        var a = STREAM[Math.max(0, i - 1)], b = STREAM[Math.min(STREAM.length - 1, i + 1)];
        var tx = b.x - a.x, tz = b.z - a.z, tl = Math.hypot(tx, tz) || 1;
        var nx = -tz / tl, nz = tx / tl;
        var off = s.w + rndR(0.25, 1.1);
        var rx = s.x + nx * off * side + (RND() - 0.5) * 0.5, rz = s.z + nz * off * side + (RND() - 0.5) * 0.5;
        var rs = rndR(0.22, 0.62), rsy = rs * rndR(0.45, 0.7);
        push(RND() < 0.5 ? 'rockDark' : 'rockStream', rx, Math.max(heightAt(rx, rz), -0.2) + rsy * 0.26, rz, rs, rsy, rs, RND() * 6.283);
        if (i > STREAM.length * 0.35 && RND() < 0.42) {
          var cnt = 2 + Math.floor(RND() * 3);
          for (var k = 0; k < cnt; k++) {
            var qx = rx + (RND() - 0.5) * 0.9, qz = rz + (RND() - 0.5) * 0.9, qs = rndR(0.75, 1.35);
            push('reed', qx, Math.max(heightAt(qx, qz), -0.1) + 0.5 * qs, qz, qs, qs, qs, RND() * 6.283, rndR(-0.16, 0.16), rndR(-0.16, 0.16));
          }
        }
      }
      var lake = PONDS[3];
      for (var k2 = 0; k2 < 46; k2++) {
        var ang = RND() * 6.283, rr = lake.r + rndR(0.9, 2.4);
        var lx = lake.x + Math.cos(ang) * rr, lz = lake.z + Math.sin(ang) * rr;
        var ls = rndR(0.25, 0.8), lsy = ls * rndR(0.45, 0.7);
        push(k2 % 2 ? 'rockDark' : 'rockStream', lx, Math.max(heightAt(lx, lz), -0.2) + lsy * 0.26, lz, ls, lsy, ls, RND() * 6.283);
        if (k2 % 3 === 0) {
          var nr = 2 + Math.floor(RND() * 3);
          for (var t = 0; t < nr; t++) {
            var qx2 = lx + (RND() - 0.5) * 1.1, qz2 = lz + (RND() - 0.5) * 1.1, qs2 = rndR(0.8, 1.4);
            push('reed', qx2, Math.max(heightAt(qx2, qz2), -0.1) + 0.5 * qs2, qz2, qs2, qs2, qs2, RND() * 6.283, rndR(-0.15, 0.15), rndR(-0.15, 0.15));
          }
        }
      }
      for (var li = 0; li < 16; li++) {
        var p = li < 12 ? lake : PONDS[1];
        var la = RND() * 6.283, lr = Math.sqrt(RND()) * p.r * 0.72;
        var ax = p.x + Math.cos(la) * lr, az = p.z + Math.sin(la) * lr, lsc = rndR(0.7, 1.35);
        push('lily', ax, WATER_Y + 0.015, az, lsc, lsc, lsc, RND() * 6.283);
      }
      for (var pi = 1; pi < 3; pi++) {
        var pp = PONDS[pi];
        for (var r3 = 0; r3 < 8; r3++) {
          var pa = RND() * 6.283, pr = pp.r + rndR(0.9, 1.7);
          var qx3 = pp.x + Math.cos(pa) * pr, qz3 = pp.z + Math.sin(pa) * pr, qs3 = rndR(0.75, 1.25);
          push('reed', qx3, heightAt(qx3, qz3) + 0.5 * qs3, qz3, qs3, qs3, qs3, RND() * 6.283, rndR(-0.12, 0.12), rndR(-0.12, 0.12));
        }
      }
    })();

    /* ---------- 营地：篝火石圈 + 柴火（光锥/粒子在别的函数里） ---------- */
    (function () {
      for (var i = 0; i < 9; i++) {
        var a = i / 9 * 6.283;
        var sx = FIRE.x + Math.cos(a) * 0.72, sz = FIRE.z + Math.sin(a) * 0.72;
        var sc = rndR(0.24, 0.36), sy = sc * 0.72;
        push('rockDark', sx, sy * 0.35, sz, sc, sy, sc, RND() * 6.283);
      }
      push('log', FIRE.x, 0.13, FIRE.z, 1, 1, 1, 0.3, 0, 0.38);
      push('log', FIRE.x, 0.13, FIRE.z, 1, 1, 1, 1.35, 0, 0.36);
      push('log', FIRE.x, 0.13, FIRE.z, 1, 1, 1, 2.4, 0, 0.34);
      for (var l = 0; l < LANTERNS.length; l++) push('post', LANTERNS[l][0], 0.8, LANTERNS[l][1], 1, 1, 1, l * 1.1);
    })();

    /* ---------- 实例清单 ---------- */
    var PM = function (kind, hex, o) { return makePropMat(T, kind, hex, o); };
    var LEAF = function (hex, amt, tint) { return { kind: 'leaf', hex: hex, o: { sss: [amt, tint], spec: 0x0d1411, shin: 9 } }; };
    var SPEC = {
      trunk:   { geo: flat(T, new T.CylinderGeometry(0.16, 0.27, 1.6, 6), 0.56, 1.0), mat: PM('wood', 0x5d4637), cast: true },
      jTrunk:  { geo: flat(T, new T.CylinderGeometry(0.2, 0.32, 3.0, 7), 0.54, 1.0), mat: PM('wood', 0x4c3d36), cast: true },
      cSnowLow:{ geo: flat(T, new T.ConeGeometry(1.0, 1.9, 7), 0.58, 1.02), mat: PM('leaf', 0x33605b, { sss: [0.20, [0.72, 0.86, 1.02]], spec: 0x16242c, shin: 16 }), cast: true },
      cSnowMid:{ geo: flat(T, new T.ConeGeometry(1.0, 1.9, 7), 0.60, 1.02), mat: PM('snow', 0x6f929a, { nrm: 0.35, sss: [0.16, [0.80, 0.92, 1.06]], spec: 0x3a4a62, shin: 22 }), cast: true },
      cSnowTop:{ geo: flat(T, new T.ConeGeometry(1.0, 1.9, 7), 0.62, 1.02), mat: PM('snow', 0xa4b0c2, { nrm: 0.35, sss: [0.18, [0.80, 0.92, 1.06]], spec: 0x3a4a62, shin: 24 }), cast: true },
      cGreenLow:{ geo: flat(T, new T.ConeGeometry(1.0, 1.9, 7), 0.56, 1.0), mat: PM('leaf', 0x2e5d52, { sss: [0.30, [0.86, 1.12, 0.82]], spec: 0x0d1411, shin: 9 }), cast: true },
      cGreenMid:{ geo: flat(T, new T.ConeGeometry(1.0, 1.9, 7), 0.58, 1.0), mat: PM('leaf', 0x3a7161, { sss: [0.36, [0.90, 1.16, 0.82]], spec: 0x0d1411, shin: 9 }), cast: true },
      cGreenTop:{ geo: flat(T, new T.ConeGeometry(1.0, 1.9, 7), 0.60, 1.0), mat: PM('leaf', 0x4a846f, { sss: [0.42, [0.94, 1.20, 0.84]], spec: 0x0d1411, shin: 9 }), cast: true },
      bLeaf1:  { geo: flat(T, new T.IcosahedronGeometry(1, 1), 0.56, 1.0), mat: PM('leaf', 0x4b8a63, { sss: [0.55, [1.04, 1.22, 0.82]], spec: 0x0d1411, shin: 9 }), cast: true },
      bLeaf2:  { geo: flat(T, new T.IcosahedronGeometry(1, 1), 0.54, 1.0), mat: PM('leaf', 0x3f7d5b, { sss: [0.52, [1.00, 1.20, 0.80]], spec: 0x0d1411, shin: 9 }), cast: true },
      bPink1:  { geo: flat(T, new T.IcosahedronGeometry(1, 1), 0.58, 1.0), mat: PM('flower', 0xf2a3c6, { sss: [0.58, [1.22, 0.96, 1.06]], spec: 0x1a1216, shin: 10 }), cast: true },
      bPink2:  { geo: flat(T, new T.IcosahedronGeometry(1, 1), 0.56, 1.0), mat: PM('flower', 0xe98ab8, { sss: [0.56, [1.20, 0.94, 1.06]], spec: 0x1a1216, shin: 10 }), cast: true },
      bJungle1:{ geo: flat(T, new T.IcosahedronGeometry(1, 1), 0.54, 1.0), mat: PM('leaf', 0x2f7b5a, { sss: [0.50, [0.92, 1.22, 0.84]], spec: 0x0d1411, shin: 8 }), cast: true },
      bJungle2:{ geo: flat(T, new T.IcosahedronGeometry(1, 1), 0.52, 1.0), mat: PM('leaf', 0x27674f, { sss: [0.48, [0.90, 1.20, 0.82]], spec: 0x0d1411, shin: 8 }), cast: true },
      bJungle3:{ geo: flat(T, new T.IcosahedronGeometry(1, 1), 0.56, 1.0), mat: PM('leaf', 0x3d8f66, { sss: [0.54, [0.96, 1.24, 0.86]], spec: 0x0d1411, shin: 8 }), cast: true },
      fernA:   { geo: makeFernGeo(T), mat: PM('leaf', 0x3f8a5e, { sss: [0.60, [1.00, 1.26, 0.80]], spec: 0x0a100d, shin: 8 }), cast: false },
      fernB:   { geo: null, mat: PM('leaf', 0x2f7456, { sss: [0.58, [0.96, 1.24, 0.78]], spec: 0x0a100d, shin: 8 }), cast: false },
      tuftA:   { geo: flat(T, new T.ConeGeometry(0.14, 0.55, 4), 0.55, 1.0), mat: PM('leaf', 0x55896b, { sss: [0.62, [1.00, 1.28, 0.80]], spec: 0x0a100d, shin: 6 }), cast: false },
      tuftB:   { geo: null, mat: PM('leaf', 0x477a60, { sss: [0.60, [0.96, 1.26, 0.78]], spec: 0x0a100d, shin: 6 }), cast: false },
      tuftC:   { geo: null, mat: PM('leaf', 0x6c9a6b, { sss: [0.64, [1.04, 1.28, 0.84]], spec: 0x0a100d, shin: 6 }), cast: false },
      flY:     { geo: makeFlowerGeo(T), mat: PM('flower', 0xffd76a, { sss: [0.62, [1.10, 1.08, 0.96]], spec: 0x1a1812, shin: 10 }), cast: false },
      flP:     { geo: null, mat: PM('flower', 0xff9ec8, { sss: [0.60, [1.16, 1.02, 1.08]], spec: 0x1a1216, shin: 10 }), cast: false },
      flC:     { geo: null, mat: PM('flower', 0x9fe4ff, { sss: [0.58, [1.00, 1.12, 1.16]], spec: 0x12181a, shin: 10 }), cast: false },
      flW:     { geo: null, mat: PM('flower', 0xfff1dc, { sss: [0.60, [1.08, 1.08, 1.04]], spec: 0x1a1812, shin: 10 }), cast: false },
      rockA:   { geo: flat(T, new T.DodecahedronGeometry(1, 0), 0.58, 1.0), mat: PM('rock', 0x8b8078, { nrm: 0.9, spec: 0x2b303b, shin: 22 }), cast: true },
      rockB:   { geo: null, mat: PM('rock', 0x776f86, { nrm: 0.9, spec: 0x2b303b, shin: 22 }), cast: true },
      rockSnow:{ geo: null, mat: PM('snow', 0x9ca8bd, { nrm: 0.5, spec: 0x46566e, shin: 26 }), cast: true },
      rockDark:{ geo: null, mat: PM('rock', 0x5b586e, { nrm: 0.9, spec: 0x22262f, shin: 20 }), cast: true },
      rockStream:{ geo: null, mat: PM('rock', 0x5f6b6c, { nrm: 0.7, spec: 0x394650, shin: 34 }), cast: false },
      moundW:  { geo: flat(T, new T.IcosahedronGeometry(1, 1), 0.72, 1.0), mat: PM('snow', 0x9dabc0, { nrm: 0.35 }), cast: false },
      moundB:  { geo: null, mat: PM('snow', 0x8b98b2, { nrm: 0.35 }), cast: false },
      mushC:   { geo: makeMushGeo(T), mat: PM('basic', 0x8ff0ff), cast: false },
      mushP:   { geo: null, mat: PM('basic', 0xff9fe0), cast: false },
      mushY:   { geo: null, mat: PM('basic', 0xffe08a), cast: false },
      ice:     { geo: flat(T, new T.OctahedronGeometry(0.4, 0), 0.76, 1.0), mat: PM('ice', 0xa4c8e0, { emissive: 0x122c40, spec: 0x86bfe8, shin: 84, sss: [0.24, [0.42, 0.70, 1.0]] }), cast: false },
      pillar:  { geo: makePillarGeo(T), mat: PM('rock', 0x8a83a6, { nrm: 0.85, spec: 0x30343f, shin: 22 }), cast: true },
      altar:   { geo: flat(T, new T.CylinderGeometry(1.15, 0.95, 0.32, 7), 0.6, 1.0), mat: PM('rock', 0x7c7698, { nrm: 0.85, spec: 0x30343f, shin: 22 }), cast: true },
      log:     { geo: flat(T, new T.CylinderGeometry(0.17, 0.21, 1.15, 6).rotateZ(Math.PI / 2), 0.58, 1.0), mat: PM('wood', 0x6b4a33), cast: false },
      post:    { geo: flat(T, new T.CylinderGeometry(0.07, 0.1, 1.6, 5), 0.55, 1.0), mat: PM('wood', 0x5a4536), cast: false },
      reed:    { geo: flat(T, new T.ConeGeometry(0.055, 1.15, 4), 0.52, 1.0), mat: PM('leaf', 0x7c9a6a, { sss: [0.55, [1.02, 1.24, 0.84]], spec: 0x0a100d, shin: 8 }), cast: false },
      lily:    { geo: flat(T, new T.CircleGeometry(0.42, 8).rotateX(-Math.PI / 2), 0.9, 1.0), mat: PM('leaf', 0x4f9472, { sss: [0.30, [0.92, 1.16, 0.86]], spec: 0x0a100d, shin: 12 }), cast: false }
    };
    // 少量未用到的 LEAF 助手避免 lint 抱怨（保留给后续调色直接用）
    if (LEAF && false) LEAF(0, 0, [1, 1, 1]);
    var shared = ['fernB', 'tuftB', 'tuftC', 'flP', 'flC', 'flW', 'rockB', 'rockSnow', 'rockDark', 'rockStream', 'moundB', 'mushP', 'mushY'];
    var baseOf = { fernB: 'fernA', tuftB: 'tuftA', tuftC: 'tuftA', flP: 'flY', flC: 'flY', flW: 'flY', rockB: 'rockA', rockSnow: 'rockA', rockDark: 'rockA', rockStream: 'rockA', moundB: 'moundW', mushP: 'mushC', mushY: 'mushC' };
    for (var s = 0; s < shared.length; s++) SPEC[shared[s]].geo = SPEC[baseOf[shared[s]]].geo;

    var made = 0;
    for (var name in SPEC) {
      if (!L[name] || !L[name].length) continue;
      var sp = SPEC[name];
      if (!sp.geo) continue;
      var inst = makeInstances(T, parent, sp.geo, sp.mat, L[name], sp.cast);
      if (inst) CHOP_MESH[name] = inst;
      made++;
    }
    _chopT = T; _cm4 = new T.Matrix4();   // v1.44：树石砍伐隐藏用
    buildChopRegistry();

    // ---- 篝火火焰 + 光晕 + 灯柱光球 ----
    var fl1 = new T.Mesh(ownGeo(new T.ConeGeometry(0.24, 0.72, 6)), ownMat(new T.MeshBasicMaterial({ color: 0xff9a3c, transparent: true, opacity: 0.92, depthWrite: false })));
    fl1.position.set(FIRE.x, 0.52, FIRE.z); fl1.renderOrder = 3; parent.add(fl1);
    var fl2 = new T.Mesh(ownGeo(new T.ConeGeometry(0.13, 0.46, 6)), ownMat(new T.MeshBasicMaterial({ color: 0xffe08a, transparent: true, opacity: 0.95, depthWrite: false })));
    fl2.position.set(FIRE.x, 0.56, FIRE.z); fl2.renderOrder = 4; parent.add(fl2);
    flames.push(fl1, fl2);
    var sp0 = new T.Sprite(ownMat(new T.SpriteMaterial({ map: glowTex, color: 0xffb45c, transparent: true, opacity: 0.55, blending: T.AdditiveBlending, depthWrite: false })));
    sp0.position.set(FIRE.x, 0.62, FIRE.z); sp0.scale.set(3.2, 3.2, 1); sp0.renderOrder = 5; parent.add(sp0);
    glowSprites.push({ sp: sp0, base: 0.55, spd: 7.0, amp: 0.16 });
    for (var l = 0; l < LANTERNS.length; l++) {
      var lx = LANTERNS[l][0], lz = LANTERNS[l][1];
      var orb = new T.Mesh(ownGeo(new T.OctahedronGeometry(0.17, 0)), ownMat(new T.MeshBasicMaterial({ color: 0xffd88a })));
      orb.position.set(lx, 1.72, lz); parent.add(orb);
      var lsp = new T.Sprite(ownMat(new T.SpriteMaterial({ map: glowTex, color: 0xffc857, transparent: true, opacity: 0.5, blending: T.AdditiveBlending, depthWrite: false })));
      lsp.position.set(lx, 1.72, lz); lsp.scale.set(1.5, 1.5, 1); lsp.renderOrder = 5; parent.add(lsp);
      glowSprites.push({ sp: lsp, base: 0.5, spd: 2.2 + l, amp: 0.10 });
    }

    // ---- 地面接触 AO（树根 / 巨石 / 石柱 / 篝火 / 灯柱） ----
    if (TCOL) {
      var aoNames = ['trunk', 'jTrunk', 'pillar', 'rockA', 'rockB', 'rockSnow', 'rockDark'];
      for (var ai = 0; ai < aoNames.length; ai++) {
        var arr = L[aoNames[ai]]; if (!arr) continue;
        var isTree = aoNames[ai] === 'trunk' || aoNames[ai] === 'jTrunk';
        for (var aj = 0; aj < arr.length; aj++) {
          var it = arr[aj];
          var rr = Math.min(isTree ? 3.2 : 2.4, (isTree ? 1.6 : 1.25) * it.sx);
          if (rr < 0.55) continue;
          var st2 = aoNames[ai] === 'pillar' ? 0.42 : isTree ? 0.38 : (it.sx > 0.85 ? 0.30 : 0.18);
          stampGroundAO(it.x, it.z, rr, st2);
        }
      }
      stampGroundAO(FIRE.x, FIRE.z, 1.7, 0.42);
      for (var li = 0; li < LANTERNS.length; li++) stampGroundAO(LANTERNS[li][0], LANTERNS[li][1], 0.75, 0.24);
      if (TGEO && TGEO.attributes.color) TGEO.attributes.color.needsUpdate = true;
    }
    return made;
  }

  function makeFernGeo(T) {
    var blade = new T.ConeGeometry(0.15, 1.0, 4);
    blade.translate(0, 0.42, 0);
    blade.rotateZ(1.02);
    var items = [];
    for (var k = 0; k < 6; k++) items.push({ geo: blade, ry: k * Math.PI / 3 + 0.2, y: 0.12 });
    for (var j = 0; j < 3; j++) items.push({ geo: blade, ry: j * Math.PI * 2 / 3 + 0.7, y: 0.22, sx: 0.55, sy: 0.7, sz: 0.55 });
    var out = mergeGeos(T, items);
    bakeAO(out, 0.66, 1.0);
    blade.dispose();
    return out;
  }
  function makeFlowerGeo(T) {
    var stem = new T.CylinderGeometry(0.022, 0.028, 0.3, 4);
    stem.translate(0, 0.15, 0);
    var head = new T.SphereGeometry(0.1, 5, 4);
    head.scale(1, 0.72, 1); head.translate(0, 0.34, 0);
    var out = mergeGeos(T, [{ geo: stem }, { geo: head }]);
    bakeAO(out, 0.68, 1.0);
    stem.dispose(); head.dispose();
    return out;
  }
  function makeMushGeo(T) {
    var stem = new T.CylinderGeometry(0.05, 0.075, 0.3, 5);
    stem.translate(0, 0.15, 0);
    var cap = new T.SphereGeometry(0.21, 7, 4, 0, Math.PI * 2, 0, Math.PI * 0.55);
    cap.scale(1, 0.82, 1); cap.translate(0, 0.3, 0);
    var out = mergeGeos(T, [{ geo: stem }, { geo: cap }]);
    stem.dispose(); cap.dispose();
    return out;
  }
  function makePillarGeo(T) {
    var shaft = new T.CylinderGeometry(0.4, 0.6, 3.6, 5);
    shaft.translate(0, 1.8, 0);
    var cap = new T.CylinderGeometry(0.56, 0.44, 0.3, 5);
    cap.translate(0, 3.72, 0);
    var out = mergeGeos(T, [{ geo: shaft }, { geo: cap }]);
    bakeAO(out, 0.62, 1.0);
    shaft.dispose(); cap.dispose();
    return out;
  }

  /* ======================================================================
   *  构建：合成台（保留原版工作台造型，位置 (0,-8)）
   * ====================================================================== */
  function buildCraftStation(T, parent) {
    var g = new T.Group();
    var mat = function (hex, shin) {
      if (HIGH) return ownMat(new T.MeshPhongMaterial({ color: hex, specular: 0x1e1c1a, shininess: shin || 10 }));
      return ownMat(new T.MeshLambertMaterial({ color: hex }));
    };
    var wood = mat(0x8a5a36), woodDark = mat(0x5a3d2e), stoneM = mat(0x9a93a8, 22), boardM = mat(0xc99a63, 14);
    function box(m, x, y, z, w, h, d) {
      var me = new T.Mesh(ownGeo(new T.BoxGeometry(w, h, d)), m);
      me.position.set(x, y, z); me.castShadow = true; g.add(me); return me;
    }
    box(woodDark, 0, 0.35, 0, 1.3, 0.7, 0.9);
    box(wood, 0, 0.78, 0, 1.6, 0.16, 1.1);
    box(boardM, -0.25, 0.9, 0, 0.7, 0.1, 0.5);
    var h = new T.Mesh(ownGeo(new T.CylinderGeometry(0.05, 0.05, 0.6, 6)), wood);
    h.position.set(0.5, 0.95, 0.15); h.rotation.z = 0.5; h.castShadow = true; g.add(h);
    box(stoneM, 0.63, 1.08, 0.15, 0.28, 0.16, 0.16);
    g.position.set(0, 0, -8);
    parent.add(g);
  }

  /* ======================================================================
   *  v4 滑雪场装饰：山顶起点门 + 沿途旗门 + 山脚入口门（横幅 canvas 文字）
   * ====================================================================== */
  function makeBannerTex(T, text, bg, fg) {
    var c = document.createElement('canvas'); c.width = 512; c.height = 80;
    var g = c.getContext('2d');
    g.fillStyle = bg; g.fillRect(0, 0, 512, 80);
    g.fillStyle = 'rgba(0,0,0,0.16)'; g.fillRect(0, 68, 512, 12);
    g.fillStyle = 'rgba(255,255,255,0.82)'; g.fillRect(10, 8, 492, 3); g.fillRect(10, 69, 492, 3);
    g.fillStyle = fg;
    g.font = 'bold 46px "Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, 256, 41);
    var tx = ownTex(new T.CanvasTexture(c));
    try { tx.anisotropy = ANISO; } catch (e) {}
    return tx;
  }

  function buildSkiRun(T, parent) {
    var g = new T.Group();
    function lam(hex) {
      if (HIGH) return ownMat(new T.MeshPhongMaterial({ color: hex, shininess: 10, specular: 0x1c1c1c }));
      return ownMat(new T.MeshLambertMaterial({ color: hex }));
    }
    var wood = lam(0x8a5a36), woodD = lam(0x5e3f2c), redM = lam(0xd9584c), blueM = lam(0x4f86e2), goldM = lam(0xe8c15a);
    var dirX = MT_DIR.x, dirZ = MT_DIR.z, perpX = MT_DIR.px, perpZ = MT_DIR.pz;
    var ang = Math.atan2(-perpZ, perpX);
    function gate(cx, cz, half, poleH, text, bg, fg) {
      var hy = heightAt(cx, cz);
      for (var s = -1; s <= 1; s += 2) {
        var px = cx + perpX * half * s, pz = cz + perpZ * half * s;
        var py = heightAt(px, pz);
        var pole = new T.Mesh(ownGeo(new T.CylinderGeometry(0.075, 0.1, poleH, 7)), wood);
        pole.position.set(px, py + poleH * 0.5 - 0.14, pz);
        pole.castShadow = true; g.add(pole);
        var cap = new T.Mesh(ownGeo(new T.SphereGeometry(0.14, 8, 6)), goldM);
        cap.position.set(px, py + poleH - 0.1, pz); g.add(cap);
      }
      var bar = new T.Mesh(ownGeo(new T.BoxGeometry(half * 2 + 0.3, 0.14, 0.14)), woodD);
      bar.position.set(cx, hy + poleH - 0.3, cz); bar.rotation.y = ang; bar.castShadow = true; g.add(bar);
      if (text) {
        var tex = makeBannerTex(T, text, bg || '#a8392f', fg || '#fff3d6');
        var bmat = ownMat(new T.MeshBasicMaterial({ map: tex, side: T.DoubleSide }));
        var ban = new T.Mesh(ownGeo(new T.PlaneGeometry(Math.min(half * 2 - 0.15, 5.8), 0.68)), bmat);
        ban.position.set(cx, hy + poleH - 0.74, cz); ban.rotation.y = ang; g.add(ban);
      }
    }
    // 山顶起点门
    gate(MT.x + dirX * 2.8, MT.z + dirZ * 2.8, 3.0, 3.1, '雪山滑雪道', '#b1402f', '#fff3d6');
    // 山脚入口门（从营地一路向北先看到它）
    gate(MT.x + dirX * (MT.rz - 1.4), MT.z + dirZ * (MT.rz - 1.4), 4.3, 3.5, '滑 雪 场', '#2f4f7a', '#eaf4ff');
    // 沿途 4 组红蓝旗门
    var ks = [0.24, 0.46, 0.68, 0.87];
    for (var i = 0; i < ks.length; i++) {
      var k = ks[i];
      var cx2 = MT.x + dirX * MT.rz * k, cz2 = MT.z + dirZ * MT.rz * k;
      for (var s2 = -1; s2 <= 1; s2 += 2) {
        var fx = cx2 + perpX * 2.35 * s2, fz = cz2 + perpZ * 2.35 * s2;
        var fy = heightAt(fx, fz);
        var pole2 = new T.Mesh(ownGeo(new T.CylinderGeometry(0.04, 0.055, 1.95, 6)), woodD);
        pole2.position.set(fx, fy + 0.9, fz); pole2.castShadow = true; g.add(pole2);
        var flag = new T.Mesh(ownGeo(new T.BoxGeometry(0.56, 0.3, 0.035)), (s2 < 0) ? redM : blueM);
        flag.position.set(fx + dirX * 0.27, fy + 1.68, fz + dirZ * 0.27);
        flag.rotation.y = ang; flag.castShadow = true; g.add(flag);
      }
    }
    parent.add(g);
  }

  /* ======================================================================
   *  构建：雪粒（保留 P0 粒子系统之外的雪地飘雪）
   * ====================================================================== */
  function buildSnowfall(T, parent, glowTex) {
    var NP = 260, pos = new Float32Array(NP * 3);
    snowVel = new Float32Array(NP);
    snowSeed = new Float32Array(NP);
    for (var i = 0; i < NP; i++) {
      pos[i * 3] = rndR(-56, 24);
      pos[i * 3 + 1] = rndR(0.4, 15);
      pos[i * 3 + 2] = rndR(-80, -20);
      snowVel[i] = rndR(0.55, 1.25);
      snowSeed[i] = RND() * 6.283;
    }
    var geo = ownGeo(new T.BufferGeometry());
    geo.setAttribute('position', new T.BufferAttribute(pos, 3));
    var mat = ownMat(new T.PointsMaterial({
      map: glowTex, color: 0xeaf2ff, size: 0.24, transparent: true, opacity: 0.85,
      depthWrite: false, sizeAttenuation: true, blending: T.AdditiveBlending, fog: true
    }));
    snowPts = new T.Points(geo, mat);
    snowPts.frustumCulled = false; snowPts.renderOrder = 6;
    parent.add(snowPts);
  }

  /* ======================================================================
   *  构建：P0 粒子系统（2 个 Points 批次：加性 / 常规混合）
   * ====================================================================== */
  var PART_VS = [
    'attribute vec3 aColor; attribute float aSize; attribute float aSeed; attribute float aType; attribute float aAlpha;',
    'uniform float uTime, uPx, uNight, uRain, uFogNear, uFogFar;',
    'varying vec3 vColor; varying float vAlpha; varying float vType; varying float vSeed;',
    'void main() {',
    '  vec3 p = position; float seed = aSeed; float alpha = aAlpha; float size = aSize; float t = uTime;',
    '  if ( aType < 0.5 ) {',                                   // 火星
    '    float sp = 0.55 + seed * 0.5;',
    '    float pr = fract( t * sp * 0.42 + seed * 7.0 );',
    '    p.y += pr * 3.1;',
    '    p.x += sin( t * 2.3 + seed * 31.0 ) * 0.28 * pr + ( seed - 0.5 ) * 0.55 * pr;',
    '    p.z += cos( t * 1.9 + seed * 17.0 ) * 0.24 * pr;',
    '    alpha *= smoothstep( 0.0, 0.08, pr ) * ( 1.0 - smoothstep( 0.55, 1.0, pr ) );',
    '    size *= 1.0 - 0.45 * pr;',
    '  } else if ( aType < 1.5 ) {',                            // 萤火虫
    '    p.x += sin( t * 0.7 + seed * 41.0 ) * 1.1 + sin( t * 0.23 + seed * 7.0 ) * 1.6;',
    '    p.z += cos( t * 0.6 + seed * 29.0 ) * 1.1 + sin( t * 0.19 + seed * 13.0 ) * 1.4;',
    '    p.y += sin( t * 0.9 + seed * 23.0 ) * 0.35;',
    '    float blink = pow( 0.5 + 0.5 * sin( t * ( 1.1 + seed * 1.3 ) + seed * 50.0 ), 3.0 );',
    '    alpha *= ( 0.04 + 0.96 * blink ) * ( 0.08 + 0.92 * uNight ) * ( 1.0 - 0.85 * uRain );',
    '  } else if ( aType < 2.5 ) {',                            // 光尘
    '    p.x += sin( t * 0.33 + seed * 37.0 ) * 0.9;',
    '    p.y += sin( t * 0.5 + seed * 11.0 ) * 0.35;',
    '    p.z += cos( t * 0.29 + seed * 19.0 ) * 0.9;',
    '    alpha *= ( 0.35 + 0.65 * uNight ) * ( 0.45 + 0.55 * sin( t * 0.8 + seed * 44.0 ) ) * ( 1.0 - 0.6 * uRain );',
    '  } else if ( aType < 3.5 ) {',                            // 落叶
    '    float pr = fract( t * ( 0.11 + seed * 0.06 ) + seed * 5.0 );',
    '    p.y -= pr * 6.2;',
    '    p.x += sin( t * 1.25 + seed * 43.0 ) * 0.85;',
    '    p.z += cos( t * 1.05 + seed * 37.0 ) * 0.7;',
    '    alpha *= smoothstep( 0.0, 0.1, pr ) * ( 1.0 - smoothstep( 0.82, 1.0, pr ) ) * ( 1.0 - 0.7 * uRain );',
    '  } else if ( aType < 4.5 ) {',                            // 花瓣
    '    float pr = fract( t * ( 0.10 + seed * 0.05 ) + seed * 9.0 );',
    '    p.y -= pr * 4.2;',
    '    p.x += sin( t * 1.5 + seed * 47.0 ) * 0.6 + pr * 1.3;',
    '    p.z += cos( t * 1.15 + seed * 33.0 ) * 0.5;',
    '    alpha *= smoothstep( 0.0, 0.12, pr ) * ( 1.0 - smoothstep( 0.8, 1.0, pr ) ) * ( 1.0 - 0.6 * uRain );',
    '  } else if ( aType < 5.5 ) {',                            // 湖面薄雾
    '    p.x += sin( t * 0.05 + seed * 21.0 ) * 2.2 + ( seed - 0.5 ) * 1.5;',
    '    p.z += cos( t * 0.045 + seed * 15.0 ) * 1.8;',
    '    p.y += sin( t * 0.16 + seed * 9.0 ) * 0.18;',
    '    alpha *= ( 0.45 + 0.55 * uNight ) * ( 0.7 + 0.3 * sin( t * 0.13 + seed * 26.0 ) ) * ( 1.0 + 0.5 * uRain );',
    '  } else {',                                               // 篝火烟
    '    float pr = fract( t * ( 0.16 + seed * 0.07 ) + seed * 3.0 );',
    '    p.y += pr * 3.4;',
    '    p.x += sin( t * 0.7 + seed * 23.0 ) * 0.35 * pr + ( seed - 0.5 ) * 0.9 * pr;',
    '    p.z += cos( t * 0.6 + seed * 17.0 ) * 0.3 * pr;',
    '    size *= 0.7 + pr * 1.9;',
    '    alpha *= smoothstep( 0.0, 0.12, pr ) * ( 1.0 - smoothstep( 0.35, 1.0, pr ) ) * 0.85;',
    '  }',
    '  vColor = aColor; vAlpha = alpha; vType = aType; vSeed = seed;',
    '  vec4 mv = modelViewMatrix * vec4( p, 1.0 );',
    '  gl_Position = projectionMatrix * mv;',
    '  gl_PointSize = max( 1.5, size * uPx / max( 0.6, - mv.z ) );',
    '  float dist = - mv.z;',
    '  vAlpha *= 1.0 - smoothstep( uFogNear, uFogFar, dist );',
    '}'
  ].join('\n');

  var PART_FS = [
    'varying vec3 vColor; varying float vAlpha; varying float vType; varying float vSeed;',
    'void main() {',
    '  vec2 pc = gl_PointCoord - 0.5;',
    '  float a;',
    '  if ( vType > 2.5 && vType < 4.5 ) {',
    '    float ang = vSeed * 37.0 + vType * 3.0;',
    '    float ca = cos( ang ), sa = sin( ang );',
    '    vec2 q = vec2( pc.x * ca - pc.y * sa, pc.x * sa + pc.y * ca );',
    '    float d = length( vec2( q.x / 0.46, q.y / 0.22 ) );',
    '    a = smoothstep( 1.0, 0.5, d );',
    '  } else {',
    '    float d = length( pc ) * 2.0;',
    '    a = smoothstep( 1.0, 0.0, d );',
    '    a = a * a * ( 3.0 - 2.0 * a );',
    '  }',
    '  if ( a * vAlpha < 0.004 ) discard;',
    '  gl_FragColor = vec4( vColor, a * vAlpha );',
    '}'
  ].join('\n');

  function buildParticles(T, parent) {
    var add = [], norm = [];
    function P(list, type, x, y, z, hex, size, alpha) {
      list.push({ type: type, x: x, y: y, z: z, hex: hex, size: size, alpha: alpha, seed: RND() });
    }
    // 火星（篝火）
    for (var i = 0; i < 26; i++) {
      var hex = i % 3 === 0 ? 0xffe08a : (i % 3 === 1 ? 0xffa64d : 0xff6a2a);
      P(add, 0, FIRE.x + (RND() - 0.5) * 0.3, 0.25, FIRE.z + (RND() - 0.5) * 0.3, hex, rndR(0.035, 0.062), rndR(0.75, 1.0));
    }
    // 光尘（营地光锥附近）
    var dust = scatter(30, 0, 180, 1, 11, 0.5, 0.0, 600);
    for (var d = 0; d < dust.length; d++) {
      P(add, 2, dust[d][0], rndR(0.25, 2.6), dust[d][1], 0xffd9a0, rndR(0.028, 0.05), rndR(0.35, 0.7));
    }
    // 萤火虫（丛林 + 草原 + 湖边）
    var ff = scatter(18, 98, 42, 16, 76, 0.6, 0.0, 1200).concat(scatter(12, 181, 30, 12, 74, 0.6, 0.0, 900));
    for (var f = 0; f < ff.length; f++) {
      P(add, 1, ff[f][0], rndR(0.5, 2.1), ff[f][1], (f % 2) ? 0xd8ff8a : 0xfff3a0, rndR(0.07, 0.115), rndR(0.75, 1.0));
    }
    for (var lf = 0; lf < 6; lf++) {
      var la = RND() * 6.283, lr = 2 + RND() * 5.5;
      P(add, 1, 26 + Math.cos(la) * lr, rndR(0.5, 1.6), 54 + Math.sin(la) * lr, 0xd8ff8a, rndR(0.07, 0.10), 0.9);
    }
    // 丛林落叶
    var lv = scatter(34, 98, 44, 17, 76, 0.8, 0.0, 2200);
    var lvCols = [0x7fbf63, 0xb8d06a, 0x4f9a5e, 0x9fcf74];
    for (var k = 0; k < lv.length; k++) {
      P(norm, 3, lv[k][0], heightAt(lv[k][0], lv[k][1]) + rndR(4.6, 8.6), lv[k][1], lvCols[k % 4], rndR(0.13, 0.20), rndR(0.55, 0.85));
    }
    // 草原花瓣
    var pt = scatter(30, 181, 30, 10, 76, 0.8, 0.0, 2000);
    var ptCols = [0xffc3dd, 0xfff0f4, 0xffe08a, 0xff9ec8];
    for (var k2 = 0; k2 < pt.length; k2++) {
      P(norm, 4, pt[k2][0], heightAt(pt[k2][0], pt[k2][1]) + rndR(2.4, 4.6), pt[k2][1], ptCols[k2 % 4], rndR(0.09, 0.14), rndR(0.55, 0.82));
    }
    // 湖面 / 溪面薄雾
    for (var m = 0; m < 14; m++) {
      var ma = RND() * 6.283, mr = Math.sqrt(RND()) * 7.5;
      P(norm, 5, 26 + Math.cos(ma) * mr, rndR(0.3, 0.85), 54 + Math.sin(ma) * mr, 0xcfe3ff, rndR(3.2, 5.4), rndR(0.05, 0.10));
    }
    for (var st = 0; st < 8; st++) {
      var s0 = STREAM[8 + Math.floor(RND() * (STREAM.length - 20))];
      P(norm, 5, s0.x + (RND() - 0.5) * 1.5, rndR(0.25, 0.6), s0.z + (RND() - 0.5) * 1.5, 0xcfe3ff, rndR(1.8, 3.0), rndR(0.04, 0.075));
    }
    // 篝火烟
    for (var sm = 0; sm < 16; sm++) {
      P(norm, 6, FIRE.x + (RND() - 0.5) * 0.3, 0.55, FIRE.z + (RND() - 0.5) * 0.3, 0x9a90a8, rndR(0.40, 0.62), rndR(0.14, 0.24));
    }

    function makeBatch(list, additive) {
      if (!list.length) return null;
      var n = list.length;
      var pos = new Float32Array(n * 3), col = new Float32Array(n * 3);
      var size = new Float32Array(n), seed = new Float32Array(n), type = new Float32Array(n), alpha = new Float32Array(n);
      var c = new T.Color();
      for (var i2 = 0; i2 < n; i2++) {
        var it = list[i2];
        pos[i2 * 3] = it.x; pos[i2 * 3 + 1] = it.y; pos[i2 * 3 + 2] = it.z;
        c.setHex(it.hex);
        col[i2 * 3] = c.r; col[i2 * 3 + 1] = c.g; col[i2 * 3 + 2] = c.b;
        size[i2] = it.size; seed[i2] = it.seed; type[i2] = it.type; alpha[i2] = it.alpha;
      }
      var geo = ownGeo(new T.BufferGeometry());
      geo.setAttribute('position', new T.BufferAttribute(pos, 3));
      geo.setAttribute('aColor', new T.BufferAttribute(col, 3));
      geo.setAttribute('aSize', new T.BufferAttribute(size, 1));
      geo.setAttribute('aSeed', new T.BufferAttribute(seed, 1));
      geo.setAttribute('aType', new T.BufferAttribute(type, 1));
      geo.setAttribute('aAlpha', new T.BufferAttribute(alpha, 1));
      var mat = ownMat(new T.ShaderMaterial({
        uniforms: {
          uTime: PUI.uTime, uPx: PUI.uPx, uNight: PUI.uNight, uRain: PUI.uRain,
          uFogNear: PUI.uFogNear, uFogFar: PUI.uFogFar
        },
        vertexShader: PART_VS, fragmentShader: PART_FS,
        transparent: true, depthWrite: false, depthTest: true,
        blending: additive ? T.AdditiveBlending : T.NormalBlending
      }));
      var pts = new T.Points(geo, mat);
      pts.frustumCulled = false; pts.renderOrder = additive ? 7 : 6;
      parent.add(pts);
      return pts;
    }
    PUI = {
      uTime: { value: 0 }, uPx: { value: 840 }, uNight: { value: 0 }, uRain: { value: 0 },
      uFogNear: { value: 60 }, uFogFar: { value: 160 }
    };
    addPts = makeBatch(add, true);
    normPts = makeBatch(norm, false);
    return add.length + norm.length;
  }

  /* ======================================================================
   *  构建：假体积光（篝火 / 灯柱光锥 + 斜射日光光柱）
   * ====================================================================== */
  var CONE_VS = [
    'uniform float uH;',
    'varying float vH; varying vec3 vN; varying vec3 vV;',
    'void main() {',
    '  vH = clamp( position.y / uH, 0.0, 1.0 );',
    '  vec4 mv = modelViewMatrix * vec4( position, 1.0 );',
    '  vN = normalize( normalMatrix * normal );',
    '  vV = normalize( - mv.xyz );',
    '  gl_Position = projectionMatrix * mv;',
    '}'
  ].join('\n');
  var CONE_FS = [
    'uniform vec3 uColor; uniform float uTime, uAmt, uFlip, uFlick;',
    'varying float vH; varying vec3 vN; varying vec3 vV;',
    'void main() {',
    '  float t = mix( vH, 1.0 - vH, uFlip );',
    '  float body = pow( clamp( t, 0.0, 1.0 ), 1.5 ) * smoothstep( 1.0, 0.80, t );',
    '  float f = abs( dot( normalize( vN ), normalize( vV ) ) );',
    '  float fl = 1.0 - uFlick * ( 0.5 + 0.5 * sin( uTime * 8.3 + vH * 5.0 ) );',
    '  float a = ( 0.30 + 0.70 * pow( f, 1.5 ) ) * body * uAmt * fl;',
    '  gl_FragColor = vec4( uColor * a, a );',
    '}'
  ].join('\n');

  var SHAFT_VS = [
    'varying vec2 vUv;',
    'void main() {',
    '  vUv = uv;',
    '  vec4 lp = instanceMatrix * vec4( position, 1.0 );',
    '  gl_Position = projectionMatrix * modelViewMatrix * lp;',
    '}'
  ].join('\n');
  var SHAFT_FS = [
    'uniform vec3 uCol; uniform float uTime, uDay, uAmt;',
    'varying vec2 vUv;',
    'void main() {',
    '  float xf = smoothstep( 0.0, 0.36, vUv.x ) * ( 1.0 - smoothstep( 0.64, 1.0, vUv.x ) );',
    '  float yf = smoothstep( 0.0, 0.06, vUv.y ) * pow( 1.0 - vUv.y, 1.35 );',
    '  float fl = 0.86 + 0.14 * sin( uTime * 0.7 + vUv.y * 6.0 );',
    '  float a = xf * yf * uAmt * uDay * fl;',
    '  gl_FragColor = vec4( uCol * a, a );',
    '}'
  ].join('\n');

  function makeShaftGeo(T) {
    var pos = [], nrm = [], uv = [], idx = [];
    function quad(ax, az) {
      var b = pos.length / 3;
      // 以 y 轴为长度方向、x 为宽度方向、绕 y 旋转到 (ax,0,az)
      pos.push(-0.5 * ax, 0, -0.5 * az, 0.5 * ax, 0, 0.5 * az, 0.5 * ax, 1, 0.5 * az, -0.5 * ax, 1, -0.5 * az);
      nrm.push(-az, 0, ax, -az, 0, ax, -az, 0, ax, -az, 0, ax);
      uv.push(0, 0, 1, 0, 1, 1, 0, 1);
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    quad(1, 0); quad(0, 1);
    var g = ownGeo(new T.BufferGeometry());
    g.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new T.Float32BufferAttribute(nrm, 3));
    g.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
    g.setIndex(idx);
    return g;
  }

  function buildVolumetric(T, parent) {
    // 篝火光锥（下窄上宽，底部亮）
    var fh = 2.7;
    var fgeo = ownGeo(new T.CylinderGeometry(1.15, 0.12, fh, 14, 1, true).translate(0, fh / 2, 0));
    fireConeMat = ownMat(new T.ShaderMaterial({
      uniforms: { uH: { value: fh }, uColor: { value: new T.Color(0xff8c3a) }, uTime: { value: 0 }, uAmt: { value: 0.24 }, uFlip: { value: 1 }, uFlick: { value: 0.4 } },
      vertexShader: CONE_VS, fragmentShader: CONE_FS,
      transparent: true, depthWrite: false, blending: T.AdditiveBlending, side: T.DoubleSide
    }));
    var fireCone = new T.Mesh(fgeo, fireConeMat);
    fireCone.position.set(FIRE.x, 0.12, FIRE.z); fireCone.renderOrder = 5; fireCone.frustumCulled = false;
    parent.add(fireCone);

    // 灯柱光锥（上窄下宽，顶部亮）
    var lh = 1.78;
    var lgeo = ownGeo(new T.CylinderGeometry(0.10, 1.25, lh, 10, 1, true).translate(0, lh / 2, 0));
    lanConeMat = ownMat(new T.ShaderMaterial({
      uniforms: { uH: { value: lh }, uColor: { value: new T.Color(0xffc857) }, uTime: { value: 0 }, uAmt: { value: 0.14 }, uFlip: { value: 0 }, uFlick: { value: 0.18 } },
      vertexShader: CONE_VS, fragmentShader: CONE_FS,
      transparent: true, depthWrite: false, blending: T.AdditiveBlending, side: T.DoubleSide
    }));
    for (var l = 0; l < LANTERNS.length; l++) {
      var lc = new T.Mesh(lgeo, lanConeMat);
      lc.position.set(LANTERNS[l][0], 0.0, LANTERNS[l][1]); lc.renderOrder = 5; lc.frustumCulled = false;
      parent.add(lc);
    }

    // 斜射日光光柱（9 根，InstancedMesh，朝向每帧跟太阳方向）
    shaftDefs = [
      { x: 20, z: 36, w: 1.25, h: 9.5 }, { x: 29, z: 46, w: 1.05, h: 8.6 }, { x: 17, z: 49, w: 1.35, h: 10.2 },
      { x: 34, z: 44, w: 0.95, h: 8.2 }, { x: 23, z: 63, w: 1.15, h: 9.0 }, { x: 38, z: 51, w: 1.25, h: 9.8 },
      { x: -30, z: 19, w: 1.15, h: 8.8 }, { x: -22, z: 27, w: 0.95, h: 8.0 }, { x: 22, z: -34, w: 1.05, h: 9.0 }
    ];
    var sgeo = makeShaftGeo(T);
    VU = {
      uTime: { value: 0 }, uDay: { value: 1 }, uAmt: { value: 0.42 },
      uCol: { value: new T.Color(0xffe6bc) }
    };
    var smat = ownMat(new T.ShaderMaterial({
      uniforms: VU, vertexShader: SHAFT_VS, fragmentShader: SHAFT_FS,
      transparent: true, depthWrite: false, blending: T.AdditiveBlending, side: T.DoubleSide
    }));
    shaftMesh = new T.InstancedMesh(sgeo, smat, shaftDefs.length);
    shaftMesh.frustumCulled = false;
    shaftMesh.renderOrder = 5;
    UP = new T.Vector3(0, 1, 0); _q = new T.Quaternion(); _p = new T.Vector3(); _s = new T.Vector3(); _m4 = new T.Matrix4();
    for (var i = 0; i < shaftDefs.length; i++) {
      var d = shaftDefs[i];
      _p.set(d.x, heightAt(d.x, d.z), d.z);
      _q.identity(); _s.set(d.w, d.h, d.w);
      _m4.compose(_p, _q, _s);
      shaftMesh.setMatrixAt(i, _m4);
    }
    shaftMesh.instanceMatrix.needsUpdate = true;
    parent.add(shaftMesh);
  }

  /* ======================================================================
   *  水面 / 水塘注册（给主脚本的 waterPools）
   * ====================================================================== */
  function registerWater(ctx) {
    var pools = ctx.waterPools;
    if (!pools) return;
    pools.length = 0;
    for (var i = 0; i < STREAM.length; i += 2) {
      var s = STREAM[i];
      pools.push({ x: s.x, z: s.z, r: s.w + 0.45 });
    }
    for (var p = 0; p < PONDS.length; p++) {
      pools.push({ x: PONDS[p].x, z: PONDS[p].z, r: PONDS[p].r + 0.9, pond: true, lake: !!PONDS[p].lake });
    }
  }

  /* ======================================================================
   *  阴影升级（仅高配档，dispose 时还原）
   * ====================================================================== */
  function applyShadowUpgrade(sun) {
    if (!sun || !sun.shadow || origShadow) return;
    var sh = sun.shadow;
    origShadow = { w: sh.mapSize.x, h: sh.mapSize.y, bias: sh.bias, nb: sh.normalBias, radius: sh.radius };
    sh.mapSize.set(2048, 2048);
    if (sh.map) { try { sh.map.dispose(); } catch (e) {} sh.map = null; }
    sh.bias = -0.00055; sh.normalBias = 0.022; sh.radius = 2.2;
  }
  function restoreShadow() {
    if (!origShadow || !SUN || !SUN.shadow) { origShadow = null; return; }
    var sh = SUN.shadow;
    sh.mapSize.set(origShadow.w, origShadow.h);
    sh.bias = origShadow.bias; sh.normalBias = origShadow.nb; sh.radius = origShadow.radius;
    if (sh.map) { try { sh.map.dispose(); } catch (e) {} sh.map = null; }
    origShadow = null;
  }

  /* ======================================================================
   *  对外：build / dispose / update / 查询
   * ====================================================================== */
  function detectTier(ctx) {
    TOUCH = ctx.touch != null ? !!ctx.touch : false;
    var q = '';
    try { q = String((window.__MAP2_TIER__ || '')).toLowerCase(); } catch (e) {}
    if (q !== 'high' && q !== 'low') {
      // 桌面默认高配档（Phong + 法线 + HDRI 天空光 + 2048 阴影）；
      // 触屏一律默认低配档（P0 全保留：粒子/光锥/天空反射水面/AO/调色），
      // 需要时可用 window.__MAP2_TIER__ = 'high' 强制（进入第二关前设置）。
      q = TOUCH ? 'low' : 'high';
    }
    return q === 'high';
  }

  function build(ctx) {
    var t0 = (window.performance && performance.now) ? performance.now() : 0;
    var T = ctx.THREE, group = ctx.group;
    SUN = ctx.sun || null;
    dispose();
    SUN = ctx.sun || null;
    _T = T;
    RND = ctx.rnd || Math.random;
    getEnv = ctx.getEnv || null;
    SEED = ((Math.floor(RND() * 4294967295) >>> 0) || 20261231);
    groupRef = group;
    HIGH = detectTier(ctx);
    ANISO = 1;
    try {
      var rn = ctx.renderer;
      if (rn && rn.capabilities && rn.capabilities.getMaxAnisotropy) ANISO = Math.min(8, rn.capabilities.getMaxAnisotropy() || 1);
    } catch (eA) {}

    buildStream();
    genPeaks(RND);
    _m4i = new T.Matrix4(); _qi = new T.Quaternion(); _ei = new T.Euler(); _pi = new T.Vector3(); _siv = new T.Vector3(); _ci = new T.Color();
    _cW = new T.Color(); _cTmp = new T.Color(); _cA = new T.Color(); _stormC = new T.Color(0x10182c);

    // 共享 HDRI 天空 / 光照 uniform
    ENVU = {
      uM2SkyTop: { value: new T.Color(0x28336e) }, uM2SkyMid: { value: new T.Color(0xf08a6a) },
      uM2SkyBot: { value: new T.Color(0x8a5f96) }, uM2SkyGnd: { value: new T.Color(0x22243e) },
      uM2SunDir: { value: new T.Vector3(-0.3, 0.6, -0.7) }, uM2SunGlow: { value: new T.Color(0xffb36e) },
      uM2SunCol: { value: new T.Color(0xffb182) },
      uM2Day: { value: 1 }, uM2Night: { value: 0 }, uM2Rain: { value: 0 }
    };

    if (HIGH) {
      detailNormal = makeDetailNormal(T);
      detailSpec = makeDetailSpec(T);
      applyShadowUpgrade(SUN);
    }

    buildTerrain(T, group);
    buildWater(T, group);
    var glowTex = makeGlowTex(T);
    var nInst = buildProps(T, group, glowTex);
    buildCraftStation(T, group);
    buildSkiRun(T, group);
    buildSnowfall(T, group, glowTex);
    var nPart = buildParticles(T, group);
    buildVolumetric(T, group);
    registerWater(ctx);

    READY = true;
    var t1 = (window.performance && performance.now) ? performance.now() : 0;
    return {
      ms: Math.round(t1 - t0), instanced: nInst, tier: HIGH ? 'high' : 'low',
      particles: nPart, shafts: shaftDefs.length, peaks: PEAKS.length, stream: STREAM.length, islands: PONDS.length
    };
  }

  function dispose() {
    READY = false;
    for (var i = 0; i < owned.geo.length; i++) { try { owned.geo[i].dispose(); } catch (e) {} }
    for (var j = 0; j < owned.mat.length; j++) { try { owned.mat[j].dispose(); } catch (e) {} }
    for (var k = 0; k < owned.tex.length; k++) { try { owned.tex[k].dispose(); } catch (e) {} }
    owned = { geo: [], mat: [], tex: [] };
    restoreShadow();
    flowTex = stillTex = terrainMat = streamMat = stillMat = iceMat = null;
    detailNormal = detailSpec = null;
    ANISO = 1;
    snowPts = null; snowVel = null; snowSeed = null;
    flames = []; glowSprites = [];
    L = {}; PEAKS = []; shaftDefs = [];
    HGT = null; TCOL = null; TGEO = null; gridAO = null;
    ENVU = null; WU = null; PUI = null; VU = null;
    addPts = normPts = shaftMesh = shaftLX = shaftLY = null;
    fireConeMat = lanConeMat = null;
    UP = null; _q = _p = _s = _m4 = null;
    groupRef = null; getEnv = null; SUN = null;
  }

  function update(dt, t) {
    if (!READY || !groupRef || !groupRef.visible) return;
    var env = getEnv ? getEnv() : null;
    var rain = 0, dayl = 1, night = 0;

    if (env) {
      rain = env.rain || 0;
      var orb = null;
      if (env.sun) {
        dayl = clamp((env.sun.y + 0.10) / 0.34, 0, 1);
        orb = (env.moon && env.moon.y > env.sun.y) ? env.moon : env.sun;
      }
      night = 1 - dayl;

      if (WU) {
        if (env.wat) WU.uWat.value.setHex(0x53c4cf).lerp(env.wat, 0.32);
        WU.uWat.value.multiplyScalar((0.34 + 0.38 * dayl) * (1 - rain * 0.12));
        if (env.top) {
          WU.uTop.value.copy(env.top).lerp(_stormC, rain * 0.6);
          WU.uMid.value.copy(env.mid).lerp(_stormC, rain * 0.55);
          WU.uBot.value.copy(env.bot).lerp(_stormC, rain * 0.5);
        }
        if (orb) WU.uSunDir.value.set(orb.x, orb.y, orb.z);
        if (env.light) WU.uSunCol.value.copy(env.light);
        if (env.glow) WU.uGlow.value.copy(env.glow);
        WU.uNight.value = night; WU.uRain.value = rain; WU.uTime.value = t;
        if (env.fog) { WU.uFogCol.value.copy(env.fog.color); WU.uFogNear.value = env.fog.near; WU.uFogFar.value = env.fog.far; }
      }
      if (ENVU) {
        if (env.top) {
          ENVU.uM2SkyTop.value.copy(env.top).lerp(_stormC, rain * 0.55);
          ENVU.uM2SkyMid.value.copy(env.mid).lerp(_stormC, rain * 0.5);
          ENVU.uM2SkyBot.value.copy(env.bot).lerp(_stormC, rain * 0.45);
        }
        if (env.hg) ENVU.uM2SkyGnd.value.copy(env.hg).multiplyScalar(0.85);
        if (orb) ENVU.uM2SunDir.value.set(orb.x, orb.y, orb.z);
        if (env.glow) ENVU.uM2SunGlow.value.copy(env.glow).multiplyScalar(0.9);
        if (env.light) ENVU.uM2SunCol.value.copy(env.light);
        ENVU.uM2Day.value = dayl; ENVU.uM2Night.value = night; ENVU.uM2Rain.value = rain;
      }
      if (PUI) {
        PUI.uTime.value = t; PUI.uNight.value = night; PUI.uRain.value = rain;
        PUI.uPx.value = (window.innerHeight || 720) * Math.min(window.devicePixelRatio || 1, 2) * 1.18;
        if (env.fog) { PUI.uFogNear.value = env.fog.near * 0.9; PUI.uFogFar.value = env.fog.far * 1.05; }
      }
      if (terrainMat && env.grd) {
        terrainMat.color.copy(env.grd);
        if (rain > 0.001) terrainMat.color.multiplyScalar(1 - rain * 0.18);
      }
      if (fireConeMat) {
        fireConeMat.uniforms.uTime.value = t;
        fireConeMat.uniforms.uAmt.value = 0.07 + 0.26 * night + (1 - rain) * 0.015;
      }
      if (lanConeMat) {
        lanConeMat.uniforms.uTime.value = t;
        lanConeMat.uniforms.uAmt.value = 0.035 + 0.13 * night;
      }
      if (shaftMesh && VU && UP) {
        VU.uTime.value = t;
        VU.uDay.value = dayl * (1 - rain * 0.75);
        var sx = orb ? orb.x : -0.3, sy = orb ? Math.max(0.42, orb.y) : 0.7, sz = orb ? orb.z : -0.5;
        var sl = Math.sqrt(sx * sx + sy * sy + sz * sz) || 1;
        _p.set(sx / sl, sy / sl, sz / sl);
        _q.setFromUnitVectors(UP, _p);
        for (var i = 0; i < shaftDefs.length; i++) {
          var d = shaftDefs[i];
          _p.set(d.x, heightAt(d.x, d.z), d.z);
          _s.set(d.w, d.h, d.w);
          _m4.compose(_p, _q, _s);
          shaftMesh.setMatrixAt(i, _m4);
        }
        shaftMesh.instanceMatrix.needsUpdate = true;
      }
    }

    // 火焰抖动 + 光晕呼吸
    for (var fi = 0; fi < flames.length; fi++) {
      var f = flames[fi];
      f.scale.y = 1 + Math.sin(t * (9 + fi * 2.1)) * 0.12 + Math.sin(t * 17.3 + fi) * 0.06;
      f.rotation.y = t * (1.4 + fi * 0.5);
    }
    for (var g = 0; g < glowSprites.length; g++) {
      var gs = glowSprites[g];
      gs.sp.material.opacity = gs.base + Math.sin(t * gs.spd + g * 1.7) * gs.amp;
    }
    // 雪粒
    if (snowPts) {
      var arr = snowPts.geometry.attributes.position.array;
      for (var s = 0; s < snowVel.length; s++) {
        var iy = s * 3 + 1;
        arr[iy] -= snowVel[s] * dt;
        arr[s * 3] += Math.sin(t * 0.8 + snowSeed[s]) * dt * 0.35;
        if (arr[iy] < 0.15) { arr[iy] = 14 + (s % 5) * 0.4; arr[s * 3] = TARN.x - 30 + ((s * 97) % 60); arr[s * 3 + 2] = TARN.z - 28 + ((s * 53) % 55); }
      }
      snowPts.geometry.attributes.position.needsUpdate = true;
    }
  }

  /* ---------- 调色（供 index.html 的 WEATHER_SHADER 调用） ---------- */
  function tunePost(wu, info) {
    if (!wu) return;
    if (!wu.uGrade) wu.uGrade = { value: 0 };
    var lv = info && info.level || 1;
    var rain = (info && info.rain) || 0;
    wu.uGrade.value = (lv === 2 ? 1.0 : 0.62) * (1 - rain * 0.22);
  }

  /* ---------- 查询 ---------- */
  function isWater(x, z) {
    if (!READY) return false;
    streamQuery(x, z);
    if (_sd < _sw + 0.5) return true;
    pondQuery(x, z);
    if (_pe < 1.0) return true;
    return false;
  }
  function isBlocked(x, z) {
    if (x * x + z * z > 72 * 72) return true;
    if (x * x + z * z < 3.2 * 3.2) return true;
    if (Math.hypot(x, z + 8) < 2.4) return true;
    if (Math.hypot(x - 3.6, z + 3.4) < 1.8) return true;
    if (isWater(x, z)) return true;
    trailQuery(x, z);
    if (_td < 0.55) return true;
    return false;
  }
  function biomeAt(x, z) {
    var r = Math.sqrt(x * x + z * z);
    if (r < 12) return 'camp';
    var ang = Math.atan2(z, x) / DEG;
    var wS = sectorW(ang, -90, 62) * sstep(15, 30, r);
    var wR = sectorW(ang, 6, 36) * sstep(20, 34, r);
    var wJ = sectorW(ang, 98, 50);
    var wM = sectorW(ang, 181, 32);
    var mx = Math.max(wS, wR, wJ, wM);
    if (mx <= 0.01) return 'meadow';
    if (mx === wS) return 'snow';
    if (mx === wR) return 'rock';
    if (mx === wJ) return 'jungle';
    return 'meadow';
  }

  window.MAP2 = {
    VERSION: VERSION,
    ARENA_R: ARENA_R,
    get ready() { return READY; },
    get tier() { return HIGH ? 'high' : 'low'; },
    build: build,
    dispose: dispose,
    update: update,
    tunePost: tunePost,
    heightAt: function (x, z) { return READY ? heightAt(x, z) : 0; },
    mountH: function (x, z) { return READY ? mountainH(x, z) : 0; },
    ski: { x: MT.x, z: MT.z, rx: MT.rx, rz: MT.rz, h: MT.h, dirX: MT_DIR.x, dirZ: MT_DIR.z, perpX: MT_DIR.px, perpZ: MT_DIR.pz },
    isWater: isWater,
    isBlocked: isBlocked,
    biomeAt: biomeAt,
    chopProps: function () { if (!READY) return []; buildChopRegistry(); var out = []; for (var i = 0; i < CHOPS.length; i++) out.push({ id: CHOPS[i].id, kind: CHOPS[i].kind, x: CHOPS[i].x, z: CHOPS[i].z, s: CHOPS[i].s }); return out; },
    setChopVisible: setChopVisible,
    get debug() {
      return {
        tier: HIGH ? 'high' : 'low', touch: TOUCH,
        stream: STREAM.length, peaks: PEAKS.length,
        ponds: PONDS.map(function (p) { return { x: p.x, z: p.z, r: p.r }; }),
        tarn: TARN, particles: addPts ? 1 : 0, shafts: shaftDefs.length, mount: { x: MT.x, z: MT.z, h: MT.h },
        hasSky: !!ENVU, hasWaterU: !!WU
      };
    }
  };
})();
