/**
 * lyric-float 的渲染进程入口：独立常驻的数据搬运模块，不渲染任何界面。
 *
 * 1.0.0 起不再注册为「歌词样式（visualizer）」：只要模组启用，activate 就常驻运行，
 * 不依赖用户在设置里选中某个样式，也不依赖宿主的 mount 上下文。
 *
 * 数据流（与 main.cjs 的协议，0.3.2 起未变）：
 *   渲染进程 -> 主进程：每 100ms 轮询一次播放状态，内容有变化时通过
 *                        folium.rpc.call('update-data', payload) 发一份完整快照；
 *                        main.cjs 侧对应 api.rpc.handle('update-data', (payload) => ...)。
 *   主进程 -> 渲染进程：main.cjs 用 api.rpc.send('action', { action: 'next' }) 发控制指令；
 *                        这里在 folium.rpc.on('action', ...) 里转成 folium.playback 的调用。
 *
 * payload 形状（主进程按这份结构写接收逻辑，不要改字段名）：
 *   {
 *     playSessionId: string,   // 同一次播放内不变；换歌 / 从 stopped 重新开始时换新的
 *     song: { id, title, artist, album, source } | null,
 *     state: 'playing' | 'paused' | 'stopped',
 *     position: number,        // 秒；读取那一刻的值（不是持续推流，进度条要主进程自己推进）
 *     duration: number,        // 秒；未知时为 0
 *     liked: boolean,
 *     canLike: boolean,
 *     volume: number,          // 0–1
 *     muted: boolean,
 *     loopMode: 'off' | 'all' | 'one',
 *     line: {
 *       index,                 // 当前行下标；-1 表示没有当前行（句间保留上一句时同样是 -1）
 *       text,                  // 没有当前行时保留最近一句；连最近一句都没有时是「等待播放...」
 *       translation: string | null,
 *       romanization: string | null,
 *       startTime: number | null,
 *       endTime: number | null,
 *     },
 *     sentAt: number,          // 1.5.1：这份快照的发送时刻（epoch ms，和主进程 Date.now() 同源）；
 *                              // position 只在这一刻成立，页面推算「现在」必须用它
 *     lineStatus,             // 1.6.7：这一帧「为什么没有可显示的歌词」，页面据此换文案
 *                              //   'ready'    正常有行可显示（line.text 就是该显示的文本）
 *                              //   'upcoming' 有歌词，但还没到第一句（前奏）：页面显示「……」
 *                              //   'loading'  一首歌刚切过来、歌词还在加载：页面仍显示「等待播放...」
 *                              //   'none'     确认这首歌没有歌词：页面显示「此歌曲暂无歌词」
 *     theme: {                 // 宿主没有全局主题读取接口，只有 theme.changed 之后才有值，
 *       name, isDaylight, backgroundColor, primaryColor, accentColor, secondaryColor,
 *       fontStyle, fontStack,  // 否则为 null，由 main.cjs 用默认样式兜底
 *     } | null,
 *   }
 *
 * action 形状（main.cjs 用 api.rpc.send('action', ...) 发来）：
 *   { action: 'next' } | { action: 'prev' } | { action: 'toggle' }
 *   | { action: 'set-volume', volume: 0–1 }
 *   | { action: 'set-loop', mode: 'off' | 'all' | 'one' }
 *   | { action: 'request-sync' }   // 主进程窗口刚打开、错过之前的快照时，强制重发一次
 *
 * 同步策略（1.0.0：完全自主，不再有 mount 路径）：
 *   - folium.every(100ms) 轮询 + 播放/歌词/主题事件即时触发；
 *   - 行号用 folium.playback.getState().position 与 folium.lyrics.getLines() 的
 *     startTime / endTime 自行比对（findApproximateLineIndex）；
 *   - 宿主没有全局歌词时钟，所以用户手动调过的歌词偏移由这里自己补回来
 *     （见下方 readLyricOffsetSeconds 的说明）：手动把歌词延后 5 秒，悬浮窗也延后 5 秒；
 *   - 已知精度差异：预览片段（preview clip）从歌曲中间开始时，播放位置与歌词时钟之间
 *     还差一个片段起点，这一项宿主没有对外暴露，自主路径拿不到，整首播放则没有问题；
 *   - 宿主播放服务（folium.playback 等）由主窗口 App 挂载后才注册：activate 常常比它早，
 *     此时调用会抛 playback-unavailable-in-main-context。这不是故障，所以这里先探测 + 等待，
 *     任何宿主侧异常都在本模块内吞掉，不会被记成「client activate 出错 / 事件出错」。
 *
 * 约定：
 *   - 快照里不含 song.ref：ref 只在当前渲染会话有效，主进程存下来会失效；跨歌用 source + id。
 *   - 真正的悬浮窗由 main.cjs 在 activate 时创建，这里只负责搬数据。
 *   - 句间也带行号（1.5.5）：resolveLineIndex 把「上一句已唱完」解析成那一句的下标，文本仍是上一句；
 *     连上一句都没有（如歌曲还没开始）时才发 index -1 +「等待播放...」。
 *   - 插曲行不是歌词（1.6.8）：宿主给前奏与每个超过 3 秒的停顿插一条 fullText 为六个点的行，
 *     按宿主自己的规则这只是「空隙」——间奏期间继续显示最后一句真正唱过的行，
 *     只有前奏（还没有上一句）才留空，由页面显示「……」。见 resolveLineIndex 的说明。
 *   - 导出窗口里没有播放页：只注册事件也不轮询，直接返回。
 */

const RPC_UPDATE = 'update-data';
const RPC_ACTION = 'action';
const ACTION_REQUEST_SYNC = 'request-sync';
// 1.4.0 悬浮窗显隐（三条都是 main.cjs 那侧登记的同名 RPC / 推送消息）：
//   toggle-widget      点播放条的「词」按钮：主进程取反显隐，返回 {visible}
//   widget-visibility  主进程每次切换后 fire-and-forget 推 {visible}，按钮靠它点亮
//   widget-state       激活时问一次 {visible}，补齐「main 先推、这里后监听」丢掉的首帧
const RPC_TOGGLE_WIDGET = 'toggle-widget';
const RPC_WIDGET_VISIBILITY = 'widget-visibility';
const RPC_WIDGET_STATE = 'widget-state';
// 1.5.0 显示配置：
//   config       把 11 项设置的当前值整份推给 main（main 校验后算窗口高度、再转给页面）
//   toggle-pin   命令面板的「锁定 / 解锁」，和窗口正中那个图钉同一套状态，返回 {pinned}
const RPC_CONFIG = 'config';
// 1.5.1 配置回推：main 的页面每次加载完 / 每次 activate 都发一次这个 action，
// 让 client 立刻把设置整份重推一遍。起因是宿主「重载模组」只重建主进程 entry：
// 文件没变时 clientUrl 不变，client 不会重跑（见 clientLoader 的 reconcile），
// 而配置真源在 client 侧，主进程会一直停在默认值（字号回 38）。
const ACTION_REQUEST_CONFIG = 'request-config';
const RPC_TOGGLE_PIN = 'toggle-pin';
// 1.9.0 反馈闭环：导出诊断日志（主进程写文件并打开文件夹）/ 打开外部链接（反馈 issue）。
const RPC_COLLECT_DIAGNOSTICS = 'collect-diagnostics';
const RPC_OPEN_EXTERNAL = 'open-external';
// 设置分区 id：设置 → 高级 → 模组 → 展开「悬浮窗歌词」。
const SETTINGS_SECTION_ID = 'lyric-float';
// 桌面歌词的字号范围（1.4.2 起就是这个范围，默认 38 不能动）。
const FONT_SIZE_MIN = 20;
const FONT_SIZE_MAX = 50;
const FONT_SIZE_DEFAULT = 38;
// 1.7.5：悬浮窗歌词字号收窄到 20–40（默认 32）—— 窗口尺寸固定，字号再大就只能靠滚动。
const POPUP_FONT_SIZE_MIN = 20;
const POPUP_FONT_SIZE_MAX = 40;
const POPUP_FONT_SIZE_DEFAULT = 32;

// 宿主的所有文案都是语言映射（FoliumLabel = Record<language, string>）：直接传字符串会被
// sanitize 整条丢掉、界面回落到 key 名（1.5.0 踩过），所以统一走这个 helper。
const L = (zh, en) => ({ 'zh-CN': zh, en });

// 20–50 逐级下拉：要的是「一格一字号」，不用滑块（滑块很难精确停在 38）。
const FONT_SIZE_OPTIONS = Array.from({ length: FONT_SIZE_MAX - FONT_SIZE_MIN + 1 }, (_, offset) => {
    const size = FONT_SIZE_MIN + offset;
    return {
        value: String(size),
        label: size === FONT_SIZE_DEFAULT ? L(size + '（默认）', size + ' (default)') : L(String(size), String(size)),
    };
});

// 20–40 逐级下拉：悬浮窗歌词的排版更紧凑，字号档位独立。
const POPUP_FONT_SIZE_OPTIONS = Array.from(
    { length: (POPUP_FONT_SIZE_MAX - POPUP_FONT_SIZE_MIN) / 2 + 1 },
    (_, offset) => {
        const size = POPUP_FONT_SIZE_MIN + offset * 2;
        return {
            value: String(size),
            label: size === POPUP_FONT_SIZE_DEFAULT
                ? L(size + '（默认）', size + ' (default)')
                : L(String(size), String(size)),
        };
    },
);

// ---- 1.7.0：两个歌词形态（桌面歌词 / 悬浮窗歌词）----
// 形态真源在主进程（它才真的在 show/hide 两个窗口）。这里只负责发起切换、点亮按钮。
//   desktop  桌面歌词：1.x 一路的那个固定尺寸窗口（单行/两行，固定 + 局部穿透）
//   window   悬浮窗歌词：可缩放、五行、带完整控制栏的独立窗口
const SURFACE_DESKTOP = 'desktop';
const SURFACE_POPUP = 'window';
//   set-surface            切换形态，参数 'desktop' / 'window'，返回 { ok, surface, code? }
//   surface-changed        主进程每次切换后 fire-and-forget 推 { surface }
//   toggle-desktop-mode    悬浮窗歌词的「桌面（穿透）模式」开关，返回 { desktopMode }
//   desktop-mode           主进程每次切换后推 { desktopMode }
const RPC_SURFACE = 'set-surface';
const RPC_SURFACE_CHANGED = 'surface-changed';
const RPC_TOGGLE_DESKTOP_MODE = 'toggle-desktop-mode';
const RPC_DESKTOP_MODE = 'desktop-mode';
const WAITING_LINE_TEXT = '等待播放...';
// 1.6.7：「这首歌没有歌词」的防抖。宿主刚切歌时 getLines() 会有一小会儿是空数组（歌词还在加载），
// 直接判「没有歌词」会让慢加载的歌先闪一下错误文案。空数组要持续这么久才认定为「确实没有歌词」。
const EMPTY_LYRIC_DEBOUNCE_MS = 1500;
// 1.6.8：宿主的「插曲行」标记。宿主解析歌词时会往数组里塞这种行 —— 前奏一条、每个超过 3 秒的
// 停顿一条（src/utils/lyrics/parserCore.ts 的 attachInterludes），fullText 就是这六个点。
// 它不是要显示的歌词：宿主自己的歌词显示也是先判 isInterludeLine 再当空隙处理
// （src/components/remote/remoteLyricLine.ts：「here that is a gap, never a line to show」）。
// 宿主没有把这个判定开放给模组（folium.d.ts 里没有），只能按这个哨兵值认。
const INTERLUDE_FULL_TEXT = '......';
let showInterlude = true;
const LOOP_MODES = ['off', 'all', 'one'];

