import { QqApiError } from '../../protocol/errors';
import { ANDROID_CLIENT, androidUserAgent } from '../../protocol/clientProfiles';
import { playbackEntryCodesOf } from '../../protocol/playbackDiagnostics';
import { fullFilenameOf, PLAYBACK_FILE_TYPES } from '../../protocol/playbackFiles';
import { validMediaIdOf } from '../../protocol/previewFile';
import { Buffer } from '../auth/bytes';
import { buildAndroidComm, credentialMusicId, md5 } from '../auth/androidDevice';
import type { AuthSession } from '../auth/qrLogin';
import { failureResult, type NewRouteResult, okResult } from '../recommend/newRouteResult';
import { createSessionMusicuClient } from '../recommend/sessionMusicu';
import { logger } from '../../util/logger';
import {
  type Dictionary,
  dictionaryOf,
  identifierOf,
  isDictionary,
  numberOf,
  stringOf,
} from '../../util/values';
import { exactObjectOf, positiveIntegerOf } from './writeInput';

// src/services/user/reportPlay.ts
//
// `POST /user/report-play`：上报一首歌的真实播放时长，计入 QQ 听歌时长（音响力今日时长）。
//
// 协议按 L-1124/QQMusicApi 的 `examples/sound_power.py`（`report_play_duration()`）所描述的官方
// App 行为重新实现，没有拷那份示例代码原文（GPL-3.0）：`POST https://stat6.y.qq.com/android/
// fcgi-bin/imusic_tj`，请求体是 gzip 压缩的 XML（comm 公共字段 + `<cid>228</cid>` + 一个 `<item>`），
// 签名 `timekey` 是 `MD5(optime + 播放秒数 + 用户 QQ 号 + 盐)` 的大写十六进制——盐
// `gk2$Lh-&l4#!4iow` 是官方客户端里写死的协议常量。成功判定：HTTP 200 且响应体前 5 字节全是
// `\x00`，其后是 zlib 压缩的 JSON，`code == 0` 才算入账；只看 HTTP 200 不够（QQ 有风控与日上限）。
//
// 输入只有 `{ songmid, seconds }`，`vkey` 可选：不给就按取链接的流程向 `music.vkey.GetVkey` 要
// 128 音质的 vkey；客户端如果实际播的是网页播放器身份拿到的链接（解灰），就把那条链接里的 vkey
// 直接传进来——安卓身份被挡的歌是拿不到安卓 vkey 的。`audiotime`、songid、singerid 取自单曲详情。
// item 里的 `version` 用本后端自己的安卓版本号（`ANDROID_CLIENT.versionName`），与 comm 的 cv、
// User-Agent 保持一致；示例里抄来的 `20.8.0.8` 是另一家客户端的版本，不用。
//
// 只记结果，不记内容：日志与回应里都没有歌曲 id、网址或账号。

export const REPORT_PLAY_URL = 'https://stat6.y.qq.com/android/fcgi-bin/imusic_tj';
const REPORT_TIMEOUT_MS = 10_000;
/** 官方客户端写死的签名盐，协议常量。 */
const TIMEKEY_SALT = 'gk2$Lh-&l4#!4iow';
/** QQ 单次上报秒数的上限（代听文档口径）；客户端的上报阈值（30 秒起）远小于它。 */
const MAX_SECONDS = 2999;

export interface ReportPlayInput {
  songmid: string;
  seconds: number;
  vkey?: string;
}

const inputOf = (raw: unknown): ReportPlayInput => {
  const input = exactObjectOf(raw, ['songmid', 'seconds', 'vkey']);
  if (typeof input.songmid !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(input.songmid))
    throw new QqApiError('input');
  const seconds = positiveIntegerOf(input.seconds);
  if (seconds === undefined || seconds > MAX_SECONDS) throw new QqApiError('input');
  const vkey = input.vkey === undefined ? undefined : stringOf(input.vkey);
  if (vkey !== undefined && (!vkey || vkey.length > 512)) throw new QqApiError('input');
  return { songmid: input.songmid, seconds, ...(vkey ? { vkey } : {}) };
};

/** `timekey = MD5(optime + 秒数 + QQ 号 + 盐)`，大写十六进制。 */
export const reportTimekey = (optime: number, seconds: number, userQq: string): string =>
  md5(`${optime}${seconds}${userQq}${TIMEKEY_SALT}`).toUpperCase();

const escapeXmlAttr = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

export interface ReportPlaySong {
  songId: number;
  singerId: number;
  singerName: string;
  audioTimeMs: number;
  vkey: string;
}

