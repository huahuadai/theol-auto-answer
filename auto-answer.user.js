// ==UserScript==
// @name         优慕课在线测试自动答题助手
// @namespace    https://github.com/huahuadai/theol-auto-answer
// @version      0.5.7
// @description  优慕课在线测试自动答题助手：支持选择、填空、主观、编程、画图题，调用 OpenAI 兼容模型自动作答、保存并进入下一题（不自动交卷）。
// @author       huahuadai
// @license      MIT
// @match        *://*/meol/common/question/test/student/stu_qtest_main.jsp*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      api.deepseek.com
// @connect      *
// @downloadURL  https://raw.githubusercontent.com/huahuadai/theol-auto-answer/main/auto-answer.user.js
// @updateURL    https://raw.githubusercontent.com/huahuadai/theol-auto-answer/main/auto-answer.user.js
// ==/UserScript==

(function () {
  'use strict';

  // 只在测试主页面运行（该页面本身可能是课程页里的 iframe，所以不能用 @noframes）
  if (!/\/meol\/common\/question\/test\/student\/stu_qtest_main\.jsp/.test(location.pathname)) return;
  if (document.getElementById('taa-panel')) return;

  const CFG_KEY = 'theol_auto_answer_cfg_v1';
  const DEFAULTS = {
    apiUrl: 'https://api.deepseek.com/chat/completions',
    apiKey: '',
    model: 'deepseek-chat',
    minDelayMs: 800,
    maxDelayMs: 1600,
    maxQuestions: 500,
    codeLang: 'C',
    qaMode: 'auto' // auto=模型/规则判断，code=一律按写代码，text=一律按文字，draw=一律按画图题
  };
  let cfg = Object.assign({}, DEFAULTS, GM_getValue(CFG_KEY, {}) || {});
  cfg.minDelayMs = Math.max(200, Number(cfg.minDelayMs) || DEFAULTS.minDelayMs);
  cfg.maxDelayMs = Math.max(cfg.minDelayMs, Number(cfg.maxDelayMs) || DEFAULTS.maxDelayMs);
  cfg.maxQuestions = Math.max(500, Number(cfg.maxQuestions) || DEFAULTS.maxQuestions);
  cfg.codeLang = String(cfg.codeLang || DEFAULTS.codeLang).trim() || DEFAULTS.codeLang;
  cfg.qaMode = ['auto', 'code', 'text', 'draw'].indexOf(cfg.qaMode) >= 0 ? cfg.qaMode : 'auto';

  const state = { running: false, busy: false, stop: false };
  let lastFinishReason = '';

  let panel, bodyEl, statusEl, progressEl, logEl;
  let btnAnswerOne, btnStart, btnStop, btnSettings, settingsBox, btnMin;
  let langSelect, langCustom, qaModeSelect;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
  const clip = (s, n) => {
    s = String(s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n) + '…' : s;
  };
  const errMsg = (e) => (e && e.message ? e.message : String(e));

  function cleanText(s) {
    return String(s == null ? '' : s)
      .replace(/\u00a0/g, ' ')
      .replace(/\r/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n')
      .trim();
  }

  // 把题目富文本/HTML 转成纯文本；遇到图片时保留占位符
  function htmlToText(html) {
    let s = String(html || '');
    if (/<img\b/i.test(s)) s = s.replace(/<img[^>]*>/gi, ' [图片] ');
    s = s.replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ' ');
    const ta = document.createElement('textarea');
    ta.innerHTML = s.replace(/&amp;nbsp;/gi, ' ').replace(/&nbsp;/gi, ' ');
    return cleanText(ta.value);
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // 模型返回的纯文本答案 -> 可塞进 UEditor 的 HTML 段落；代码题用 <pre> 保留缩进
  function textToEditorHtml(text, asCode) {
    let t = String(text || '').replace(/\r\n?/g, '\n').trim();
    t = t.replace(/^```[a-zA-Z0-9_+#-]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
    if (!t) return '';
    if (asCode) {
      return '<pre>' + escapeHtml(t) + '</pre>';
    }
    return t.split(/\n{2,}/)
      .map((block) => '<p>' + escapeHtml(block).replace(/\n/g, '<br/>') + '</p>')
      .join('');
  }

  function stripCodeFence(text) {
    return String(text || '').trim()
      .replace(/^```[a-zA-Z0-9_+#-]*\s*\n?/, '')
      .replace(/\n?```\s*$/, '')
      .trim();
  }

  function isVisible(el) {
    if (!el) return false;
    if (el.type === 'hidden') return false;
    const win = el.ownerDocument && el.ownerDocument.defaultView;
    let style;
    try {
      style = win ? win.getComputedStyle(el) : null;
    } catch (e) {
      style = null;
    }
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    return !!(el.offsetWidth || el.offsetHeight || (el.getClientRects && el.getClientRects().length));
  }

  function normalizeEndpoint(url) {
    let u = String(url || '').trim();
    if (!u) u = DEFAULTS.apiUrl;
    u = u.replace(/\/+$/, '');
    if (!/\/chat\/completions$/i.test(u)) u += '/chat/completions';
    return u;
  }

  // ---------- 读取页面 ----------

  function getOrder() {
    const list = [];
    let currentType = '';
    let rows = [];
    const sidebarTable = document.querySelector('td.content > table') || document.querySelector('td.content table');
    if (sidebarTable) {
      rows = Array.from(sidebarTable.querySelectorAll('tr'));
    } else {
      rows = Array.from(document.querySelectorAll('a.infolist')).map((a) => a.closest('tr')).filter(Boolean);
    }
    for (const tr of rows) {
      const th = tr.querySelector('th');
      if (th) {
        const t = cleanText(th.textContent).replace(/^[一二三四五六七八九十百]+\s*[、.．]?\s*/, '');
        if (t) currentType = t;
      }
      const a = tr.querySelector('a.infolist');
      if (!a) continue;
      const m = (a.getAttribute('onclick') || '').match(/jumpto\((\d+)\)/);
      if (!m) continue;
      const numMatch = cleanText(a.textContent).replace(/\s+/g, '').match(/^(\d+)/);
      list.push({
        id: m[1],
        link: a,
        num: numMatch ? Number(numMatch[1]) : list.length + 1,
        typeName: currentType
      });
    }
    return list;
  }

  function extractQuestion() {
    const fr = document.getElementById('questionshow');
    if (!fr) return null;
    let doc;
    try {
      doc = fr.contentDocument;
    } catch (e) {
      return null;
    }
    if (!doc || doc.readyState === 'loading') return null;

    const form = doc.querySelector('form[name="form1"]');
    if (!form) return null;
    const qidInput = form.querySelector('input[name="currentSubmitQuestionid"]');
    if (!qidInput) return null;

    const qid = qidInput.value;
    const testIdInput = form.querySelector('input[name="testId"]');
    const testId = testIdInput ? testIdInput.value : '';

    // 1) 选择题：radio / checkbox
    const options = [];
    for (const row of form.querySelectorAll('tr.optionContent')) {
      const input = row.querySelector('input[type="radio"], input[type="checkbox"]');
      if (!input) continue;
      const label = row.querySelector('label');
      let text = label ? label.innerText : row.innerText;
      if (label && label.querySelector('img')) text += ' [图片]';
      options.push({
        input,
        type: input.type,
        value: input.value,
        text: cleanText(text)
      });
    }

    // 2) 填空题（独立输入框）与主观题（UEditor / 文本框）
    const textInputs = [];
    let visibleTextarea = null;
    for (const el of form.querySelectorAll('input, textarea')) {
      if (el.tagName === 'TEXTAREA') {
        if (!visibleTextarea && isVisible(el)) visibleTextarea = el;
        continue;
      }
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (['text', 'number', 'search', 'tel', 'url', 'email'].indexOf(type) >= 0 && isVisible(el)) {
        textInputs.push(el);
      }
    }
    const ueHost = form.querySelector('#ue_answer, .edui-editor, iframe#ueditor_0');
    const hasEditor = !!(ueHost || visibleTextarea);

    let kind = 'unknown';
    if (options.length) kind = 'choice';
    else if (hasEditor) kind = 'editor';
    else if (textInputs.length) kind = 'inputs';

    // 题型名称取自左侧题号栏的分组标题（如 “一 计算题”）
    const order = getOrder();
    const orderItem = order.find((x) => x.id === qid);
    let typeName = orderItem ? orderItem.typeName : '';
    const isMulti = options.length > 0 && options[0].type === 'checkbox';
    if (!typeName && kind === 'choice') typeName = isMulti ? '多项选择题' : '单项选择题';

    let stem = '';
    const contentInput = form.querySelector('input[id$="_content"]');
    if (contentInput) stem = htmlToText(contentInput.value);
    if (!stem) {
      const tc = doc.querySelector('.testcontent');
      if (tc) stem = cleanText(tc.innerText || tc.textContent || '');
    }
    if (doc.querySelector('.testcontent img') && !/\[图片\]/.test(stem)) {
      stem += ' [题目含图片]';
    }

    const submitBtn = form.querySelector('input[type="submit"]');
    const isDraw = kind === 'editor' && detectDrawQuestion(stem, typeName);
    const isCode = kind === 'editor' && !isDraw && detectCodeQuestion(stem, typeName);

    let testTitle = '';
    const titleEl = document.querySelector('.qtest-title') || document.querySelector('.qtest-info-box .qtest-title');
    if (titleEl) testTitle = cleanText(titleEl.getAttribute('title') || titleEl.textContent || '');

    return {
      doc,
      form,
      testId,
      qid,
      stem,
      testTitle,
      options,
      textInputs,
      visibleTextarea,
      hasEditor,
      submitBtn,
      isMulti,
      kind,
      typeName: typeName || '主观题',
      isCode,
      isDraw,
      fingerprint: qid + '|' + kind + '|' + (isDraw ? 'draw' : (isCode ? 'code' : '')) + '|' + stem + '|' + options.map((o) => o.text).join('|')
    };
  }

  async function waitFor(fn, timeoutMs, intervalMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const v = fn();
      if (v) return v;
      await sleep(intervalMs || 300);
    }
    return null;
  }

  async function waitForNextQuestion(oldQid, timeoutMs) {
    return waitFor(() => {
      const q = extractQuestion();
      return q && q.kind !== 'unknown' && q.qid !== oldQid ? q : null;
    }, timeoutMs, 300);
  }

  // ---------- AI 部分 ----------

  function parseJsonLoose(text) {
    const cleaned = stripCodeFence(text);
    try {
      return JSON.parse(cleaned);
    } catch (e) { /* ignore */ }
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) {
      try { return JSON.parse(m[0]); } catch (e2) { /* ignore */ }
    }
    return null;
  }

  function confidenceOf(obj) {
    const conf = obj && obj.confidence != null ? Number(obj.confidence) : null;
    return Number.isFinite(conf) ? conf : null;
  }

  function explanationOf(obj) {
    return cleanText(obj && obj.explanation ? String(obj.explanation) : '').slice(0, 300);
  }

  // 主观题（UEditor 文本框）的作答要求
  function subjectiveRules(typeName) {
    const t = typeName || '';
    const rules = [];
    if (/计算/.test(t)) {
      rules.push('- 按小问（1）（2）…逐个作答，每个小问都必须写出完整过程：已知条件/公式 → 代入数值 → 计算结果，并注明单位。');
      rules.push('- 每个小问最后明确写出该小问的结果，结果要准确、保留合理的有效数字。');
    } else if (/名词解释|概念/.test(t)) {
      rules.push('- 先用一句话给出核心定义，再补充关键特征、组成或作用，控制在 2–5 句，不要写无关内容。');
    } else if (/综合/.test(t)) {
      rules.push('- 按小问（1）（2）…逐条完整作答；计算类小问写出公式、代入过程和结果并带单位，文字类小问分点说明。');
    } else if (/论述/.test(t)) {
      rules.push('- 先给出总体观点，再分点展开论述（按（1）（2）…编号），最后用一两句话简短总结。');
    } else if (/简答/.test(t)) {
      rules.push('- 分点作答，简洁准确，覆盖要点即可，不必展开无关内容。');
    } else if (/填空/.test(t)) {
      rules.push('- 按空或小问的先后顺序给出答案，用（1）（2）…标明；如果有计算，写出必要步骤。');
    } else {
      rules.push('- 给出完整、条理清晰的解答，按小问（1）（2）…编号。');
    }
    rules.push('- 直接输出可以填进答题框的纯文本答案，不要输出 JSON、不要用 Markdown 代码块围栏，不要写与题目无关的寒暄。');
    rules.push('- 用纯文本表达公式（如 a^2、x1、×、÷、≈、√），不要使用 LaTeX 代码。');
    rules.push('- 即使信息不完全，也给出最合理的完整解答，不要只写“无法确定”。');
    return rules;
  }

  // 判断当前主观题是不是“写代码/编程”类题目（“问答题”分组里同样可能出现）
  function detectCodeQuestion(stem, typeName) {
    const s = String(stem || '');
    if (/编程|程序设计|程序题|代码题|算法设计/.test(typeName || '')) return true;

    // “写出下列程序的输出结果”这类是求结果，不是写代码
    if (/(输出结果|运行结果|执行结果|输出是什么|输出为|结果是什么)/.test(s) &&
        !/(编写|写一个|写一段|实现|设计|完成|开发).{0,20}(程序|代码|函数|算法)/.test(s)) {
      return false;
    }

    if (/(编写|写出|写一个|写一段|实现|设计|完成|给出).{0,24}(程序|代码|函数|算法)/.test(s)) return true;
    // “创建一个字典 / 定义链表节点 / 构造数组”等也是编程任务
    if (/(创建|定义|声明|生成|构造|实现|写)\s*.{0,14}(字典|列表|元组|集合|数组|字符串|函数|类|对象|链表|栈|队列|二叉树|视图|索引|SQL)/i.test(s)) return true;
    if (/(?:用|使用|采用|基于|利用)\s*(?:C\+\+|C#|C语言|C|Java|Python|JavaScript|JS|PHP|Go|Rust|VB|SQL)\s*(?:语言)?\s*(?:编写|写|实现|完成|编程|程序|代码|函数)/i.test(s)) return true;
    if (/(输入|输出|读入)[\s\S]{0,30}(字符串|数组|数字|整数|字符)/.test(s) &&
        /(实现|编写|写|程序|函数|算法|循环|统计|排序|查找|处理)/.test(s)) return true;
    if (/(?:while|for|do\s*while|switch)\s*(?:循环|语句|结构)?[\s\S]{0,60}(?:输入|输出|读入|用户|数组|字符串|数字|整数|字符|遍历|排序|查找|求和|累加|返回|打印)/i.test(s)) return true;
    if (/(循环|遍历|递归|函数)[\s\S]{0,40}(输入|输出|用户|数组|字符串|链表|数字|整数|求和|累加|排序|查找)/.test(s)) return true;
    if (/(输入|输出|读入)[\s\S]{0,40}(结束|停止|退出)/.test(s) && /(循环|while|for|数组|字符串|数字|整数)/i.test(s)) return true;
    if (/(#include|int\s+main|printf\s*\(|scanf\s*\(|System\.out|public\s+static\s+void\s+main|def\s+\w+\s*\(|console\.log\s*\(|print\s*\()/.test(s)) return true;
    return false;
  }

  // 判断是否为画图/作图类题目
  function detectDrawQuestion(stem, typeName) {
    const s = String(stem || '');
    const t = String(typeName || '');
    if (/画图|绘图|作图|图示|制图/.test(t)) return true;
    if (/(画出|绘制|画图|作图|绘制出|画一张|画一个|请画|作.{0,3}(图|示意)|设计.{0,30}(用例图|类图|对象图|时序图|状态图|活动图|流程图|结构图|架构图|体系结构图|拓扑图|ER图|部署图|组件图|包图|框图|数据流图|模型)|给出.{0,6}(示意|流程|结构|用例|类|时序|状态|部署|组件|拓扑|架构|ER)图)/i.test(s)) return true;
    if (/(用例图|类图|对象图|时序图|顺序图|状态图|状态机图|活动图|流程图|数据流图|DFD|ER图|E-R图|实体关系图|架构图|体系结构图|结构图|框图|拓扑图|部署图|组件图|构件图|包图|协作图|通信图|交互图|泳道图|甘特图)/i.test(s) &&
        /(绘制|画出|画|作图|标出|标注|系统边界|作图要求|设计)/.test(s)) return true;
    return false;
  }

  function buildCodePrompt(q, lang) {
    const language = lang || cfg.codeLang || DEFAULTS.codeLang || 'C';
    return [
      '你是一名严谨的大学课程程序设计答题助手。请完成下面的编程题。',
      '',
      '题目：' + q.stem,
      '',
      '作答要求：',
      '1. 默认使用 ' + language + ' 语言；如果题目指定了语言、函数名、输入输出格式或数据范围，以题目要求为准。',
      '2. 输出完整、可直接编译/运行的代码：包含必要的头文件/导入语句、输入读取、核心逻辑和输出。',
      '3. 按题意处理边界情况和输入结束条件，例如“输入 0 结束”时不要把结束标记计入结果。',
      '4. 只输出代码本身（可以带简短注释），不要输出解题思路、算法步骤、测试用例或 Markdown 代码块围栏，不要使用 LaTeX。'
    ].join('\n');
  }

  function buildDrawPrompt(q) {
    return [
      '你是一名严谨的大学课程作图/绘图答题助手。请根据题目要求生成一张规范、清晰的矢量图，并给出必要的文字说明。',
      '',
      '测试标题：' + (q.testTitle || '未提供'),
      '题型分组：' + (q.typeName || '未提供'),
      '题目：' + q.stem,
      '',
      '作图要求：',
      '1. 使用标准 SVG（只使用 rect、circle、ellipse、line、path、polygon、polyline、text、tspan、g 等基础元素），不要使用 <script>、<foreignObject>、<image>、外部 CSS/字体/链接，不要使用 Markdown 代码块围栏。',
      '   SVG 是严格 XML：文字里的 & 必须写成 &amp;，< 必须写成 &lt;，> 必须写成 &gt;；<<include>> 必须写成 &lt;&lt;include&gt;&gt;，<<extend>> 必须写成 &lt;&lt;extend&gt;&gt;（也可以使用 «include»/«extend»）；不要使用 &nbsp; 等 HTML 命名实体；换行用多个 tspan，不要用 <br>。注意：只有文字节点里的符号需要转义，SVG 元素标签本身（如 <svg>、<rect>、<text>、</svg>）必须正常书写，不要转义成 &lt;svg&gt;。',
      '2. 根元素必须带 xmlns="http://www.w3.org/2000/svg"、width、height、viewBox；建议画布 1200×800（元素多时可加到 1400×900）。',
      '3. 先铺一个白色背景矩形（宽高铺满画布）；文字使用 font-family="Microsoft YaHei, SimHei, sans-serif"，字号不小于 16；文字不要重叠或超出画布，长文本拆成多个 tspan。',
      '4. 严格覆盖题目要求的所有元素、名称、关系、连线、箭头方向、关系标签和条件，并符合相应图形规范。',
      '   - 用例图：参与者用小人（圆头+身体+四肢），用例用椭圆，系统边界用矩形并在顶部写系统名；参与者与用例之间用实线关联；包含关系用虚线箭头并标注 <<include>>；扩展关系用虚线箭头并标注 <<extend>>，并在箭头旁写扩展条件。',
      '   - 其他 UML/结构图：按标准符号绘制（类图分三栏、状态用圆角矩形、组件图用组件框等），关系线上标注名称、方向与条件。',
      '5. 连线必须完整、精确：每条关系的起点和终点都必须落在对应图形（椭圆/矩形/小人）的边缘上，不能停在空白处，不能穿过其他图形，也不能被后画的图形遮住；一条关系都不能漏画。',
      '   箭头请用标记定义，例如在 <defs> 中定义：<marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse" markerUnits="strokeWidth"><path d="M0,0 L10,5 L0,10 Z" fill="#111111"/></marker>，并在带方向的关系线上写 marker-end="url(#arrow)"。所有 include/extend 关系必须是带箭头的虚线，箭头方向正确（include 指向被包含用例，extend 指向被扩展用例），并在箭头旁标关系名与条件。',
      '6. 合理布局，元素不要重叠，连线尽量不穿过图形或文字；整体居中、清晰、美观。用例图建议：画布 1200×900；参与者画在系统边界外侧（左侧 x≈100，必要时右侧 x≈1100）；系统边界矩形占据中间大部分区域（如 x=260 y=70 width=880 height=760），顶部居中写系统名；用例椭圆在边界内按 2–3 列、若干行均匀排列，椭圆宽约 180、高约 60，避免重叠和出界。',
      '7. SVG 代码控制在 6000 字符以内，只画必要图形，不要网格、阴影、渐变、装饰图案、图标或大段说明文字；类图中的每个类只写题目相关的 2–4 个关键成员即可，不要编造大量无关属性和方法；文字说明也要精简到要点。但标签内必要的空格不能省略（如 <rect x="0" y="0" width="1200" height="800">），并确保有完整闭合的 </svg>。',
      '8. 输出前逐条自查：每个参与者、每个用例、每条关系是否都有对应图形和连线；每条连线是否两端都接触图形；箭头、虚线、标签、方向、条件是否齐全；是否有元素超出画布或重叠。',
      '9. 如果题目除画图外还要求说明、比较、论述，请在文字部分完整作答。',
      '',
      '输出格式（分隔行必须原样出现），只输出以下两部分，不要输出任何额外说明：',
      '===SVG===',
      '<svg ...>...</svg>',
      '===TEXT===',
      '文字说明/答案说明；如果题目不需要文字说明，这里写“无”。'
    ].join('\n');
  }

  function buildTextPrompt(q) {
    return [
      '你是一名严谨的大学课程答题助手。请完成下面的' + (q.typeName || '主观题') + '。',
      '',
      '题目：' + q.stem,
      '',
      '作答要求：',
      ...subjectiveRules(q.typeName)
    ].join('\n');
  }

  function buildPrompt(q) {
    if (q.kind === 'choice') {
      const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      const optLines = q.options
        .map((o, i) => `${letters[i]}. ${o.text || '（空白）'}`)
        .join('\n');
      const validLetters = letters.slice(0, q.options.length).split('').join('、');
      const typeText = q.isMulti
        ? '多项选择题（可能有不止一个正确答案）'
        : '单项选择题（只有一个正确答案）';
      const answerRule = q.isMulti
        ? 'answer 为所有正确选项的大写字母连写，例如 "AC"'
        : 'answer 为单个大写字母，例如 "B"';

      return [
        '你是一名严谨的大学课程答题助手。请作答下面的' + typeText + '。',
        '',
        '题目：' + q.stem,
        '选项：',
        optLines,
        '',
        '要求：',
        '1. 只输出一个 JSON 对象，不要输出 Markdown 代码块或其他任何文字。',
        '2. JSON 格式：{"answer":"B","confidence":0.92,"explanation":"不超过40字的简短理由"}',
        '3. answer 必须是选项字母（可选项：' + validLetters + '），' + answerRule + '。',
        '4. 即使不确定，也必须选择最可能的一项或几项，confidence 填 0~1 之间的数。'
      ].join('\n');
    }

    if (q.kind === 'inputs') {
      const n = q.textInputs.length;
      const blanks = [];
      for (let i = 1; i <= n; i++) blanks.push('空' + i);
      return [
        '你是一名严谨的大学课程答题助手。请完成下面的填空题。',
        '',
        '题目：' + q.stem,
        '',
        '作答要求：',
        '1. 页面上共有 ' + n + ' 个作答输入框（按页面先后顺序）：' + blanks.join('、') + '。',
        '2. 只输出一个 JSON 对象，不要输出 Markdown 代码块或其他任何文字。',
        '3. JSON 格式：{"answers":["空1的答案","空2的答案"],"confidence":0.9,"explanation":"不超过40字的简短理由"}',
        '4. answers 必须是长度为 ' + n + ' 的字符串数组，每项只放对应空的答案，不要带“空1：”之类的前缀。',
        '5. 如果某个空的答案包含多个值，可在该字符串内用顿号或分号分隔。',
        '6. 即使不确定，也必须给出最可能的答案，confidence 填 0~1 之间的数。'
      ].join('\n');
    }

    // 主观题/问答题的文字作答（写代码由 callModel 根据模式/分类结果单独选提示词）
    return buildTextPrompt(q);
  }

  function parseAIAnswer(text, q) {
    const obj = parseJsonLoose(text);
    let ans = obj && obj.answer;
    if (Array.isArray(ans)) ans = ans.join('');
    if (typeof ans !== 'string' || !ans.trim()) {
      const m = stripCodeFence(text).match(/["']?answer["']?\s*[:：]\s*["']?([A-Za-z,\s，、]+)/i);
      if (m) ans = m[1];
    }
    if (typeof ans !== 'string') {
      throw new Error('模型没有返回 answer 字段：' + clip(text, 160));
    }

    // 只取开头的答案字母，避免解析里的英文单词被误当成选项
    const head = (ans.trim().toUpperCase().match(/^[A-Z](?:[\s,，、]*[A-Z])*/) || [''])[0];
    let letters = head.replace(/[^A-Z]/g, '').split('');
    const max = q.options.length;
    letters = Array.from(new Set(letters)).filter((ch) => ch.charCodeAt(0) - 65 < max);
    if (!letters.length) {
      throw new Error('模型答案无法对应到选项：' + clip(String(ans), 60));
    }
    if (!q.isMulti) letters = [letters[0]];

    return {
      letters,
      confidence: confidenceOf(obj),
      explanation: explanationOf(obj)
    };
  }

  function parseInputsAnswer(text, q) {
    const obj = parseJsonLoose(text);
    let arr = obj && (obj.answers != null ? obj.answers : obj.answer);
    if (typeof arr === 'string') arr = [arr];
    if (!Array.isArray(arr)) {
      throw new Error('模型没有返回 answers 数组：' + clip(text, 160));
    }
    const n = q.textInputs.length;
    arr = arr.map((x) => (x == null ? '' : String(x).trim()));
    if (arr.length < n) {
      throw new Error('模型只返回了 ' + arr.length + ' 个空的答案，需要 ' + n + ' 个：' + clip(text, 160));
    }
    arr = arr.slice(0, n);
    if (arr.some((x) => !x)) throw new Error('模型返回的 answers 中有空项');
    return {
      answers: arr,
      confidence: confidenceOf(obj),
      explanation: explanationOf(obj)
    };
  }

  function parsePlainAnswer(text) {
    const t = stripCodeFence(text);
    if (!t) throw new Error('模型返回内容为空');
    return { text: t, confidence: null, explanation: '' };
  }

  function parseDrawAnswer(text) {
    const raw = String(text || '').trim();
    if (!raw) throw new Error('模型返回内容为空');
    let svgPart = '';
    let textPart = '';

    const m = raw.match(/={3,}\s*SVG\s*={3,}([\s\S]*?)(?:={3,}\s*TEXT\s*={3,}([\s\S]*))?$/i);
    if (m) {
      svgPart = m[1];
      textPart = m[2] || '';
    } else {
      const svgM = raw.match(/<svg[\s\S]*?<\/svg\s*>/i);
      if (!svgM) throw new Error('模型没有返回完整的 SVG 图形：' + clip(raw, 160));
      svgPart = svgM[0];
      textPart = raw.replace(svgM[0], '');
    }

    const svgMatch = svgPart.match(/<svg[\s\S]*?<\/svg\s*>/i);
    if (!svgMatch) throw new Error('模型返回的 SVG 不完整（可能被截断）');
    svgPart = svgMatch[0].trim();

    textPart = textPart
      .replace(/^```[a-zA-Z0-9_-]*\s*/, '')
      .replace(/\s*```$/, '')
      .replace(/={3,}\s*(SVG|TEXT)\s*={3,}/gi, '')
      .trim();
    if (/^(无|无。|none|N\/A)[。.]?$/i.test(textPart)) textPart = '';

    return { svg: svgPart, text: textPart };
  }

  function requestChat(messages, maxTokens, timeoutMs) {
    return new Promise((resolve, reject) => {
      let url;
      try {
        url = normalizeEndpoint(cfg.apiUrl);
      } catch (e) {
        return reject(e);
      }
      if (!cfg.apiKey) return reject(new Error('还没有填写 API Key，请先点“设置”'));

      const payload = {
        model: cfg.model || DEFAULTS.model,
        messages,
        temperature: 0,
        max_tokens: maxTokens || 3000,
        stream: false
      };

      GM_xmlhttpRequest({
        method: 'POST',
        url,
        timeout: timeoutMs || 60000,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + cfg.apiKey
        },
        data: JSON.stringify(payload),
        onload: (res) => {
          if (res.status < 200 || res.status >= 300) {
            const detail = clip(res.responseText || '', 240);
            return reject(new Error('模型接口 HTTP ' + res.status + '：' + detail));
          }
          let data;
          try {
            data = JSON.parse(res.responseText);
          } catch (e) {
            return reject(new Error('模型接口返回的不是 JSON：' + clip(res.responseText, 160)));
          }
          const choice = data && data.choices && data.choices[0];
          lastFinishReason = (choice && choice.finish_reason) || '';
          const content = (choice && choice.message && choice.message.content) || '';
          if (!content) {
            return reject(new Error('模型返回内容为空：' + clip(res.responseText, 160)));
          }
          resolve(content);
        },
        onerror: () => reject(new Error('网络错误，无法连接模型接口')),
        ontimeout: () => reject(new Error('模型请求超时（60 秒）'))
      });
    });
  }

  // 让模型判断一道“问答题/主观题”应该写代码还是写文字
  async function classifyQuestion(q) {
    const defaultLang = cfg.codeLang || DEFAULTS.codeLang || 'C';
    const prompt = [
      '请判断下面这道在线测试题应该用什么形式作答：code（写代码）、text（写文字）还是 draw（画图）。',
      '',
      '测试标题：' + (q.testTitle || '未提供'),
      '左侧题型分组：' + (q.typeName || '未提供'),
      '题目：' + q.stem,
      '',
      '判断规则：',
      '- 要求编写/补全程序、函数、代码、SQL，或者要求创建/操作字典、列表、数组、字符串、类等数据结构，或者要求处理输入输出、实现算法/排序/查找等，判为 code。',
      '- 要求画出/绘制/作图，或明确要求画用例图、类图、时序图、状态图、活动图、流程图、结构图、架构图、拓扑图、ER图等，判为 draw。',
      '- 要求名词解释、概念说明、简述、论述、纯手算推导等，判为 text。',
      '- 如果题目同时要求画图和文字说明，仍判为 draw（脚本会同时处理图和文字说明）。',
      '- 如果题目没有明确指定编程语言，language 使用默认语言：' + defaultLang + '；如果题目明确指定了语言，language 用题目指定的语言。',
      '',
      '只输出一个 JSON 对象，不要输出其他文字：',
      '{"format":"draw","language":""} 或者 {"format":"code","language":"Python"} 或者 {"format":"text","language":""}'
    ].join('\n');

    const content = await requestChat([
      { role: 'system', content: '你是一名题目分类器，只输出 JSON。' },
      { role: 'user', content: prompt }
    ], 150);

    const obj = parseJsonLoose(content) || {};
    let fmt = obj.format || obj.mode || obj.type;
    if (typeof fmt !== 'string' || !/code|text|draw|代码|文字|编程|画图|绘图|作图/i.test(fmt)) {
      const m = stripCodeFence(content).match(/\b(code|text|draw)\b|代码|文字|画图|绘图|作图/i);
      fmt = m ? m[0] : 'text';
    }
    const format = /draw|画图|绘图|作图/i.test(String(fmt))
      ? 'draw'
      : (/code|代码|编程/i.test(String(fmt)) ? 'code' : 'text');
    let language = typeof obj.language === 'string'
      ? obj.language.trim()
      : (typeof obj.lang === 'string' ? obj.lang.trim() : '');
    if (format === 'code' && !language) language = defaultLang;
    return { format, language: format === 'code' ? language : '' };
  }

  async function callModel(q) {
    if (q.kind === 'editor') {
      let mode = 'text'; // 'code' | 'text' | 'draw'
      let lang = cfg.codeLang || DEFAULTS.codeLang || 'C';

      if (cfg.qaMode === 'code') {
        mode = 'code';
      } else if (cfg.qaMode === 'text') {
        mode = 'text';
      } else if (cfg.qaMode === 'draw') {
        mode = 'draw';
      } else if (q.isDraw) {
        mode = 'draw';
      } else if (q.isCode) {
        mode = 'code';
      } else if (/计算|名词解释|概念|论述|填空/.test(q.typeName || '')) {
        mode = 'text';
      } else {
        // 左侧写着“问答题/综合题”等、关键词又判断不出来的，让模型自己判断
        const cls = await classifyQuestion(q);
        mode = cls.format;
        if (mode === 'code' && cls.language) lang = cls.language;
        log('题型自动判断：' + (mode === 'code'
          ? '写代码' + (lang ? '（' + lang + '）' : '')
          : (mode === 'draw' ? '画图' : '文字作答')));
      }

      if (mode === 'draw') {
        const baseMessages = [
          {
            role: 'system',
            content: '你是一名严谨的大学课程作图答题助手，按用户要求输出 SVG 和文字说明，不要使用 Markdown 代码块围栏。'
          },
          { role: 'user', content: buildDrawPrompt(q) }
        ];

        // 单次输出达到长度上限时，带着已输出内容让模型续写，最多补 2 次，避免大图被截断直接失败
        let content = '';
        let messages = baseMessages.slice();
        for (let segment = 1; segment <= 3; segment++) {
          const chunk = await requestChat(messages, 8000, 180000);
          if (segment > 1 && /^\s*(?:```|={3,}\s*SVG\s*={3,}|<svg\b)/i.test(chunk)) {
            // 模型没有续写而是重新开始输出，则用新内容替换
            content = chunk;
          } else {
            content += chunk;
          }
          const finish = lastFinishReason;
          const svgComplete = /<\/svg\s*>/i.test(content);
          const hasTextSep = /={3,}\s*TEXT\s*={3,}/i.test(content);
          if (finish !== 'length' || (svgComplete && hasTextSep) || segment === 3) break;
          log('画图模型输出达到长度上限，正在请求继续补全（第 ' + (segment + 1) + ' 段）…');
          messages = baseMessages.concat([
            { role: 'assistant', content },
            {
              role: 'user',
              content: '你上一条回复因输出长度上限被截断了。请从截断处直接继续输出剩余内容：不要重复已经输出的部分，不要重新开始，不要加任何解释或 Markdown 围栏，直到完整闭合 </svg> 并写完 ===TEXT=== 部分。'
            }
          ]);
        }

        let parsed;
        try {
          parsed = parseDrawAnswer(content);
          parsed.prepared = prepareSvg(parsed.svg); // 在这里校验，SVG 不合法时 askWithRetry 会自动重试一次
        } catch (e) {
          try {
            console.log('[自动答题] 画图模型原始返回（finish_reason=' + lastFinishReason + '）：', content);
          } catch (e2) { /* ignore */ }
          const why = lastFinishReason === 'length' ? '（模型输出达到长度上限被截断）' : '';
          throw new Error(errMsg(e) + why + '；模型原始返回片段：' + clip(content, 220));
        }
        parsed.isDraw = true;
        parsed.isCode = false;
        return parsed;
      }

      const asCode = mode === 'code';
      const prompt = asCode ? buildCodePrompt(q, lang) : buildTextPrompt(q);
      const content = await requestChat([
        {
          role: 'system',
          content: asCode
            ? '你是一名严谨的大学课程程序设计答题助手，只输出完整代码，不要输出 Markdown 代码块围栏。'
            : '你是一名严谨的大学课程答题助手，直接输出用户要求的作答正文，不要输出 JSON 或代码块围栏。'
        },
        { role: 'user', content: prompt }
      ], 3000);
      const parsed = parsePlainAnswer(content);
      parsed.isCode = asCode;
      parsed.language = asCode ? lang : '';
      return parsed;
    }

    const content = await requestChat([
      { role: 'system', content: '你是一名严谨的答题助手，只返回用户要求的 JSON。' },
      { role: 'user', content: buildPrompt(q) }
    ], 3000);
    if (q.kind === 'inputs') return parseInputsAnswer(content, q);
    return parseAIAnswer(content, q);
  }

  async function askWithRetry(q) {
    let lastErr;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await callModel(q);
      } catch (e) {
        lastErr = e;
        if (attempt === 1) {
          log('模型调用失败（' + errMsg(e) + '），2 秒后重试一次…');
          await sleep(2000);
        }
      }
    }
    throw lastErr;
  }

  // ---------- 填写答案 ----------

  function fillAnswer(q, letters) {
    const picked = [];
    for (const letter of letters) {
      const idx = letter.charCodeAt(0) - 65;
      const opt = q.options[idx];
      if (!opt) throw new Error('找不到选项：' + letter);
      if (!opt.input.checked) opt.input.click();
      if (!opt.input.checked) {
        opt.input.checked = true;
        opt.input.dispatchEvent(new Event('input', { bubbles: true }));
        opt.input.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (!opt.input.checked) throw new Error('选项未能选中：' + letter);
      picked.push(opt);
    }
    return picked;
  }

  function setNativeValue(el, value) {
    const win = el.ownerDocument.defaultView || window;
    const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    try { el.focus(); } catch (e) { /* ignore */ }
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
    el.dispatchEvent(new win.Event('change', { bubbles: true }));
    el.dispatchEvent(new win.Event('blur', { bubbles: true }));
  }

  function getUEditorApi(q) {
    const wins = [];
    try { if (q.doc.defaultView) wins.push(q.doc.defaultView); } catch (e) { /* ignore */ }
    try {
      const fr = document.getElementById('questionshow');
      if (fr && fr.contentWindow) wins.push(fr.contentWindow);
    } catch (e) { /* ignore */ }
    try {
      if (typeof unsafeWindow !== 'undefined' && unsafeWindow) {
        if (unsafeWindow.frames && unsafeWindow.frames['questionshow']) wins.push(unsafeWindow.frames['questionshow']);
        const fr = unsafeWindow.document && unsafeWindow.document.getElementById('questionshow');
        if (fr && fr.contentWindow) wins.push(fr.contentWindow);
      }
    } catch (e) { /* ignore */ }

    const seen = [];
    for (const w of wins) {
      if (!w || seen.indexOf(w) >= 0) continue;
      seen.push(w);
      try {
        if (w.UE && typeof w.UE.getEditor === 'function') {
          const ed = w.UE.getEditor('ue_answer');
          if (ed && typeof ed.setContent === 'function') return ed;
        }
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  function getEditorBody(q) {
    const ifr = q.doc.querySelector('iframe#ueditor_0') || q.doc.querySelector('iframe[id^="ueditor_"]');
    if (!ifr) return null;
    try {
      const d = ifr.contentDocument;
      return d && d.body ? d.body : null;
    } catch (e) {
      return null;
    }
  }

  async function waitEditorReady(ed, timeoutMs) {
    if (!ed) return;
    try {
      if (ed.isReady === true) return;
    } catch (e) { /* ignore */ }
    let done = false;
    await new Promise((resolve) => {
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      try {
        if (typeof ed.ready === 'function') ed.ready(finish);
        else finish();
      } catch (e) {
        finish();
      }
      setTimeout(finish, timeoutMs || 8000);
    });
  }

  // 把 HTML 直接写进 UEditor（或它的 iframe body），可包含 <img>
  async function writeEditorHtml(q, html) {
    if (!html) throw new Error('生成的答案为空');

    let ed = getUEditorApi(q);
    if (!ed) {
      await waitFor(() => getUEditorApi(q), 8000, 200);
      ed = getUEditorApi(q);
    }

    if (ed) {
      await waitEditorReady(ed, 8000);
      try {
        ed.setContent(html, false);
      } catch (e) {
        try { ed.setContent(html); } catch (e2) { ed = null; }
      }
      await sleep(200);
      let content = '';
      let plain = '';
      try {
        content = ed.getContent() || '';
        plain = cleanText(htmlToText(content));
      } catch (e) { /* ignore */ }
      let hasContent = !!plain || /<img\b/i.test(content);
      if (!hasContent) {
        const body = getEditorBody(q);
        if (body) {
          body.innerHTML = html;
          try { body.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* ignore */ }
          await sleep(150);
          try {
            content = ed.getContent() || '';
            plain = cleanText(htmlToText(content));
          } catch (e) { /* ignore */ }
          hasContent = !!plain || /<img\b/i.test(content) || /<img\b/i.test(body.innerHTML || '');
        }
      }
      if (!hasContent) throw new Error('已调用 UEditor 写入，但编辑器里读不到内容');
      return { content, plain };
    }

    // 拿不到 UE 实例时直接写编辑器 iframe 的 body（给编辑器一点初始化的时间）
    await waitFor(() => getEditorBody(q), 3000, 200);
    await sleep(350);
    const body = getEditorBody(q);
    if (body) {
      body.innerHTML = html;
      try { body.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* ignore */ }
      const content = body.innerHTML || '';
      if (!cleanText(body.innerText || body.textContent || '') && !/<img\b/i.test(content)) throw new Error('编辑器内容为空');
      return { content, plain: cleanText(body.innerText || body.textContent || '') };
    }
    throw new Error('没有找到可填写的答题编辑器（UEditor）');
  }

  // 把纯文本答案写进 UEditor（或普通文本框）
  async function fillEditor(q, text, asCode) {
    const html = textToEditorHtml(text, asCode);
    if (!html) throw new Error('生成的答案为空');

    const hasNow = !!getUEditorApi(q) || !!getEditorBody(q);
    if (!hasNow) {
      await waitFor(() => getUEditorApi(q) || getEditorBody(q), 8000, 200);
    }
    const hasEditor = !!getUEditorApi(q) || !!getEditorBody(q);
    if (!hasEditor) {
      if (q.visibleTextarea) {
        setNativeValue(q.visibleTextarea, text);
        if (!String(q.visibleTextarea.value || '').trim()) throw new Error('文本框未能写入内容');
        return cleanText(q.visibleTextarea.value);
      }
      throw new Error('没有找到可填写的答题编辑器（UEditor）');
    }
    const written = await writeEditorHtml(q, html);
    return written.plain || cleanText(htmlToText(html));
  }

  // ---------- 画图题：SVG → PNG → 上传到平台 → 插入 UEditor ----------

  // 修复模型写 SVG 时常见的 XML 不合法问题（未转义的 &、<、<<include>> 等）
  function repairSvgXml(text) {
    let raw = String(text || '').trim();
    raw = raw.replace(/^```[a-zA-Z0-9_-]*\s*/, '').replace(/\s*```$/, '').trim();

    // 先保护文本里的 <<...>>（UML 的 <<abstract>>、<<interface>>、<<include>> 等），
    // 必须在标签空格修复之前处理，否则 <abstract 会被误当成 <a ...> 标签加空格
    raw = raw.replace(/<</g, '&lt;&lt;').replace(/>>/g, '&gt;&gt;');
    // HTML 的 <br> 在 XML 里必须自闭合
    raw = raw.replace(/<br\s*>/gi, '<br/>');

    // 模型有时会把标签里的空格删掉（如 <svgxmlns="..."width="1200"...>、<rectx="0"y="0".../>），
    // 这里把已知 SVG 标签名后、属性值后的必要空格补回来（大小写敏感，避免误改普通文本）。
    const svgTagNames = [
      'animateTransform', 'animateMotion', 'linearGradient', 'radialGradient', 'foreignObject',
      'feGaussianBlur', 'feDisplacementMap', 'feComponentTransfer', 'feColorMatrix', 'feConvolveMatrix',
      'feDiffuseLighting', 'feSpecularLighting', 'feTurbulence', 'feMorphology', 'feComposite', 'feDropShadow',
      'feOffset', 'feMergeNode', 'feMerge', 'feFlood', 'feBlend', 'feFuncA', 'feFuncR', 'feFuncG', 'feFuncB',
      'feImage', 'feTile', 'feDistantLight', 'fePointLight', 'feSpotLight',
      'textPath', 'clipPath', 'metadata', 'polyline', 'polygon', 'ellipse', 'pattern', 'marker', 'filter',
      'switch', 'circle', 'animate', 'tspan', 'image', 'style', 'title', 'desc', 'stop', 'mask', 'view',
      'defs', 'symbol', 'path', 'line', 'rect', 'text', 'svg', 'use', 'set', 'mpath', 'a', 'g'
    ].sort((a, b) => b.length - a.length);
    try {
      raw = raw.replace(new RegExp('<(' + svgTagNames.join('|') + ')(?=[A-Za-z_])', 'g'), '<$1 ');
      raw = raw.replace(/(["'])(?=[A-Za-z_][A-Za-z0-9:_-]*\s*=)/g, '$1 ');
    } catch (e) { /* ignore */ }

    // HTML 命名实体（如 &nbsp;）在 XML 里不合法，能解码的换成字符
    raw = raw.replace(/&nbsp;/gi, ' ');
    raw = raw.replace(/&([a-zA-Z][a-zA-Z0-9]+);/g, (m, name) => {
      if (['amp', 'lt', 'gt', 'quot', 'apos'].indexOf(name) >= 0) return m;
      try {
        const ta = document.createElement('textarea');
        ta.innerHTML = m;
        return ta.value && ta.value !== m ? ta.value : m;
      } catch (e) {
        return m;
      }
    });
    // 未转义的 & 统一转义
    raw = raw.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');

    // 只把“不是标签”的 < 转义，合法的 SVG 标签原样保留（避免把文本里的 a<b 当成标签）
    let out = '';
    let i = 0;
    const svgTags = 'svg|g|defs|symbol|use|rect|circle|ellipse|line|polyline|polygon|path|text|tspan|textPath|title|desc|style|marker|clipPath|mask|pattern|linearGradient|radialGradient|stop|filter|fe[A-Za-z]+|image|switch|view|metadata|a|foreignObject|animate|animateTransform|animateMotion|set|mpath';
    const tagRe = new RegExp('^(?:<!--[\\s\\S]*?-->|<\\?[\\s\\S]*?\\?>|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|<!DOCTYPE[^>]*>|<\\/?(?:' + svgTags + ')\\b(?:[^<>]*?)?\\/?>)');
    while (i < raw.length) {
      if (raw[i] !== '<') {
        out += raw[i++];
        continue;
      }
      const rest = raw.slice(i);
      const m = rest.match(tagRe);
      if (m) {
        out += m[0];
        i += m[0].length;
      } else {
        out += '&lt;';
        i++;
      }
    }
    return out;
  }

  // 模型引用了 url(#arrow) 之类的箭头标记却没定义时，自动补一个标准箭头，避免箭头消失
  function ensureSvgMarkers(svg, doc) {
    const refs = [];
    const re = /url\(\s*['"]?#([^)'"\s]+)['"]?\s*\)/g;
    const collect = (txt) => {
      if (!txt) return;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(txt))) refs.push(m[1]);
    };
    for (const el of [svg].concat(Array.from(svg.querySelectorAll('*')))) {
      for (const attr of ['marker-start', 'marker-mid', 'marker-end', 'fill', 'stroke', 'filter', 'clip-path', 'mask']) {
        try { collect(el.getAttribute(attr)); } catch (e) { /* ignore */ }
      }
      try { collect(el.getAttribute('style')); } catch (e) { /* ignore */ }
    }
    svg.querySelectorAll('style').forEach((st) => collect(st.textContent || ''));
    if (!refs.length) return;

    const ids = new Set();
    svg.querySelectorAll('[id]').forEach((el) => ids.add(el.getAttribute('id')));
    const missing = [];
    refs.forEach((id) => {
      if (ids.has(id) || missing.indexOf(id) >= 0) return;
      if (!/arrow|arr|triangle|head|tip|marker/i.test(id)) return;
      missing.push(id);
    });
    if (!missing.length) return;

    let defs = svg.querySelector('defs');
    if (!defs) {
      defs = doc.createElementNS('http://www.w3.org/2000/svg', 'defs');
      if (svg.firstChild) svg.insertBefore(defs, svg.firstChild);
      else svg.appendChild(defs);
    }
    missing.forEach((id) => {
      const marker = doc.createElementNS('http://www.w3.org/2000/svg', 'marker');
      marker.setAttribute('id', id);
      marker.setAttribute('viewBox', '0 0 10 10');
      marker.setAttribute('refX', '9');
      marker.setAttribute('refY', '5');
      marker.setAttribute('markerWidth', '7');
      marker.setAttribute('markerHeight', '7');
      marker.setAttribute('orient', 'auto-start-reverse');
      marker.setAttribute('markerUnits', 'strokeWidth');
      const p = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', 'M0,0 L10,5 L0,10 Z');
      p.setAttribute('fill', '#111111');
      marker.appendChild(p);
      defs.appendChild(marker);
    });
  }

  function prepareSvg(svgText) {
    let raw = repairSvgXml(svgText);
    if (/<svg\b/i.test(raw) && !/xmlns\s*=/.test(raw.slice(0, 800))) {
      raw = raw.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    }
    if (/xlink:/.test(raw) && !/xmlns:xlink\s*=/.test(raw)) {
      raw = raw.replace(/<svg\b([^>]*)>/, '<svg$1 xmlns:xlink="http://www.w3.org/1999/xlink">');
    }

    const parser = new DOMParser();
    const hasParserError = (d) => {
      try { return !!d.querySelector('parsererror'); } catch (e) { return true; }
    };

    let doc = parser.parseFromString(raw, 'image/svg+xml');
    if (hasParserError(doc)) {
      const errEl = doc.querySelector('parsererror');
      const errText = cleanText(errEl ? (errEl.textContent || '') : '').slice(0, 180);

      // 严格 XML 解析失败时，用 HTML 容错解析器把 <svg> 子树重新序列化成合法 XML 再试一次
      let fixedDoc = null;
      let fixedRaw = '';
      try {
        const htmlDoc = parser.parseFromString(raw, 'text/html');
        const svgEl = htmlDoc.querySelector('svg');
        if (svgEl) {
          fixedRaw = new XMLSerializer().serializeToString(svgEl);
          if (!/<svg[^>]*\bxmlns\s*=/.test(fixedRaw.slice(0, 800))) {
            fixedRaw = fixedRaw.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
          }
          if (/xlink:/.test(fixedRaw) && !/xmlns:xlink\s*=/.test(fixedRaw)) {
            fixedRaw = fixedRaw.replace(/<svg\b([^>]*)>/, '<svg$1 xmlns:xlink="http://www.w3.org/1999/xlink">');
          }
          const doc2 = parser.parseFromString(fixedRaw, 'image/svg+xml');
          if (!hasParserError(doc2)) fixedDoc = doc2;
        }
      } catch (e) { /* ignore */ }

      if (fixedDoc) {
        try { console.log('[自动答题] SVG 严格 XML 解析失败，已用 HTML 容错模式恢复：', errText); } catch (e) { /* ignore */ }
        doc = fixedDoc;
        raw = fixedRaw;
      } else {
        try {
          console.log('[自动答题] SVG 解析失败：' + errText, '\n原始内容：', raw);
        } catch (e) { /* ignore */ }
        throw new Error('模型返回的 SVG 无法解析' + (errText ? '（' + clip(errText, 90) + '）' : '') + '：' + clip(raw, 150));
      }
    }
    const svg = doc.documentElement;
    if (!svg || svg.localName !== 'svg') throw new Error('模型返回的 SVG 根节点不正确');

    // 使用了无法安全转成 PNG 的内容时直接报错，让上层重试生成
    const svgChildren = Array.from(svg.querySelectorAll('*'));
    if (svgChildren.some((el) => el.localName.toLowerCase() === 'foreignobject')) {
      throw new Error('模型返回的 SVG 含有 foreignObject，无法转成图片，请重试');
    }
    if (svgChildren.some((el) => el.localName.toLowerCase() === 'image')) {
      throw new Error('模型返回的 SVG 引用了位图，无法渲染，请重试');
    }

    // 去掉可能引入外链/脚本的元素
    svg.querySelectorAll('script, iframe, object, embed, link').forEach((el) => el.remove());
    svg.querySelectorAll('style').forEach((st) => {
      st.textContent = String(st.textContent || '')
        .replace(/@import[^;]+;?/gi, '')
        // 只拦截外部 url(...)；保留 url(#marker) 这类内部引用
        .replace(/url\s*\(\s*(['"]?)(?!#)[^)]*\)/gi, 'none');
    });
    for (const el of [svg].concat(Array.from(svg.querySelectorAll('*')))) {
      for (const attr of Array.from(el.attributes)) {
        const n = attr.name.toLowerCase();
        if (n.indexOf('on') === 0) el.removeAttribute(attr.name);
        if ((n === 'href' || n === 'xlink:href') && /^\s*(javascript:|https?:|\/\/)/i.test(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    }

    if (!svg.getAttribute('xmlns')) svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');

    const isValidViewBox = (v) => {
      const parts = String(v || '').trim().split(/[\s,]+/).map(Number);
      return parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2] > 0 && parts[3] > 0;
    };
    // 被压缩掉空格的 marker viewBox（如 "001010"）无法可靠还原，移除后由 ensureSvgMarkers 补标准箭头
    svg.querySelectorAll('marker').forEach((m) => {
      const box = m.getAttribute('viewBox');
      if (box && !isValidViewBox(box) && m.parentNode) m.parentNode.removeChild(m);
    });

    const vbRaw = (svg.getAttribute('viewBox') || '').trim();
    const vbNums = vbRaw.split(/[\s,]+/).map(Number);
    let vb = isValidViewBox(vbRaw) ? vbNums : null;
    let wAttr = parseFloat(svg.getAttribute('width'));
    let hAttr = parseFloat(svg.getAttribute('height'));
    if (/%/.test(svg.getAttribute('width') || '')) wAttr = NaN;
    if (/%/.test(svg.getAttribute('height') || '')) hAttr = NaN;
    if (!vb) {
      const W = Number.isFinite(wAttr) && wAttr > 0 ? wAttr : 1200;
      const H = Number.isFinite(hAttr) && hAttr > 0 ? hAttr : 800;
      vb = [0, 0, W, H];
      svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    }
    let w = Number.isFinite(wAttr) && wAttr > 0 && wAttr <= 3000 ? wAttr : vb[2];
    let h = Number.isFinite(hAttr) && hAttr > 0 && hAttr <= 3000 ? hAttr : vb[3];
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));

    svg.querySelectorAll('text, tspan').forEach((el) => {
      if (!el.getAttribute('font-family')) el.setAttribute('font-family', 'Microsoft YaHei, SimHei, sans-serif');
    });

    // 白底，避免透明背景在部分页面看不清
    const rect = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', String(vb[0]));
    rect.setAttribute('y', String(vb[1]));
    rect.setAttribute('width', String(vb[2]));
    rect.setAttribute('height', String(vb[3]));
    rect.setAttribute('fill', '#ffffff');
    if (svg.firstChild) svg.insertBefore(rect, svg.firstChild);
    else svg.appendChild(rect);

    ensureSvgMarkers(svg, doc);

    return {
      svg: new XMLSerializer().serializeToString(svg),
      width: w,
      height: h
    };
  }

  async function svgToPngBlob(svgText) {
    const svgBlob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    try {
      const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error('SVG 转图片失败（SVG 可能包含不支持的内容）'));
        im.src = url;
      });
      const baseW = img.naturalWidth || img.width || 1200;
      const baseH = img.naturalHeight || img.height || 800;
      const scale = Math.min(1.5, 2000 / Math.max(baseW, baseH, 1));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(baseW * scale));
      canvas.height = Math.max(1, Math.round(baseH * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法创建 Canvas 上下文');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => {
          if (b) resolve(b);
          else reject(new Error('PNG 导出失败'));
        }, 'image/png');
      });
      return { blob, width: canvas.width, height: canvas.height };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function getUploadConfig(q) {
    let uploadUrl = '';
    let field = 'upfile';
    try {
      const ed = getUEditorApi(q);
      if (ed) {
        const action = (ed.getOpt && ed.getOpt('imageActionName')) || 'uploadimage';
        const serverUrl = (ed.getOpt && ed.getOpt('serverUrl')) || '/meol/servlet/SerUpload';
        if (ed.getActionUrl) uploadUrl = ed.getActionUrl(action);
        else uploadUrl = serverUrl + (serverUrl.indexOf('?') >= 0 ? '&' : '?') + 'action=' + action;
        field = (ed.getOpt && ed.getOpt('imageFieldName')) || 'upfile';
      }
    } catch (e) { /* ignore */ }
    if (!uploadUrl) uploadUrl = '/meol/servlet/SerUpload?action=uploadimage';
    return {
      url: new URL(uploadUrl, location.href).href,
      field
    };
  }

  function parseUploadResponse(raw) {
    const text = String(raw || '').trim();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (e) {
      const m = text.match(/\{[\s\S]*\}/);
      if (m) {
        try { data = JSON.parse(m[0]); } catch (e2) { /* ignore */ }
      }
      // UEditor 的服务端有时返回 JS 对象字面量（键名不带引号、单引号），做一次宽松字段提取
      if (!data) {
        const obj = {};
        for (const key of ['state', 'url', 'title', 'original', 'type', 'size']) {
          const re = new RegExp('(?:^|[{,\\s])["\']?' + key + '["\']?\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\'|[^,}\\s]+)', 'i');
          const mm = text.match(re);
          if (mm) {
            let v = mm[1];
            if ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'")) {
              const inner = v.slice(1, -1);
              try { v = JSON.parse('"' + inner.replace(/\\'/g, "'").replace(/"/g, '\\"') + '"'); } catch (e3) { v = inner; }
            }
            obj[key] = v;
          }
        }
        if (Object.keys(obj).length) data = obj;
      }
    }
    let url = '';
    if (data && typeof data === 'object') {
      const state = data.state != null ? String(data.state) : '';
      if (state && !/success/i.test(state)) throw new Error('图片上传失败：' + state);
      url = data.url || data.src || (data.data && (data.data.url || data.data.src)) || '';
    }
    if (!url) {
      const m = text.match(/(?:https?:)?\/\/[^\s"'<>]+|\/meol\/[^\s"'<>]+/);
      if (m) url = m[0];
    }
    if (!url) throw new Error('图片上传接口没有返回图片地址：' + clip(text, 200));
    return new URL(String(url), location.href).href;
  }

  async function uploadAnswerImage(q, blob) {
    const up = getUploadConfig(q);
    const fd = new FormData();
    fd.append(up.field, blob, 'answer-diagram.png');
    let res;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 45000);
    try {
      res = await fetch(up.url, { method: 'POST', body: fd, credentials: 'include', signal: ac.signal });
    } catch (e) {
      throw new Error('图片上传网络请求失败：' + errMsg(e));
    } finally {
      clearTimeout(timer);
    }
    const raw = await res.text();
    if (!res.ok) throw new Error('图片上传 HTTP ' + res.status + '：' + clip(raw, 200));
    return parseUploadResponse(raw);
  }

  async function fillDrawingAnswer(q, res) {
    const prepared = res.prepared || prepareSvg(res.svg);
    const png = await svgToPngBlob(prepared.svg);
    log('图像已生成（' + png.width + '×' + png.height + ' PNG，约 ' + Math.max(1, Math.round(png.blob.size / 1024)) + ' KB），正在上传…');
    const imageUrl = await uploadAnswerImage(q, png.blob);
    const safeUrl = escapeHtml(imageUrl);
    const imgHtml = '<p><img src="' + safeUrl + '" _src="' + safeUrl + '" alt="答题图" title="答题图" style="max-width:100%;height:auto;"></p>';
    const textHtml = res.text ? textToEditorHtml(res.text, false) : '';
    const written = await writeEditorHtml(q, imgHtml + textHtml);
    if (!/<img\b/i.test(written.content || '')) throw new Error('图片未能写入编辑器');
    return '已生成并插入图片（' + png.width + '×' + png.height + '）' +
      (res.text ? '，附文字说明 ' + res.text.replace(/\s+/g, '').length + ' 字：' + clip(res.text, 70) : '');
  }

  function fillTextInputs(q, answers) {
    const n = Math.min(q.textInputs.length, answers.length);
    for (let i = 0; i < n; i++) {
      setNativeValue(q.textInputs[i], answers[i]);
    }
    for (let i = 0; i < n; i++) {
      if (String(q.textInputs[i].value || '').trim() !== String(answers[i]).trim()) {
        throw new Error('第 ' + (i + 1) + ' 个空未能写入内容');
      }
    }
    return n;
  }

  async function fillAnyAnswer(q, res) {
    if (q.kind === 'choice') {
      fillAnswer(q, res.letters);
      return res.letters.join('') +
        (res.confidence != null ? '（置信度 ' + res.confidence.toFixed(2) + '）' : '') +
        (res.explanation ? '｜' + res.explanation : '');
    }
    if (q.kind === 'inputs') {
      fillTextInputs(q, res.answers);
      return res.answers.map((a, i) => '空' + (i + 1) + '：' + clip(a, 40)).join('；') +
        (res.confidence != null ? '（置信度 ' + res.confidence.toFixed(2) + '）' : '') +
        (res.explanation ? '｜' + res.explanation : '');
    }
    if (q.kind === 'editor') {
      if (res.isDraw) {
        return await fillDrawingAnswer(q, res);
      }
      const asCode = res.isCode != null ? !!res.isCode : !!q.isCode;
      await fillEditor(q, res.text, asCode);
      return (asCode ? '已填入代码 ' : '已填入 ') + res.text.replace(/\s+/g, '').length + ' 字：' + clip(res.text, 90);
    }
    throw new Error('不支持的题型');
  }

  // ---------- 单题模式 ----------

  async function answerOne() {
    let q = extractQuestion();
    if (!q || q.kind === 'unknown') {
      setStatus('等待题目加载…');
      const ready = await waitFor(() => {
        const n = extractQuestion();
        return n && n.kind !== 'unknown' ? n : null;
      }, 20000, 300);
      if (!ready) throw new Error('没有找到可作答的题目（页面未加载完，或题型暂不支持）');
      q = ready;
    }
    if (!cfg.apiKey) {
      openSettings(true);
      throw new Error('请先在“设置”中填写模型 API Key');
    }

    const order = getOrder();
    const idx = order.findIndex((x) => x.id === q.qid);
    const num = idx >= 0 ? order[idx].num : '?';
    const total = order.length || '?';
    setProgress('第 ' + num + '/' + total + ' 题（仅解答，不保存）');
    const typeLabel = q.isDraw ? '画图题·' + q.typeName : (q.isCode ? '编程题·' + q.typeName : q.typeName);
    setStatus('正在解答第 ' + num + ' 题（' + typeLabel + '）…');
    log('读题（' + typeLabel + '）：' + clip(q.stem, 60));

    const res = await askWithRetry(q);
    if (state.stop) {
      log('已停止，未填写答案');
      return;
    }

    const now = extractQuestion();
    if (!now || now.qid !== q.qid) {
      log('题目已经变化，放弃本次结果');
      return;
    }

    const summary = await fillAnyAnswer(q, res);
    log('第 ' + num + ' 题 → ' + summary);
    setStatus('已填入答案，确认无误后可点“开始自动”保存并继续');
  }

  // ---------- 自动模式 ----------

  async function startAuto() {
    if (state.running || state.busy) return;
    if (!cfg.apiKey) {
      openSettings(true);
      log('请先在“设置”中填写模型 API Key');
      return;
    }

    state.running = true;
    state.stop = false;
    updateButtons();

    let count = 0;
    let limit = Math.max(500, Number(cfg.maxQuestions) || 0);
    try {
      const pageTotalAtStart = getOrder().length;
      limit = Math.max(limit, pageTotalAtStart + 10);
      log('开始自动答题（从当前题开始；本页共 ' + (pageTotalAtStart || '?') + ' 题；不会自动点“交卷”）');

      while (state.running && !state.stop && count < limit) {
        let q = extractQuestion();
        if (!q || q.kind === 'unknown') {
          setStatus('等待题目加载…');
          const ready = await waitFor(() => {
            const n = extractQuestion();
            return n && n.kind !== 'unknown' ? n : null;
          }, 20000, 300);
          if (!ready) {
            log('等待题目加载超时，已停止');
            break;
          }
          q = ready;
        }
        if (q.kind === 'unknown') {
          log('当前题目没有识别到可作答的控件，已停止');
          break;
        }

        const order = getOrder();
        // 侧栏题目数可能比开始时更多（懒加载/刷新），随时抬高安全上限
        limit = Math.max(limit, order.length + 10);
        const idx = order.findIndex((x) => x.id === q.qid);
        const isLast = idx >= 0 && idx === order.length - 1;
        const num = idx >= 0 ? order[idx].num : '?';
        const total = order.length || '?';

        const typeLabel = q.isDraw ? '画图题·' + q.typeName : (q.isCode ? '编程题·' + q.typeName : q.typeName);
        setProgress('第 ' + num + '/' + total + ' 题');
        setStatus('正在解答第 ' + num + ' 题（' + typeLabel + '）…');
        log('读题（' + num + '/' + total + '，' + typeLabel + '）：' + clip(q.stem, 60));

        const res = await askWithRetry(q);
        if (state.stop) {
          log('已停止（当前题未填写）');
          break;
        }

        const now = extractQuestion();
        if (!now || now.qid !== q.qid) {
          log('题目发生变化，跳过当前结果');
          continue;
        }

        const summary = await fillAnyAnswer(q, res);
        log('第 ' + num + ' 题 → ' + summary);

        await sleep(rand(cfg.minDelayMs, cfg.maxDelayMs));
        if (state.stop) {
          log('已停止（已填写但未保存）');
          break;
        }

        const beforeSave = extractQuestion();
        if (!beforeSave || beforeSave.qid !== q.qid) {
          log('提交前题目发生变化，跳过保存');
          continue;
        }
        const saveBtn = q.form.querySelector('input[type="submit"]') || q.submitBtn;
        if (!saveBtn) throw new Error('找不到“保存答案”按钮');

        saveBtn.click();
        count++;

        if (isLast) {
          await sleep(1800);
          log('已保存最后一题。请人工检查后点击页面上的“交卷”。');
          break;
        }

        // 先等页面自动进入下一题
        let next = await waitForNextQuestion(q.qid, 8000);
        if (!next) {
          // 有些情况下“保存答案”只保存不跳题：改用左侧题号跳到下一题
          const after = extractQuestion();
          if (!after) {
            next = await waitForNextQuestion(q.qid, 10000);
          }
          if (!next) {
            const order2 = getOrder();
            const idx2 = order2.findIndex((x) => x.id === q.qid);
            const nextItem = idx2 >= 0 ? order2[idx2 + 1] : null;
            if (!nextItem) {
              log('保存后没有自动进入下一题，也找不到下一题入口，请检查页面状态');
              break;
            }
            log('保存后没有自动跳题，改用左侧第 ' + nextItem.num + ' 题进入下一题');
            nextItem.link.click();
            next = await waitForNextQuestion(q.qid, 15000);
          }
        }
        if (!next) {
          log('切换到下一题超时，已停止');
          break;
        }
        if (state.stop) {
          log('已停止');
          break;
        }
        await sleep(rand(250, 500));
      }

      if (count >= limit) {
        log('已达到本次自动运行的安全上限（' + limit + ' 题），已停止；可再次点“开始自动”继续剩余题目');
      } else if (state.stop) {
        log('已停止');
      }
      if (state.running) setStatus('就绪');
    } catch (e) {
      log('错误：' + errMsg(e));
      setStatus('出错停止');
    } finally {
      state.running = false;
      state.stop = false;
      updateButtons();
    }
  }

  // ---------- 面板 ----------

  function log(msg) {
    if (!logEl) return;
    const line = document.createElement('div');
    line.className = 'taa-log-line';
    line.textContent = '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + msg;
    logEl.appendChild(line);
    while (logEl.children.length > 120) logEl.removeChild(logEl.firstChild);
    logEl.scrollTop = logEl.scrollHeight;
    try { console.log('[自动答题]', msg); } catch (e) { /* ignore */ }
  }

  function setStatus(text) {
    if (statusEl) statusEl.textContent = '状态：' + text;
  }

  function setProgress(text) {
    if (progressEl) progressEl.textContent = text;
  }

  function updateButtons() {
    if (!btnAnswerOne) return;
    btnAnswerOne.disabled = state.running || state.busy;
    btnStart.disabled = state.running || state.busy;
    btnStop.disabled = !state.running || state.stop;
    btnStop.textContent = state.running && state.stop ? '停止中…' : '停止';
  }

  function openSettings(show) {
    if (!settingsBox) return;
    const shouldShow = show == null ? settingsBox.style.display === 'none' : show;
    settingsBox.style.display = shouldShow ? 'block' : 'none';
    if (shouldShow) {
      const q = (id) => panel.querySelector('#' + id);
      q('taa-cfg-url').value = cfg.apiUrl;
      q('taa-cfg-key').value = cfg.apiKey;
      q('taa-cfg-model').value = cfg.model;
      q('taa-cfg-min').value = cfg.minDelayMs;
      q('taa-cfg-max').value = cfg.maxDelayMs;
      q('taa-cfg-key').focus();
    }
  }

  function saveSettings() {
    const q = (id) => panel.querySelector('#' + id);
    const apiUrl = q('taa-cfg-url').value.trim() || DEFAULTS.apiUrl;
    const apiKey = q('taa-cfg-key').value.trim();
    const model = q('taa-cfg-model').value.trim() || DEFAULTS.model;
    let min = parseInt(q('taa-cfg-min').value, 10);
    let max = parseInt(q('taa-cfg-max').value, 10);
    if (!(min > 0)) min = DEFAULTS.minDelayMs;
    if (!(max > 0)) max = DEFAULTS.maxDelayMs;
    if (max < min) max = min;
    min = Math.max(200, min);

    if (!apiKey) {
      log('API Key 不能为空');
      q('taa-cfg-key').focus();
      return;
    }
    cfg = Object.assign({}, cfg, {
      apiUrl: normalizeEndpoint(apiUrl),
      apiKey,
      model,
      minDelayMs: min,
      maxDelayMs: max
    });
    GM_setValue(CFG_KEY, cfg);
    q('taa-cfg-url').value = cfg.apiUrl;
    log('设置已保存：' + cfg.model + ' @ ' + cfg.apiUrl.replace(/^https?:\/\//, ''));
    openSettings(false);
    setStatus('就绪');
  }

  function createPanel() {
    panel = document.createElement('div');
    panel.id = 'taa-panel';
    panel.innerHTML = [
      '<div id="taa-head">',
      '  <span><b>答题助手</b> <span id="taa-ver">v0.5.7</span></span>',
      '  <button id="taa-min" type="button" title="折叠/展开">－</button>',
      '</div>',
      '<div id="taa-body">',
      '  <div id="taa-status">状态：就绪</div>',
      '  <div id="taa-progress"></div>',
      '  <div id="taa-langrow">',
      '    <label for="taa-lang">编程语言</label>',
      '    <select id="taa-lang" title="写代码题使用的语言；题目指定了语言时以题目为准">',
      '      <option value="C">C</option>',
      '      <option value="C++">C++</option>',
      '      <option value="Java">Java</option>',
      '      <option value="Python">Python</option>',
      '      <option value="C#">C#</option>',
      '      <option value="JavaScript">JavaScript</option>',
      '      <option value="Go">Go</option>',
      '      <option value="Rust">Rust</option>',
      '      <option value="PHP">PHP</option>',
      '      <option value="VB">VB</option>',
      '      <option value="SQL">SQL</option>',
      '      <option value="汇编">汇编</option>',
      '      <option value="MATLAB">MATLAB</option>',
      '      <option value="R">R</option>',
      '      <option value="__custom__">其他（手动输入）</option>',
      '    </select>',
      '    <input id="taa-lang-custom" type="text" spellcheck="false" placeholder="输入语言" style="display:none">',
      '  </div>',
      '  <div id="taa-moderow">',
      '    <label for="taa-qa-mode">作答模式</label>',
      '    <select id="taa-qa-mode" title="问答题/主观题：自动判断，还是强制写代码/文字/画图">',
      '      <option value="auto">自动判断（推荐）</option>',
      '      <option value="code">一律按写代码</option>',
      '      <option value="text">一律按文字</option>',
      '      <option value="draw">一律按画图</option>',
      '    </select>',
      '  </div>',
      '  <div id="taa-btnrow">',
      '    <button id="taa-answer-one" type="button" title="只读取、AI解答并填入答题区，不点保存">解答当前题</button>',
      '    <button id="taa-start" type="button" title="自动：勾选→保存→下一题">开始自动</button>',
      '    <button id="taa-stop" type="button" disabled>停止</button>',
      '    <button id="taa-settings-btn" type="button">设置</button>',
      '  </div>',
      '  <div id="taa-settings" style="display:none">',
      '    <label for="taa-cfg-url">接口地址（OpenAI 兼容）</label>',
      '    <input id="taa-cfg-url" type="text" spellcheck="false">',
      '    <label for="taa-cfg-key">API Key</label>',
      '    <input id="taa-cfg-key" type="password" autocomplete="off" spellcheck="false">',
      '    <label for="taa-cfg-model">模型</label>',
      '    <input id="taa-cfg-model" type="text" spellcheck="false">',
      '    <div id="taa-delayrow">',
      '      <div><label for="taa-cfg-min">最小间隔(ms)</label><input id="taa-cfg-min" type="number" min="200" step="100"></div>',
      '      <div><label for="taa-cfg-max">最大间隔(ms)</label><input id="taa-cfg-max" type="number" min="200" step="100"></div>',
      '    </div>',
      '    <div id="taa-note">默认 DeepSeek：https://api.deepseek.com/chat/completions，模型 deepseek-chat；也可填其他 OpenAI 兼容接口。选择题/填空题返回 JSON；简答/名词解释/计算/综合/论述题直接输出正文并填入 UEditor；编程题只输出完整代码并填入 UEditor。Key 只保存在本机浏览器扩展存储里，仅会发送到你填写的接口地址。</div>',
      '    <button id="taa-save-cfg" type="button">保存设置</button>',
      '  </div>',
      '  <div id="taa-log"></div>',
      '</div>'
    ].join('');

    const style = document.createElement('style');
    style.textContent = [
      '#taa-panel{position:fixed;top:12px;right:12px;width:306px;z-index:2147483647;background:#fff;color:#1f2937;border:1px solid #cbd5e1;border-radius:10px;box-shadow:0 8px 28px rgba(15,23,42,.22);font:12px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;text-align:left;}',
      '#taa-panel *{box-sizing:border-box;font-family:inherit;}',
      '#taa-panel.taa-min #taa-body{display:none;}',
      '#taa-head{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;background:#1e293b;color:#fff;border-radius:9px 9px 0 0;cursor:move;user-select:none;}',
      '#taa-head b{font-size:13px;}',
      '#taa-ver{font-size:10px;color:#94a3b8;margin-left:2px;}',
      '#taa-min{width:24px;height:22px;padding:0;line-height:18px;border:1px solid #475569 !important;background:#334155 !important;color:#fff !important;border-radius:4px !important;cursor:pointer;}',
      '#taa-body{padding:9px 10px 10px;max-height:560px;overflow-y:auto;}',
      '#taa-status{color:#0f172a;font-weight:600;margin-bottom:2px;}',
      '#taa-progress{color:#64748b;min-height:16px;margin-bottom:6px;}',
      '#taa-langrow,#taa-moderow{display:flex;align-items:center;gap:6px;margin:0 0 7px;color:#475569;font-size:11px;}',
      '#taa-langrow label,#taa-moderow label{flex:0 0 auto;margin:0 !important;color:#475569;font-size:11px;}',
      '#taa-lang,#taa-qa-mode{flex:1;min-width:0;border:1px solid #cbd5e1;border-radius:4px;padding:3px 4px;font-size:12px;background:#fff;color:#111827;height:24px;}',
      '#taa-lang-custom{flex:1;min-width:0;border:1px solid #cbd5e1;border-radius:4px;padding:3px 6px;font-size:12px;background:#fff;color:#111827;height:24px;}',
      '#taa-btnrow{display:flex;gap:5px;flex-wrap:wrap;margin-bottom:6px;}',
      '#taa-panel button{cursor:pointer;border:1px solid #cbd5e1;border-radius:5px;padding:4px 7px;font-size:12px;line-height:1.4;background:#fff;color:#1e293b;}',
      '#taa-panel button:hover{background:#f1f5f9;}',
      '#taa-panel button:disabled{opacity:.5;cursor:not-allowed;}',
      '#taa-answer-one{background:#eff6ff !important;border-color:#93c5fd !important;color:#1d4ed8 !important;}',
      '#taa-start{background:#2563eb !important;border-color:#2563eb !important;color:#fff !important;}',
      '#taa-start:hover{background:#1d4ed8 !important;}',
      '#taa-stop{background:#fff7ed !important;border-color:#fdba74 !important;color:#c2410c !important;}',
      '#taa-settings{border-top:1px dashed #cbd5e1;padding-top:7px;margin-bottom:7px;}',
      '#taa-settings label{display:block;color:#475569;font-size:11px;margin:5px 0 2px;}',
      '#taa-settings input{width:100%;border:1px solid #cbd5e1;border-radius:4px;padding:4px 6px;font-size:12px;color:#111827;background:#fff;}',
      '#taa-delayrow{display:flex;gap:6px;}',
      '#taa-delayrow>div{flex:1;}',
      '#taa-note{color:#64748b;font-size:11px;line-height:1.45;margin:6px 0;}',
      '#taa-save-cfg{background:#16a34a !important;border-color:#16a34a !important;color:#fff !important;}',
      '#taa-log{border-top:1px dashed #cbd5e1;padding-top:5px;max-height:150px;overflow-y:auto;word-break:break-word;font-size:11px;line-height:1.5;color:#334155;}',
      '.taa-log-line{padding:1px 0;}'
    ].join('\n');

    (document.body || document.documentElement).appendChild(style);
    (document.body || document.documentElement).appendChild(panel);

    bodyEl = panel.querySelector('#taa-body');
    statusEl = panel.querySelector('#taa-status');
    progressEl = panel.querySelector('#taa-progress');
    logEl = panel.querySelector('#taa-log');
    btnAnswerOne = panel.querySelector('#taa-answer-one');
    btnStart = panel.querySelector('#taa-start');
    btnStop = panel.querySelector('#taa-stop');
    btnSettings = panel.querySelector('#taa-settings-btn');
    settingsBox = panel.querySelector('#taa-settings');
    btnMin = panel.querySelector('#taa-min');
    langSelect = panel.querySelector('#taa-lang');
    langCustom = panel.querySelector('#taa-lang-custom');
    qaModeSelect = panel.querySelector('#taa-qa-mode');

    // 问答模式：auto=模型判断，code=强制代码，text=强制文字
    qaModeSelect.value = cfg.qaMode || 'auto';
    qaModeSelect.addEventListener('change', () => {
      cfg.qaMode = qaModeSelect.value;
      GM_setValue(CFG_KEY, cfg);
      const modeLabels = { auto: '自动判断', code: '一律按写代码', text: '一律按文字', draw: '一律按画图' };
      log('问答题作答方式已切换为：' + (modeLabels[cfg.qaMode] || cfg.qaMode));
    });

    // 编程语言选择（立即生效并保存，不需要再点“保存设置”）
    (function initLangControl() {
      const cur = cfg.codeLang || DEFAULTS.codeLang;
      const hasOption = Array.from(langSelect.options).some((o) => o.value === cur && o.value !== '__custom__');
      if (hasOption) {
        langSelect.value = cur;
        langCustom.style.display = 'none';
      } else {
        langSelect.value = '__custom__';
        langCustom.style.display = '';
        langCustom.value = cur;
      }

      langSelect.addEventListener('change', () => {
        if (langSelect.value === '__custom__') {
          langCustom.style.display = '';
          langCustom.focus();
          const v = langCustom.value.trim();
          if (v) {
            cfg.codeLang = v;
            GM_setValue(CFG_KEY, cfg);
          }
        } else {
          langCustom.style.display = 'none';
          cfg.codeLang = langSelect.value;
          GM_setValue(CFG_KEY, cfg);
          log('编程题语言已切换为：' + cfg.codeLang);
        }
      });

      langCustom.addEventListener('input', () => {
        if (langSelect.value !== '__custom__') return;
        const v = langCustom.value.trim();
        if (!v) return;
        cfg.codeLang = v;
        GM_setValue(CFG_KEY, cfg);
      });
      langCustom.addEventListener('change', () => {
        if (langSelect.value !== '__custom__') return;
        const v = langCustom.value.trim();
        if (!v) {
          log('请填写自定义编程语言');
          return;
        }
        cfg.codeLang = v;
        GM_setValue(CFG_KEY, cfg);
        log('编程题语言已切换为：' + v);
      });
    })();

    btnMin.addEventListener('click', () => {
      panel.classList.toggle('taa-min');
      btnMin.textContent = panel.classList.contains('taa-min') ? '＋' : '－';
    });
    btnSettings.addEventListener('click', () => openSettings());
    panel.querySelector('#taa-save-cfg').addEventListener('click', saveSettings);

    btnAnswerOne.addEventListener('click', async () => {
      if (state.running || state.busy) return;
      state.busy = true;
      state.stop = false;
      updateButtons();
      try {
        await answerOne();
      } catch (e) {
        log('错误：' + errMsg(e));
        setStatus('出错');
      } finally {
        state.busy = false;
        updateButtons();
      }
    });

    btnStart.addEventListener('click', () => { startAuto(); });
    btnStop.addEventListener('click', () => {
      if (!state.running || state.stop) return;
      state.stop = true;
      setStatus('正在停止…');
      log('收到停止请求，等当前这一步结束后停止');
      updateButtons();
    });

    // 拖动面板
    (function makeDraggable() {
      const head = panel.querySelector('#taa-head');
      let drag = null;
      head.addEventListener('mousedown', (e) => {
        if (e.target && e.target.closest && e.target.closest('button')) return;
        const rect = panel.getBoundingClientRect();
        drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
        panel.style.right = 'auto';
        panel.style.left = rect.left + 'px';
        panel.style.top = rect.top + 'px';
        e.preventDefault();
      });
      window.addEventListener('mousemove', (e) => {
        if (!drag) return;
        const maxX = Math.max(0, (window.innerWidth || 800) - 80);
        const maxY = Math.max(0, (window.innerHeight || 600) - 40);
        const x = Math.max(0, Math.min(maxX, e.clientX - drag.dx));
        const y = Math.max(0, Math.min(maxY, e.clientY - drag.dy));
        panel.style.left = x + 'px';
        panel.style.top = y + 'px';
      });
      window.addEventListener('mouseup', () => { drag = null; });
    })();

    setStatus('就绪');
    setProgress('');
    log('就绪。支持选择/填空/简答/名词解释/计算/综合/论述/编程/画图题。写代码语言在“编程语言”选；“作答模式”可强制按代码/文字/画图。点“设置”填写 API Key。');
    updateButtons();
    if (!cfg.apiKey) openSettings(true);
  }

  function init() {
    if (document.body) {
      createPanel();
    } else {
      window.addEventListener('DOMContentLoaded', createPanel, { once: true });
    }
  }

  init();
})();
