// 清吾 · 爱弥斯 RAG 检索核心（纯函数，不碰 Worker 环境，方便单测）
//
// 数据来自构建期生成的 /rag-index.json（见 src/pages/rag-index.json.ts）。
// 中文用「去停用字 + 相邻二字 bigram」切词，配 BM25 打分 ——
// 站点知识库只有几百块，不需要向量模型：没有额外 API key、延迟是毫秒级、
// 内容一改重新构建就生效。
//
// 两处特殊处理：
//   1. 当前页导读（lead）会优先塞进资料。访客在文章/页面底下问「这篇讲什么」时，
//      光靠正文词项匹配不一定能召回，但他就在那一页上，导读块一定相关。
//   2. 低于阈值的块不塞 —— 宁可没有资料，也别把不相干的段落丢给模型带偏。

export interface RagChunk {
  id?: string;
  /** 站内路径，用来做当前页加权（/blog/xxx/、/about/ …） */
  page: string;
  kind?: string;
  title: string;
  section?: string;
  text: string;
  tags?: string[];
  lead?: boolean;
}

export interface RagIndex {
  version?: number;
  builtAt?: string;
  chunks: RagChunk[];
}

export interface RagOptions {
  /** 访客留言 / 待回复的正文 */
  query: string;
  /** 当前页面路径（/blog/xxx/、/links/ …），用于当前页加权与导读 */
  page?: string;
  /** 最多带几块检索结果（不含当前页导读） */
  limit?: number;
  /** 资料区总字数上限 */
  maxChars?: number;
  /** 最低分阈值（相对/绝对取大） */
  minScore?: number;
}

interface Built {
  inv: Map<string, { i: number; tf: number }[]>;
  lens: number[];
  avgLen: number;
  leadByPage: Map<string, number>;
}

const K1 = 1.2;
const B = 0.75;
/** 低于这个 BM25 分数的块一律不当作「相关」 */
const DEFAULT_MIN_SCORE = 2.4;
/** 只有当前页导读时的保底分，不参与阈值比较 */
const LEAD_SCORE = 999;

/**
 * 常见虚词 / 代词：从中文串里先去掉再切 bigram。
 * 去掉「怎么」后「友链怎么申请」→「友链申请」，反而更能撞上正文里的原词。
 * 只收纯功能字，不碰「有 / 能 / 会」这类可能进入实词的。
 */
const STOP_CHARS = new Set(
  '的了呢吗啊吧呀哦哈嗯我你您他她它们是在就也都和与及或被把让给对这那哪什么怎样可以请问个一不没还又再才只但却因为所如果之其于'.split(
    '',
  ),
);

const LATIN_STOP = new Set([
  'the', 'an', 'is', 'are', 'was', 'were', 'be', 'to', 'of', 'in', 'on', 'at', 'for', 'and', 'or',
  'it', 'this', 'that', 'with', 'as', 'by', 'from', 'you', 'your', 'me', 'my', 'we', 'our', 'do',
  'does', 'did', 'can', 'will', 'not', 'no', 'so', 'if', 'but', 'of',
]);

const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const CJK_CHAR = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]$/;

/**
 * 路径归一：评论分区存的是 `/blog/<slug>`（无尾斜杠）和 `friends`（pathOf → /friends/），
 * 而知识块用的是页面真实地址（/blog/<slug>/、/links/）。
 * 不归一的话「当前页导读」永远匹配不上 —— 这是 2026-12-20 实测踩到的。
 */