/** `string27`：base64 的 JSON，只含播放场景的几个数，不含身份。 */
const string27Of = (seconds: number): string =>
  Buffer.from(
    JSON.stringify({
      screen_on: 1,
      app_in: 1,
      app_time: seconds,
      playpage_time: Math.floor(seconds * 0.4),
      tag_id: 10001,
      tag_type: 15,
      start_playtype: 0,
      start_playtime: 0,
    }),
  ).toString('base64');

export const buildReportXml = (parts: {
  comm: Dictionary;
  uid: string;
  os: string;
  model: string;
  song: ReportPlaySong;
  seconds: number;
  optime: number;
  timekey: string;
}): string => {
  const commXml = Object.entries(parts.comm)
    .map(([key, value]) => `    <${key}>${escapeXmlAttr(String(value))}</${key}>\r\n`)
    .join('');
  const attr = (name: string, value: string | number): string =>
    ` ${name}="${escapeXmlAttr(String(value))}"`;
  const item =
    '<item' +
    attr('cmd', 1) +
    attr('optime', parts.optime) +
    attr('nettype', '1030') +
    attr('QQ', identifierOf(parts.comm.qq) || '') +
    attr('uid', parts.uid) +
    attr('os', parts.os) +
    attr('model', parts.model) +
    attr('version', ANDROID_CLIENT.versionName) +
    attr('songtype', 1) +
    attr('playtype', 5) +
    attr('from', '8,') +
    attr('openstore', 0) +
    attr('crytype', 2) +
    attr('paytype', 1) +
    attr('hijackflag', 1001) +
    attr('desktoplyric', 0) +
    attr('playdevice', 0) +
    attr('playlist_mode', 0) +
    attr('outdev', 0) +
    attr('url', 16) +
    attr('playmode', 1) +
    attr('repeat_times', -1) +
    attr('string25', 'free') +
    attr('string26', 'n') +
    attr('string29', 0) +
    attr('supersound', 5) +
    attr('cdn', '') +
    attr('cdnip', '') +
    attr('hasFirstBuffer', 3) +
    attr('filetype', 4) +
    attr('err', 0) +
    attr('time2', 161) +
    attr('issoftdecode', 1) +
    attr('component_type', -1) +
    attr('wait_time', 325) +
    attr('player_retry', 0) +
    attr('audiotime', parts.song.audioTimeMs) +
    attr('timekey', parts.timekey) +
    attr('co_singer', parts.song.singerName) +
    attr('vkey', parts.song.vkey) +
    attr('time', parts.seconds) +
    attr('play_duration_mi', parts.seconds * 1000) +
    attr('errcode', '') +
    attr('play_speed', '1.0') +
    attr('vip_level', 69632) +
    attr('audio_effect', '0:0') +
    attr('string27', string27Of(parts.seconds)) +
    attr('songid', parts.song.songId) +
    attr('singerid', parts.song.singerId) +
    attr('fversion', 0) +
    attr('buildver', 1) +
    '/>';
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\r\n<root>\r\n' +
    commXml +
    '    <cid>228</cid>\r\n' +
    `    ${item}\r\n` +
    '</root>'
  );
};

const gzipXml = async (xml: string): Promise<Uint8Array> => {
  const stream = new CompressionStream('gzip');
  const writer = stream.writable.getWriter();
  // TextEncoder 产出的是 ArrayBufferLike 视图，writer 只要 ArrayBuffer 视图；拷一份定型。
  await writer.write(new Uint8Array(new TextEncoder().encode(xml)));
  await writer.close();
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
};

const inflateZlib = async (bytes: Uint8Array): Promise<string> => {
  const stream = new DecompressionStream('deflate');
  const writer = stream.writable.getWriter();
  await writer.write(new Uint8Array(bytes));
  await writer.close();
  return new Response(stream.readable).text();
};

/**
 * 上报网关的回应：HTTP 200 且前 5 字节全是 `\x00`，其后是 zlib 压缩的 JSON；`code == 0` 才算入账。
 * 网关回了非 0 的 code 是“收到了、没入账”，不是传输失败，调用方按 `reported: false` 处理。
 */
export const parseReportResponse = async (
  status: number,
  bytes: Uint8Array,
): Promise<{ counted: boolean; code: number }> => {
  if (status !== 200) throw new QqApiError('upstream-business', { upstreamHttpStatus: status });
  if (bytes.length <= 5 || !bytes.subarray(0, 5).every((byte) => byte === 0))
    throw new QqApiError('invalid-response');
  let text: string;
  try {
    text = await inflateZlib(bytes.subarray(5));
  } catch {
    throw new QqApiError('invalid-response');
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new QqApiError('invalid-response');
  }
  const code = numberOf(dictionaryOf(body).code);
  if (code === undefined) throw new QqApiError('invalid-response');
  return { counted: code === 0, code };
};

