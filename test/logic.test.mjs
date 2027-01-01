import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, '..', 'github-star-lists-advisor.user.js');
const SOURCE = fs.readFileSync(SCRIPT_PATH, 'utf8');

function loadPureLogic() {
  const begin = SOURCE.indexOf('// LOGIC-BEGIN');
  const end = SOURCE.indexOf('// LOGIC-END');
  assert.ok(begin >= 0 && end > begin, '源码中应包含 LOGIC-BEGIN / LOGIC-END 标记');
  const snippet = SOURCE.slice(begin, end);
  const exportsList = [
    'STOP', 'GENERIC_TOPICS', 'STOP_CJK', 'CATEGORIES', 'CATEGORY_EN', 'CATCHALL', 'ACRONYMS',
    'tokenize', 'union', 'sharedTokens', 'humanizeWord', 'humanize', 'namingStyle', 'categoryName',
    'mentions', 'repoCategories', 'aliasHitsIn', 'listCategory', 'isCatchAll', 'categoriesFromText',
    'learnCategoriesFromRepos', 'scoreLists', 'properNouns', 'ruleSuggest', 'buildLlmPrompt',
    'parseLlmJson', 'mergeSuggestion'
  ];
  const wrapped = `(function(){\n${snippet}\nreturn { ${exportsList.join(', ')} };\n})()`;
  return vm.runInNewContext(wrapped, {});
}

const logic = loadPureLogic();

/* ------------------------- 1. 元数据与语法检查 ------------------------- */

test('UserScript 语法合法且元数据完整、版本号一致', () => {
  assert.doesNotThrow(() => new vm.Script(SOURCE, { filename: 'github-star-lists-advisor.user.js' }));

  const metaMatch = SOURCE.match(/\/\/ ==UserScript==([\s\S]*?)\/\/ ==\/UserScript==/);
  assert.ok(metaMatch, '缺少 UserScript 元数据块');
  const metaBlock = metaMatch[1];
  const getMeta = key => {
    const m = metaBlock.match(new RegExp(`^// @${key}\\s+(.+)$`, 'm'));
    return m ? m[1].trim() : null;
  };

  const version = getMeta('version');
  assert.ok(version, '缺少 @version');
  const versionConst = SOURCE.match(/const VERSION = '([^']+)';/);
  assert.ok(versionConst, '缺少 VERSION 常量');
  assert.equal(versionConst[1], version, '脚本内 VERSION 常量应与 @version 一致');

  assert.equal(getMeta('namespace'), 'https://github.com/baokamaka/github-star-lists-advisor');
  assert.equal(getMeta('author'), 'baokamaka');
  assert.equal(getMeta('license'), 'MIT');
  assert.equal(getMeta('homepageURL'), 'https://github.com/baokamaka/github-star-lists-advisor');
  assert.equal(getMeta('supportURL'), 'https://github.com/baokamaka/github-star-lists-advisor/issues');
  assert.match(getMeta('updateURL') || '', /^https:\/\/raw\.githubusercontent\.com\/.+\.user\.js$/);
  assert.match(getMeta('downloadURL') || '', /^https:\/\/raw\.githubusercontent\.com\/.+\.user\.js$/);
});

/* ------------------------- 2. 分词与词典算法 ------------------------- */

test('tokenize：支持连字符复合词、中英紧贴混合与特殊技术词', () => {
  const t1 = logic.tokenize('self-hosted ai-agents command-line');
  assert.ok(t1.has('self-hosted'), '应保留连字符复合词 self-hosted');
  assert.ok(t1.has('self') && t1.has('hosted'), '应同时拆分连字符词根');
  assert.ok(t1.has('ai-agents') && t1.has('ai') && t1.has('agents'));
  assert.ok(t1.has('command-line'));

  const t2 = logic.tokenize('AI大模型 React前端 Rust命令行');
  assert.ok(t2.has('ai'), '中英紧贴时不应丢弃 ai');
  assert.ok(t2.has('react'), '中英紧贴时不应丢弃 react');
  assert.ok(t2.has('rust'), '中英紧贴时不应丢弃 rust');
  assert.ok(t2.has('大模') && t2.has('模型'));
  assert.ok(t2.has('前端'));
  assert.ok(t2.has('命令') && t2.has('令行'));

  const t3 = logic.tokenize('Modern C++, C#, .NET, Next.js and Three.js');
  assert.ok(t3.has('cpp'));
  assert.ok(t3.has('csharp'));
  assert.ok(t3.has('dotnet'));
  assert.ok(t3.has('nextjs'));
  assert.ok(t3.has('threejs'));
});

