import { createHash } from 'node:crypto';
import { deflateSync, gunzipSync } from 'node:zlib';
import { CONTRACT_NOW, CONTRACT_SECRET } from './helpers/contractUpstream';
import {
  type Reply,
  type Runtime,
  setupSessionRoute,
} from './helpers/newSessionRoute';

// POST /user/report-play：上报一首歌的真实播放时长，计入 QQ 听歌时长。
// 流程：单曲详情（songid、singerid、时长）→ 128 音质 vkey → gzip XML 上报 stat6.y.qq.com。
// 网关回 code 0 才算入账；只看 HTTP 200 不够。真账号验证前走实验写入入口，需 QQ_UNVERIFIED_WRITES_ENABLED=1。

const SONGMID = 'fixtureSongMid1';
const MEDIA = 'FixtureMedia01';
const TRACK = {
  id: 101,
  mid: SONGMID,
  name: 'Fixture song',
  singer: [{ id: 201, mid: 'fixtureSinger1', name: 'Fixture Singer' }],
  interval: 200,
  file: { media_mid: MEDIA },
};
const VKEY = 'fixture-vkey';
const VKEY_URL = `M500${SONGMID}${MEDIA}.mp3?vkey=${VKEY}&guid=fixture-guid&uin=10000&fromtag=0`;

const stat6Body = (code: number): Buffer =>
  Buffer.concat([Buffer.alloc(5), deflateSync(Buffer.from(JSON.stringify({ code })))]);