/** 向 `music.vkey.GetVkey` 要 128 音质的 vkey；没有可播文件时抛错，不上报。 */
const vkeyOf = async (
  client: ReturnType<typeof createSessionMusicuClient>,
  session: AuthSession,
  songmid: string,
  mediaMid: string | undefined,
): Promise<string> => {
  const guid = globalThis.crypto.randomUUID().replaceAll('-', '');
  const filename = fullFilenameOf(PLAYBACK_FILE_TYPES[128], songmid, mediaMid ?? '');
  const reply = await client.execute({
    module: 'music.vkey.GetVkey',
    method: 'UrlGetVkey',
    param: {
      filename: [filename],
      guid,
      songmid: [songmid],
      songtype: [0],
      uin: credentialMusicId(session.credential),
      ctx: 0,
    },
    readOnly: true,
    operation: 'session.authenticated-read',
    decode: (data) => dictionaryOf(data),
  });
  const entries = (Array.isArray(reply.midurlinfo) ? reply.midurlinfo : [])
    .map(dictionaryOf)
    .filter((item) => item.songmid === songmid);
  if (entries.length !== 1) throw new QqApiError('upstream-business');
  const [entry] = entries;
  const codes = playbackEntryCodesOf(entry);
  const vkey = stringOf(entry.vkey);
  const purl = stringOf(entry.purl);
  if (codes.result !== 0 || !vkey || !purl) throw new QqApiError('upstream-business');
  return vkey;
};

/** 上报只发一次：不重试——重发会把同一段播放算两次。 */
const submitReport = async (session: AuthSession, xml: string): Promise<number> => {
  const body = await gzipXml(xml);
  let response: Response;
  try {
    response = await globalThis.fetch(REPORT_PLAY_URL, {
      method: 'POST',
      headers: {
        'User-Agent': androidUserAgent(session.device.osRelease),
        'Content-Encoding': 'gzip',
        Host: 'stat6.y.qq.com',
        Accept: '*/*',
      },
      body,
      signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
    });
  } catch {
    throw new QqApiError('network');
  }
  return (await parseReportResponse(response.status, new Uint8Array(await response.arrayBuffer())))
    .code;
};

export const reportPlayResult = async (
  session: AuthSession | null,
  raw: unknown,
): Promise<NewRouteResult> => {
  const started = Date.now();
  try {
    if (!session) throw new QqApiError('auth-missing');
    const input = inputOf(raw);
    const client = createSessionMusicuClient(session, { maxRetries: 0 });
    const track = await client.execute({
      module: 'music.pf_song_detail_svr',
      method: 'get_song_detail_yqq',
      param: { song_type: 0, song_mid: input.songmid },
      readOnly: true,
      operation: 'session.authenticated-read',
      decode: (data) => {
        const trackInfo = dictionaryOf(data).track_info;
        if (!isDictionary(trackInfo)) throw new QqApiError('invalid-response');
        return trackInfo;
      },
    });
    if (track.mid !== input.songmid) throw new QqApiError('input');
    const songId = positiveIntegerOf(track.id);
    const interval = numberOf(track.interval);
    if (songId === undefined || interval === undefined || interval <= 0)
      throw new QqApiError('invalid-response');
    const singers = Array.isArray(track.singer) ? track.singer : [];
    const firstSinger = dictionaryOf(singers[0]);
    const song: ReportPlaySong = {
      songId,
      singerId: positiveIntegerOf(firstSinger.id) ?? 0,
      singerName: stringOf(firstSinger.name),
      audioTimeMs: Math.round(interval * 1000),
      vkey:
        input.vkey ??
        (await vkeyOf(
          client,
          session,
          input.songmid,
          validMediaIdOf(dictionaryOf(track.file).media_mid),
        )),
    };
    const userQq = credentialMusicId(session.credential);
    const optime = Math.floor(Date.now() / 1000);
    const comm: Dictionary = {
      ...buildAndroidComm(session.device, session.credential),
      traceid: `10002_${userQq || session.device.openUdid}_${optime}`,
    };
    const xml = buildReportXml({
      comm,
      uid: stringOf(session.device.sessionUid) || userQq,
      os: session.device.osRelease,
      model: session.device.model,
      song,
      seconds: input.seconds,
      optime,
      timekey: reportTimekey(optime, input.seconds, userQq),
    });
    const code = await submitReport(session, xml);
    const counted = code === 0;
    logger.info('playback.report-play', {
      reported: counted,
      elapsedMs: Date.now() - started,
    });
    return counted
      ? okResult({ reported: true, seconds: input.seconds })
      : okResult({ reported: false, seconds: input.seconds, upstreamCode: code });
  } catch (error) {
    return failureResult('report-play', error);
  }
};