test('repoCategories：无 topics 时也能通过英文技术词与 2 字中文别名准确分类', () => {
  const pgRepo = logic.repoCategories({
    name: 'pg-orm',
    description: 'A fast PostgreSQL ORM and migration kit',
    topics: [],
    readme: ''
  });
  assert.ok(pgRepo.has('数据库与存储'), '无 topic 应从 PostgreSQL/ORM 描述识别出数据库与存储');

  const zhFrontend = logic.repoCategories({
    name: 'mini-ui',
    description: '极简的前端组件库，开箱即用',
    topics: [],
    readme: ''
  });
  assert.ok(zhFrontend.has('前端与 UI'), '2 字中文别名「前端」和「组件库」应能命中前端与 UI');

  const selfProject = logic.repoCategories({
    name: 'github-star-lists-advisor',
    description: '给 GitHub Star 推荐 Lists 的 Tampermonkey 油猴脚本',
    topics: [],
    readme: ''
  });
  assert.ok(selfProject.has('浏览器扩展与脚本'), '油猴/Tampermonkey 项目应命中浏览器扩展与脚本');

  const buildRepo = logic.repoCategories({
    name: 'turbo-pack',
    description: 'Fast bundler and linter for TypeScript monorepo',
    topics: [],
    readme: ''
  });
  assert.ok(buildRepo.has('开发与构建工具'), 'bundler/linter/monorepo 应命中开发与构建工具');

  const solRepo = logic.repoCategories({
    name: 'vault',
    description: 'Simple contract',
    topics: [],
    language: 'Solidity',
    readme: ''
  });
  assert.ok(solRepo.has('区块链与加密资产'), 'Solidity 语言应给出区块链弱信号');
});

test('repoCategories：描述权重高于 README 偶发词', () => {
  const cats = logic.repoCategories({
    name: 'my-crawler',
    description: 'Playwright web scraper for news',
    topics: ['web-scraping'],
    readme: 'Deploy easily with Docker and Kubernetes in production.'
  });
  const ranked = [...cats.entries()].sort((a, b) => b[1].weight - a[1].weight);
  assert.equal(ranked[0][0], '数据与爬虫', '主类别应由 topic/描述主导，不被 README 的 Docker 抢跑');
});

test('listCategory & isCatchAll：列表名优先，准确识别兜底列表', () => {
  assert.equal(logic.listCategory({ name: '音乐播放器', description: 'Android 客户端合集' }), '音视频与媒体');
  assert.equal(logic.listCategory({ name: 'self-hosted', description: '' }), '自托管服务');
  assert.equal(logic.listCategory({ name: 'AI工具', description: '' }), 'AI / LLM');
  assert.equal(logic.isCatchAll('Other'), true);
  assert.equal(logic.isCatchAll('杂项 / 待整理'), true);
  assert.equal(logic.isCatchAll('AI / LLM'), false);
});

/* ------------------------- 3. 自学习与打分引擎 ------------------------- */

test('learnCategoriesFromRepos：过滤偶发噪音，避免杂烩列表乱学类别', () => {
  const aiRepos = [
    { n: 'a/1', d: 'LLM inference engine', l: 'Python' },
    { n: 'a/2', d: 'RAG framework for OpenAI and Claude', l: 'Python' },
    { n: 'a/3', d: 'Local Ollama UI for chat', l: 'TypeScript' },
    { n: 'a/4', d: 'AI agent workflow with MCP', l: 'TypeScript' },
    { n: 'a/5', d: 'Whisper speech-to-text tool with CLI', l: 'Python' },
    { n: 'a/6', d: 'DeepSeek fine-tuning toolkit', l: 'Python' }
  ];
  const learned = logic.learnCategoriesFromRepos(aiRepos);
  assert.deepEqual([...learned], ['AI / LLM'], '偶发 1 次的 CLI 不应混入主导自学习类别');

  const mixedRepos = [
    { n: 'm/1', d: 'PostgreSQL driver', l: 'Go' },
    { n: 'm/2', d: 'FFmpeg video player', l: 'C' },
    { n: 'm/3', d: 'Neovim plugin', l: 'Lua' },
    { n: 'm/4', d: 'WireGuard VPN tool', l: 'Rust' },
    { n: 'm/5', d: 'ESP32 firmware', l: 'C++' }
  ];
  assert.deepEqual([...logic.learnCategoriesFromRepos(mixedRepos)], [], '完全杂烩的列表不应学出虚假类别');
});