// 轮询周期：驱动「句内换行」这类没有事件的状态变化。100ms 足够让换句看起来是即时的，
// 同时靠内容去重把真正的 IPC 频率压到最低（同一行每秒只发一次）。
const POLL_MS = 100;
// 1.5.5：位置跳变阈值（秒）。宿主只在拖动 > 1.5s 时发 playback.seeked，小拖动没有任何通知，
// 而拖动后落在同一句里时去重键也和上一帧完全一样——画面就停在拖动前的状态。
// 每轮轮询拿「上一帧位置 + 这段时间」推算该到哪，偏差超过这个值就当作位置跳变，补发一帧。
// 0.75 秒：正常播放的推算误差只有几十毫秒，而宿主自己的拖动判定是 1.5 秒，这里留一半余量。
const POSITION_JUMP_TOLERANCE_SEC = 0.75;
// 1.6.4：拿去重键判断的那两帧之间超过这么久，就不再做「位置跳变」判断，直接当作内容变化发一帧。
// 起因：播放中同一句内容不变时，client 只在换句时才发帧，两帧间隔常常接近一句的长度（3–5 秒），
// 这段时间里「上一帧位置 + 间隔」必然对不上实际位置，于是把正常播放误判成跳变、每秒多发一帧，
// 主进程那边还会跟着把帧顺序保护的基准每秒重置一次。间隔超过这个值说明去重键本来就挡住了很多帧，
// 此时的偏差不代表跳变，交给换句/拖动自身的信号处理。
const POSITION_GUARD_MAX_GAP_SEC = 1.5;
// ---- 用户歌词偏移（自主路径自己复算） ----
// 宿主主窗口把「已经算上用户偏移」的歌词时钟交给 mount 的 ctx.lyricTime，但没有对外暴露全局
// 歌词时钟；不挂载时只能自己补回来。键名与算法严格照抄宿主源码：
//   · 单曲手动偏移：localStorage 'lyric_timeline_offsets'，JSON map<歌 id, 毫秒>
//     （src/utils/lyrics/lyricOffsetMemory.ts）
//   · 设备级延迟补偿：localStorage 'global_lyric_timeline_offset_ms'，钳在 ±2000ms
//     （src/stores/useLyricSettingsStore.ts）
//   · 实际偏移 = 单曲 + 设备（src/App.tsx effectiveLyricTimelineOffsetMs）
//   · 歌词时钟 = 媒体位置 - 实际偏移 / 1000
//     （src/utils/lyrics/lyricSeekTime.ts 顶部注释：media time + clip start - manual offset）
// 所以手动把歌词延后 5 秒（偏移 +5000ms）时，这里用 position - 5 去找行，悬浮窗同样延后 5 秒。
const LYRIC_OFFSET_STORAGE_KEY = 'lyric_timeline_offsets';
const GLOBAL_LYRIC_OFFSET_STORAGE_KEY = 'global_lyric_timeline_offset_ms';
const GLOBAL_LYRIC_OFFSET_LIMIT_MS = 2000;

// localStorage 里的偏移表只在用户动手调整时才变；按原始字符串缓存，避免每 100ms 重新解析。
let offsetCacheRaw = null;
let offsetCacheMap = {};

const readPerSongOffsetMs = (songId) => {
    if (songId === null || songId === undefined || songId === '') return 0;
    let raw = null;
    try {
        raw = localStorage.getItem(LYRIC_OFFSET_STORAGE_KEY);
    } catch {
        return 0;
    }
    if (raw !== offsetCacheRaw) {
        offsetCacheRaw = raw;
        offsetCacheMap = {};
        if (raw) {
            try {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') offsetCacheMap = parsed;
            } catch {
                // 存储损坏就当作没有偏移：读偏移绝不允许打断同步。
            }
        }
    }
    const value = offsetCacheMap[String(songId)];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
};

const readGlobalOffsetMs = () => {
    try {
        const value = Number(localStorage.getItem(GLOBAL_LYRIC_OFFSET_STORAGE_KEY));
        if (!Number.isFinite(value)) return 0;
        return Math.max(-GLOBAL_LYRIC_OFFSET_LIMIT_MS, Math.min(GLOBAL_LYRIC_OFFSET_LIMIT_MS, value));
    } catch {
        return 0;
    }
};

/** 自主路径要从播放位置里减掉的偏移（秒）：单曲手动偏移 + 设备级延迟补偿。 */
const readLyricOffsetSeconds = (song) => {
    if (!song) return 0;
    return (readPerSongOffsetMs(song.id) + readGlobalOffsetMs()) / 1000;
};

// ---- 排查日志开关（往「设置→开发者→运行日志」里打链路日志；默认关闭，排查时临时改 true） ----
const DEBUG = false;
const debugLog = (...args) => {
    if (DEBUG) console.log(...args);
};

// 模块级日志：只要 client.mjs 被 import 就会打印，用来区分「没加载」和「加载了但没 activate」。
debugLog('[lyric-float] client 模块已求值（client.mjs 被 import）', {
    href: typeof location !== 'undefined' ? location.href.slice(0, 120) : '(无 location)',
});

const clampVolume = (volume) => Math.min(1, Math.max(0, volume));

/** 播放会话 id：同一次播放内不变，主进程可据此判断要不要重置自己的进度。 */
const createPlaySessionId = () =>
    'ps-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

/**
 * 播放会话状态：放在 activate 作用域里复用。
 * 从 stopped 重新开始 / 换歌都算新的播放会话，主进程据此重置进度条。
 */
const createPlaySession = () => ({
    id: createPlaySessionId(),
    songKey: null, // 上次观察到的歌；null 表示还没有基线（首次轮询）
    state: null, // 上次观察到的播放状态
    pendingSongStart: false, // 换歌刚换过 id，接下来那次 stopped -> playing 不再换
});

/** 跨歌标识：source + id；没有 id 时退回 title + artist（ref 不能跨渲染会话）。 */
const getSongKey = (song) => {
    if (!song) return '';
    if (song.id) return (song.source ?? '') + ':' + song.id;
    return 'title:' + song.title + '\n' + song.artist;
};

/** 歌曲信息；ref 不传给主进程（只在当前渲染会话有效）。 */
const readSong = (song) => {
    if (!song) return null;
    return {
        id: song.id,
        title: song.title,
        artist: song.artist,
        album: song.album,
        source: song.source,
    };
};

/**
 * 当前行下标：宿主没有全局歌词时钟，只能用播放位置比对歌词时间。
 * 返回最后一个 startTime <= time 的行下标。两句之间（该句 endTime 已过）也会返回那一句，
 * 不再返回 -1 —— 见 resolveLineIndex 的说明：句间帧必须带着行号，上下游才知道说的哪一句。
 * 歌词按时间递增，但这里不假设顺序，直接全表取 startTime 最大的那一行。
 */
const findApproximateLineIndex = (lines, time) => {
    if (!Array.isArray(lines) || lines.length === 0) return -1;
    let index = -1;
    let latestStart = -Infinity;
    for (let i = 0; i < lines.length; i += 1) {
        const start = lines[i].startTime;
        if (typeof start === 'number' && Number.isFinite(start) && start <= time && start >= latestStart) {
            latestStart = start;
            index = i;
        }
    }
    if (index < 0) return -1;
    const end = lines[index].endTime;
    if (typeof end === 'number' && Number.isFinite(end) && time >= end) return -1;
    return index;
};

/**
 * 这一行是不是宿主塞进来的插曲行（前奏 / 超过 3 秒的停顿）。
 * 它只有时间、没有真正要显示的文本。
 */
const isInterludeLine = (line) => Boolean(line) && line.fullText === INTERLUDE_FULL_TEXT;

/**
 * 最后一句真正唱过的行（1.6.8，对应宿主 remoteLyricLine.ts 的 findLastHeardLine）。
 * 跳过插曲行；time 之后才开始的行不算。句间、插曲期间都停在这一句上。
 */
const findLastRealLineIndex = (lines, time) => {
    if (!Array.isArray(lines) || lines.length === 0) return -1;
    let index = -1;
    let latestStart = -Infinity;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!line || isInterludeLine(line)) continue;
        const start = line.startTime;
        if (typeof start === 'number' && Number.isFinite(start) && start <= time && start >= latestStart) {
            latestStart = start;
            index = i;
        }
    }
    return index;
};

/**
 * 真正要显示的那一行（1.5.5 起按行号解析，1.6.8 起跳过插曲行）。
 * 之前句间帧在 payload 里带的是 index -1 + 上一句的文本，主进程与页面都分辨不出「这一帧说的是哪一句」，
 * 于是同一句会在句间、下一句开始时、往回拖时反复顶掉画面（日志里表现为某一句出现频率明显不对）。
 * 现在统一解析成「有行号的那一行」：
 *   - 该句已唱完（句间）时保留上一句，但 index 仍指向它，让上下游能按时间判断新旧；
 *   - 命中的是插曲行时，说明此刻是前奏或间奏：间奏沿用最后一句真正唱过的行，
 *     前奏没有上一句 → index -1（页面显示「……」）；
 *   - 只有什么都没得显示时才是 index -1。
 */
const resolveLineIndex = (lines, time) => {
    const active = findApproximateLineIndex(lines, time);
    if (active >= 0 && (showInterlude || !isInterludeLine(lines[active]))) return active;
    return findLastRealLineIndex(lines, time);
};

/**
 * 1.7.0：当前句前后各两句（悬浮窗歌词的五行排版用）。
 * 行号是 resolveLineIndex 解析过的那一句的真实下标，所以这里直接从它往上/往下数，
 * 跳过插曲行与空文本——宿主那六个点不是歌词，不参与显示。
 * 返回 `{ before: [上上句, 上句], after: [下句, 下下句] }`，缺失的位置是 null。
 */
const readContext = (lines, lineIndex) => {
    const safeLines = Array.isArray(lines) ? lines : [];
    const textOf = (line, allowInterlude = false) => {
        if (!line || (!allowInterlude && isInterludeLine(line))) return null;
        const text = typeof line.fullText === 'string' ? line.fullText : '';
        return text === '' ? null : {
            text,
            translation: line.translation ?? null,
            romanization: line.romanization ?? null,
        };
    };
    // 1.7.8：滚动歌词要高窗口一屏放十几句，所以额外带一个以当前句为中心的窗口（±20 句）。
    // index 用真实行号，页面靠它判断哪一行是「当前句」；非当前插曲行与空行在这里滤掉。
    const CONTEXT_RADIUS = 20;
    const anchor = lineIndex >= 0 ? lineIndex : 0;
    const windowFrom = Math.max(0, anchor - CONTEXT_RADIUS);
    const windowTo = Math.min(safeLines.length - 1, anchor + CONTEXT_RADIUS);
    const windowLines = [];
    for (let i = windowFrom; i <= windowTo; i += 1) {
        const entry = textOf(safeLines[i], showInterlude && i === lineIndex);
        if (entry) windowLines.push({ index: i, ...entry });
    }
    const withWindow = (value) => ({ ...value, lines: windowLines });
    const collect = (from, step, count) => {
        const out = [];
        let cursor = from;
        while (out.length < count && cursor >= 0 && cursor < safeLines.length) {
            const entry = textOf(safeLines[cursor]);
            if (entry) out.push(entry);
            cursor += step;
        }
        while (out.length < count) out.push(null);
        return out;
    };
    if (lineIndex < 0) {
        return withWindow({ before: [null, null], after: collect(0, 1, 2) });
    }
    // before 需要「从近到远」倒着找：先 -1 再 -2，最终排成 [上上, 上]。
    const back = [];
    let cursor = lineIndex - 1;
    while (back.length < 2 && cursor >= 0) {
        const entry = textOf(safeLines[cursor]);
        if (entry) back.push(entry);
        cursor -= 1;
    }
    while (back.length < 2) back.push(null);
    return withWindow({
        before: [back[1], back[0]],
        after: collect(lineIndex + 1, 1, 2),
    });
};

/**
 * 调用方传进来的 index 已经是 resolveLineIndex 解析过的行号（句间也指向上一句），
 * 只有「什么都没得显示」时才是 -1。
 */
/**
 * 1.8.1 逐字歌词：把宿主的 words 收窄成页面要的最小形状。
 * 宿主保证 `FoliumLine.words` 一定存在（mods/folium.d.ts:136：没有词级时间的行就是「整行一个词」），
 * 所以这里不做 null 特判 —— 词数 < 2 时由页面自行退回整行渲染。
 * 带上 text、startTime 与 endTime（若有音节 syllables 则展开），供平滑渐变扫过效果按词时长插值。
 */
