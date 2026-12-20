// 清吾 · 给小爱（爱弥斯）用的 RAG 知识库索引（构建期生成，运行时是静态 JSON）
//
// 为什么做：小爱在评论区自动回复时，过去只看得到「页面路径 + 访客留言」——
// 访客问站里的事（这篇文章讲什么、友链怎么申请、爱弥斯是谁），她没有依据，
// 只能凭印象编。这个端点把站内文章与数据切成小块，产物是 /rag-index.json；
// Worker 在生成回复前检索最相关的几块塞进上下文（见 worker/src/rag/）。
//
// 为什么不放进 Worker 包：文章、about.json、项目数据都在站点这一侧，
// 跟着站点构建一起生成，后台发新文章后下一次构建索引自动更新，不用再动 Worker。
// Worker 通过 INTERNAL_ORIGIN（nginx 127.0.0.1:8099）来取，不会走公网回环。
//
// 约定（改切块逻辑前先看）：
//   · 每块 text 都过 clean()：去掉 http(s) 链接、邮箱、www.、长数字与敏感词 ——
//     不是因为索引保密，而是小爱的输出闸门（guardAutoReply）会整条拦掉带这些的回复，
//     原文进了资料，模型照抄一句就白回了。日期会转成「2026 年 12 月 20 日」。
//   · 站内事实的来源：文章正文（src/content/blog）、about / projects / links /
//     share / music / gallery 数据、以及人工维护的 src/data/rag-faq.md。
//     改友链规则或页面文案时记得同步 rag-faq.md。
import type { APIRoute } from 'astro';
import { getPublishedPosts } from '../lib/posts';
import { categoryLabel } from '../data/categories';
import { profile, info, emis, uses, timeline } from '../data/about';
import { projects, roadmap } from '../data/projects';
import { friends } from '../data/links';
import { shares } from '../data/share';
import { playlist } from '../data/music';
import { galleryJson } from '../data/gallery-meta';
import faqRaw from '../data/rag-faq.md?raw';

export const prerender = true;

interface RagChunk {
  /** 站内路径，用于「当前页」加权（/blog/xxx/、/about/ …） */
  page: string;
  kind: 'post' | 'page' | 'faq' | 'index';
  /** 文章标题 / 页面名 */
  title: string;
  /** 小节标题（简介、某些 ## 标题） */
  section: string;
  /** 纯文本摘录，已经过 clean() */
  text: string;
  tags?: string[];
  /** 该页的导读块：当前页的导读会优先带上，让回复知道访客在哪个页面 */
  lead?: boolean;
}

const MAX_CHUNK = 380;