test('综合真实仓库基准集：无 topics 与有 topics 混合场景准确率', () => {
  const userLists = [
    { id: 1, name: 'AI / LLM', description: '大模型与智能体', repoIncluded: false, vocabTokens: new Set(), learned: [] },
    { id: 2, name: '前端与 UI', description: 'React Vue 组件', repoIncluded: false, vocabTokens: new Set(), learned: [] },
    { id: 3, name: '命令行工具', description: '终端效率', repoIncluded: false, vocabTokens: new Set(), learned: [] },
    { id: 4, name: '数据库与存储', description: '', repoIncluded: false, vocabTokens: new Set(), learned: [] },
    { id: 5, name: '自托管服务', description: 'Docker Homelab', repoIncluded: false, vocabTokens: new Set(), learned: [] },
    { id: 6, name: '安全', description: '', repoIncluded: false, vocabTokens: new Set(), learned: [] },
    { id: 7, name: '音视频与媒体', description: '', repoIncluded: false, vocabTokens: new Set(), learned: [] },
    { id: 8, name: '浏览器扩展与脚本', description: '油猴与扩展', repoIncluded: false, vocabTokens: new Set(), learned: [] },
    { id: 9, name: 'Other', description: '杂项', repoIncluded: false, vocabTokens: new Set(), learned: [] }
  ];

  const cases = [
    { repo: { name: 'ollama', description: 'Get up and running with Llama, DeepSeek, Qwen locally', topics: [], language: 'Go', readme: '' }, expect: 'AI / LLM' },
    { repo: { name: 'shadcn-ui', description: 'Accessible React UI components built with Radix and Tailwind CSS', topics: ['react', 'tailwindcss'], language: 'TypeScript', readme: '' }, expect: '前端与 UI' },
    { repo: { name: 'ripgrep', description: 'Fast line-oriented search CLI tool for terminal', topics: ['cli', 'search'], language: 'Rust', readme: '' }, expect: '命令行工具' },
    { repo: { name: 'duckdb', description: 'An analytical in-process SQL database management system', topics: [], language: 'C++', readme: '' }, expect: '数据库与存储' },
    { repo: { name: 'immich', description: 'High performance self-hosted photo and video management solution', topics: ['self-hosted', 'docker'], language: 'TypeScript', readme: '' }, expect: '自托管服务' },
    { repo: { name: 'nuclei', description: 'Fast and customizable vulnerability scanner for pentest', topics: ['security', 'cve'], language: 'Go', readme: '' }, expect: '安全' },
    { repo: { name: 'yt-dlp', description: 'A feature-rich audio/video downloader with FFmpeg support', topics: [], language: 'Python', readme: '' }, expect: '音视频与媒体' },
    { repo: { name: 'github-star-lists-advisor', description: '点 Star 时推荐 Lists 的油猴脚本', topics: ['tampermonkey', 'userscript'], language: 'JavaScript', readme: '' }, expect: '浏览器扩展与脚本' },
    { repo: { name: 'awesome-go', description: 'A curated list of awesome Go frameworks, libraries and software', topics: ['awesome', 'go'], language: 'Go', readme: '' }, expect: null, expectCat: '学习与资料' },
    { repo: { name: 'v2rayN', description: 'A GUI client for Windows, Linux and macOS, support Xray and sing-box', topics: [], language: 'C#', readme: '' }, expect: null, expectCat: '网络与代理' }
  ];

  for (const c of cases) {
    if (c.expect) {
      const scored = logic.scoreLists(c.repo, userLists);
      const sug = logic.ruleSuggest(c.repo, scored, { threshold: 0.3, maxSuggestions: 3, canCreateList: true, nameLang: 'auto' });
      assert.ok(sug.existing.length > 0, `${c.repo.name} 应匹配到已有列表`);
      assert.equal(sug.existing[0].list.name, c.expect, `${c.repo.name} 首推应为 ${c.expect}，实际为 ${sug.existing[0].list.name}`);
    } else if (c.expectCat) {
      const cats = [...logic.repoCategories(c.repo).entries()].sort((a, b) => b[1].weight - a[1].weight);
      assert.ok(cats.length > 0, `${c.repo.name} 应命中内置类别`);
      assert.equal(cats[0][0], c.expectCat, `${c.repo.name} 主类别应为 ${c.expectCat}`);
    }
  }
});

test('scoreLists：兜底列表不冲淡 DF、多列表支持按 1/df 降权、未知类别不误惩罚', () => {
  const repo = {
    name: 'awesome-shader-lab',
    description: 'Interactive raytracing sandbox',
    topics: ['raytracing'],
    readme: ''
  };
  const lists = [
    { id: 1, name: '图形', description: '', vocabTokens: logic.tokenize('raytracing vulkan shader'), learned: ['图形与渲染'] },
    { id: 2, name: 'Other', description: '', vocabTokens: logic.tokenize('raytracing vulkan shader docker react'), learned: [] },
    { id: 3, name: '前端', description: '', vocabTokens: logic.tokenize('react tailwind vite'), learned: ['前端与 UI'] }
  ];
  const scored = logic.scoreLists(repo, lists);
  assert.equal(scored[0].list.name, '图形');
  assert.ok(scored[0].reasons.some(r => r.includes('共用词')), 'Other 里的同词不应把真实列表的专有词冲淡掉');

  // 10 个列表时，2 个细分列表共用的专业词应降权保留，而非直接归零
  const manyLists = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    name: '收藏' + (i + 1),
    description: '',
    vocabTokens: logic.tokenize(i < 2 ? 'kicad pcb schematic' : `item${i} commonword`),
    learned: []
  }));
  const pcbRepo = { name: 'pcb-tool', description: 'KiCad schematic helper', topics: [], readme: '' };
  const manyScored = logic.scoreLists(pcbRepo, manyLists);
  assert.ok(manyScored[0].score > 0 && manyScored[0].list.id <= 2, '多列表下出现于 2/10 列表的专业词应能加分');

  // 仓库本身无已知类别时，不应被有类别列表误打 0.4 折
  const unknownRepo = { name: 'foobar', description: 'foobar special', topics: [], readme: '' };
  const unknownScored = logic.scoreLists(unknownRepo, [
    { id: 1, name: '安全 foobar', description: '', vocabTokens: new Set(), learned: [] }
  ]);
  assert.ok(unknownScored[0].score >= 0.6, 'repoCats 为空时不应施加跨类 0.4 惩罚');
});