const projectWords = (words, lineEndTime) => {
    if (!Array.isArray(words) || words.length === 0) return null;
    const out = [];
    for (const word of words) {
        if (!word || typeof word.text !== 'string') continue;
        if (Array.isArray(word.syllables) && word.syllables.length > 0) {
            for (const syl of word.syllables) {
                if (!syl || typeof syl.text !== 'string') continue;
                const space = syl.endsWithSpace && !/\s$/u.test(syl.text) ? ' ' : '';
                const start = Number(syl.startTime);
                const end = Number(syl.endTime);
                out.push({
                    text: syl.text + space,
                    startTime: Number.isFinite(start) ? start : 0,
                    endTime: Number.isFinite(end) ? end : null,
                });
            }
            if (/\s$/u.test(word.text) && out.length > 0 && !/\s$/u.test(out[out.length - 1].text)) {
                out[out.length - 1].text += ' ';
            }
        } else {
            const start = Number(word.startTime);
            const end = Number(word.endTime);
            out.push({
                text: word.text,
                startTime: Number.isFinite(start) ? start : 0,
                endTime: Number.isFinite(end) ? end : null,
            });
        }
    }
    if (!out.length) return null;
    const fallbackLineEnd = Number.isFinite(Number(lineEndTime)) ? Number(lineEndTime) : null;
    for (let i = 0; i < out.length; i += 1) {
        const cur = out[i];
        if (cur.endTime === null || cur.endTime <= cur.startTime) {
            const nextStart = i + 1 < out.length ? out[i + 1].startTime : fallbackLineEnd;
            cur.endTime = nextStart !== null && nextStart > cur.startTime ? nextStart : cur.startTime + 0.25;
        }
    }
    return out;
};

const readLine = (folium, lines, index, time) => {
    const safeLines = Array.isArray(lines) ? lines : [];
    const line = index >= 0 ? safeLines[index] : null;
    if (!line) {
        // 没有当前行、也没有最近一句（第一句开始前 / 无歌词）时统一给等待文案；
        // 注意最后一句结束后 resolveLineIndex 仍指向最后一句，不会走到这里。
        return {
            index: -1,
            text: WAITING_LINE_TEXT,
            translation: null,
            romanization: null,
            startTime: null,
            endTime: null,
            words: null,
        };
    }
    return {
        index,
        text: line.fullText,
        translation: line.translation ?? null,
        romanization: line.romanization ?? null,
        startTime: line.startTime,
        endTime: line.endTime,
        // 1.8.1：逐字歌词用。context 里的行不带（±20 句都带会把 payload 撑大几十倍）。
        words: projectWords(line.words, line.endTime),
    };
};

