export const meta = {
  id: 'jszy.source',
  name: '极速资源',
  version: '1.0.1',
  protocol: 1,
  kind: 'source',
  description:
    '极速资源（jisuzy.com）：苹果CMS 采集接口直连，11.9 万条，7 个主分类下挂 36 个子分类（两级；体育赛事整块不提供）。列表走 ac=detail 才带封面；主分类本身 t= 返回 0 条，按子分类合并翻页。播放地址在 vv.jisuzyv.com 上，只保留带 .m3u8 的线路（同名的云播线路是网页播放器入口，不是直连流）。接口镜像 jszyapi/jisuzy/www 同库同 id。',
  mature: false,
  linkDomains: ['jisuzy.com', 'jszyapi.com'],
  defaultHeaders: {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  timeouts: { read: 15, playback: 20 },
};

const ORIGINS = [
  { id: 'main', label: 'jszyapi', url: 'https://jszyapi.com' },
  { id: 'web', label: 'jisuzy', url: 'https://jisuzy.com' },
  { id: 'web2', label: 'www.jisuzy', url: 'https://www.jisuzy.com' },
];
const API_PATH = '/api.php/provide/vod/';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 体育目录按既定口径不提供；按分类名在运行时判定，不写死编号。
const HIDDEN_LABEL = /体育/;

// 媒体域只认站点页面的来源；宿主取流时统一带上这套头。
const STREAM_HEADERS = {
  'User-Agent': UA,
  Referer: 'https://jisuzy.com/',
  Origin: 'https://jisuzy.com',
  Accept: '*/*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
};

const DETAIL_RE = /^https?:\/\/(?:[a-z0-9-]+\.)*(?:jisuzy|jszy)\d*\.(?:com|net|vip)\/(?:index\.php\/)?vod\/detail\/id\/(\d+)\.html/i;

const trim = s => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const clamp = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');
const pageNo = cursor => {
  const n = Number(cursor);
  return Number.isInteger(n) && n > 0 ? n : 1;
};

function stampOf(raw) {
  const text = trim(raw);
  if (!text) return 0;
  const ms = Date.parse(text.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : 0;
}

function imageOf(raw) {
  const url = trim(raw);
  if (!url) return '';
  if (url.startsWith('//')) return `https:${url}`;
  return url.replace(/^http:/i, 'https:');
}

function plainText(raw) {
  return trim(String(raw || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' '));
}

export default function (hg) {
  let treeCache = null;

  function origin() {
    const cur = hg.endpoint && hg.endpoint.current;
    if (cur && typeof cur.url === 'string' && cur.url) return cur.url.replace(/\/+$/, '');
    return ORIGINS[0].url;
  }

  async function api(query, ctx, ttl) {
    const res = await hg.http.fetch({
      url: `${origin()}${API_PATH}`,
      query,
      headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*' },
      responseType: 'json',
      retry: 1,
      signal: ctx && ctx.signal,
      ...(ttl ? { cache: { ttlSec: ttl, staleIfErrorSec: 900 } } : {}),
    });
    if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', `接口返回 ${res.status}`);
    const data = res.data;
    if (!data || typeof data !== 'object') throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回的不是 JSON');
    if (Number(data.code) !== 1) throw new hg.PluginError('UPSTREAM_ERROR', trim(data.msg) || '接口拒绝了请求');
    if (!Array.isArray(data.list)) throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回缺少 list');
    return data;
  }

  function treeOf(data) {
    const rows = Array.isArray(data && data.class) ? data.class : [];
    const tops = [];
    const kids = new Map();
    const seen = new Set();
    for (const row of rows) {
      const id = trim(String(row && row.type_id != null ? row.type_id : ''));
      const label = trim(row && row.type_name);
      const pid = trim(String(row && row.type_pid != null ? row.type_pid : '0'));
      if (!id || !label || seen.has(id)) continue;
      if (HIDDEN_LABEL.test(label)) continue;
      seen.add(id);
      if (pid === '0') tops.push({ id, label: clamp(label, 30) });
      else {
        if (!kids.has(pid)) kids.set(pid, []);
        kids.get(pid).push({ id, label: clamp(label, 30) });
      }
    }
    // 父级被剔除时，它的子级也一并丢弃，避免出现挂不上的分类。
    const known = new Set(tops.map(t => t.id));
    const list = [];
    for (const top of tops) {
      const children = (kids.get(top.id) || []).filter(k => k.id);
      list.push({ ...top, children });
    }
    for (const pid of [...kids.keys()]) if (!known.has(pid)) kids.delete(pid);
    return { list, childrenOf: id => (list.find(t => t.id === id) || {}).children || [] };
  }

  async function ensureTree(ctx) {
    if (treeCache && treeCache.list.length) return treeCache;
    const data = await api({ ac: 'list', pg: '1' }, ctx, 1800);
    const tree = treeOf(data);
    if (!tree.list.length) throw new hg.PluginError('UPSTREAM_CHANGED', '接口没有返回分类');
    treeCache = tree;
    return tree;
  }

  function itemOf(row) {
    const id = trim(String(row && row.vod_id != null ? row.vod_id : ''));
    const title = trim(row && row.vod_name);
    if (!id || !title) return null;
    const item = { id, title: clamp(title, 200), type: 'movie' };
    const cover = imageOf(row.vod_pic);
    if (cover) item.cover = cover;
    const backdrop = imageOf(row.vod_pic_thumb || row.vod_pic_slide);
    if (backdrop && backdrop !== cover) item.backdrop = backdrop;
    const year = Number(row.vod_year);
    if (Number.isInteger(year) && year > 1900 && year < 2200) item.year = year;
    const score = Number(row.vod_score);
    if (Number.isFinite(score) && score > 0 && score <= 10) item.score = Math.round(score * 10) / 10;
    const tags = [trim(row.type_name), trim(row.vod_area)].filter(Boolean).slice(0, 20);
    if (tags.length) item.tags = tags.map(t => clamp(t, 30));
    const badge = trim(row.vod_remarks);
    if (badge) item.badge = clamp(badge, 8);
    const total = Number(row.vod_total);
    if (Number.isInteger(total) && total > 0) item.totalEpisodes = total;
    const updated = stampOf(row.vod_time);
    if (updated > 0) item.updatedAt = updated;
    const blurb = plainText(row.vod_blurb);
    if (blurb) item.description = clamp(blurb, 5000);
    // 列表层能拿到“连载到第几集”的文案时补 episodeCount，宿主据此识别新增集数。
    const serial = Number(row.vod_serial);
    if (Number.isInteger(serial) && serial > 0) item.episodeCount = serial;
    else {
      const hit = badge.match(/^(?:更新至|全)?\s*(\d{1,4})\s*集?\s*(?:全|集全)?$/);
      if (hit && Number(hit[1]) > 0) item.episodeCount = Number(hit[1]);
    }
    return item;
  }

  function episodesOf(raw) {
    const text = trim(raw);
    if (!text) return [];
    const out = [];
    const seen = new Set();
    for (const chunk of text.split('#')) {
      const part = chunk.trim();
      if (!part) continue;
      const at = part.indexOf('$');
      const name = at >= 0 ? trim(part.slice(0, at)) : '';
      const url = at >= 0 ? trim(part.slice(at + 1)) : part;
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
      // 只留直连 m3u8；同名的云播线路指向网页播放器，宿主播不了。
      if (!/\.m3u8(\?|$)/i.test(url)) continue;
      seen.add(url);
      const n = out.length + 1;
      out.push({ id: `e${n}`, index: n, episodeNumber: n, label: clamp(name || (out.length ? `第${n}集` : '正片'), 200), url });
    }
    return out;
  }

  // vod_play_from 与 vod_play_url 都按 $$$ 分组，两组一一对应。
  function playlistsOf(row) {
    const froms = String(row && row.vod_play_from ? row.vod_play_from : '').split('$$$');
    const groups = String(row && row.vod_play_url ? row.vod_play_url : '').split('$$$');
    const out = [];
    for (let i = 0; i < Math.min(froms.length, groups.length); i++) {
      const episodes = episodesOf(groups[i]);
      if (!episodes.length) continue;
      out.push({ id: `l${i}`, label: clamp(trim(froms[i]) || `线路${i + 1}`, 200), kind: 'main', episodes });
    }
    return out;
  }

  function pageOf(data, cursor) {
    const page = Number(data.page) || pageNo(cursor);
    const pages = Number(data.pagecount) || 0;
    const items = [];
    const seen = new Set();
    for (const row of data.list) {
      const item = itemOf(row);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
      if (items.length >= 100) break;
    }
    return { items, next: pages > page ? String(page + 1) : null };
  }

  async function categoryPage(categoryId, cursor, ctx) {
    const tree = await ensureTree(ctx);
    const top = tree.list.find(t => t.id === categoryId);
    const children = top ? top.children : [];
    if (!top) {
      const isChild = tree.list.some(t => t.children.some(k => k.id === categoryId));
      if (!isChild) throw new hg.PluginError('INVALID_ARGUMENT', '分类不存在或不可用');
    }
    // 主分类自身 t= 返回 0 条，只能按子分类依次合并翻页。
    if (top && children.length) {
      const ids = children.map(k => k.id);
      let idx = 0;
      let page = 1;
      const hit = String(cursor || '').match(/^k(\d+):(\d+)$/);
      if (hit) {
        idx = Number(hit[1]);
        page = Number(hit[2]);
      }
      const items = [];
      const seen = new Set();
      while (idx < ids.length && items.length < 20) {
        const data = await api({ ac: 'detail', t: ids[idx], pg: String(page) }, ctx, 120);
        for (const it of pageOf(data, page).items) {
          if (seen.has(it.id)) continue;
          seen.add(it.id);
          items.push(it);
        }
        const pages = Number(data.pagecount) || 0;
        if (page < pages) {
          page += 1;
          break;
        }
        idx += 1;
        page = 1;
      }
      const next = idx < ids.length ? `k${idx}:${page}` : null;
      return { items: items.slice(0, 100), next };
    }
    const page = pageNo(cursor);
    const data = await api({ ac: 'detail', t: categoryId, pg: String(page) }, ctx, 120);
    return pageOf(data, page);
  }

  return {
    endpoints: {
      list() {
        return ORIGINS.map(one => ({ ...one }));
      },
    },

    home: {
      async getSections(params, ctx) {
        const tree = await ensureTree(ctx);
        const picks = [];
        for (const top of tree.list) {
          // 主分类自己要按子分类合并，首页取第一个子分类做代表，点击“更多”仍回到主分类。
          const first = top.children[0];
          if (first) picks.push({ top, catId: first.id });
          else picks.push({ top, catId: top.id });
          if (picks.length >= 7) break;
        }
        const latestTask = api({ ac: 'detail', h: '24', pg: '1' }, ctx, 300).catch(() => null);
        const tasks = picks.map(one =>
          api({ ac: 'detail', t: one.catId, pg: '1' }, ctx, 300)
            .then(data => ({ one, data }))
            .catch(() => null)
        );
        const [latest, ...rest] = await Promise.all([latestTask, ...tasks]);
        const sections = [];
        if (latest) {
          const items = pageOf(latest, 1).items.slice(0, 24);
          if (items.length >= 3) sections.push({ id: 'new', title: '最近更新', layout: 'grid', items });
        }
        for (const one of rest) {
          if (!one) continue;
          const items = pageOf(one.data, 1).items.slice(0, 24);
          if (items.length < 3) continue;
          sections.push({
            id: `c${one.one.top.id}`,
            title: one.one.top.label,
            layout: sections.length ? 'grid' : 'banner',
            items,
          });
        }
        if (!sections.length) throw new hg.PluginError('UPSTREAM_CHANGED', '首页没有可用分区');
        return { items: sections.slice(0, 8), next: null };
      },

      async listSection(params, ctx) {
        const id = trim(params && params.sectionId);
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
        if (id === 'new') {
          const page = pageNo(params && params.cursor);
          const data = await api({ ac: 'detail', h: '24', pg: String(page) }, ctx, 300);
          return pageOf(data, page);
        }
        const hit = id.match(/^c(\d+)$/);
        if (!hit) throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
        return categoryPage(hit[1], params && params.cursor, ctx);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const tree = await ensureTree(ctx);
        return tree.list.map(top => ({
          id: top.id,
          label: top.label,
          ...(top.children.length ? { children: top.children.map(k => ({ id: k.id, label: k.label })) } : {}),
        }));
      },

      async list(params, ctx) {
        const id = trim(params && params.categoryId);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');
        return categoryPage(id, params && params.cursor, ctx);
      },
    },

    search: {
      async search(params, ctx) {
        const query = trim(params && params.query);
        if (!query) throw new hg.PluginError('INVALID_ARGUMENT', '搜索词不能为空');
        const page = pageNo(params && params.cursor);
        const data = await api({ ac: 'detail', wd: query, pg: String(page) }, ctx, 0);
        return pageOf(data, page);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = trim(params && params.id);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const data = await api({ ac: 'detail', ids: id }, ctx, 300);
        const row = data.list[0];
        if (!row) throw new hg.PluginError('NOT_FOUND', '内容不存在或已下架');
        const base = itemOf(row);
        if (!base) throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回的作品缺少标题');
        const playlists = playlistsOf(row);
        if (!playlists.length) throw new hg.PluginError('CONTENT_LOCKED', '这部没有直连播放地址');

        const detail = { ...base };
        const overview = plainText(row.vod_content) || plainText(row.vod_blurb) || plainText(row.vod_plot);
        if (overview) detail.description = clamp(overview, 5000);
        const people = [];
        const director = trim(row.vod_director);
        if (director) people.push({ name: clamp(director, 100), role: '导演' });
        for (const one of trim(row.vod_actor).split(/[,，、\/]/)) {
          const name = trim(one);
          if (name) people.push({ name: clamp(name, 100), role: '演员' });
          if (people.length >= 12) break;
        }
        if (people.length) detail.people = people.slice(0, 12);

        detail.playlists = playlists.map(line => ({
          id: line.id,
          label: line.label,
          kind: line.kind,
          episodes: line.episodes.map(({ url, ...rest }) => rest),
        }));
        const count = Math.max(...playlists.map(line => line.episodes.length));
        if (count > 1) {
          detail.type = 'series';
          detail.episodeCount = count;
          detail.totalEpisodes = Number(row.vod_total) > 0 ? Number(row.vod_total) : count;
        } else {
          detail.episodeCount = 1;
        }
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const id = trim(params && params.mediaId);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const lineId = trim(params && params.playlistId) || 'l0';
        const wanted = Number((trim(params && params.episodeId).match(/^e(\d+)$/) || [])[1] || 1);
        // 每次播放都重取：地址带日期目录，缓存住迟早失效。
        const data = await api({ ac: 'detail', ids: id }, ctx, 0);
        const row = data.list[0];
        if (!row) throw new hg.PluginError('NOT_FOUND', '内容不存在或已下架');
        const playlists = playlistsOf(row);
        const line = playlists.find(one => one.id === lineId) || playlists[0];
        if (!line) throw new hg.PluginError('CONTENT_LOCKED', '这部没有直连播放地址');
        const episode = line.episodes[(wanted > 0 ? wanted : 1) - 1] || line.episodes[0];
        if (!episode) throw new hg.PluginError('CONTENT_LOCKED', '这条线路没有可播放的地址');
        return {
          streams: [
            {
              url: episode.url,
              kind: 'media',
              format: 'hls',
              label: clamp(episode.label, 40) || 'HLS',
              // 媒体域挂了防盗链：浏览器是从播放页带 Referer 过去的，宿主默认不带，
              // 不带就只剩 444/断连。取清单、密钥、分片都按站点页面的身份去要。
              headers: STREAM_HEADERS,
            },
          ],
        };
      },

      async matchUrl(params) {
        const raw = trim(params && params.url);
        const hit = raw.match(DETAIL_RE);
        if (hit) return { mediaId: hit[1] };
        const viaApi = raw.match(/[?&]ac=detail\b[^#]*[?&]ids=(\d+)/i);
        if (viaApi) return { mediaId: viaApi[1] };
        return null;
      },
    },
  };
}