describe.each(['node', 'serverless'] as Runtime[])('report play route: %s', (runtime) => {
  const ctx = setupSessionRoute(runtime, () => ({
    get_song_detail_yqq: { data: { track_info: TRACK } },
    UrlGetVkey: {
      data: {
        sip: ['https://stream.invalid/'],
        midurlinfo: [
          {
            songmid: SONGMID,
            filename: `M500${SONGMID}${MEDIA}.mp3`,
            purl: VKEY_URL,
            vkey: VKEY,
            result: 0,
          },
        ],
      },
    },
  }));

  const env = (enabled: boolean) => ({
    QQ_SESSION_SECRET: CONTRACT_SECRET,
    ...(enabled ? { QQ_UNVERIFIED_WRITES_ENABLED: '1' } : {}),
  });

  let previous: string | undefined;
  let stat6Requests: Array<{ url: string; init: RequestInit }>;
  let stat6Code: number;
  let stat6Malformed: boolean;

  beforeEach(() => {
    previous = process.env.QQ_UNVERIFIED_WRITES_ENABLED;
    process.env.QQ_UNVERIFIED_WRITES_ENABLED = '1';
    stat6Requests = [];
    stat6Code = 0;
    stat6Malformed = false;
    const base = (global.fetch as jest.Mock).getMockImplementation();
    jest.spyOn(global, 'fetch').mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(typeof input === 'string' ? input : (input as Request).url);
      if (url.startsWith('https://stat6.y.qq.com/')) {
        stat6Requests.push({ url, init: init ?? {} });
        if (stat6Malformed)
          return new Response(Buffer.from('not-a-report-reply'), { status: 200 });
        return new Response(stat6Body(stat6Code), { status: 200 });
      }
      return (base as (...args: unknown[]) => Promise<Response>)(input, init);
    });
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.QQ_UNVERIFIED_WRITES_ENABLED;
    else process.env.QQ_UNVERIFIED_WRITES_ENABLED = previous;
  });

  const post = (body: unknown, options: { token?: string; enabled?: boolean } = {}) => {
    if (options.enabled === false) delete process.env.QQ_UNVERIFIED_WRITES_ENABLED;
    return ctx.call('/user/report-play', {
      method: 'POST',
      token: options.token ?? ctx.token,
      body,
      ...(runtime === 'serverless' ? { env: env(options.enabled !== false) } : {}),
    });
  };

  const xmlOf = (index = 0): string => {
    const init = stat6Requests[index]?.init ?? {};
    return gunzipSync(Buffer.from(init.body as Uint8Array)).toString('utf8');
  };

  it('reports a real play: detail + vkey + gzip XML to stat6, code 0 counts', async () => {
    const result = await post({ songmid: SONGMID, seconds: 60 });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ code: 200, reported: true, seconds: 60 });
    expect(stat6Requests).toHaveLength(1);
    expect(stat6Requests[0].url).toBe('https://stat6.y.qq.com/android/fcgi-bin/imusic_tj');
    expect(stat6Requests[0].init.method).toBe('POST');
    const headers = (stat6Requests[0].init.headers ?? {}) as Record<string, string>;
    expect(headers['Content-Encoding']).toBe('gzip');
    expect(headers['User-Agent']).toMatch(/^QQMusic 14090008\(android 10\)$/);
    const optime = Math.floor(CONTRACT_NOW / 1000);
    const timekey = createHash('md5')
      .update(`${optime}6010000gk2$Lh-&l4#!4iow`)
      .digest('hex')
      .toUpperCase();
    const xml = xmlOf();
    expect(xml).toContain('<cid>228</cid>');
    expect(xml).toContain('songid="101"');
    expect(xml).toContain('singerid="201"');
    expect(xml).toContain('co_singer="Fixture Singer"');
    expect(xml).toContain('audiotime="200000"');
    expect(xml).toContain('time="60"');
    expect(xml).toContain('play_duration_mi="60000"');
    expect(xml).toContain(`vkey="${VKEY}"`);
    expect(xml).toContain(`timekey="${timekey}"`);
    expect(xml).toContain(`optime="${optime}"`);
    expect(xml).toContain('version="14.9.0.8"');
    const methods = ctx.recorded.flatMap((item) => item.rpcs.map((rpc) => rpc.method));
    expect(methods).toContain('get_song_detail_yqq');
    expect(methods).toContain('UrlGetVkey');
  });

  it('uses a client-provided vkey and skips the vkey lookup', async () => {
    const result = await post({ songmid: SONGMID, seconds: 30, vkey: 'client-vkey' });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ reported: true, seconds: 30 });
    expect(xmlOf()).toContain('vkey="client-vkey"');
    const methods = ctx.recorded.flatMap((item) => item.rpcs.map((rpc) => rpc.method));
    expect(methods).not.toContain('UrlGetVkey');
  });

  it('gateway code != 0 answers 200 with reported false', async () => {
    stat6Code = 1001;
    const result = await post({ songmid: SONGMID, seconds: 60 });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ reported: false, upstreamCode: 1001 });
  });

  it('malformed gateway reply answers 502', async () => {
    stat6Malformed = true;
    const result = await post({ songmid: SONGMID, seconds: 60 });

    expect(result.status).toBe(502);
  });

  it('answers 401 without a session and reports nothing', async () => {
    const result = await post({ songmid: SONGMID, seconds: 60 }, { token: 'c'.repeat(64) });

    expect(result.status).toBe(401);
    expect(stat6Requests).toEqual([]);
    expect(ctx.recorded).toEqual([]);
  });

  it('answers 501 when the unverified writes flag is off', async () => {
    const result = await post({ songmid: SONGMID, seconds: 60 }, { enabled: false });

    expect(result.status).toBe(501);
    expect(stat6Requests).toEqual([]);
  });

  it.each([
    [{ songmid: SONGMID, seconds: 0 }, 'seconds below 1'],
    [{ songmid: SONGMID, seconds: 3000 }, 'seconds above the single-report cap'],
    [{ songmid: 'bad mid!', seconds: 60 }, 'bad songmid'],
    [{ songmid: SONGMID, seconds: 60, extra: 1 }, 'extra key'],
  ] as Array<[Record<string, unknown>, string]>)('rejects invalid input: %#', async (body) => {
    const result = await post(body);

    expect(result.status).toBe(400);
    expect(stat6Requests).toEqual([]);
  });

  it('answers 502 when the song has no playable 128 file', async () => {
    ctx.replies.UrlGetVkey = {
      data: {
        sip: ['https://stream.invalid/'],
        midurlinfo: [{ songmid: SONGMID, purl: '', vkey: '', result: 104003 }],
      },
    } as Reply;
    const result = await post({ songmid: SONGMID, seconds: 60 });

    expect(result.status).toBe(502);
    expect(stat6Requests).toEqual([]);
  });
});
