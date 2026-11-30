import { useCallback, useEffect, useMemo, useState } from 'react';
import AdminTop from './AdminTop';
import categories from '../../data/categories.json';

/**
 * 后台 · 文章管理
 *
 * 文章是 `src/content/blog/*.md`，构建期静态导入 —— 所以这里改的不是数据库，
 * 是**仓库里的文件**：保存 = 写盘 + git 提交 + 重新构建（约 40 秒）。
 * 真正落盘的是本机 sidecar（`/data/qingwu-editor/editor.py`），这个组件只调接口。
 *
 * 为什么不做「所见即所得预览」：前台排版是 Astro 构建出来的，预览等于再跑一次站点。
 * 想看成什么样，保存后等构建完直接开 `/blog/<slug>/` 就是了 —— 草稿状态不会进列表。
 */

const API = '/api';

interface PostRow {
  slug: string;
  ext: string;
  title: string;
  pubDate: string;
  category: string;
  draft: boolean;
  pinned: boolean;
  updatedAt: number;
}

interface Draft {
  slug: string;
  title: string;
  pubDate: string;
  category: string;
  tags: string;
  description: string;
  cover: string;
  guide: string;
  draft: boolean;
  pinned: boolean;
  pinOrder: string;
  body: string;
  /** true = 已有文件（改 slug 会变成「另存为新文章」，提示一下） */
  existing: boolean;
}

const CATS: { id: string; label: string }[] = (categories as { categories: { id: string; label: string }[] })
  .categories;

function todayISO(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function blank(): Draft {
  return {
    slug: '',
    title: '',
    pubDate: todayISO(),
    category: CATS[0]?.id ?? 'tech',
    tags: '',
    description: '',
    cover: '',
    guide: '',
    draft: true,
    pinned: false,
    pinOrder: '',
    body: '',
    existing: false,
  };
}

/** 只解析我们自己写的那种 frontmatter：一行一个 `key: value` */
function parse(raw: string, slug: string): Draft {
  const d = blank();
  d.slug = slug;
  d.existing = true;
  if (!raw.startsWith('---')) {
    d.body = raw;
    return d;
  }
  const end = raw.indexOf('\n---', 3);
  const head = end < 0 ? raw.slice(3) : raw.slice(3, end);
  d.body = end < 0 ? '' : raw.slice(end + 4).replace(/^\r?\n/, '');

  for (const line of head.split('\n')) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    let val = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    if (key === 'tags') val = val.replace(/^\[|\]$/g, '').split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean).join(', ');
    switch (key) {
      case 'title': d.title = val; break;
      case 'pubDate': d.pubDate = val.slice(0, 10); break;
      case 'category': d.category = val; break;
      case 'tags': d.tags = val; break;
      case 'description': d.description = val; break;
      case 'cover': d.cover = val; break;
      case 'guide': d.guide = val; break;
      case 'draft': d.draft = val === 'true'; break;
      case 'pinned': d.pinned = val === 'true'; break;
      case 'pinOrder': d.pinOrder = val; break;
      default: break;
    }
  }
  return d;
}

function build(d: Draft): string {
  const lines = ['---', `title: ${JSON.stringify(d.title.trim())}`];
  if (d.description.trim()) lines.push(`description: ${JSON.stringify(d.description.trim())}`);
  if (d.cover.trim()) lines.push(`cover: ${JSON.stringify(d.cover.trim())}`);
  if (d.guide.trim()) lines.push(`guide: ${JSON.stringify(d.guide.trim())}`);
  lines.push(`pubDate: ${d.pubDate}`);
  lines.push(`category: ${d.category}`);
  const tags = d.tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
  lines.push(`tags: [${tags.map((t) => JSON.stringify(t)).join(', ')}]`);
  lines.push(`draft: ${d.draft}`);
  lines.push(`pinned: ${d.pinned}`);
  if (d.pinned && d.pinOrder.trim()) lines.push(`pinOrder: ${Number(d.pinOrder) || 0}`);
  lines.push('---', '', d.body.trim(), '');
  return lines.join('\n');
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    credentials: 'same-origin',
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
    ...init,
  });
  if (r.status === 401) {
    window.location.replace('/admin/');
    throw new Error('unauthorized');
  }
  const d = (await r.json().catch(() => ({}))) as T & { message?: string };
  if (!r.ok || (d as { ok?: boolean }).ok === false) throw new Error(d.message || '操作失败');
  return d;
}