function normPage(page?: string): string | undefined {
  if (!page) return undefined;
  let p = page.trim().split(/[?#]/)[0] || '/';
  if (p.length > 1) p = p.replace(/\/+$/, '');
  // 留言板挂在友链页底部；老数据里的 /guestbook/ 也归到友链页
  if (p === '/friends' || p === '/guestbook') p = '/links';
  return p || '/';
}

/** 把文本切成词项（含重复，用于统计 tf）；查询侧也用它再按词项类型加权 */
function rawTokens(text: string): string[] {
  const s = text.toLowerCase();
  const out: string[] = [];

  for (const run of s.match(CJK_RUN) ?? []) {
    const kept = [...run].filter((ch) => !STOP_CHARS.has(ch));
    for (let i = 0; i < kept.length; i++) {
      // 单字兜底（「歌」「书」这类一词问句也能撞上）
      out.push(kept[i]);
      if (i + 1 < kept.length) out.push(kept[i] + kept[i + 1]);
    }
  }
  for (const w of s.match(/[a-z0-9]+/g) ?? []) {
    if (w.length < 2 || LATIN_STOP.has(w)) continue;
    out.push(w);
  }
  return out;
}

function countTokens(tokens: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}

const builtCache = new WeakMap<RagIndex, Built>();

function build(index: RagIndex): Built {
  const hit = builtCache.get(index);
  if (hit) return hit;

  const chunks = index.chunks ?? [];
  const inv = new Map<string, { i: number; tf: number }[]>();
  const lens: number[] = new Array(chunks.length).fill(0);
  const leadByPage = new Map<string, number>();
  let total = 0;

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    if (!c) continue;
    if (c.lead) {
      const k = normPage(c.page) ?? '';
      if (!leadByPage.has(k)) leadByPage.set(k, i);
    }
    // 标题重复两次：标题里的词比正文里同样出现一次更值钱
    const full = `${c.title ?? ''} ${c.title ?? ''} ${c.section ?? ''} ${(c.tags ?? []).join(' ')} ${c.text ?? ''}`;
    const counts = countTokens(rawTokens(full));
    let len = 0;
    for (const [term, tf] of counts) {
      len += tf;
      const list = inv.get(term);
      if (list) list.push({ i, tf });
      else inv.set(term, [{ i, tf }]);
    }
    lens[i] = len;
    total += len;
  }

  const built: Built = {
    inv,
    lens,
    avgLen: chunks.length ? total / chunks.length || 1 : 1,
    leadByPage,
  };
  builtCache.set(index, built);
  return built;
}

export interface ScoredChunk {
  i: number;
  score: number;
}

/** 给所有块打分（降序）。单独导出是为了单测能看见分数、调阈值有依据。 */
export function scoreChunks(index: RagIndex, query: string, page?: string): ScoredChunk[] {
  const built = build(index);
  const chunks = index.chunks ?? [];
  const N = chunks.length;
  if (!N) return [];

  const qCounts = countTokens(rawTokens(query ?? ''));
  if (!qCounts.size) return [];

  const scores = new Float64Array(N);
  for (const [term, cnt] of qCounts) {
    const postings = built.inv.get(term);
    if (!postings || !postings.length) continue;
    const idf = Math.log(1 + (N - postings.length + 0.5) / (postings.length + 0.5));
    // 单字只当弱信号；同词在问句里出现多次最多按 2 次算
    const qw = (CJK_CHAR.test(term) ? 0.22 : 1) * Math.min(cnt, 2);
    for (const p of postings) {
      const dl = built.lens[p.i] || 1;
      const denom = p.tf + K1 * (1 - B + (B * dl) / built.avgLen);
      scores[p.i] += (qw * idf * (p.tf * (K1 + 1))) / denom;
    }
  }

  // 当前页加权：访客就在这篇文章 / 这一页底下，这一页的块更可能是他想问的
  const wantPage = normPage(page);
  if (wantPage) {
    for (let i = 0; i < N; i++) {
      if (scores[i] > 0 && normPage(chunks[i]?.page) === wantPage) scores[i] = scores[i] * 1.25 + 0.7;
    }
  }

  const out: ScoredChunk[] = [];
  for (let i = 0; i < N; i++) if (scores[i] > 0) out.push({ i, score: scores[i] });
  out.sort((a, b) => b.score - a.score);
  return out;
}

const QUESTION_CUE =
  /什么|怎么|怎样|为什么|为啥|哪个|哪里|哪儿|谁|多少|几点|几个|几种|吗|？|\?|是不是|能不能|可不可以|有没有|讲讲|说说|介绍|求推荐|请问|这是|这篇|这站|本站/;

/**
 * 从知识库里取出和 query 最相关的片段，拼成要放进 user 消息的资料块。
 * 没命中就返回空串（调用方当没有资料用，不要硬塞）。
 */
export function buildRagBlock(index: RagIndex, opts: RagOptions): string {
  const query = (opts.query ?? '').trim();
  if (!query || !index?.chunks?.length) return '';

  const built = build(index);
  const chunks = index.chunks;
  const limit = opts.limit ?? 2;
  const maxChars = opts.maxChars ?? 1200;

  const picked: { chunk: RagChunk; score: number }[] = [];
  const seen = new Set<number>();
  const pickedKeys = new Set<string>();
  let limitTotal = limit;

  // ① 当前页导读：优先给，但纯寒暄（「你好」「沙发」）不给，免得她硬往文章上扯
  const wantPage = normPage(opts.page);
  const leadIdx = wantPage ? built.leadByPage.get(wantPage) : undefined;
  const trimmed = query.trim();
  if (leadIdx !== undefined && (QUESTION_CUE.test(trimmed) || trimmed.length >= 5)) {
    seen.add(leadIdx);
    const chunk = chunks[leadIdx];
    if (chunk?.text) {
      picked.push({ chunk, score: LEAD_SCORE });
      pickedKeys.add(`${chunk.title}|${chunk.section ?? ''}`);
      limitTotal = limit + 1;
    }
  }
  const leadIncluded = picked.length > 0;
  // 文章页带了导读后，只从同一篇文章里再挑补充片段：
  // 「这篇文章讲了什么」这种问句会到处命中「文章」二字，别的文章挤进来只会把模型带偏
  const articlePage =
    wantPage && wantPage.startsWith('/blog/') && wantPage !== '/blog' ? wantPage : undefined;

  // ② 词项检索
  const ranked = scoreChunks(index, query, wantPage);
  const top = ranked[0]?.score ?? 0;
  const floor = Math.max(opts.minScore ?? DEFAULT_MIN_SCORE, top * 0.6);
  for (const r of ranked) {
    if (picked.length >= limitTotal) break;
    if (r.score < floor) break;
    if (seen.has(r.i)) continue;
    const chunk = chunks[r.i];
    if (!chunk?.text) continue;
    if (leadIncluded && articlePage && normPage(chunk.page) !== articlePage) continue;
    // 同一小节切出来的连续块不重复占位（只说一次就够，把位置留给别的内容）
    const key = `${chunk.title}|${chunk.section ?? ''}`;
    if (pickedKeys.has(key)) continue;
    seen.add(r.i);
    pickedKeys.add(key);
    picked.push({ chunk, score: r.score });
  }

  if (!picked.length) return '';

  // ③ 按字数上限拼接
  const lines: string[] = [
    '【站内资料（以下是从本站文章与页面里检索到的原文摘录；回答站内问题时以它为准，不相关的就当没看见）】',
  ];
  let used = 0;
  let included = 0;
  for (const { chunk } of picked) {
    const head = `—《${chunk.title}》${chunk.section ? ` · ${chunk.section}` : ''}：`;
    const remain = maxChars - used - head.length;
    if (remain < 30) break;
    const body = chunk.text.length > remain ? `${chunk.text.slice(0, remain - 1)}…` : chunk.text;
    lines.push(head + body);
    used += head.length + body.length;
    included++;
  }
  return included ? lines.join('\n') : '';
}

/** 单测 / 排障用：看某句话命中了哪些块 */
export function debugRag(index: RagIndex, query: string, page?: string, n = 5): { title: string; section: string; score: number; text: string }[] {
  const chunks = index.chunks;
  return scoreChunks(index, query, page)
    .slice(0, n)
    .map(({ i, score }) => ({
      title: chunks[i].title,
      section: chunks[i].section ?? '',
      score: Math.round(score * 100) / 100,
      text: chunks[i].text,
    }));
}