test('ruleSuggest：排除兜底列表、不重复建已有类别、跟随中英文命名风格', () => {
  const repo = {
    name: 'claude-helper',
    description: 'An AI agent toolkit with MCP support',
    topics: ['ai-agents', 'mcp'],
    readme: ''
  };

  // 已有 Other 和 AI 列表：不推荐 Other，推荐 AI，且不建议新建 AI 类
  const lists = [
    { id: 1, name: 'Other', description: '', repoIncluded: false, vocabTokens: new Set(), learned: [] },
    { id: 2, name: 'AI', description: '', repoIncluded: false, vocabTokens: new Set(), learned: [] }
  ];
  const scored = logic.scoreLists(repo, lists);
  const res = logic.ruleSuggest(repo, scored, { threshold: 0.3, maxSuggestions: 3, canCreateList: true, nameLang: 'auto' });
  assert.equal(res.existing.length, 1);
  assert.equal(res.existing[0].list.name, 'AI');
  assert.equal(res.newLists.length, 0);

  // 现有列表都是英文小写短横线风格，且无安全类 -> 建议新建 security
  const secRepo = { name: 'vuln-scan', description: 'CVE vulnerability scanner', topics: ['security', 'cve'], readme: '' };
  const enLists = [
    { id: 1, name: 'cli-tools', description: '', repoIncluded: false, vocabTokens: new Set(), learned: [] },
    { id: 2, name: 'self-hosted', description: '', repoIncluded: false, vocabTokens: new Set(), learned: [] }
  ];
  const enScored = logic.scoreLists(secRepo, enLists);
  const enRes = logic.ruleSuggest(secRepo, enScored, { threshold: 0.3, maxSuggestions: 3, canCreateList: true, nameLang: 'auto' });
  assert.equal(enRes.existing.length, 0);
  assert.equal(enRes.newLists[0].name, 'security');

  // 强制中文命名风格
  const zhRes = logic.ruleSuggest(secRepo, enScored, { threshold: 0.3, maxSuggestions: 3, canCreateList: true, nameLang: 'zh' });
  assert.equal(zhRes.newLists[0].name, '安全');
});

test('parseLlmJson & mergeSuggestion：兼容代码块围栏、过滤已含与重名列表、异常回退规则', () => {
  const lists = [
    { id: 1, name: 'AI', repoIncluded: false },
    { id: 2, name: 'CLI', repoIncluded: true }
  ];
  const ruleResult = { existing: [], newLists: [{ name: '开发与构建工具', description: 'desc', reason: 'rule' }], already: ['CLI'], summary: '', source: 'rule' };
  const fenced = '```json\n{"summary":"测试项目","existing":[{"id":1,"confidence":0.85,"reason":"AI 相关"},{"id":2,"confidence":0.95,"reason":"已在其中应过滤"}],"new_lists":[{"name":"AI","description":"重名应过滤","reason":"dup"},{"name":"Agent 工具","description":"新建","reason":"合理"}]}\n```';

  const merged = logic.mergeSuggestion(ruleResult, fenced, lists, { maxSuggestions: 3, llminConfidence: 0.35 });
  assert.equal(merged.source, 'llm');
  assert.equal(merged.existing.length, 1);
  assert.equal(merged.existing[0].list.id, 1);
  assert.equal(merged.newLists.length, 1);
  assert.equal(merged.newLists[0].name, 'Agent 工具');

  const fallback = logic.mergeSuggestion(ruleResult, '抱歉，我无法输出 JSON', lists, { maxSuggestions: 3 });
  assert.equal(fallback.source, 'rule');
  assert.equal(fallback.llmError, 'llm output not json');
});

/* ------------------------- 4. 第一部分 Bug 修复回归测试 ------------------------- */

