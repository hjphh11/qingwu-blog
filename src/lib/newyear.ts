/**
 * 清吾新春 · 2027 丁未羊年 —— 全站唯一的数据与口径来源。
 *
 * 用在哪：
 *   · Layout.astro 的日期门禁内联脚本（NEWYEAR.start / end 两个时间戳）
 *   · components/festival/NewYearLayer.astro（福签、彩蛋、灯笼吉祥话、爱弥斯台词、入场贺卡）
 *
 * 时间一律按**北京时间（UTC+8）**算，存成 UTC 毫秒时间戳：
 *   · 开启：2027-01-30 00:00（腊月廿三，北方小年；南方小年是次日）
 *   · 正月初一：2027-02-06（丁未羊年）
 *   · 除夕：2027-02-05（那年腊月只有廿九）
 *   · 元宵：2027-02-20；次日 00:00 收起
 * ⚠️ 2027 年没有「大年三十」，文案里别写「年三十」。
 */

export const NEWYEAR = {
  year: 2027,
  zodiac: '丁未羊年',
  /** 2027-01-30 00:00 +08:00 */
  start: Date.UTC(2027, 0, 29, 16, 0, 0),
  /** 2027-02-05 00:00 +08:00（除夕） */
  eve: Date.UTC(2027, 1, 4, 16, 0, 0),
  /** 2027-02-06 00:00 +08:00（正月初一） */
  cny: Date.UTC(2027, 1, 5, 16, 0, 0),
  /** 2027-02-20 00:00 +08:00（元宵） */
  lantern: Date.UTC(2027, 1, 19, 16, 0, 0),
  /** 2027-02-21 00:00 +08:00（收起） */
  end: Date.UTC(2027, 1, 20, 16, 0, 0),
} as const;

export const NY_TZ_OFFSET = 8 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const cnDay = (ts: number) => Math.floor((ts + NY_TZ_OFFSET) / DAY);
const CNY_DAY = cnDay(NEWYEAR.cny);

export const NY_LUNAR_DAYS = [
  '',
  '初一',
  '初二',
  '初三',
  '初四',
  '初五',
  '初六',
  '初七',
  '初八',
  '初九',
  '初十',
  '十一',
  '十二',
  '十三',
  '十四',
  '十五',
] as const;

export type NyPhaseKey = 'preview' | 'before' | 'eve' | 'day1' | 'zheng' | 'lantern' | 'after';

export interface NyPhase {
  key: NyPhaseKey;
  /** 面板顶部那行短句 */
  label: string;
}

/** 当前处在春节的哪一段（预览态 / 年前 / 除夕 / 初一 / 正月 / 元宵 / 已过） */
export function nyPhase(now: number = Date.now()): NyPhase {
  if (now < NEWYEAR.start) {
    const days = Math.max(0, CNY_DAY - cnDay(now));
    return { key: 'preview', label: `新春预览 · 距正月初一还有 ${days} 天` };
  }
  if (now < NEWYEAR.eve) {
    const days = Math.max(1, CNY_DAY - cnDay(now));
    return { key: 'before', label: `年前 · 距正月初一还有 ${days} 天` };
  }
  if (now < NEWYEAR.cny) return { key: 'eve', label: '除夕 · 守岁迎新' };
  if (now < NEWYEAR.end) {
    const d = cnDay(now) - CNY_DAY;
    if (d === 0) return { key: 'day1', label: '正月初一 · 新春快乐' };
    if (now < NEWYEAR.lantern) {
      return { key: 'zheng', label: `正月${NY_LUNAR_DAYS[d + 1] ?? d + 1} · 新春快乐` };
    }
    if (now < NEWYEAR.lantern + DAY) return { key: 'lantern', label: '正月十五 · 元宵快乐' };
    return { key: 'lantern', label: '新春快乐' };
  }
  return { key: 'after', label: '新春已过 · 期待来年' };
}

/** 时间窗内（自动开启） */
export function nyAutoOn(now: number = Date.now()): boolean {
  return now >= NEWYEAR.start && now < NEWYEAR.end;
}

/** localStorage 键（预览与收集进度） */
export const NY_KEY = {
  preview: 'qingwu:newyear',
  slips: 'qingwu:newyear:slips',
  eggs: 'qingwu:newyear:eggs',
  fu: 'qingwu:newyear:fu',
  /** 本次会话里入场贺卡已经自动弹过一次（sessionStorage） */
  blessed: 'qingwu:newyear:blessed',
} as const;

/* ────────────────────────────────────────────────────────────────
   福签（九张，对应九枚爱弥斯表情贴纸）
   token 只认 [a-z0-9_]，贴纸路径统一 /images/emoji/emis/emis_<key>.png（2027-01-02 换成 18 张新贴纸后同步了 key）
   ──────────────────────────────────────────────────────────────── */
export interface NySlip {
  id: string;
  /** 两字签题，盖在签面上的小印 */
  title: string;
  text: string;
  /** 配图文件名（不含扩展名） */
  emoji: string;
}