export default function AdminPosts() {
  const [list, setList] = useState<PostRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [toast, setToast] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setErr('');
    try {
      const d = await api<{ posts: PostRow[] }>('/admin/posts');
      setList(d.posts ?? []);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '读取失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const open = async (slug: string) => {
    setBusy(true);
    setErr('');
    try {
      const d = await api<{ slug: string; raw: string }>(`/admin/posts/item?slug=${encodeURIComponent(slug)}`);
      setDraft(parse(d.raw, d.slug));
    } catch (e) {
      setErr(e instanceof Error ? e.message : '读取失败');
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!draft) return;
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(draft.slug)) {
      setErr('slug 只能用小写字母、数字和连字符，且以字母或数字开头');
      return;
    }
    if (!draft.title.trim()) {
      setErr('标题不能空');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const r = await api<{ pushed: boolean; building: boolean }>('/admin/posts/save', {
        method: 'POST',
        body: JSON.stringify({ slug: draft.slug, raw: build(draft) }),
      });
      const wasDraft = draft.draft;
      setToast(
        r.building
          ? wasDraft
            ? '已保存草稿（不生成页面）。要发布就把「草稿」取消再存一次。'
            : '已保存并发布，正在重新生成（约 40 秒）；稍后打开 /blog/' + draft.slug + '/'
          : '已保存，但没能触发生成，稍后手动点一次「重新生成」',
      );
      setDraft(null);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (slug: string) => {
    if (!window.confirm(`把「${slug}」移到 .trash 并重新生成？`)) return;
    setBusy(true);
    try {
      await api('/admin/posts/delete', { method: 'POST', body: JSON.stringify({ slug }) });
      setToast('已删除（文件移到 .trash），正在重新生成');
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  const rebuild = async () => {
    setBusy(true);
    try {
      await api('/admin/posts/build', { method: 'POST', body: '{}' });
      setToast('已请求重新生成（约 40 秒）');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '没能触发生成');
    } finally {
      setBusy(false);
    }
  };

  const cats = useMemo(() => new Map(CATS.map((c) => [c.id, c.label])), []);

  return (
    <>
      <AdminTop active="posts" />
      <main className="q-admin-main">
        <div className="q-admin-head">
          <div>
            <h1>文章</h1>
            <p>
              保存会写进仓库的 <code>src/content/blog/</code> 并提交，然后重新生成站点（约 40 秒）。
              <b>草稿不生成页面</b>——前台看不到，确认无误再取消草稿保存一次。
            </p>
          </div>
          <div className="q-admin-stat-actions">
            <button className="q-admin-btn q-admin-btn--ghost q-admin-btn--sm" type="button" onClick={() => void rebuild()} disabled={busy}>
              重新生成
            </button>
            <button className="q-admin-btn q-admin-btn--sm" type="button" onClick={() => setDraft(blank())} disabled={busy}>
              新建文章
            </button>
          </div>
        </div>

        {err ? <p className="q-admin-error">{err}</p> : null}
        {toast ? <p className="q-admin-saved">{toast}</p> : null}

        {draft ? (
          <section className="q-admin-panel q-admin-stat">
            <header className="q-admin-stat__head">
              <div>
                <h2>{draft.existing ? `编辑：${draft.slug}` : '新文章'}</h2>
                <p>正文支持 Markdown。保存后会提交到仓库并重新构建。</p>
              </div>
            </header>

            <div className="q-admin-settings">
              <div className="q-admin-setting">
                <div className="q-admin-setting__label">
                  <b>标题与地址</b>
                  <span>slug 就是 URL 里的那段，发布后别再改（会变成新文章、旧链接失效）。</span>
                </div>
                <div className="q-admin-setting__ctrl">
                  <div className="q-post-grid">
                    <label>
                      标题
                      <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
                    </label>
                    <label>
                      slug
                      <input
                        value={draft.slug}
                        placeholder="my-new-post"
                        onChange={(e) => setDraft({ ...draft, slug: e.target.value.toLowerCase() })}
                      />
                    </label>
                    <label>
                      日期
                      <input type="date" value={draft.pubDate} onChange={(e) => setDraft({ ...draft, pubDate: e.target.value })} />
                    </label>
                    <label>
                      分类
                      <select value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })}>
                        {CATS.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.label}（{c.id}）
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      标签（逗号分隔）
                      <input value={draft.tags} onChange={(e) => setDraft({ ...draft, tags: e.target.value })} />
                    </label>
                    <label>
                      封面图 URL（可空）
                      <input value={draft.cover} onChange={(e) => setDraft({ ...draft, cover: e.target.value })} />
                    </label>
                  </div>
                </div>
              </div>

              <div className="q-admin-setting">
                <div className="q-admin-setting__label">
                  <b>摘要</b>
                  <span>列表页和分享卡片用这一句。</span>
                </div>
                <div className="q-admin-setting__ctrl">
                  <textarea
                    className="q-post-input"
                    rows={2}
                    value={draft.description}
                    onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  />
                </div>
              </div>

              <div className="q-admin-setting">
                <div className="q-admin-setting__label">
                  <b>状态</b>
                  <span>草稿不进列表；置顶排在最前，pinOrder 越小越靠前。</span>
                </div>
                <div className="q-admin-setting__ctrl q-post-flags">
                  <label>
                    <input type="checkbox" checked={draft.draft} onChange={(e) => setDraft({ ...draft, draft: e.target.checked })} />
                    草稿
                  </label>
                  <label>
                    <input type="checkbox" checked={draft.pinned} onChange={(e) => setDraft({ ...draft, pinned: e.target.checked })} />
                    置顶
                  </label>
                  {draft.pinned && (
                    <label>
                      置顶顺序
                      <input
                        className="q-post-pin"
                        type="number"
                        value={draft.pinOrder}
                        onChange={(e) => setDraft({ ...draft, pinOrder: e.target.value })}
                      />
                    </label>
                  )}
                </div>
              </div>

              <div className="q-admin-setting">
                <div className="q-admin-setting__label">
                  <b>正文</b>
                  <span>Markdown。图片用 <code>![说明](/images/x.webp)</code>。</span>
                </div>
                <div className="q-admin-setting__ctrl">
                  <textarea
                    className="q-post-body"
                    value={draft.body}
                    onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                    spellCheck={false}
                  />
                </div>
              </div>
            </div>

            <p className="q-admin-stat__foot">
              <button className="q-admin-btn q-admin-btn--sm" type="button" onClick={() => void save()} disabled={busy}>
                {busy ? '保存中…' : draft.draft ? '保存草稿' : '保存并发布'}
              </button>
              <button className="q-admin-btn q-admin-btn--ghost q-admin-btn--sm" type="button" onClick={() => setDraft(null)} disabled={busy}>
                取消
              </button>
            </p>
          </section>
        ) : (
          <section className="q-admin-panel q-admin-stat">
            <header className="q-admin-stat__head">
              <div>
                <h2>全部文章</h2>
                <p>{loading ? '读取中…' : `共 ${list.length} 篇（含草稿）`}</p>
              </div>
            </header>

            <ul className="q-post-list">
              {list.map((p) => (
                <li key={p.slug}>
                  <div className="q-post-list__main">
                    <b>{p.title || p.slug}</b>
                    <span>
                      {p.pubDate} · {cats.get(p.category) ?? p.category} · {p.slug}
                    </span>
                  </div>
                  <div className="q-post-list__tags">
                    {p.draft ? <i className="q-post-badge is-draft">草稿</i> : null}
                    {p.pinned ? <i className="q-post-badge is-pin">置顶</i> : null}
                  </div>
                  <div className="q-post-list__acts">
                    <button className="q-admin-btn q-admin-btn--ghost q-admin-btn--sm" type="button" onClick={() => void open(p.slug)} disabled={busy}>
                      编辑
                    </button>
                    <a className="q-admin-btn q-admin-btn--ghost q-admin-btn--sm" href={`/blog/${p.slug}/`} target="_blank" rel="noreferrer">
                      查看
                    </a>
                    <button className="q-admin-btn q-admin-btn--ghost q-admin-btn--sm" type="button" onClick={() => void remove(p.slug)} disabled={busy}>
                      删除
                    </button>
                  </div>
                </li>
              ))}
              {!loading && list.length === 0 ? <li className="q-post-list__empty">还没有文章。</li> : null}
            </ul>
          </section>
        )}
      </main>
    </>
  );
}