function createMockRuntime(opts = {}) {
  const store = new Map(Object.entries(opts.store || {}));
  let gmSetCalls = 0;
  const fetchCalls = [];
  const xhrCalls = [];
  const navCalls = [];
  let dialogOpen = false;
  let listItems = (opts.lists || []).map(l => ({ ...l }));

  function makeEl(tag, attrs = {}) {
    const el = {
      tagName: tag.toUpperCase(),
      className: attrs.className || '',
      textContent: attrs.textContent || '',
      innerText: attrs.innerText || attrs.textContent || '',
      id: attrs.id || '',
      content: attrs.content || '',
      type: attrs.type || '',
      title: attrs.title || '',
      value: attrs.value || '',
      checked: !!attrs.checked,
      style: {},
      dataset: {},
      children: [],
      parentNode: null,
      isConnected: true,
      listeners: new Map(),
      attrs: { ...attrs },
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      remove() {
        this.isConnected = false;
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this);
          if (i >= 0) this.parentNode.children.splice(i, 1);
          this.parentNode = null;
        }
      },
      replaceChildren(...nodes) {
        this.children.forEach(c => { c.parentNode = null; c.isConnected = false; });
        this.children = [];
        nodes.forEach(n => this.appendChild(n));
      },
      addEventListener(ev, fn) {
        if (!this.listeners.has(ev)) this.listeners.set(ev, []);
        this.listeners.get(ev).push(fn);
      },
      dispatchEvent(ev) {
        for (const fn of (this.listeners.get(ev.type) || [])) fn(ev);
        return true;
      },
      click() { this.dispatchEvent({ type: 'click', preventDefault() {} }); },
      focus() {},
      closest() { return null; },
      after() {},
      getBoundingClientRect() { return { left: 100, right: 200, top: 100, bottom: 130, width: 100, height: 30 }; },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const res = [];
        const walk = node => {
          for (const ch of (node.children || [])) {
            if (matchesSimple(ch, sel)) res.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return res;
      },
      classList: {
        contains(c) { return el.className.split(/\s+/).includes(c); }
      }
    };
    return el;
  }

  function matchesSimple(el, sel) {
    if (!el || !el.tagName) return false;
    return sel.split(',').some(part => {
      const s = part.trim();
      if (s.startsWith('.')) return (el.className || '').split(/\s+/).includes(s.slice(1));
      if (s.startsWith('#')) return el.id === s.slice(1);
      if (s === 'button') return el.tagName === 'BUTTON';
      return el.tagName.toLowerCase() === s.toLowerCase();
    });
  }

  const head = makeEl('head');
  const body = makeEl('body');
  const starBtn = makeEl('button', { 'data-testid': 'star-button', 'aria-label': 'Unstar owner/demo' });
  const dropdownBtn = makeEl('button', { 'data-testid': 'star-dropdown-button' });
  dropdownBtn.addEventListener('click', () => { dialogOpen = true; });
  const repoLink = makeEl('a', { 'data-testid': 'repo-name-link' });
  const userMeta = makeEl('meta', { name: 'user-login', content: 'baokamaka' });
  const descMeta = makeEl('meta', { name: 'description', content: 'Demo CLI tool' });

  const doc = {
    documentElement: makeEl('html'),
    head,
    body,
    createElement: tag => makeEl(tag),
    createTextNode: text => ({ textContent: text, children: [] }),
    addEventListener() {},
    dispatchEvent(ev) {
      if (ev.type === 'keydown' && ev.key === 'Escape') dialogOpen = false;
      return true;
    },
    querySelector(sel) {
      if (sel === '[data-testid="star-button"]') return starBtn;
      if (sel === '[data-testid="star-dropdown-button"]') return dropdownBtn;
      if (sel === '[data-testid="repo-name-link"]') return repoLink;
      if (sel === 'meta[name="user-login"]') return userMeta;
      if (sel === 'meta[name="description"]') return descMeta;
      if (sel === '#gsa-style') return head.querySelector('#gsa-style');
      if (sel === '[role="dialog"] li[data-id]') {
        if (!dialogOpen || !listItems.length) return null;
        return makeEl('li', { 'data-id': 'list-' + listItems[0].id });
      }
      const m = sel.match(/^li\[data-id="list-(\d+)"\]$/);
      if (m && dialogOpen) {
        const id = Number(m[1]);
        const item = listItems.find(l => l.id === id);
        if (!item) return null;
        const li = makeEl('li', { 'data-id': 'list-' + id, 'aria-selected': item.repoIncluded ? 'true' : 'false' });
        li.addEventListener('click', () => {
          item.repoIncluded = !item.repoIncluded;
          li.setAttribute('aria-selected', item.repoIncluded ? 'true' : 'false');
        });
        return li;
      }
      if (sel === '[role="dialog"]' && dialogOpen) {
        const dlg = makeEl('div', { role: 'dialog' });
        const createBtn = makeEl('button', { textContent: 'Create list' });
        createBtn.addEventListener('click', () => {
          if (opts.onCreateListClick) opts.onCreateListClick();
        });
        dlg.appendChild(createBtn);
        return dlg;
      }
      return body.querySelector(sel);
    },
    querySelectorAll(sel) {
      if (sel === 'a') return [];
      if (sel === 'span[itemprop="programmingLanguage"]') return [];
      return body.querySelectorAll(sel);
    }
  };

  let currentHref = 'https://github.com' + (opts.pathname || '/owner/demo') + (opts.search || '');
  const loc = {
    pathname: opts.pathname || '/owner/demo',
    search: opts.search || '',
    hash: '',
    get href() { return currentHref; },
    set href(v) { navCalls.push(v); currentHref = v; }
  };

  const sandbox = {
    console,
    URLSearchParams,
    Set, Map, Promise, RegExp, Date, Math, Number, String, Array, Object, JSON, Error, SyntaxError,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms || 0, 10)),
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
    PointerEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    MouseEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    Event: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    HTMLInputElement: { prototype: Object.defineProperty({}, 'value', { set() {}, configurable: true }) },
    HTMLTextAreaElement: { prototype: Object.defineProperty({}, 'value', { set() {}, configurable: true }) },
    DOMParser: class {
      parseFromString(html) {
        return opts.parseHtml ? opts.parseHtml(html) : { querySelectorAll: () => [] };
      }
    },
    document: doc,
    location: loc,
    history: { replaceState() {} },
    alert() {},
    fetch: async url => {
      fetchCalls.push(url);
      if (opts.onFetch) return opts.onFetch(url, listItems);
      if (url.includes('/_header/lists')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ lists: listItems.map(l => ({ ...l })), canCreateList: true, repoIsOnAnyList: listItems.some(l => l.repoIncluded) })
        };
      }
      return { ok: true, status: 200, text: async () => '' };
    },
    GM_getValue: (k, def) => (store.has(k) ? store.get(k) : def),
    GM_setValue: (k, v) => { gmSetCalls++; store.set(k, v); },
    GM_registerMenuCommand: () => {},
    GM_xmlhttpRequest: req => {
      xhrCalls.push(req);
      if (opts.onXhr) return opts.onXhr(req);
      req.onload({ status: 200, responseText: JSON.stringify({ choices: [{ message: { content: '通了' } }] }) });
    }
  };
  sandbox.window = sandbox;
  sandbox.innerWidth = 1280;
  sandbox.innerHeight = 800;
  sandbox.addEventListener = () => {};

  vm.runInNewContext(SOURCE, sandbox, { filename: 'github-star-lists-advisor.user.js' });
  return { sandbox, doc, body, store, fetchCalls, xhrCalls, navCalls, getGmSetCalls: () => gmSetCalls, getLists: () => listItems };
}