const quoteFontFamily = (name) => {
    const trimmed = String(name || '').trim();
    if (!trimmed) return '';
    if (/^['"].*['"]$/.test(trimmed) || trimmed.includes(',')) return trimmed;
    return "'" + trimmed.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
};

/**
 * 读取 Folia 在 localStorage 中保存的歌词/界面自定义字体（如 {"source":"system","family":"Xiaolai"}）。
 * 优先匹配含 lyric + font 的键，其次匹配其他含 font 且带 family 字段的 JSON 配置。
 */
const readFoliaCustomFont = () => {
    if (typeof localStorage === 'undefined') return '';
    try {
        let fallbackFamily = '';
        for (let i = 0; i < localStorage.length; i += 1) {
            const key = localStorage.key(i);
            if (!key || !/font/i.test(key)) continue;
            const raw = localStorage.getItem(key);
            if (!raw || raw[0] !== '{') continue;
            try {
                const parsed = JSON.parse(raw);
                const family = parsed && typeof parsed.family === 'string' ? parsed.family.trim() : '';
                if (!family) continue;
                if (/lyric/i.test(key)) return quoteFontFamily(family);
                if (!fallbackFamily) fallbackFamily = quoteFontFamily(family);
            } catch (error) {
                // 忽略非 JSON 值
            }
        }
        return fallbackFamily;
    } catch (error) {
        return '';
    }
};

const DOM_FONT_CACHE_MS = 1000;
let cachedDomFontStack = '';
let cachedDomFontAt = 0;

const invalidateDomFontCache = () => {
    cachedDomFontAt = 0;
};

/**
 * 直接从 Folia 主渲染进程读取当前实际生效的字体栈（带 1s 节流缓存，避免 100ms 轮询重复遍历存储与样式）：
 * 1. 先查 localStorage 中 Folia 歌词自定义字体（如小赖字体 Xiaolai）；
 * 2. 再查 :root 字体 CSS 变量（排除 color/size/weight 等非字体族变量）；
 * 3. 最后回退读 body / #root / :root 的计算 font-family。
 */
const readDomFontStack = () => {
    const now = Date.now();
    if (cachedDomFontAt > 0 && now - cachedDomFontAt < DOM_FONT_CACHE_MS) {
        return cachedDomFontStack;
    }
    const customFont = readFoliaCustomFont();
    let domFont = '';
    if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
        const root = document.documentElement;
        const body = document.body;
        if (root && root.style && root.style.length > 0) {
            for (let i = 0; i < root.style.length; i += 1) {
                const prop = root.style[i];
                if (prop && prop.startsWith('--') && /font/i.test(prop) && !/size|weight|style|feature|stretch|variant|color|height|spacing/i.test(prop)) {
                    const val = (root.style.getPropertyValue(prop) || '').trim();
                    if (val && !val.startsWith('#') && !/^\d/.test(val)) {
                        domFont = val;
                        break;
                    }
                }
            }
        }
        if (!domFont && root) {
            const rootStyle = getComputedStyle(root);
            for (const prop of [
                '--lyric-font-family',
                '--lyrics-font-family',
                '--font-lyric',
                '--theme-font-family',
                '--app-font-family',
                '--custom-font-family',
                '--font-family',
            ]) {
                const val = (rootStyle.getPropertyValue(prop) || '').trim();
                if (val && !val.startsWith('#') && !/^\d/.test(val)) {
                    domFont = val;
                    break;
                }
            }
        }
        if (!domFont) {
            for (const el of [body, document.getElementById('root'), root]) {
                if (!el) continue;
                const ff = (getComputedStyle(el).fontFamily || '').trim();
                if (ff) {
                    domFont = ff;
                    break;
                }
            }
        }
    }
    const result = customFont && domFont && !domFont.toLowerCase().includes(customFont.replace(/^['"]|['"]$/g, '').toLowerCase())
        ? customFont + ', ' + domFont
        : (customFont || domFont);
    cachedDomFontStack = result;
    cachedDomFontAt = now;
    return result;
};

const normalizeHexColor = (value) => {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
    if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
        return ('#' + trimmed[1] + trimmed[1] + trimmed[2] + trimmed[2] + trimmed[3] + trimmed[3]).toLowerCase();
    }
    const rgb = trimmed.match(/^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/i);
    if (rgb) {
        const toHex = (n) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0');
        return '#' + toHex(rgb[1]) + toHex(rgb[2]) + toHex(rgb[3]);
    }
    return '';
};

const normalizeWordColors = (list) => {
    if (!Array.isArray(list) || list.length === 0) return [];
    const out = [];
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const word = typeof item.word === 'string' ? item.word.trim() : '';
        const color = normalizeHexColor(item.color);
        if (word && color) out.push({ word, color });
    }
    return out;
};

/**
 * 冷启动尚未收到 theme.changed 时，从 localStorage（custom_dual_theme）与 :root CSS 变量
 * 读取当前主题的 primaryColor / accentColor / secondaryColor / backgroundColor / wordColors。
 */
const readFallbackThemeColors = () => {
    const out = { primaryColor: '', accentColor: '', secondaryColor: '', backgroundColor: '', wordColors: [], isDaylight: false };
    if (typeof localStorage !== 'undefined') {
        try {
            const rawDual = localStorage.getItem('custom_dual_theme');
            if (rawDual && rawDual[0] === '{') {
                const dual = JSON.parse(rawDual);
                const isLight = typeof document !== 'undefined'
                    && (document.documentElement.classList.contains('light')
                        || document.documentElement.dataset.theme === 'light');
                const branch = (isLight ? dual.light : dual.dark) || dual.dark || dual.light;
                if (branch && typeof branch === 'object') {
                    out.primaryColor = normalizeHexColor(branch.primaryColor);
                    out.accentColor = normalizeHexColor(branch.accentColor);
                    out.secondaryColor = normalizeHexColor(branch.secondaryColor);
                    out.backgroundColor = normalizeHexColor(branch.backgroundColor);
                    out.wordColors = normalizeWordColors(branch.wordColors);
                    out.isDaylight = Boolean(isLight);
                }
            }
        } catch (error) {
            // 忽略存储读取异常
        }
    }
    if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
        const root = document.documentElement;
        if (root) {
            const rs = getComputedStyle(root);
            const pick = (props) => {
                for (const p of props) {
                    const hex = normalizeHexColor(rs.getPropertyValue(p));
                    if (hex) return hex;
                }
                return '';
            };
            if (!out.accentColor) out.accentColor = pick(['--theme-accent', '--accent-color', '--color-accent', '--accent', '--primary-accent']);
            if (!out.primaryColor) out.primaryColor = pick(['--theme-primary', '--primary-color', '--color-primary', '--text-primary']);
            if (!out.secondaryColor) out.secondaryColor = pick(['--theme-secondary', '--secondary-color', '--color-secondary', '--text-secondary']);
            if (!out.backgroundColor) out.backgroundColor = pick(['--theme-background', '--background-color', '--bg-primary']);
        }
    }
    return out;
};

/**
 * 主题色与字体；优先合并 Folia 实际渲染字体栈与宿主 resolveFontStack，
 * 并透传主题的 wordColors（情绪词配色表）。已有缓存主题时跳过 DOM/存储兜底扫描。
 */
const readTheme = (folium, theme) => {
    const domStack = readDomFontStack();
    const resolvedStack = theme && folium.theme && typeof folium.theme.resolveFontStack === 'function'
        ? String(folium.theme.resolveFontStack(theme) || '').trim()
        : '';
    const fontStack = domStack
        ? (resolvedStack && !domStack.includes(resolvedStack) ? domStack + ', ' + resolvedStack : domStack)
        : resolvedStack;
    const rawPrimary = normalizeHexColor(theme && theme.primaryColor);
    const rawAccent = normalizeHexColor(theme && theme.accentColor);
    const rawSecondary = normalizeHexColor(theme && theme.secondaryColor);
    const rawBackground = normalizeHexColor(theme && theme.backgroundColor);
    const themeWordColors = normalizeWordColors(theme && theme.wordColors);
    const needFallback = !theme || (!rawPrimary && !rawAccent);
    const fallback = needFallback
        ? readFallbackThemeColors()
        : { primaryColor: '', accentColor: '', secondaryColor: '', backgroundColor: '', wordColors: [], isDaylight: false };
    const primaryColor = rawPrimary || fallback.primaryColor;
    const accentColor = rawAccent || fallback.accentColor;
    const secondaryColor = rawSecondary || fallback.secondaryColor;
    const backgroundColor = rawBackground || fallback.backgroundColor;
    const wordColors = themeWordColors.length > 0 ? themeWordColors : fallback.wordColors;
    if (!theme && !fontStack && !primaryColor && !accentColor && wordColors.length === 0) return null;
    return {
        name: theme ? theme.name : undefined,
        isDaylight: theme ? Boolean(theme.isDaylight) : fallback.isDaylight,
        backgroundColor: backgroundColor || undefined,
        primaryColor: primaryColor || undefined,
        accentColor: accentColor || undefined,
        secondaryColor: secondaryColor || undefined,
        wordColors: wordColors.length > 0 ? wordColors : undefined,
        fontStyle: theme ? theme.fontStyle : undefined,
        fontStack,
    };
};

/** 整份快照：主进程每次都收到完整数据，不用自己合并局部更新。view 由 readView 给出。 */
const buildPayload = (folium, view, playSessionId) => {
    const playback = folium.playback.getState();
    const { volume, muted } = folium.playback.getVolume();
    return {
        playSessionId,
        song: readSong(playback.song),
        state: playback.state,
        position: playback.position,
        duration: playback.duration,
        liked: playback.liked,
        canLike: playback.canLike,
        volume,
        muted,
        loopMode: folium.playback.getLoopMode(),
        line: readLine(folium, view.lines, view.lineIndex, view.time),
        // 1.7.0：前后各两句，悬浮窗歌词的五行排版用；桌面歌词不看这个字段。
        context: readContext(view.lines, view.lineIndex),
        // 1.6.7：页面据此区分「等待播放 / 歌词还在加载 / 这首歌没歌词 / 还没到第一句」。
        lineStatus: view.lineStatus,
        // 1.8.1：用户自己设的歌词偏移（秒）。页面要用它把「媒体位置」折算成「歌词时钟」，
        // 逐字染色比的是歌词时钟（words.startTime 就是歌词时钟，见 mods/folium.d.ts）。
        offsetSec: Number.isFinite(view.offsetSec) ? view.offsetSec : 0,
        theme: readTheme(folium, view.theme),
        // 这份 position 是「什么时候」的位置。页面在配置变化后要用旧快照重渲染，只有靠它才能
        // 把「上次内容变化那一刻的位置」换算成「现在」（见 main.cjs 页面的 positionNowFrom）。
        sentAt: Date.now(),
    };
};

/** 根据当前播放状态决定 playSessionId 要不要换新；每次同步前都会走这里。 */
const refreshPlaySession = (folium, session) => {
    const playback = folium.playback.getState();
    const songKey = getSongKey(playback.song);

    if (session.songKey === null) {
        // 首次观察：只记基线，沿用 activate 里生成的那个 id。
    } else if (songKey !== session.songKey) {
        // 换歌算一次新的播放会话；如果换歌时本来就停着，随后的 playing 不再换第二次。
        session.id = createPlaySessionId();
        session.pendingSongStart = true;
    } else if (playback.state === 'playing' && session.state === 'stopped') {
        // 同一首歌从 stopped 重新开始（单曲循环重播不经过 stopped，不会走到这里）。
        if (session.pendingSongStart) {
            session.pendingSongStart = false;
        } else {
            session.id = createPlaySessionId();
        }
    }

    // 这次播放已经开始，pendingSongStart 只用于抵消换歌边界上的重复换 id。
    if (playback.state === 'playing') session.pendingSongStart = false;

    session.songKey = songKey;
    session.state = playback.state;
};

/** 主进程发来的控制指令；控制后的状态变化会由 playback.* 事件再发一次快照。 */
/** 1.7.11：把失败原因回传给主进程，由悬浮窗歌词页面弹一句提示。 */
const reportPlaybackHint = (folium, text) => {
    try {
        Promise.resolve(folium.rpc.call('playback-hint', { text })).catch(() => {});
    } catch (error) {
        // 提示失败不影响主流程。
    }
};
/**
 * 1.7.12：悬浮窗歌词里的「播放列表」面板由我们自己画，数据来自宿主的播放队列（Folium 1.7 的 playback.getQueue）。
 * 读一页（最多 200 首）就够用：面板只展示列表 + 点击切歌，不做搜索 / 编辑。
 */
const pushPlaylistData = (folium, payload) => {
    try {
        Promise.resolve(folium.rpc.call('playlist-data', payload)).catch(() => {});
    } catch (error) {
        // 主进程没接住就算了，面板会停在「空」。
    }
};

const readPlaylistAndSend = (folium) => {
    try {
        const playback = folium.playback;
        if (!playback || typeof playback.getQueue !== 'function') {
            reportPlaybackHint(folium, '当前 Folia 版本不支持读取播放列表');
            return;
        }
        // 1.8.1：先单独读一次「元信息」，再按当前歌所在位置拉一页。
        // 原来固定 offset:0/limit:200，队列超过 200 首时当前歌根本不在这一页里，
        // 悬浮窗面板也就永远「找不到当前歌曲」。
        const meta = playback.getQueue({ offset: 0, limit: 1 });
        const length = Number(meta && meta.length) || 0;
        const currentIndex = meta && Number.isFinite(meta.currentIndex) ? meta.currentIndex : -1;
        const PAGE = 200;
        const pageOffset = Math.max(0, Math.min(Math.max(0, length - PAGE), (currentIndex >= 0 ? currentIndex : 0) - Math.floor(PAGE / 2)));
        const snapshot = playback.getQueue({ offset: pageOffset, limit: PAGE });
        const items = (snapshot.items || []).map((item) => ({
            index: item.index,
            title: item.song && typeof item.song.title === 'string' ? item.song.title : '',
            artist: item.song && typeof item.song.artist === 'string' ? item.song.artist : '',
        }));
        pushPlaylistData(folium, {
            kind: snapshot.kind || 'queue',
            length: Number(snapshot.length) || items.length,
            currentIndex: Number.isFinite(snapshot.currentIndex) ? snapshot.currentIndex : currentIndex,
            offset: pageOffset,
            items,
        });
    } catch (error) {
        folium.log.warn('[lyric-float] 读取播放列表失败', error);
        reportPlaybackHint(folium, '读取播放列表失败');
    }
};

const playQueueIndex = (folium, index) => {
    const target = Number(index);
    if (!Number.isFinite(target)) return;
    try {
        if (!folium.playback || typeof folium.playback.playQueueItem !== 'function') {
            reportPlaybackHint(folium, '当前 Folia 版本不支持切歌');
            return;
        }
        Promise.resolve(folium.playback.playQueueItem(target)).catch((error) => {
            folium.log.warn('[lyric-float] 切歌失败', error);
            reportPlaybackHint(folium, '切歌失败');
        });
    } catch (error) {
        folium.log.warn('[lyric-float] 切歌失败', error);
    }
};

const handleAction = (folium, message) => {
    if (!message || typeof message !== 'object') {
        folium.log.warn('[lyric-float] 收到无法识别的 action 载荷，已忽略', message);
        return;
    }
    switch (message.action) {
        case 'next':
            folium.playback.next();
            break;
        case 'prev':
            folium.playback.previous();
            break;
        case 'toggle':
            folium.playback.toggle();
            break;
        // 1.9.1：收藏当前歌曲。canLike 为 false（本地文件 / 外部舞台 / 电台）时宿主自己的按钮也是灰的，
        // 所以这里不发请求，直接回一句提示，避免「点了没反应」被当成 bug。
        case 'toggle-like': {
            if (!folium.playback || typeof folium.playback.toggleLike !== 'function') {
                folium.log.warn('[lyric-float] 收藏：当前宿主没有 toggleLike 接口，已跳过');
                reportPlaybackHint(folium, '当前宿主版本不支持收藏');
                break;
            }
            let canLike = true;
            try {
                const playbackState = folium.playback.getState();
                canLike = playbackState && playbackState.canLike === true;
            } catch (error) {
                folium.log.warn('[lyric-float] 收藏：读取 canLike 失败，按可收藏处理', error);
            }
            if (!canLike) {
                folium.log.info('[lyric-float] 收藏：当前歌曲不支持收藏');
                reportPlaybackHint(folium, '当前歌曲不支持收藏');
                break;
            }
            const liked = folium.playback.toggleLike();
            folium.log.info('[lyric-float] 收藏：toggleLike 返回 ' + liked);
            break;
        }
        // 1.9.1：静音开关（set 语义，两个窗口同时点也不会互相抵消）。
        case 'set-muted':
            // 2.0.0：老宿主可能还没有 setMuted，别让一次提示把整条指令链打断。
            if (!folium.playback || typeof folium.playback.setMuted !== 'function') {
                folium.log.warn('[lyric-float] set-muted：当前宿主没有 setMuted 接口，已跳过');
                break;
            }
            folium.playback.setMuted(message.muted !== false);
            break;
        case 'set-volume': {
            // 只接受真正的 number：主进程发来 null / 字符串 / 缺字段时忽略，避免把音量误设成 0。
            const volume = message.volume;
            if (typeof volume !== 'number' || !Number.isFinite(volume)) {
                folium.log.warn('[lyric-float] set-volume 的 volume 必须是有限数字，已忽略', message);
                break;
            }
            folium.playback.setVolume(clampVolume(volume));
            break;
        }
        case 'set-loop':
            if (!LOOP_MODES.includes(message.mode)) {
                folium.log.warn('[lyric-float] set-loop 收到未知循环模式，已忽略', message.mode);
                break;
            }
            folium.playback.setLoopMode(message.mode);
            break;
        case 'open-playlist':
            // 1.7.0：悬浮窗歌词底部的「播放列表」按钮。宿主原生播放面板只能在渲染进程里开，
            // 主进程没有对应 API，所以由这里代劳（folium.ui 是 1.6+ 的 UI 服务）。
            // 1.7.11：每一跳都打日志（主进程 → client → 宿主 UI），真机上能直接看出断在哪一环。
            try {
                if (folium.ui && typeof folium.ui.openPlayerPanel === 'function') {
                    folium.log.info('[lyric-float] 播放列表：client 收到指令，调用 folium.ui.openPlayerPanel');
                    folium.ui.openPlayerPanel();
                    folium.log.info('[lyric-float] 播放列表：openPlayerPanel 调用返回（面板应由宿主主窗口打开）');
                } else {
                    folium.log.warn('[lyric-float] 当前 Folium 没有 folium.ui.openPlayerPanel，无法打开播放面板');
                    reportPlaybackHint(folium, '当前 Folia 版本不支持打开播放列表');
                }
            } catch (error) {
                folium.log.warn('[lyric-float] 打开播放面板失败', error);
                reportPlaybackHint(folium, '打开播放列表失败');
            }
            break;
        case 'playlist-request':
            // 悬浮窗歌词打开播放列表面板：读宿主队列，回传给主进程再转给页面。
            readPlaylistAndSend(folium);
            break;
        case 'play-item':
            // 面板里点某一首：按队列下标切歌（宿主会自己处理越界 / 不可切的情况）。
            playQueueIndex(folium, message.index);
            break;
        default:
            folium.log.warn('[lyric-float] 收到未知 action，已忽略', message.action);
    }
};

/**
 * 同步引擎：activate 级创建一次，靠 folium.every 轮询 + 宿主事件驱动。
 * 没有任何 mount 上下文，行号全部由播放位置与歌词 startTime / endTime 自行比对。
 */
const LAST_THEME_STORAGE_KEY = 'lyric-float:last-theme';

const saveCachedTheme = (theme) => {
    if (!theme || typeof theme !== 'object' || typeof localStorage === 'undefined') return;
    try {
        localStorage.setItem(LAST_THEME_STORAGE_KEY, JSON.stringify({
            name: theme.name,
            isDaylight: Boolean(theme.isDaylight),
            backgroundColor: theme.backgroundColor,
            primaryColor: theme.primaryColor,
            accentColor: theme.accentColor,
            secondaryColor: theme.secondaryColor,
            fontStyle: theme.fontStyle,
            wordColors: Array.isArray(theme.wordColors) ? theme.wordColors : undefined,
        }));
    } catch (error) {
        // 忽略存储写入异常
    }
};

const loadCachedTheme = () => {
    if (typeof localStorage === 'undefined') return null;
    try {
        const raw = localStorage.getItem(LAST_THEME_STORAGE_KEY);
        if (!raw || raw[0] !== '{') return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
        return null;
    }
};

const createSyncEngine = (folium) => {
    const session = createPlaySession();
    let cachedTheme = loadCachedTheme(); // 冷启动/停用重开时先恢复上次生效的完整主题（含 AI 主题与 wordColors）
    let lastSentKey = '';
    let reportedFailure = false;
    // 宿主播放服务由主窗口 App 挂载后才注册（src/mods/runtime/hostActions.ts），激活时往往还没有；
    // 那时调用 folium.playback.* 会抛 playback-unavailable-in-main-context。这不是故障，
    // 所以要探测+等待，且绝不把宿主侧异常抛回激活流程或事件派发。
    let hostReady = false;
    let hostNotReadyLogged = false;
    let reportedSyncError = false;
    // 1.5.1：设置分区注册后挂上来（pushNow 不受 60ms 防抖约束）。request-config 靠它重推配置。
    let settingsPusher = null;
    // 1.5.5：上一份快照里的播放位置与会话号，用来发现「位置突然跳变」——拖进度条时用。
    let lastSentPosition = null;
    let lastSentSession = null;
    let lastSyncAt = 0;
    // 1.6.7：歌词为空时的防抖起点。记录「从什么时候开始、哪一首歌的歌词是空的」，
    // 换歌或歌词回来都要重新计时，避免慢加载的歌先闪一下「暂无歌词」。
    let emptyLyricSince = 0;
    let emptyLyricSongKey = null;

    // rpc 是 Folium 1.7 才有的：老宿主上别让整个模组因为取不到成员而挂掉。
    const canReport = Boolean(folium.rpc && typeof folium.rpc.call === 'function');
    const canReceiveActions = canReport && typeof folium.rpc.on === 'function';

    /** 宿主播放服务是否已经注册；抛错只代表「还没就绪」，不是故障。 */
    const probeHostReady = () => {
        try {
            folium.playback.getState();
            return true;
        } catch {
            return false;
        }
    };

    /**
     * 这一帧「为什么没有可显示的歌词」（1.6.7）。页面只用它换文案，不参与任何判断。
     *   - 有歌词但还没到第一句（前奏 / 第一句之前）：'upcoming' → 页面显示「……」
     *   - 歌词数组为空：刚切歌时先当 'loading'（空数组持续不到防抖时长），
     *     超过 EMPTY_LYRIC_DEBOUNCE_MS 仍为空才认定 'none'（这首歌确实没有歌词）
     *   - 其余都是 'ready'
     */
    const readLineStatus = (playback, lines, lineIndex) => {
        if (lines.length > 0) return lineIndex >= 0 ? 'ready' : 'upcoming';
        const now = Date.now();
        const songKey = playback.song ? getSongKey(playback.song) : '';
        if (emptyLyricSongKey !== songKey || emptyLyricSince === 0) {
            emptyLyricSongKey = songKey;
            emptyLyricSince = now;
        }
        // 没歌可播（没选中歌 / 已停止）时不谈「没有歌词」，那是「等待播放」的语义。
        if (!playback.song) return 'ready';
        return now - emptyLyricSince >= EMPTY_LYRIC_DEBOUNCE_MS ? 'none' : 'loading';
    };

    /**
     * 当前视图：全部来自全局 API。
     * 行号 = 播放位置 - 用户歌词偏移，再与歌词 startTime / endTime 比对。
     */
    const readView = () => {
        const playback = folium.playback.getState();
        const lines = (folium.lyrics && typeof folium.lyrics.getLines === 'function')
            ? (folium.lyrics.getLines() || [])
            : [];
        const offsetSec = readLyricOffsetSeconds(playback.song);
        const lyricTime = playback.position - offsetSec;
        const lineIndex = resolveLineIndex(lines, lyricTime);
        // 歌词回来了就把防抖计时清零，下一首从零开始算。
        if (lines.length > 0) {
            emptyLyricSince = 0;
            emptyLyricSongKey = null;
        }
        return {
            lines,
            lineIndex,
            lineStatus: readLineStatus(playback, lines, lineIndex),
            time: lyricTime,
            offsetSec,
            theme: cachedTheme,
        };
    };

    const syncData = (force = false) => {
        if (!canReport) return;
        try {
            if (!hostReady) {
                hostReady = probeHostReady();
                if (!hostReady) {
                    if (!hostNotReadyLogged) {
                        hostNotReadyLogged = true;
                        debugLog('[lyric-float] 宿主播放服务还没注册，先跳过这一帧（轮询会自动重试）');
                    }
                    return;
                }
                hostNotReadyLogged = false;
                // 补发激活时被跳过的那一帧，并让主进程拿到当前状态。
                force = true;
                debugLog('[lyric-float] 宿主播放服务已就绪');
            }

            refreshPlaySession(folium, session);
            const view = readView();
            const payload = buildPayload(folium, view, session.id);

            // 一次变化可能同时触发多个监听；内容相同的快照不必重复发（request-sync 强制重发）。
            // position 每 100ms 都在变但不值得持续推流（主进程自己推进进度条），所以去重时把它固定掉。
            // 1.5.3：sentAt 同理——它是「这份快照是什么时候的」，每次都不一样；不固定的话去重键永远不同，
            // 快照就会每 100ms 全量重发一次（控制台刷屏、页面每帧重渲染）。
            const key = JSON.stringify(payload, (name, value) => (name === 'position' || name === 'sentAt' ? 0 : value));
            // 1.5.5：内容没变也要看一眼位置对不对得上。
            // 宿主只在拖动幅度 > 1.5s 时才发 playback.seeked（src/mods/runtime/hostBridge.ts 的 SEEK_JUMP_SEC），
            // 小拖动完全没通知；而拖动后停在「同一句」里时去重键也完全一样，画面就停在拖动前的状态。
            // 这里按「上一帧位置 + 这段时间本该走过的时间」推算现在该到哪，偏太多了就当作位置跳变补发一帧。
            // 往前拖、往回拖都要补；是否采纳由主进程按播放状态判断。
            // 播放中位置才会自己往前走：暂停/不在播放时前后两帧位置理应相同，任何偏差都是拖动。
            const now = Date.now();
            const gapSec = lastSyncAt ? Math.max(0, (now - lastSyncAt) / 1000) : 0;
            const guardActive = lastSyncAt > 0 && gapSec <= POSITION_GUARD_MAX_GAP_SEC;
            const stepSec = payload.state === 'playing' ? gapSec : 0;
            const expectedPosition = lastSentPosition === null ? null : lastSentPosition + stepSec;
            const drifted = guardActive
                && lastSentSession === payload.playSessionId
                && expectedPosition !== null
                && Math.abs(payload.position - expectedPosition) > POSITION_JUMP_TOLERANCE_SEC;
            lastSyncAt = now;
            if (!force && key === lastSentKey && !drifted) {
                // 1.6.4：被去重挡掉的帧也要更新两条基准：
                //   · lastSyncAt 必须每帧都更新，否则它和 lastSentPosition 不是同一份快照的一对，
                //     间隔被算成 3–5 秒 → 必然误判跳变（之前每秒多发一帧就是这个）；
                //   · lastSentPosition 跟着「内容没变」的那一帧走 —— 位置只是往前挪一点，不影响
                //     「突然跳变」的判断；拖动之后位置不再变时，这里还能把基准拉回真实值，不会一直误报。
                lastSentPosition = payload.position;
                lastSentSession = payload.playSessionId;
                return;
            }
            lastSentKey = key;
            lastSentPosition = payload.position;
            lastSentSession = payload.playSessionId;

            if (DEBUG) {
                debugLog('[lyric-float] syncData 发送', {
                    force,
                    drifted,
                    state: payload.state,
                    title: payload.song && payload.song.title,
                    line: payload.line.text,
                    // 自己减掉的用户偏移（秒）。
                    offset: view.offsetSec,
                    session: payload.playSessionId,
                });
            }

            folium.rpc
                .call(RPC_UPDATE, payload)
                .then(() => {
                    reportedFailure = false;
                    reportedSyncError = false;
                })
                .catch((error) => {
                    // main.cjs 还没注册 update-data（rpc-not-found）或窗口还没就绪时这里会失败：
                    // 清掉去重键，让下一次轮询/事件自动重试；失败提示只报一次，免得刷日志。
                    lastSentKey = '';
                    if (reportedFailure) return;
                    reportedFailure = true;
                    console.error('[lyric-float] update-data 发送失败', error);
                    folium.log.warn(
                        '[lyric-float] 发送 update-data 失败，确认 main.cjs 已注册 api.rpc.handle("update-data", ...)；下一次轮询会自动重试',
                        error,
                    );
                });
        } catch (error) {
            // 宿主服务在运行中也可能临时不可用（窗口切换、导出上下文等）：吞掉异常、退回「未就绪」，
            // 下一轮轮询重新探测。抛出去会被宿主记成一次模组故障，而这里其实只是时序问题。
            hostReady = false;
            lastSentKey = '';
            if (reportedSyncError) return;
            reportedSyncError = true;
            debugLog('[lyric-float] 本次快照读取失败，稍后自动重试', error && error.message);
            folium.log.warn('[lyric-float] 读取播放状态失败（会自动重试）', error);
        }
    };

    /** request-sync 需要绕过内容去重强制重发，其余指令交给 handleAction。 */
    const handleActionMessage = (message) => {
        debugLog('[lyric-float] 收到 action', message);
        try {
            if (message && typeof message === 'object' && message.action === ACTION_REQUEST_SYNC) {
                syncData(true);
                return;
            }
            if (message && typeof message === 'object' && message.action === ACTION_REQUEST_CONFIG) {
                // 主进程入口重建 / 页面重载后要的是配置，不是快照；设置分区还没注册时说明
                // 本次 activate 里接下来会自己 pushNow 一次，这里什么也不用做。
                if (settingsPusher) settingsPusher();
                return;
            }
            handleAction(folium, message);
        } catch (error) {
            // 按钮可能在宿主播放服务注册之前就被点下来：记一条警告即可，不能把异常抛回 rpc 派发。
            folium.log.warn('[lyric-float] 执行 action 失败（宿主可能还没就绪）', message, error);
        }
    };

    /** 订阅播放 / 歌词 / 主题事件；返回统一可退订的数组。 */
    const attachListeners = () => {
        const disposers = [
            folium.events.on('playback.songChanged', () => syncData()),
            folium.events.on('playback.stateChanged', () => syncData()),
            folium.events.on('playback.volumeChanged', () => syncData()),
            folium.events.on('playback.loopModeChanged', () => syncData()),
            folium.events.on('playback.likeChanged', () => syncData()),
            folium.events.on('playback.seeked', () => syncData()),
            // 歌词异步到达 / 重新解析：没有 mount 上下文，必须靠这个事件刷新当前行。
            folium.events.on('lyrics.loaded', () => syncData()),
            folium.events.on('theme.changed', (event) => {
                const theme = event && event.theme;
                invalidateDomFontCache();
                if (theme) {
                    cachedTheme = theme;
                    saveCachedTheme(theme);
                }
                syncData();
            }),
        ];
        // 按键监听只在这里注册一次：不管播放器用哪种歌词样式，悬浮窗的按钮都有效。
        if (canReceiveActions) disposers.push(folium.rpc.on(RPC_ACTION, handleActionMessage));
        return disposers;
    };

    return {
        syncData,
        attachListeners,
        canReport,
        canReceiveActions,
        /** 设置分区注册后调用：挂上「立刻重推配置」的入口。 */
        setSettingsPusher: (pusher) => {
            settingsPusher = typeof pusher === 'function' ? pusher : null;
        },
    };
};

/**
 * 1.0.0 起本模组不再注册 visualizer，旧版本留在 localStorage 里的
 * `visualizer_mode = mod:my-lyric-widget:lyric-widget`（旧 id，见 2026-11-10 改名）已经指向不存在的样式。
 * 宿主在启动时已经把无效值回退成内置样式，但设置面板会提示「属于某个模组」；
 * 这里只清掉「指向本模组」的那一条，其他值一律不碰。
 */
const clearStaleVisualizerSelection = (folium) => {
    try {
        const saved = localStorage.getItem('visualizer_mode');
        if (!saved || !saved.startsWith('mod:' + folium.modId + ':')) return;
        localStorage.removeItem('visualizer_mode');
        debugLog('[lyric-float] 已清除旧的歌词样式选择（不再需要选中本模组）', saved);
    } catch {
        // localStorage 不可用时不影响同步。
    }
};

// ---- 播放条上的模组按钮（1.4.0 起；1.7.0 扩成三颗）----
// 播放条右侧挂一排 22px 圆形小按钮，造型跟随宿主 currentColor：
//   「词」 显示 / 隐藏当前形态的歌词窗口（隐藏后模组仍在跑，靠它叫回来）
//   「窗」 切换形态：桌面歌词 ↔ 悬浮窗歌词
//   「透」 悬浮窗歌词的桌面（点击穿透）模式开关——开启后窗口整块不接收鼠标，这里是唯一出口，
//          所以它必须留在播放条上（命令面板 / 全局快捷键是第二条路径）。
const PROGRESS_BUTTON_STYLE_ID = 'lyric-float-progress-style';
const PROGRESS_BUTTON_CLASS = 'lyric-float-btn';
const progressButtonHtml = (text) =>
    '<button type="button" class="' + PROGRESS_BUTTON_CLASS + '" data-on="false" aria-pressed="false">' +
    '<span aria-hidden="true">' + text + '</span></button>';
const PROGRESS_BUTTON_CSS = `
.lyric-float-btn {
    all: unset;
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    font-size: 12px;
    font-weight: 600;
    line-height: 1;
    cursor: pointer;
    color: inherit;
    /* 1.9.0：常态 0.4 → 0.7 —— 全市场样本里我们最暗（enhanced-remote-widget 0.75、more-progress-buttons 0.7），
       太暗会让新用户找不到这个开关；开启状态仍然完全不透明，对比度足够。 */
    opacity: 0.7;
    transition: opacity 0.18s ease, background-color 0.18s ease;
}
.lyric-float-btn:hover {
    opacity: 0.8;
    background-color: color-mix(in srgb, currentColor 12%, transparent);
}
.lyric-float-btn[data-on="true"] {
    opacity: 1;
    background-color: color-mix(in srgb, currentColor 18%, transparent);
}
.lyric-float-btn:focus-visible {
    opacity: 1;
    outline: 2px solid color-mix(in srgb, currentColor 45%, transparent);
    outline-offset: 1px;
}
`;

/**
 * 注册一颗播放条按钮。返回 `{ setActive, dispose }`；宿主没有 progressButtons 时返回 null。
 * 按钮「亮 / 灭」的真源在主进程（它才是真的在切窗口、切形态、切穿透），这里只负责画和转发点击。
 */
const registerProgressButton = (folium, options) => {
    const { id, text, order, titleOf, onClick } = options;
    const progressButtons = folium.registries && folium.registries.progressButtons;
    if (!progressButtons || typeof progressButtons.register !== 'function') {
        folium.log.warn('[lyric-float] 当前 Folium 没有 progressButtons 注册表，播放条按钮不可用（需要 1.4+）');
        return null;
    }
    let button = null;
    let styleNode = null;
    let active = false;

    const paint = () => {
        if (!button) return;
        button.dataset.on = active ? 'true' : 'false';
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
        button.title = typeof titleOf === 'function' ? titleOf(active) : text;
    };

    const def = {
        id,
        slot: 'progress.trailing',
        // 同 order 时宿主按 id 排序，所以三颗按钮的顺序是稳定的：词(480) → 窗(481) → 透(482)。
        order,
        // 进度条收起（迷你 / 歌词页折叠）时跟着消失，别在只剩一条细线的地方挤按钮。
        hideWhenCollapsed: true,
        mount(container) {
            // 播放条在宿主自己的 ShadowRoot 里：样式必须注入按钮所在的 root，挂到 document.head 不生效。
            const root = container.getRootNode && container.getRootNode();
            const styleHost = root && root.nodeType === 11 && root.head ? root.head : root;
            if (styleHost && typeof styleHost.querySelector === 'function') {
                styleNode = styleHost.querySelector('#' + PROGRESS_BUTTON_STYLE_ID);
            }
            if (!styleNode) {
                styleNode = document.createElement('style');
                styleNode.id = PROGRESS_BUTTON_STYLE_ID;
                styleNode.textContent = PROGRESS_BUTTON_CSS;
                if (styleHost && typeof styleHost.appendChild === 'function') styleHost.appendChild(styleNode);
            }
            container.innerHTML = progressButtonHtml(text);
            button = container.querySelector('.' + PROGRESS_BUTTON_CLASS);
            paint();
            if (!button) return undefined;
            const onClickHandler = () => {
                // 不在本地翻转：点击只转发给主进程，亮的与灭的都以它返回的真值为准，
                // 免得两个窗口 / 命令面板同时改状态时按钮和实际不一致。
                Promise.resolve(onClick())
                    .then((next) => {
                        if (typeof next === 'boolean') {
                            active = next;
                            paint();
                        }
                    })
                    .catch((error) => {
                        folium.log.warn('[lyric-float] 播放条按钮操作失败', error);
                    });
            };
            button.addEventListener('click', onClickHandler);
            // cleanup 用 mount 时这个局部节点：dispose() 会先把 button 置 null 再等 React 卸载，
            // 直接碰外层 button 会读到 null（停用/重载模组时宿主报一次模组故障）。
            const mountedButton = button;
            return () => {
                mountedButton.removeEventListener('click', onClickHandler);
                if (button === mountedButton) button = null;
            };
        },
    };

    let handle = null;
    try {
        handle = progressButtons.register(def);
    } catch (error) {
        // id 重复（模组热重载时旧条目还没被宿主清掉）之类的注册错误：按钮没了不该拖垮数据同步。
        folium.log.warn('[lyric-float] 注册播放条按钮失败：' + id, error);
        return null;
    }

    return {
        setActive(next) {
            const value = next === true;
            if (value === active) return;
            active = value;
            paint();
        },
        dispose() {
            try {
                if (handle && typeof handle.unregister === 'function') handle.unregister();
            } catch (error) {
                folium.log.warn('[lyric-float] 注销播放条按钮失败', error);
            }
            styleNode = null;
            button = null;
        },
    };
};

/**
 * 1.7.0：播放条按钮（只保留「词」）+ 显隐状态订阅。
 * 形态切换（桌面歌词 / 悬浮窗歌词）改成两侧窗口里的按钮自己的事：
 * 桌面歌词窗口的固定键左边有一颗「窗」图标键，悬浮窗歌词窗口里也有一颗切回键，
 * 都走 main.cjs 的 `set-surface` / `toggle-surface`，播放条不再重复放按钮。
 * 状态以主进程为准：激活时问一次 widget-state，之后靠推送消息更新。
 */
const registerProgressButtons = (folium) => {
    const callMain = (method, ...args) => Promise.resolve(folium.rpc.call(method, ...args));
    const state = { visible: true };

    const widgetButton = registerProgressButton(folium, {
        id: 'lyric-float-toggle',
        text: '词',
        order: 480,
        titleOf: (active) => (active ? '隐藏歌词窗口（模组仍在运行）' : '显示歌词窗口'),
        onClick: async () => {
            const result = await callMain(RPC_TOGGLE_WIDGET);
            if (result && typeof result.visible === 'boolean') state.visible = result.visible;
            updateButtons();
            return state.visible;
        },
    });

    const updateButtons = () => {
        if (widgetButton) widgetButton.setActive(state.visible);
    };

    const disposers = [];
    if (typeof folium.rpc.on === 'function') {
        try {
            // main 的推送是 fire-and-forget，激活首帧可能早于这里注册监听，所以下面还要主动问一次。
            disposers.push(
                folium.rpc.on(RPC_WIDGET_VISIBILITY, (message) => {
                    state.visible = !message || message.visible !== false;
                    updateButtons();
                }),
            );
        } catch (error) {
            folium.log.warn('[lyric-float] 订阅歌词窗口状态失败', error);
        }
    }
    Promise.resolve(callMain(RPC_WIDGET_STATE))
        .then((initial) => {
            if (!initial || typeof initial !== 'object') return;
            if (typeof initial.visible === 'boolean') state.visible = initial.visible;
            updateButtons();
        })
        .catch((error) => {
            // 宿主没登记 widget-state（不该发生）时保持默认状态，不影响数据同步。
            folium.log.warn('[lyric-float] 读取歌词窗口状态失败', error);
        });

    updateButtons();

    return {
        dispose() {
            for (const dispose of disposers) {
                try {
                    dispose();
                } catch (error) {
                    // 宿主已经整体回收过，忽略。
                }
            }
            if (widgetButton) widgetButton.dispose();
        },
    };
};

/**
 * 1.5.0：模组设置表单（设置 → 高级 → 模组 → 展开「悬浮窗歌词」）。
 *
 * 设置值由宿主持久化（FoliumSettingAccess 读写宿主参数存储），这里只做三件事：
 * 声明表单、读值、把值推给 main.cjs。窗口高度和 CSS 变量都在主进程/窗口页面里算，
 * client 不持有第二份真相，避免两边各存一份后互相覆盖。
 * defaultValue 必须与 main.cjs 的 DEFAULT_CONFIG 一致（默认观感 = 1.4.2）。
 */
const buildSettingsSection = () => ({
    id: SETTINGS_SECTION_ID,
    label: L('歌词浮岛', 'Lyric Float'),
    description: L(
        '所有设置只影响这个悬浮歌词窗口，不影响播放器本身的歌词样式。',
        'These settings only affect the floating lyric window, not the player itself.',
    ),
    settings: [
        {
            key: 'fontSize',
            type: 'select',
            label: L('桌面歌词字号', 'Desktop lyric font size'),
            description: L(
                '调大：窗口跟着变高、歌词更醒目；调小：更省桌面空间。窗口高度由字号决定，歌词始终贴住窗口底部留白。',
                'Bigger grows the window and makes the lyric stand out; smaller saves desktop space. Window height follows the size.',
            ),
            group: L('桌面歌词', 'Desktop lyric'),
            defaultValue: String(FONT_SIZE_DEFAULT),
            options: FONT_SIZE_OPTIONS,
        },
        {
            key: 'lyricColor',
            type: 'color',
            label: L('桌面歌词颜色', 'Desktop lyric color'),
            description: L(
                '原文和译文都用这个颜色。深色壁纸配浅色（默认白），浅色壁纸配深色；和壁纸太接近会看不清。',
                'Used by both the line and its translation. Light on dark wallpaper (white by default), dark on light; too close to the wallpaper reads poorly.',
            ),
            group: L('桌面歌词', 'Desktop lyric'),
            defaultValue: '#ffffff',
        },
        {
            key: 'popupFontSize',
            type: 'select',
            label: L('悬浮窗歌词字号', 'Popup lyric font size'),
            description: L(
                '20–40 像素。只影响悬浮窗；字号不随窗口缩放 —— 把窗口拉宽只是每行多放几个字，仍放不下就横向滚动，不会自动变小。',
                '20-40 px, popup only. The size never follows the window: widening shows more characters per line, and anything longer scrolls instead of shrinking.',
            ),
            group: L('悬浮窗歌词', 'Popup lyric'),
            defaultValue: String(POPUP_FONT_SIZE_DEFAULT),
            options: POPUP_FONT_SIZE_OPTIONS,
        },
        {
            key: 'popupColor',
            type: 'color',
            label: L('悬浮窗歌词当前句颜色', 'Popup current line color'),
            description: L(
                '只给悬浮窗当前句整句着色，不做逐字。开了逐字染色时，这句的译文行会跟着用同色渐亮。',
                'Colors the whole current line in the popup; no per-word coloring. With word-by-word on, the translation fades in with the same color.',
            ),
            group: L('悬浮窗歌词', 'Popup lyric'),
            defaultValue: '#eaf6ff',
        },
        {
            key: 'followThemeColor',
            type: 'boolean',
            label: L('歌词颜色跟随主题', 'Follow theme color'),
            description: L(
                '开启后桌面歌词、悬浮窗歌词及已唱高亮色自动跟随当前 Folia 主题配色；关闭则使用自定义颜色。',
                'Automatically follows the active Folia theme colors for lyric text and sung highlights; turn off to use custom colors.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: true,
        },
        {
            key: 'emotionColoring',
            type: 'boolean',
            label: L('情绪词配色过渡', 'Emotion word color transitions'),
            description: L(
                '开启后使用当前 Folia 主题自带的情绪词配色（wordColors）高亮对应词语，与播放器主舞台保持一致。',
                'Highlights matching lyric words using the active Folia theme wordColors palette, matching the main player stage.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: true,
        },
        {
            key: 'emotionCharMatch',
            type: 'boolean',
            label: L('逐字包含匹配情绪词', 'Per-character emotion word matching'),
            description: L(
                '开启后除整词匹配外，当主题 wordColors 中任意词包含当前中日韩单字时也会高亮该字（对应 Classic / Partita / Cadenza 风格）；关闭则仅做整词精确匹配（对应 Monet / Lattice / Pendolo 等舞台）。',
                'Also highlights a CJK character whenever any theme wordColors entry contains it (Classic/Partita/Cadenza style); turn off for exact whole-word matching only (Monet/Lattice/Pendolo style).',
            ),
            group: L('通用', 'Shared'),
            defaultValue: true,
        },
        {
            key: 'karaoke',
            type: 'boolean',
            label: L('逐字染色', 'Word-by-word coloring'),
            description: L(
                '开启后逐字染色：唱到的字换成「已唱字颜色」。只有带逐字时间轴的歌词看得出效果，普通 LRC 一行一个时间，看起来仍整行变色；译文行会整行跟着渐亮。',
                'Colors words as they are sung. Only lyrics with per-word timing show it; plain LRC still changes the whole line at once. The translation line fades in with the line.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: false,
        },
        {
            key: 'karaokeSmooth',
            type: 'boolean',
            label: L('逐字平滑过渡', 'Smooth word transition'),
            description: L(
                '开启后每个字按演唱时长从左到右柔和渐变扫过；关闭则恢复为一个字一个字直接切换。',
                'Sweeps each word smoothly from left to right over its duration instead of snapping word by word.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: true,
        },
        {
            key: 'showInterlude',
            type: 'boolean',
            label: L('显示间奏省略号', 'Show interlude ellipsis'),
            description: L(
                '开启后在前奏和较长间奏等待阶段显示省略号（......）；关闭则在间奏期间继续停留在上一句歌词。',
                'Shows the waiting ellipsis (......) during intros and interludes; turn off to hold the previous lyric line instead.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: true,
        },
        {
            key: 'sungColor',
            type: 'color',
            label: L('已唱字颜色', 'Sung word color'),
            description: L(
                '已唱到的字用这个颜色。和「桌面歌词颜色」「悬浮窗当前句颜色」要有明显差别，否则看不出唱到哪；太接近时主进程会在日志里提示对比度偏低。',
                'Sung words use this color. Keep it clearly different from the lyric color, otherwise progress is invisible; the main process notes a low contrast warning in the log.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: '#7dd3fc',
        },
        {
            key: 'unsungOpacity',
            type: 'number',
            label: L('未唱字透明度', 'Unsung word opacity'),
            description: L(
                '0.2–1。越小，还没唱到的字越淡、进度对比越强；1 表示未唱字完全不透明。',
                '0.2-1. Lower makes unsung words fainter and the progress contrast stronger; 1 keeps them fully opaque.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: 0.55,
            min: 0.2,
            max: 1,
            step: 0.05,
        },
        {
            key: 'fontMode',
            type: 'select',
            label: L('字体来源', 'Font source'),
            description: L(
                '「系统无衬线」和播放器界面一致；「跟随主题」用当前主题解析出的字体栈，某些主题会换成衬线字体（换了主题窗口里的字会跟着变）。',
                '"System" matches the player UI; "Theme" uses the current theme font stack, so some themes switch to a serif face and the window text follows.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: 'system',
            options: [
                { value: 'system', label: L('系统无衬线（默认）', 'System sans-serif (default)') },
                { value: 'theme', label: L('跟随主题字体', 'Follow theme font') },
            ],
        },
        {
            key: 'surface',
            type: 'select',
            label: L('底色', 'Background'),
            description: L(
                '只在鼠标移到窗口上、且未锁定时出现；锁定（穿透）时不铺底色。想让歌词完全压在桌面上，选「不显示底色」。',
                'Shown only while the pointer is over the window and it is unlocked. Choose "No background" to keep the lyric fully transparent on the desktop.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: 'auto',
            options: [
                { value: 'auto', label: L('深色（默认，透明度可调）', 'Dark (default)') },
                { value: 'dark', label: L('深色（更实）', 'Dark, more opaque') },
                { value: 'light', label: L('浅色毛玻璃', 'Light frosted') },
                { value: 'transparent', label: L('不显示底色', 'No background') },
            ],
        },
        {
            key: 'surfaceOpacity',
            type: 'number',
            label: L('底色不透明度', 'Background opacity'),
            description: L(
                '仅深色底色生效，0.2–1.0。壁纸很花时调高更好读；想透出壁纸就调低。',
                'Dark backgrounds only, 0.2-1.0. Raise it on busy wallpapers, lower it to let the wallpaper show through.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: 0.58,
            min: 0.2,
            max: 1,
            step: 0.05,
        },
        {
            key: 'radius',
            type: 'number',
            label: L('窗口圆角', 'Window radius'),
            description: L(
                '0–28 像素；0 是直角。只改这个窗口自己的圆角，不动系统窗口的圆角。',
                '0-28 px; 0 is square. Changes this window\'s corners only, not the system window rounding.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: 16,
            min: 0,
            max: 28,
            step: 1,
        },
        {
            key: 'border',
            type: 'boolean',
            label: L('显示细描边', 'Show hairline border'),
            description: L(
                '悬停时窗口外那一圈细描边。关掉更干净，但在花壁纸上不太容易看出窗口边界。',
                'The hairline outline while hovering. Off looks cleaner, but the window edge is harder to spot on busy wallpapers.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: true,
        },
        {
            key: 'backdrop',
            type: 'boolean',
            label: L('歌词底衬', 'Lyric backdrop'),
            description: L(
                '在歌词块后面垫一层半透明黑，壁纸很花时更容易读。',
                'Adds a translucent dark plate behind the lyric for busy wallpapers.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: false,
        },
        {
            key: 'pausedDim',
            type: 'boolean',
            label: L('暂停时整体变淡', 'Dim while paused'),
            description: L(
                '暂停时整块歌词变半透明，一眼能看出「歌停了」；播放中不受影响。',
                'Makes the lyric translucent while paused so a stopped player is obvious; playback is unaffected.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: false,
        },
        {
            key: 'fullClickThrough',
            type: 'boolean',
            label: L('完全鼠标穿透', 'Full mouse click-through'),
            description: L(
                '开启后桌面歌词与悬浮窗歌词均完全穿透鼠标，且悬停时不显示「取消锁定 / 退出穿透」按钮；可在设置或命令面板中关闭。',
                'Makes both desktop and popup lyrics fully click-through and hides the unlock/exit button on hover; turn off in settings or the command palette.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: false,
        },
        {
            key: 'autoFullClickThroughOnFullscreen',
            type: 'boolean',
            label: L('全屏应用时自动完全穿透', 'Auto full click-through in fullscreen apps'),
            description: L(
                '检测到其他应用（游戏、浏览器/视频全屏等，排除 Folia 自身）处于全屏状态时，自动开启完全鼠标穿透；退出全屏后自动恢复。',
                'Automatically enables full mouse click-through while another app (game, browser/video fullscreen, excluding Folia itself) is fullscreen, and restores when it exits.',
            ),
            group: L('通用', 'Shared'),
            defaultValue: false,
        },
        // 1.8.4：1.7.14 的「全屏窗口下保持置顶」开关已取消 —— 桌面歌词 / 悬浮窗现在恒定置顶，
        // 每秒重申一次（见 main.cjs 的 reassertTopmost）。留着开关只会让人以为关掉还能退出置顶层。
        {
            key: 'marquee',
            type: 'boolean',
            label: L('长句滚动', 'Scroll long lines'),
            description: L(
                '桌面歌词专用：放不下的长句横向滚过去，速度跟着这一句剩余时间走。关掉时超长句用省略号截断。悬浮窗歌词始终按同样的规则滚动。',
                'Desktop lyric only: long lines scroll, paced by the remaining time of the line. Off truncates them with an ellipsis. The popup lyric always scrolls by the same rule.',
            ),
            group: L('桌面歌词', 'Desktop lyric'),
            defaultValue: true,
        },
        {
            key: 'hideWhenFoliaFocused',
            type: 'boolean',
            label: L('Folia 在前台时自动隐藏', 'Auto-hide when Folia is focused'),
            description: L(
                '桌面歌词专用：Folia 主窗口处于前台焦点时自动隐藏桌面歌词，切到其他应用或最小化后自动恢复显示。',
                'Desktop lyric only: automatically hides the desktop lyric while Folia is in the foreground, and restores it when you switch away or minimize Folia.',
            ),
            group: L('桌面歌词', 'Desktop lyric'),
            defaultValue: false,
        },
    ],
});

/**
 * 读当前设置并收窄成 main.cjs 认识的配置对象（三段结构：shared / desktop / window）。
 * 读不到（注册表没给 handle / 宿主老版本）时返回 null，调用方跳过推送。
 */
const readConfigFromHandle = (handle) => {
    if (!handle || !handle.settings || typeof handle.settings.get !== 'function') return null;
    let values;
    try {
        values = handle.settings.get() || {};
    } catch (error) {
        debugLog('[lyric-float] 读取模组设置失败', error);
        return null;
    }
    const toNumber = (value, fallback) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : fallback;
    };
    return {
        shared: {
            fontSize: toNumber(values.fontSize, FONT_SIZE_DEFAULT),
            popupFontSize: toNumber(values.popupFontSize, POPUP_FONT_SIZE_DEFAULT),
            // 颜色交给 main.cjs 的 normalizeConfig 校验（只认 #rrggbb），这里原样透传。
            popupColor: typeof values.popupColor === 'string' ? values.popupColor : '#eaf6ff',
            lyricColor: typeof values.lyricColor === 'string' ? values.lyricColor : '#ffffff',
            fontMode: values.fontMode,
            surface: values.surface,
            surfaceOpacity: toNumber(values.surfaceOpacity, 0.58),
            radius: toNumber(values.radius, 16),
            // 布尔项没写过时是 undefined，按「默认开」处理；只有明确 false 才算关。
            border: values.border !== false,
            pausedDim: values.pausedDim === true,
            backdrop: values.backdrop === true,
            fullClickThrough: values.fullClickThrough === true,
            autoFullClickThroughOnFullscreen: values.autoFullClickThroughOnFullscreen === true,
            // 1.8.1 逐字染色：默认关，只有明确 true 才开；平滑过渡与主题色/情绪词默认开，只有明确 false 才关。
            followThemeColor: values.followThemeColor !== false,
            emotionColoring: values.emotionColoring !== false,
            emotionCharMatch: values.emotionCharMatch !== false,
            karaoke: values.karaoke === true,
            karaokeSmooth: values.karaokeSmooth !== false,
            showInterlude: values.showInterlude !== false,
            sungColor: typeof values.sungColor === 'string' ? values.sungColor : '#7dd3fc',
            unsungOpacity: toNumber(values.unsungOpacity, 0.55),
        },
        desktop: {
            marquee: values.marquee === true,
            hideWhenFoliaFocused: values.hideWhenFoliaFocused === true,
        },
        window: {},
    };
};

/**
 * 注册设置表单，并在每次改动后把配置推给主进程。
 * 返回值里的 push 也用于激活时的首帧下发（此时宿主可能还没恢复完设置值）。
 */
const registerSettingsSection = (folium, onLocalChange) => {
    const registry = folium.registries && folium.registries.settingsSections;
    if (!registry || typeof registry.register !== 'function') {
        debugLog('[lyric-float] 当前 Folium 没有 settingsSections 注册表，跳过设置表单');
        return null;
    }
    const section = buildSettingsSection();
    // 连续操作（拖不透明度输入框、连点字号）会一次刷出很多 onChange：逐条推给主进程的话，
    // 主进程会连着 setSize / 重发配置，窗口跟着抖。这里合并成「最后一次为准」，60ms 后推一次。
    let pushTimer = null;
    const pushNow = () => {
        const config = readConfigFromHandle(handle);
        if (!config) return;
        const nextInterlude = config.shared.showInterlude !== false;
        const interludeChanged = nextInterlude !== showInterlude;
        showInterlude = nextInterlude;
        if (interludeChanged && typeof onLocalChange === 'function') onLocalChange();
        if (!folium.rpc || typeof folium.rpc.call !== 'function') return;
        try {
            // 主进程会做一次 normalizeConfig，坏值在那里回落默认，这里不重复校验。
            Promise.resolve(folium.rpc.call(RPC_CONFIG, config)).catch((error) => {
                folium.log.warn('[lyric-float] 下发显示配置失败', error);
            });
        } catch (error) {
            folium.log.warn('[lyric-float] 下发显示配置失败', error);
        }
    };
    const push = () => {
        if (pushTimer) clearTimeout(pushTimer);
        pushTimer = setTimeout(() => {
            pushTimer = null;
            pushNow();
        }, 60);
    };
    let handle = null;
    try {
        handle = registry.register({
            id: section.id,
            label: section.label,
            description: section.description,
            settings: section.settings,
        });
    } catch (error) {
        // 注册失败不影响悬浮窗本身，只是没有设置界面（样式走默认）。
        folium.log.warn('[lyric-float] 注册模组设置失败（悬浮窗仍用默认样式）', error);
        return null;
    }
    let offChange = null;
    try {
        if (handle && handle.settings && typeof handle.settings.onChange === 'function') {
            offChange = handle.settings.onChange(() => push());
        }
    } catch (error) {
        folium.log.warn('[lyric-float] 订阅模组设置变化失败', error);
    }
    // 激活即下发一次（不走防抖）：宿主重启后会恢复设置值，窗口不能停在默认 38px 上。
    pushNow();
    return {
        handle,
        push,
        // 1.5.1：main 的 request-config 走这里——绕开 60ms 防抖立刻推一次。
        pushNow,
        dispose: () => {
            if (pushTimer) {
                clearTimeout(pushTimer);
                pushTimer = null;
            }
            if (offChange) {
                try {
                    offChange();
                } catch (error) {
                    // 宿主已经整体回收过，忽略。
                }
                offChange = null;
            }
            try {
                if (handle && typeof handle.unregister === 'function') handle.unregister();
            } catch (error) {
                // 同上。
            }
            handle = null;
        },
    };
};

/**
 * 1.5.0：命令面板入口（模组页同一块 surface 上也能直接跑）。
 * 全局快捷键是 Folium 1.7+ 才支持的字段，老宿主上只注册命令本身。
 */
const registerWidgetCommands = (folium, settings) => {
    const registry = folium.registries && folium.registries.commands;
    if (!registry || typeof registry.register !== 'function') {
        debugLog('[lyric-float] 当前 Folium 没有 commands 注册表，跳过命令');
        return [];
    }
    const minor = (folium.host && folium.host.folium && folium.host.folium.minor) || 0;
    const handles = [];
    // 返回 Promise 而不是吞掉失败：命令面板会 await run，失败能显示在卡片上，而不是假装成功。
    const callMain = (method, payload) => {
        try {
            return Promise.resolve(folium.rpc.call(method, payload));
        } catch (error) {
            folium.log.warn('[lyric-float] 执行命令失败', error);
            return Promise.reject(error);
        }
    };
    // 字号 ±1：直接改宿主里的设置值，onChange 会带着新配置推给主进程并触发窗口重算。
    const stepFontSize = (delta) => {
        if (!settings || !settings.handle || !settings.handle.settings) return undefined;
        const current = readConfigFromHandle(settings.handle);
        if (!current) return undefined;
        const currentSize = Math.round(current.shared.fontSize);
        const next = Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, currentSize + delta));
        if (next === currentSize) return undefined;
        try {
            // 桌面歌词的字号是 select，写字符串；悬浮窗字号是 number，命令先只动桌面歌词这一项。
            return settings.handle.settings.set({ fontSize: String(next) });
        } catch (error) {
            folium.log.warn('[lyric-float] 调整字号失败', error);
            return Promise.reject(error);
        }
    };
    const add = (definition) => {
        try {
            const registered = registry.register(minor >= 7 ? { ...definition, globalShortcut: true } : definition);
            if (registered) handles.push(registered);
        } catch (error) {
            folium.log.warn('[lyric-float] 注册命令失败', error);
        }
    };
    add({
        id: 'lyric-float-toggle',
        label: L('桌面歌词：显示 / 隐藏', 'Floating lyrics: show / hide'),
        description: L('和播放控制条上的「词」按钮同一个开关。', 'Same switch as the 词 button on the player bar.'),
        keywords: ['歌词', '桌面歌词', '悬浮窗', 'widget', 'lyric'],
        run: () => callMain(RPC_TOGGLE_WIDGET),
    });
    add({
        id: 'lyric-float-pin',
        label: L('歌词窗口：锁定 / 解锁位置', 'Lyric window: lock / unlock'),
        description: L('和窗口正中那个图钉按钮同一套状态。', 'Same state as the pin button in the window.'),
        keywords: ['歌词', '锁定', '固定', 'pin', 'lock'],
        run: () => callMain(RPC_TOGGLE_PIN),
    });
    // 1.7.0：形态切换与桌面（穿透）模式。穿透开启后窗口不接收鼠标，命令面板 / 这里是唯一出口，
    // 所以 minor >= 7 时顺带挂全局快捷键（见下面的 add）。
    add({
        id: 'lyric-float-surface',
        label: L('歌词窗口：切换桌面歌词 / 悬浮窗歌词', 'Lyric window: switch desktop / popup'),
        description: L(
            '和播放控制条上的「窗」按钮同一个切换。',
            'Same switch as the 窗 button on the player bar.',
        ),
        keywords: ['歌词', '悬浮窗', '桌面歌词', '形态', 'switch', 'surface'],
        run: async () => {
            const current = await callMain(RPC_WIDGET_STATE).catch(() => null);
            const surface = current && current.surface === SURFACE_POPUP ? SURFACE_DESKTOP : SURFACE_POPUP;
            return callMain(RPC_SURFACE, surface);
        },
    });
    add({
        id: 'lyric-float-desktop-mode',
        label: L('歌词窗口：桌面模式（点击穿透）', 'Lyric window: desktop mode (click-through)'),
        description: L(
            '隐藏所有控件并让鼠标穿透；再执行一次退出。',
            'Hides all controls and lets clicks pass through; run again to exit.',
        ),
        keywords: ['歌词', '穿透', '桌面模式', 'desktop', 'click-through'],
        run: () => callMain(RPC_TOGGLE_DESKTOP_MODE),
    });
    add({
        id: 'lyric-float-full-passthrough',
        label: L('歌词窗口：切换完全鼠标穿透', 'Lyric window: toggle full click-through'),
        description: L(
            '完全穿透鼠标且隐藏「取消锁定 / 退出穿透」按钮；再执行一次关闭。',
            'Full mouse click-through with unlock/exit buttons hidden; run again to turn off.',
        ),
        keywords: ['歌词', '穿透', '完全穿透', '鼠标穿透', 'passthrough', 'click-through'],
        run: () => {
            if (!settings || !settings.handle || !settings.handle.settings) return undefined;
            const current = readConfigFromHandle(settings.handle);
            const next = !(current && current.shared && current.shared.fullClickThrough === true);
            try {
                return settings.handle.settings.set({ fullClickThrough: next });
            } catch (error) {
                folium.log.warn('[lyric-float] 切换完全鼠标穿透失败', error);
                return Promise.reject(error);
            }
        },
    });
    add({
        id: 'lyric-float-font-up',
        label: L('桌面歌词：字号 +1', 'Floating lyrics: font size +1'),
        keywords: ['歌词', '字号', '字体大小'],
        run: () => stepFontSize(1),
    });
    add({
        id: 'lyric-float-font-down',
        label: L('桌面歌词：字号 -1', 'Floating lyrics: font size -1'),
        keywords: ['歌词', '字号', '字体大小'],
        run: () => stepFontSize(-1),
    });
    // 1.9.0 反馈闭环（对齐 wallpaper-engine-bg 的做法：导出日志 + 带环境去开 issue）。
    //   导出诊断：主进程收集「模组版本 / 宿主版本 / 当前设置 / 今日日志尾部」写成一个 txt 并打开文件夹；
    //   反馈问题：把环境信息预填进 GitHub issue 正文，现象与截图由用户自己补。
    const toast = (text, type) => {
        try {
            if (folium.ui && typeof folium.ui.toast === 'function') {
                folium.ui.toast(text, { type, durationMs: 6000 });
            }
        } catch (error) {
            folium.log.warn('[lyric-float] 提示显示失败', error);
        }
    };
    add({
        id: 'lyric-float-diagnostics',
        label: L('歌词浮岛：导出诊断日志', 'Lyric Float: export diagnostics'),
        description: L(
            '把版本、设置和今天日志的尾部写成一个 txt 文件并打开所在文件夹；遇到问题时把这个文件一起发出去。',
            'Writes versions, settings and today\'s log tail into a txt file and opens its folder; share that file when reporting a problem.',
        ),
        keywords: ['歌词', '诊断', '日志', '反馈', 'diagnostics', 'log', 'report'],
        run: async () => {
            const result = await callMain(RPC_COLLECT_DIAGNOSTICS, {
                folium: (folium.host && folium.host.folium) || null,
                context: folium.env && folium.env.context,
            }).catch(() => null);
            if (result && result.ok) {
                toast(L('诊断日志已导出：' + result.path, 'Diagnostics exported: ' + result.path), 'success');
                // 命令面板的摘要只认字符串 / { outputPath } / { message }，见 folium.d.ts。
                return { outputPath: result.path };
            }
            const reason = (result && result.error) || '未知原因';
            toast(L('导出失败：' + reason, 'Export failed: ' + reason), 'error');
            return { message: L('导出失败：' + reason, 'Export failed: ' + reason) };
        },
    });
    add({
        id: 'lyric-float-report',
        label: L('歌词浮岛：反馈问题', 'Lyric Float: report a problem'),
        description: L(
            '打开 GitHub 的 issue 页面，环境信息已经填好，你只需要写现象（能附截图更好）。',
            'Opens the GitHub issue page with the environment prefilled; just describe what happened (a screenshot helps).',
        ),
        keywords: ['歌词', '反馈', '问题', 'bug', 'issue', 'report'],
        run: async () => {
            const modVersion = (folium.manifest && folium.manifest.version) || '';
            const foliumVersion = folium.host && folium.host.folium
                ? `${folium.host.folium.major}.${folium.host.folium.minor}.${folium.host.folium.patch}`
                : 'unknown';
            const body = [
                '**现象 / What happened**',
                '',
                '',
                '**复现步骤 / Steps**',
                '1. ',
                '',
                '**环境 / Environment**',
                `- 歌词浮岛 / Lyric Float: ${modVersion || 'unknown'}`,
                `- Folium: ${foliumVersion}`,
                `- 系统 / OS: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown'}`,
                '',
                '**补充 / Extra**',
                '如果方便，请把「歌词浮岛：导出诊断日志」生成的 txt 一起拖进来。',
            ].join('\n');
            const url = 'https://github.com/GUDUYUNI99/lyric-float/issues/new'
                + '?title=' + encodeURIComponent('[Bug] ')
                + '&body=' + encodeURIComponent(body);
            const result = await callMain(RPC_OPEN_EXTERNAL, { url }).catch(() => null);
            if (result && result.ok) {
                toast(L('已打开反馈页面，请描述现象并拖入截图', 'Issue page opened; add what happened and a screenshot'), 'info');
                return L('已打开反馈页面', 'Issue page opened');
            }
            const reason = (result && result.error) || '未知原因';
            toast(L('打开失败：' + reason, 'Open failed: ' + reason), 'error');
            return { message: L('打开失败：' + reason, 'Open failed: ' + reason) };
        },
    });
    return handles;
};

export default function activate(folium) {
    debugLog('[lyric-float] client activate', {
        modId: folium.modId,
        context: folium.env.context,
        folium: folium.host && folium.host.folium,
        hasCall: !!(folium.rpc && folium.rpc.call),
        hasOn: !!(folium.rpc && folium.rpc.on),
        hasEvery: typeof folium.every === 'function',
        hasLyrics: !!(folium.lyrics && typeof folium.lyrics.getLines === 'function'),
        // 旧版本保存的可视化模式；现在只用于清理，不再影响是否同步。
        savedVisualizerMode: (() => {
            try {
                return localStorage.getItem('visualizer_mode');
            } catch {
                return '(localStorage 不可用)';
            }
        })(),
    });

    const engine = createSyncEngine(folium);

    // 不再注册 visualizer：本模组是常驻功能，和当前播放器用哪种歌词样式无关。
    clearStaleVisualizerSelection(folium);

    if (!engine.canReport) {
        folium.log.warn('[lyric-float] 当前 Folium 版本没有 folium.rpc.call（需要 1.7+），悬浮窗收不到数据');
        return;
    }
    if (!engine.canReceiveActions) {
        folium.log.warn('[lyric-float] 当前 Folium 版本没有 folium.rpc.on（需要 1.7+），悬浮窗的按钮/滑块会无效');
    }

    // 导出窗口里没有播放页：不轮询、不搬数据。
    if (folium.env.context !== 'main') {
        debugLog('[lyric-float] 非 main 上下文，不同步');
        return;
    }

    const disposers = engine.attachListeners();

    // 1.7.0：播放条三颗按钮（词 = 显隐、窗 = 切形态、透 = 桌面穿透）。
    // 三者的真值都在 main：激活时问一次 widget-state，之后靠 widget-visibility /
    // surface-changed / desktop-mode 三条推送更新（main 的推送是 fire-and-forget，
    // 可能早于这里注册监听，所以首帧那次主动问是必须的）。
    const progressButtons = registerProgressButtons(folium);
    if (progressButtons) disposers.push(() => progressButtons.dispose());

    // 1.5.0：设置表单。注册成功时 activate 里立刻会把当前配置推一份给 main，
    // 所以窗口在创建后不久就能拿到真实字号 / 外观，而不是等用户去动设置。
    const settings = registerSettingsSection(folium, () => engine.syncData(true));
    if (settings) {
        disposers.push(() => settings.dispose());
        // 1.5.1：主进程「重载模组」不会重跑 client（clientUrl 没变），配置真源又在这里，
        // 所以留一个口子让它来要：request-config → 立刻重推一次设置。
        if (engine && typeof engine.setSettingsPusher === 'function') engine.setSettingsPusher(settings.pushNow);
    }
    // 1.5.0：命令面板（显隐 / 锁定 / 字号 ±1）。字号走宿主设置，改动会自动流回 main。
    const commandHandles = registerWidgetCommands(folium, settings);
    for (const handle of commandHandles) {
        disposers.push(() => {
            try {
                if (handle && typeof handle.unregister === 'function') handle.unregister();
            } catch (error) {
                // 宿主已经整体回收过注册表，忽略。
            }
        });
    }

    // 自主驱动：每 100ms 读一次全局播放状态，自己算当前行；folium.every 由宿主托管
    // （模组停止时自动清理），不自己 setInterval。
    if (typeof folium.every === 'function') {
        disposers.push(folium.every(POLL_MS, () => engine.syncData()));
    } else {
        const timer = setInterval(() => engine.syncData(), POLL_MS);
        disposers.push(() => clearInterval(timer));
    }

    // 激活即发首帧：main.cjs 的窗口在它自己的 activate 里已经先建好（显示「等待播放...」），
    // 这帧即使失败（宿主播放服务还没就绪）也会被轮询自动补上。
    engine.syncData(true);

    return () => {
        for (const dispose of disposers) {
            try {
                dispose();
            } catch (error) {
                folium.log.warn('[lyric-float] 停止同步时出错', error);
            }
        }
        debugLog('[lyric-float] client 已停止（监听与轮询已撤）');
    };
}