/** 段落 → 纯文本：保留文字，去掉 markdown 标记与 HTML 标签 */
function toPlain(md: string): string {
  return md
    .replace(/^\s*(?:import|export)\s.*$/gm, ' ')
    .replace(/^\s*```.*$/gm, ' ')
    .replace(/`{1,3}([^`]*?)`{1,3}/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1 ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, ' ')
    .replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, ' ')
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 给资料块做「输出闸门友好」的清洗。
 *
 * 小爱的自动回复会过 guardAutoReply：链接、裸域名 www.、邮箱、7 位以上数字串、
 * 以及引流词命中任意一条整条回复都不发。资料里带上这些原文，模型照抄一句就会被拦。
 * 所以这里提前处理掉，而不是改闸门（闸门是安全边界，不能松）。
 */
const GUARD_WORDS = /微信号|加我微信|加微信|扫码|二维码|私聊|站内信|联系方式/g;

function clean(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/https?:\/\/(?:www\.)?/gi, '')
    .replace(/\bwww\./gi, '')
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, ' ')
    // 2026-12-20 → 2026 年 12 月 20 日：`(?:\d[\s-]?){7,}` 会把带横线的日期当成电话
    .replace(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g, (_m, y, mo, d) => `${y} 年 ${mo} 月 ${d} 日`)
    .replace(GUARD_WORDS, ' ')
    // 这些是 ERROR_TEXT_RE 会认成「上游报错」的短语（见 admin/ai.ts 的 looksLikeErrorText），
    // 模型从文章里照抄一句就会被当成报错丢掉整条回复 —— 索引里换一种说法
    .replace(/接口调用失败/g, '接口返回失败提示')
    .replace(/服务繁忙/g, '服务忙碌的提示')
    .replace(/\brate[_\s-]?limit\b/gi, '限流')
    .replace(/\binvalid api key\b/gi, '密钥无效')
    .replace(/\binsufficient_quota\b/gi, '配额用完')
    .replace(/配额不足|额度不足/g, '配额用完')
    .replace(/\bunauthorized\b/gi, '未授权')
    .replace(/\btoo many requests\b/gi, '请求太多')
    .replace(/\b(?:internal server error|bad gateway|service unavailable|gateway timeout)\b/gi, '服务出错')
    .replace(/\b(error|error_code|invalid_request_error)\b\s*[:：=]/gi, '$1 为')
    // 内部标记（【友链申请 · 系统实地核查】这类）换成普通括号，免得被 ERROR_TEXT_RE 认出来
    .replace(/【([^】]{0,16})】/g, (_m, inner: string) =>
      /系统|核查|待审|提示词/.test(inner) ? `（${inner}）` : `【${inner}】`,
    )
    .replace(/(?:\+?\d[\s-]?){7,}/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s+([，。；：、！？）])/g, '$1')
    .replace(/（\s+/g, '（')
    .replace(/（\s*）/g, '')
    .replace(/。{2,}/g, '。')
    .replace(/。\s*；/g, '；')
    .replace(/；\s*。/g, '。')
    .replace(/，\s*。/g, '。')
    .trim();
}

/** 长文本按句子切成不超过 max 字的块 */
function pack(text: string, max = MAX_CHUNK): string[] {
  const t = text.trim();
  if (!t) return [];
  if (t.length <= max) return [t];
  const pieces = t
    .split(/(?<=[。！？!?；;])/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  let cur = '';
  for (const p of pieces) {
    if (p.length > max) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      for (let i = 0; i < p.length; i += max - 30) out.push(p.slice(i, i + max - 30).trim());
      continue;
    }
    if (cur && (cur + p).length > max) {
      out.push(cur);
      cur = '';
    }
    cur += p;
  }
  if (cur) out.push(cur);
  return out.filter((s) => s.length >= 8);
}

interface Section {
  heading: string;
  body: string;
}