test('Bug 1 & Bug 2 回归：applyFromUrl 初始化 state.repo，遇到已存在同名列表时不重复创建', async () => {
  let createListClicked = false;
  const rt = createMockRuntime({
    pathname: '/owner/demo',
    search: '?gsa_apply=' + encodeURIComponent('new:CLI Tools::my::desc'),
    lists: [{ id: 42, name: 'CLI Tools', description: '', repoIncluded: false }],
    onCreateListClick: () => { createListClicked = true; }
  });

  await new Promise(r => setTimeout(r, 120));
  assert.ok(rt.fetchCalls.some(u => u.startsWith('/owner/demo/_header/lists')), '应正确使用当前仓库 slug 请求 _header/lists');
  assert.equal(createListClicked, false, '同名列表已存在时不应点击 Create list');
  assert.equal(rt.getLists()[0].repoIncluded, true, '应直接把仓库加入已有列表');
  const panelText = rt.body.children.map(c => c.children.map(x => x.textContent).join(' ')).join(' ');
  assert.match(panelText, /已加入已有列表「CLI Tools」/);
});

test('Bug 3 回归：批量应用单条失败时不清空剩余队列，提供跳过并继续按钮', async () => {
  const remaining = [{ slug: 'owner/next-repo', spec: 'AI' }];
  const rt = createMockRuntime({
    pathname: '/owner/broken',
    search: '?gsa_apply=' + encodeURIComponent('不存在的列表'),
    lists: [{ id: 1, name: 'AI', description: '', repoIncluded: false }],
    store: { 'gsa.queue.v1': remaining }
  });

  await new Promise(r => setTimeout(r, 120));
  assert.deepEqual(rt.store.get('gsa.queue.v1'), remaining, '单条失败不应立刻清空剩余队列');
  const buttons = rt.body.querySelectorAll('button');
  const skipBtn = buttons.find(b => /跳过并继续下一个/.test(b.textContent));
  assert.ok(skipBtn, '应渲染「跳过并继续下一个」按钮');
  skipBtn.click();
  assert.equal(rt.navCalls[0], '/owner/next-repo?gsa_apply=AI', '点击跳过应继续跳转队列里的下一个仓库');
});