export const NY_SLIPS: NySlip[] = [
  {
    id: 'wave',
    title: '串门',
    emoji: 'emis_bye',
    text: '拜年去！别只窝在屏幕前，去见见想见的人，当面说一句新年好。',
  },
  {
    id: 'laugh',
    title: '开怀',
    emoji: 'emis_happy',
    text: '新一年，先把眉头松开，再笑一个。爱笑的人运气不会太差——这句是我说的。',
  },
  {
    id: 'wink',
    title: '好运',
    emoji: 'emis_hehe',
    text: '烟火落下来的时候记得许愿。我已经替你眨过眼睛啦，好运归你。',
  },
  {
    id: 'cheer',
    title: '加油',
    emoji: 'emis_cheer',
    text: '去年没做完的事，今年接着做。别怕慢，我陪你一起往前跑。',
  },
  {
    id: 'starry',
    title: '如愿',
    emoji: 'emis_yes',
    text: '把愿望写小一点、写具体一点：一顿热饭，一个好觉，一个想见的人。都会有的。',
  },
  {
    id: 'sing',
    title: '有余',
    emoji: 'emis_yummy',
    text: '年夜饭要吃饱，喜欢的歌要大声唱。愿你岁岁有余，年年有盼。',
  },
  {
    id: 'confused',
    title: '慢来',
    emoji: 'emis_slack',
    text: '想不通的事，就留到开春再想。放假嘛，不用时时刻刻都那么用力。',
  },
  {
    id: 'cry',
    title: '珍重',
    emoji: 'emis_sleepy',
    text: '总有人给你留着灯。记得早点睡，别把眼睛熬得像哭过一样——我懂那种感觉。',
  },
  {
    id: 'angry',
    title: '守岁',
    emoji: 'emis_angry',
    text: '除夕要是还有人偷偷加班，我就叉着腰站到他面前，盯到他放下手机为止。',
  },
];

/* ── 灯笼掉下来的吉祥话（点灯笼彩蛋用） ── */
export interface NyWish {
  word: string;
  line: string;
}

export const NY_LANTERN_WISHES: NyWish[] = [
  { word: '岁岁平安', line: '愿新的一年，你我都平平安安。' },
  { word: '万事顺遂', line: '想做的事，一件一件都做成。' },
  { word: '喜乐常伴', line: '开心的事多一些，烦恼少一些。' },
  { word: '学业有成', line: '读书的、写码的，都顺顺利利。' },
  { word: '灯火长明', line: '小屋的灯，会一直给你留着。' },
  { word: '羊年大吉', line: '丁未年，小羊来报喜啦。' },
];

/* ── 首页点爱弥斯时的台词（每次点一下轮一句） ── */
export const NY_EMIS_HELLO: string[] = [
  '新年好呀！灯笼是我挑的，好看吗？',
  '今年是丁未羊年，小羊要值班啦。',
  '红包？没有红包，只有一封写给你的信。',
  '别光顾着点我呀，福签集齐了吗？',
  '雪落在屋檐上……其实是我路过啦。',
];

/* ────────────────────────────────────────────────────────────────
   全站彩蛋（六件，集齐 = 六福临门）
   id 同时是 localStorage 里的存档键；页面里别改名。
   ──────────────────────────────────────────────────────────────── */
export interface NyEgg {
  id: string;
  title: string;
  hint: string;
  done: string;
}

export const NY_EGGS: NyEgg[] = [
  {
    id: 'lantern',
    title: '灯下许愿',
    hint: '点一下挂在页角的红灯笼',
    done: '灯笼晃了晃，掉下一句吉祥话',
  },
  {
    id: 'fudao',
    title: '福到了',
    hint: '页脚藏着一个「福」字，倒过来才灵',
    done: '「福」倒过来了——福到啦',
  },
  {
    id: 'emis',
    title: '小屋里的她',
    hint: '回首页，轻轻点一下爱弥斯',
    done: '她抬起头，对你说了句新年好',
  },
  {
    id: 'key',
    title: '羊年密语',
    hint: '在键盘上敲出明年的年份',
    done: '四声敲完，小羊从屏幕那头探出头',
  },
  {
    id: 'slips',
    title: '九福签',
    hint: '在福签筒里集齐九张福签',
    done: '九张福签全到齐，福气满满',
  },
  {
    id: 'goat',
    title: '贺卡里的小羊',
    hint: '拆开爱弥斯的新春贺卡，找一只小羊',
    done: '小羊咩了一声，从贺卡角落探出头',
  },
];

export const NY_ALL_DONE = {
  title: '六福临门 · 新春大吉',
  text: '六件彩蛋全被你找到啦！新的一年，愿你所求皆如愿，所行化坦途。',
} as const;

/* ────────────────────────────────────────────────────────────────
   入场贺卡（爱弥斯拿信 + 打开信封看祝福）
   激活时每次会话第一次进入站点自动弹；也可从福签面板的按钮再打开。
   文案改完记得重跑 scripts/newyear-card-font.py（手写字库是按这里裁的）。
   ──────────────────────────────────────────────────────────────── */
export interface NyBless {
  bubble: string;
  bubbleSub: string;
  eyebrow: string;
  title: string;
  to: string;
  lines: string[];
  sign: string;
  date: string;
  seal: string;
  hint: string;
  skip: string;
  ok: string;
  close: string;
  artAlt: string;
  sheepAlt: string;
  panelCta: string;
}

export const NY_BLESS: NyBless = {
  bubble: '新年快乐呀！',
  bubbleSub: '给你留了一张贺卡，拆开看看嘛～',
  eyebrow: '岁次丁未 · 新春贺卡',
  title: '新春快乐',
  to: '给清吾小屋的你',
  lines: [
    '新年快乐呀！',
    '愿你夜里都有灯，饿了有热饭，累了有地方停靠。',
    '愿你认真做的事一件一件有回响，想见的人都能见到。',
    '就算偶尔慢一点也没关系——我会在屋檐下、字里行间，一直守着你。',
  ],
  sign: '爱弥斯',
  date: '丁未年 正月初一',
  seal: '雪绒',
  hint: '点一下信封，拆开贺卡',
  skip: '先不拆，逛逛小屋',
  ok: '收下祝福',
  close: '关闭新春贺卡',
  artAlt: '爱弥斯拿着红包信封，笑着向你拜年',
  sheepAlt: '贺卡角落的小羊',
  panelCta: '拆开爱弥斯的新春贺卡',
};