/** 按 ## / ### 标题拆小节（围栏代码块里的 # 不算） */
function splitSections(md: string): Section[] {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const sections: Section[] = [];
  let heading = '';
  let buf: string[] = [];
  let inFence = false;

  const flush = () => {
    const body = buf.join('\n').trim();
    if (body) sections.push({ heading, body });
    buf = [];
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      buf.push(line);
      continue;
    }
    if (!inFence) {
      const m = line.match(/^(#{2,3})\s+(.+?)\s*#*\s*$/);
      if (m) {
        flush();
        heading = m[2].replace(/[`*_]/g, '').trim();
        continue;
      }
      // 跳过文章 H1（标题已经单独存在 chunk.title 里）
      if (/^#\s+/.test(line)) continue;
    }
    buf.push(line);
  }
  flush();
  return sections;
}

function formatDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export const GET: APIRoute = async () => {
  const posts = await getPublishedPosts();
  const chunks: Omit<RagChunk, 'id'>[] = [];

  const push = (c: Omit<RagChunk, 'id'>) => {
    const text = clean(c.text);
    if (text.length < 6) return;
    const tags = c.tags && c.tags.length ? c.tags : undefined;
    chunks.push({ ...c, text, tags });
  };

  // ——— 1. 文章 ————————————————————————————————————————————————
  for (const post of posts) {
    const page = `/blog/${post.id}/`;
    const d = post.data;
    const sections = splitSections(post.body ?? '');
    const headings = sections.map((s) => s.heading).filter(Boolean);
    const brief = headings.slice(0, 8).map((h) => (h.length > 22 ? `${h.slice(0, 22)}…` : h));

    const leadBits = [
      d.description ?? '',
      d.guide ?? '',
      brief.length ? `文章小节：${brief.join('、')}` : '',
    ].filter(Boolean);
    push({
      page,
      kind: 'post',
      title: d.title,
      section: '简介',
      text: leadBits.join('。'),
      tags: d.tags,
      lead: true,
    });

    for (const sec of sections) {
      for (const piece of pack(toPlain(sec.body))) {
        push({
          page,
          kind: 'post',
          title: d.title,
          section: sec.heading || '正文',
          text: piece,
          tags: d.tags,
        });
      }
    }
  }

  // 文章目录：回答「最近写了什么 / 有哪些文章」时用
  const dirItems = posts.map((p, i) => {
    const d = p.data;
    const date = formatDate(d.pubDate);
    const desc = (d.description ?? '').replace(/[。.]\s*$/, '');
    const tags = d.tags.length ? `，标签：${d.tags.join('、')}` : '';
    return `${i + 1}. 《${d.title}》（${categoryLabel(d.category)}，${date}${tags}）${desc}`;
  });
  if (dirItems.length) {
    const dirText =
      `站内文章列表与最近更新：站内目前有 ${posts.length} 篇文章，按置顶与时间排序，` +
      `最近写了什么、有哪些文章都可以从这里看：${dirItems.join('；')}。`;
    for (const piece of pack(dirText, 520)) {
      push({
        page: '/blog/',
        kind: 'index',
        title: '站内文章列表（最近更新）',
        section: '全部文章',
        text: piece,
      });
    }
  }
  push({
    page: '/blog/',
    kind: 'page',
    title: '文章',
    section: '页面说明',
    text:
      '文章页在 /blog/，按「技术」「记录」分类展示全部文章，可以切换分类筛选；' +
      '每篇文章页都有目录、阅读进度条和评论区。按 Ctrl+K 可以全站搜索文章标题、标签和正文。',
    lead: true,
  });

  // ——— 2. 关于页 ————————————————————————————————————————————————
  push({
    page: '/about/',
    kind: 'page',
    title: '关于清吾',
    section: '清吾是谁',
    text: [profile.tagline, profile.whatWrite, profile.whyBlog, profile.whyName].join(' '),
    lead: true,
  });
  push({
    page: '/about/',
    kind: 'page',
    title: '关于清吾',
    section: '清吾的基本信息',
    text: `${info.map((it) => `${it.label}：${it.value}`).join('；')}。`,
  });
  push({
    page: '/about/',
    kind: 'page',
    title: '关于清吾',
    section: '爱弥斯是谁',
    text: emis.persona.join(' '),
  });
  push({
    page: '/about/',
    kind: 'page',
    title: '关于清吾',
    section: '设备间与技术栈',
    text: `${uses.map((u) => `${u.label}：${u.value}`).join('；')}。`,
  });
  if (timeline.length) {
    push({
      page: '/about/',
      kind: 'page',
      title: '关于清吾',
      section: '站点时间线',
      text: timeline
        .map((t) => `${t.date} ${t.version ? `${t.version} ` : ''}${t.title}：${t.note}`)
        .join('；'),
    });
  }

  // ——— 3. 友链页 ————————————————————————————————————————————————
  push({
    page: '/links/',
    kind: 'page',
    title: '友链',
    section: '页面说明',
    text:
      '友链页展示朋友们的卡片、最近更新与访问状态。页面下方有申请指引（本站信息可以一键复制、三步流程、注意事项），' +
      '再往下是留言板，可以在那里申请友链或留言。申请友链也可以走完整的申请表页面 /links/apply。',
    lead: true,
  });
  // 友链规则、本站友链信息在 src/data/rag-faq.md 里维护（只留一份，避免同一问题召回两段重复资料）
  const wall = friends.filter((f) => f.visible !== false);
  if (wall.length) {
    push({
      page: '/links/',
      kind: 'page',
      title: '友链',
      section: '友链墙上的朋友',
      text: `友链墙目前有 ${wall.length} 位朋友：${wall.map((f) => `${f.name}（${f.intro}）`).join('、')}。`,
    });
  }

  // ——— 4. 项目页 ————————————————————————————————————————————————
  push({
    page: '/projects/',
    kind: 'page',
    title: '项目',
    section: '页面说明',
    text: '项目页记录清吾做过的东西：每个项目有界面、简介、为什么做、最难的地方、结果和关键数字，页面下方还有路线图。',
    lead: true,
  });
  for (const p of projects) {
    const text =
      `${p.name}（${p.year}，${p.kind}）。技术栈：${p.stack.join('、') || '没列'}。` +
      `简介：${p.summary} 为什么做：${p.motivation} 最难的地方：${p.hardest} ` +
      `做成了什么：${p.result} 关键数字：${p.facts.join('、')}。`;
    for (const piece of pack(clean(text), 420)) {
      push({ page: '/projects/', kind: 'page', title: '项目', section: p.name, text: piece });
    }
  }
  if (roadmap.length) {
    push({
      page: '/projects/',
      kind: 'page',
      title: '项目',
      section: '路线图',
      text: roadmap
        .map((r) => `${r.status === 'doing' ? '正在做' : '排上队'}：${r.title}——${r.note}`)
        .join('；'),
    });
  }

  // ——— 5. 音乐馆 ————————————————————————————————————————————————
  push({
    page: '/music/',
    kind: 'page',
    title: '音乐馆',
    section: '页面说明',
    text:
      '音乐馆收录《鸣潮》系列歌曲，配旋转光盘播放器、逐句高亮的歌词、搜索、音量与播放模式；' +
      '页面底部还有可拖动的全局迷你播放器，切换页面也能接着播。',
    lead: true,
  });
  if (playlist.length) {
    const songs = playlist
      .map((s, i) => `${i + 1}.《${s.title}》— ${s.artist}${s.note ? `（${s.note}）` : ''}`)
      .join('；');
    for (const piece of pack(`音乐馆歌单（共 ${playlist.length} 首）：${songs}。`, 520)) {
      push({ page: '/music/', kind: 'page', title: '音乐馆', section: '歌单', text: piece });
    }
  }

  // ——— 6. 分享页 ————————————————————————————————————————————————
  const quotes = shares.filter((s) => s.type === 'quote');
  const links = shares.filter((s) => s.type === 'link');
  push({
    page: '/share/',
    kind: 'page',
    title: '分享',
    section: '页面说明',
    text: '分享页放着清吾收藏的语录与常用网站，每条都带一句备注。',
    lead: true,
  });
  if (quotes.length) {
    push({
      page: '/share/',
      kind: 'page',
      title: '分享',
      section: '收藏的语录',
      text: `分享页收录的语录：${quotes
        .map((q) => `「${q.text}」${q.author ? `——${q.author}` : ''}`)
        .join('；')}。`,
    });
  }
  if (links.length) {
    push({
      page: '/share/',
      kind: 'page',
      title: '分享',
      section: '推荐链接',
      text: `分享页推荐的网站：${links.map((l) => `《${l.title}》${l.note ? `（${l.note}）` : ''}`).join('；')}。`,
    });
  }

  // ——— 7. 画市 ————————————————————————————————————————————————
  push({
    page: '/gallery/',
    kind: 'page',
    title: '画市',
    section: '页面说明',
    text:
      `画市是一面可以往任意方向拖动的图片墙，图库共 ${galleryJson.count} 张图片，每次进来随机挑一批展示，点开可以看大图。` +
      '图片是站长收集整理的，版权归原作者所有，仅作非商业展示。',
    lead: true,
  });

  // ——— 8. 人工维护的站内说明（FAQ）————————————————————————————
  const faqBody = faqRaw.replace(/^---\n[\s\S]*?\n---\n/, '');
  for (const sec of splitSections(faqBody)) {
    if (!sec.heading) continue;
    for (const piece of pack(toPlain(sec.body), MAX_CHUNK)) {
      push({ page: '/faq/', kind: 'faq', title: '站内说明', section: sec.heading, text: piece });
    }
  }

  const payload = {
    version: 1,
    builtAt: new Date().toISOString(),
    chunks,
  };

  return new Response(JSON.stringify(payload), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // 跟 search-index.json 一样：构建期就固定，no-cache + ETag 保证换文章及时生效
      'cache-control': 'public, max-age=0, must-revalidate',
    },
  });
};