test('Bug 4 & Bug 5 回归：测试连接不带 response_format，点 × 关闭面板不重置 sessionOff', async () => {
  const rt = createMockRuntime({
    pathname: '/owner/demo',
    lists: [{ id: 1, name: 'CLI', description: '', repoIncluded: false }],
    store: {
      'gsa.cfg.v1': {
        llmEnabled: false,
        llmBaseUrl: 'https://api.example.com/v1',
        llmApiKey: 'sk-test',
        llmModel: 'test-model'
      }
    }
  });

  await rt.sandbox.gsaRun(true);
  await new Promise(r => setTimeout(r, 80));

  // 打开设置并点击「测试连接」
  const settingsBtn = rt.body.querySelectorAll('button').find(b => b.textContent === '设置');
  assert.ok(settingsBtn, '面板中应有设置按钮');
  settingsBtn.click();
  const testBtn = rt.body.querySelectorAll('button').find(b => b.textContent === '测试连接');
  assert.ok(testBtn, '设置表单中应有测试连接按钮');
  testBtn.click();
  await new Promise(r => setTimeout(r, 50));

  assert.equal(rt.xhrCalls.length, 1, '测试连接应只发 1 次请求，不触发 400 重试');
  const sentBody = JSON.parse(rt.xhrCalls[0].data);
  assert.equal(sentBody.response_format, undefined, '测试连接不应携带 response_format');

  // 先点「本次不再弹」，再手动 gsaRun(true) 打开，再点 × 关闭，验证不会恢复自动弹出
  const skipBtn = rt.body.querySelectorAll('button').find(b => b.textContent === '本次不再弹');
  skipBtn.click();
  await rt.sandbox.gsaRun(true);
  await new Promise(r => setTimeout(r, 50));
  const closeBtn = rt.body.querySelectorAll('button').find(b => b.textContent === '×');
  closeBtn.click();
  // 非强制调用 gsaRun(false) 应保持静默，不再弹出面板
  const callsBefore = rt.fetchCalls.length;
  await rt.sandbox.gsaRun(false);
  assert.equal(rt.fetchCalls.length, callsBefore, '点 × 关闭面板后 sessionOff 应仍保持生效');
});

test('Bug 6 回归：loadVocab 统一解析 owner/repo，并发抓取后只落盘 1 次缓存', async () => {
  const makeListHtml = repos => ({
    querySelectorAll(sel) {
      if (sel === '#user-list-repositories .col-12') {
        return repos.map(r => ({
          querySelector(s) {
            if (s === 'h2 a') return { getAttribute: () => '/' + r.slug, textContent: r.slug.replace('/', ' / ') };
            if (s === '[itemprop="description"]') return { textContent: r.desc };
            if (s === '[itemprop="programmingLanguage"]') return { textContent: r.lang };
            return null;
          }
        }));
      }
      return [];
    }
  });

  const starsDoc = {
    querySelectorAll(sel) {
      if (sel === '#profile-lists-container a[href*="/lists/"]') {
        return [
          { getAttribute: () => '/stars/baokamaka/lists/list-a', querySelector: () => ({ textContent: '收藏A' }), textContent: '收藏A' },
          { getAttribute: () => '/stars/baokamaka/lists/list-b', querySelector: () => ({ textContent: '收藏B' }), textContent: '收藏B' }
        ];
      }
      return [];
    }
  };

  const rt = createMockRuntime({
    pathname: '/owner/demo',
    lists: [
      { id: 1, name: '收藏A', description: '', repoIncluded: false },
      { id: 2, name: '收藏B', description: '', repoIncluded: false }
    ],
    onFetch: async (url, listItems) => {
      if (url.includes('/_header/lists')) {
        return { ok: true, status: 200, json: async () => ({ lists: listItems, canCreateList: true }) };
      }
      if (url.includes('?tab=stars')) return { ok: true, status: 200, text: async () => 'STARS_HTML' };
      if (url.includes('/lists/list-a')) return { ok: true, status: 200, text: async () => 'LIST_A' };
      if (url.includes('/lists/list-b')) return { ok: true, status: 200, text: async () => 'LIST_B' };
      return { ok: true, status: 200, text: async () => '' };
    },
    parseHtml: html => {
      if (html === 'STARS_HTML') return starsDoc;
      if (html === 'LIST_A') return makeListHtml([{ slug: 'foo/bar', desc: 'A fast CLI tool', lang: 'Rust' }]);
      if (html === 'LIST_B') return makeListHtml([{ slug: 'baz/qux', desc: 'PostgreSQL ORM', lang: 'Go' }]);
      return { querySelectorAll: () => [] };
    }
  });

  await rt.sandbox.gsaRun(true);
  await new Promise(r => setTimeout(r, 100));

  assert.equal(rt.getGmSetCalls(), 1, '抓取 2 个列表后应合并只调用 1 次 GM_setValue');
  const vocab = rt.store.get('gsa.vocab.v3');
  assert.ok(vocab && vocab['baokamaka/list-a'], '应写入 gsa.vocab.v3 缓存');
  assert.equal(vocab['baokamaka/list-a'].repos[0].n, 'foo/bar', '仓库名应统一解析为无空格的 owner/repo');
});

test('openBatch 列表翻页抓取与缓存复用，避免超长列表第 2 页仓库误判为未分组', async () => {
  const makeListDoc = (repos, nextHref) => ({
    querySelectorAll(sel) {
      if (sel === '#user-list-repositories .col-12') {
        return repos.map(r => ({
          querySelector(s) {
            if (s === 'h2 a') return { getAttribute: () => '/' + r.slug, textContent: r.slug };
            if (s === '[itemprop="description"]') return { textContent: r.desc };
            if (s === '[itemprop="programmingLanguage"]') return { textContent: r.lang };
            return null;
          }
        }));
      }
      if (sel === 'a') {
        return nextHref ? [{ textContent: 'Next', getAttribute: k => (k === 'href' ? nextHref : null) }] : [];
      }
      return [];
    }
  });

  const starsDoc = {
    querySelectorAll(sel) {
      if (sel === '#profile-lists-container a[href*="/lists/"]') {
        return [{ getAttribute: () => '/stars/baokamaka/lists/ai', querySelector: () => ({ textContent: 'AI' }), textContent: 'AI' }];
      }
      if (sel === '#user-starred-repos .col-12') {
        return [
          { slug: 'u/page1-in-list', desc: 'LLM tool', lang: 'Python' },
          { slug: 'u/page2-in-list', desc: 'RAG engine', lang: 'Python' },
          { slug: 'u/ungrouped-repo', desc: 'Ollama client', lang: 'Go' }
        ].map(r => ({
          querySelector(s) {
            if (s === 'h3 a, h2 a') return { getAttribute: () => '/' + r.slug, textContent: r.slug };
            if (s === '[itemprop="description"]') return { textContent: r.desc };
            if (s === '[itemprop="programmingLanguage"]') return { textContent: r.lang };
            return null;
          }
        }));
      }
      if (sel === 'a') return [];
      return [];
    }
  };

  let listPageFetches = 0;
  const rt = createMockRuntime({
    pathname: '/baokamaka',
    search: '?tab=stars',
    onFetch: async url => {
      if (url === '/baokamaka?tab=stars') return { ok: true, status: 200, text: async () => 'STARS' };
      if (url === '/stars/baokamaka/lists/ai') { listPageFetches++; return { ok: true, status: 200, text: async () => 'LIST_P1' }; }
      if (url === '/stars/baokamaka/lists/ai?page=2') { listPageFetches++; return { ok: true, status: 200, text: async () => 'LIST_P2' }; }
      return { ok: true, status: 200, text: async () => '' };
    },
    parseHtml: html => {
      if (html === 'STARS') return starsDoc;
      if (html === 'LIST_P1') return makeListDoc([{ slug: 'u/page1-in-list', desc: 'LLM tool', lang: 'Python' }], '/stars/baokamaka/lists/ai?page=2');
      if (html === 'LIST_P2') return makeListDoc([{ slug: 'u/page2-in-list', desc: 'RAG engine', lang: 'Python' }], null);
      return { querySelectorAll: () => [] };
    }
  });

  await rt.sandbox.gsaBatch();
  assert.equal(listPageFetches, 2, '应翻页抓完第 1 页和第 2 页列表内容');
  const names = rt.body.querySelectorAll('.gsa-name').map(n => n.textContent);
  assert.deepEqual(names, ['u/ungrouped-repo'], '第 2 页里已在列表中的仓库不应误判为未分组');

  // 第二次打开应直接命中 full 缓存，不再重抓列表页
  await rt.sandbox.gsaBatch();
  assert.equal(listPageFetches, 2, '命中 full 缓存后不应重复抓取列表页');
});

test('LLM 缓存条数上限：超过 300 条自动淘汰最旧记录', async () => {
  const now = Date.now();
  const seedCache = {};
  for (let i = 0; i < 305; i++) {
    seedCache['old/repo-' + i] = { at: now - (400 - i) * 1000, raw: '{}' };
  }
  const rt = createMockRuntime({
    pathname: '/owner/demo',
    lists: [{ id: 1, name: 'AI', description: '', repoIncluded: false }],
    store: {
      'gsa.cfg.v1': {
        llmEnabled: true,
        llmBaseUrl: 'https://api.example.com/v1',
        llmApiKey: 'sk-test',
        llmModel: 'test-model',
        llmCacheHours: 24
      },
      'gsa.llmcache.v1': seedCache
    },
    onXhr: req => {
      req.onload({
        status: 200,
        responseText: JSON.stringify({ choices: [{ message: { content: '{"summary":"demo","existing":[],"new_lists":[]}' } }] })
      });
    }
  });

  await rt.sandbox.gsaRun(true);
  await new Promise(r => setTimeout(r, 80));
  const after = rt.store.get('gsa.llmcache.v1');
  const keys = Object.keys(after);
  assert.equal(keys.length, 300, '缓存写入后条数应被裁剪至上限 300 条');
  assert.equal(after['old/repo-0'], undefined, '最旧的缓存条目应被淘汰');
});
