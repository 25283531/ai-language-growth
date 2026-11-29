import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AsrRequest, AsrResponse, TtsRequest, TtsResponse } from '@alg/shared-contracts';
import type { AsrAdapter, ProviderCapabilities, ProviderPricing, TtsAdapter } from './protocol';
import { loadAudio, resolveAudioDir, resolveAudioUrlPrefix } from './http';
import { audioFingerprint } from './audio-fingerprint';
import {
  normalizeSpeechText,
  resolveEffectiveTeacherSpeed,
  resolvePrimaryLanguage,
  splitByLanguage,
  type SpeechSegment,
} from './language-speed';

export interface TencentCloudSpeechOptions {
  alias: string;
  baseUrl: string;
  modelAlias?: string;
  credentials: Record<string, string>;
  options?: Record<string, unknown>;
  pricing?: ProviderPricing;
}

const capabilities: ProviderCapabilities = { supportsStructuredOutput: false, supportsStreaming: false };

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function signedHeaders(config: TencentCloudSpeechOptions, action: string, version: string, body: Record<string, unknown>): Record<string, string> {
  const secretId = config.credentials.secretId ?? '';
  const secretKey = config.credentials.secretKey ?? '';
  if (!secretId || !secretKey) throw new Error('腾讯云语音服务需要 Secret ID 和 Secret Key');
  const endpoint = new URL(config.baseUrl);
  const host = endpoint.host;
  const service = endpoint.hostname.split('.')[0] || 'tts';
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = 'application/json; charset=utf-8';
  const payload = JSON.stringify(body);
  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\n`;
  const signedHeadersList = 'content-type;host';
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeadersList}\n${sha256(payload)}`;
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${sha256(canonicalRequest)}`;
  const dateKey = createHmac('sha256', `TC3${secretKey}`).update(date).digest();
  const serviceKey = createHmac('sha256', dateKey).update(service).digest();
  const signingKey = createHmac('sha256', serviceKey).update('tc3_request').digest();
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return {
    'content-type': contentType,
    Host: host,
    'X-TC-Action': action,
    'X-TC-Version': version,
    'X-TC-Region': String(config.options?.region ?? ''),
    'X-TC-Timestamp': String(timestamp),
    Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeadersList}, Signature=${signature}`,
  };
}

async function callTencent(config: TencentCloudSpeechOptions, action: string, version: string, body: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
  const response = await fetch(config.baseUrl, {
    method: 'POST',
    headers: signedHeaders(config, action, version, body),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await response.json().catch(() => ({})) as { Response?: Record<string, unknown> };
  if (!response.ok) throw new Error(`腾讯云语音服务调用失败: HTTP ${response.status}`);
  const result = json.Response ?? {};
  if (result.Error) {
    const error = result.Error as { Code?: string; Message?: string };
    throw new Error(`腾讯云语音服务错误 ${error.Code ?? ''}: ${error.Message ?? ''}`);
  }
  return result;
}

/**
 * 腾讯云 TextToVoice 的 Speed 是浮点档位，不是整数倍率。官方文档（
 * https://cloud.tencent.com/document/product/1073/37995）给出：Speed 范围[-2，6]，
 * -2→0.6 倍、-1→0.8 倍、0→1.0 倍、1→1.2 倍、2→1.5 倍、6→2.5 倍，
 * 并明确“如果需要更细化的语速，可以保留小数点后两位，例如 0.5/1.25/2.81 等”。
 * 所以不再只能取 5 个整数档，而是在官方锚点之间做线性插值，直接命中目标倍率。
 */
const SPEED_ANCHORS: ReadonlyArray<readonly [ratio: number, speed: number]> = [
  [0.6, -2],
  [0.8, -1],
  [1.0, 0],
  [1.2, 1],
  [1.5, 2],
  [2.5, 6],
];

/** 英语段按老师语速插值到官方倍率锚点（保留两位小数）。 */
export function tencentSpeedValue(teacherSpeed: number): number {
  const value = Number.isFinite(teacherSpeed) && teacherSpeed > 0 ? teacherSpeed : 1;
  const slowest = SPEED_ANCHORS[0]!;
  const fastest = SPEED_ANCHORS[SPEED_ANCHORS.length - 1]!;
  if (value <= slowest[0]) return slowest[1];
  if (value >= fastest[0]) return fastest[1];
  for (let index = 1; index < SPEED_ANCHORS.length; index += 1) {
    const [lowRatio, lowSpeed] = SPEED_ANCHORS[index - 1]!;
    const [highRatio, highSpeed] = SPEED_ANCHORS[index]!;
    if (value <= highRatio) {
      const ratio = (value - lowRatio) / (highRatio - lowRatio);
      return Math.round((lowSpeed + ratio * (highSpeed - lowSpeed)) * 100) / 100;
    }
  }
  return fastest[1];
}

export class TencentCloudTtsAdapter implements TtsAdapter {
  readonly alias: string;
  readonly serviceKind = 'tts' as const;
  readonly capabilities = { ...capabilities, teacherSpeedRange: { min: 0.25, max: 1.2 } };
  readonly pricing: ProviderPricing;

  constructor(private readonly config: TencentCloudSpeechOptions) {
    this.alias = config.alias;
    this.pricing = config.pricing ?? { checkedAt: new Date().toISOString().slice(0, 10) };
  }

  async invoke(request: TtsRequest): Promise<TtsResponse> {
    const started = Date.now();
    // 弯撇号会被供应商当作分隔符，缩写从撇号处切开；统一成 ASCII 撇号再合成。
    const text = normalizeSpeechText(request.text);
    const normalizedRequest = text === request.text ? request : { ...request, text };
    const codec = String(this.config.options?.codec ?? 'mp3');
    const voiceType = Number(this.config.options?.voiceType ?? 101001);
    const sampleRate = Number(this.config.options?.sampleRate ?? 16000);
    const configuredPrimaryLanguage = Number(this.config.options?.primaryLanguage ?? 1);
    const volume = Number(this.config.options?.volume ?? 0);
    // 语速口径统一：纯英文按档变速，混排固定 0.8，纯中文自然语速。切段只用于选音色。
    const effective = resolveEffectiveTeacherSpeed(text, request.voice.teacherSpeed ?? 1);
    const segments = splitByLanguage(text);
    if (!segments.length) throw new Error('腾讯云 TTS 的文本为空');
    // PrimaryLanguage 是整次请求的全局参数，不是逐字识别。混排句里必须
    // 按每一段自己的语言选择：英文段用英文主语言，中文段用中文主语言。
    // 否则「中文引导 + They're...」会整段按中文分词，缩写仍从撇号处切开。
    const segmentLanguages = segments.map((segment) =>
      resolvePrimaryLanguage(segment.text, configuredPrimaryLanguage),
    );
    const speedValue = tencentSpeedValue(effective.speed);
    const parts: Buffer[] = [];
    for (const [index, segment] of segments.entries()) {
      const result = await callTencent(this.config, 'TextToVoice', '2019-08-23', {
        Text: segment.text,
        SessionId: `alg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        VoiceType: voiceType,
        Codec: codec,
        SampleRate: sampleRate,
        PrimaryLanguage: segmentLanguages[index],
        Speed: speedValue,
        Volume: volume,
      }, request.timeoutMs ?? 15000);
      const audio = String(result.Audio ?? '');
      if (!audio) throw new Error(`腾讯云 TTS 未返回音频（第 ${index + 1}/${segments.length} 段）`);
      parts.push(Buffer.from(audio, 'base64'));
    }
    const bytes = Buffer.concat(parts);
    if (bytes.length < 128) throw new Error('腾讯云 TTS 返回音频过短');
    // 文件名指纹统一走共享纯函数：纳入课程作用域/音色版本/模型族、补齐
    // voiceStyle/pronunciationMode、移除 pauseAfterSentenceMs。不同课程同文本
    // 必得不同指纹；同一课程不同用户/时间得到相同指纹。
    const fingerprint = audioFingerprint(normalizedRequest, {
      speed: speedValue,
      voice: voiceType,
      modelAlias: this.config.modelAlias ?? '',
      extra: [codec, sampleRate, segmentLanguages.join(','), volume, request.voiceIdentity, this.config.baseUrl, 'lang-speed-v2'],
    });
    const dir = resolveAudioDir();
    mkdirSync(dir, { recursive: true });
    const fileName = `${fingerprint}.${codec}`;
    const path = join(dir, fileName);
    // 保留 existsSync 跳过写盘：由于指纹现在含 scope 与 voiceProfileVersion，
    // 升版本会自然生成新文件，不再静默复用旧音频。
    if (!existsSync(path)) writeFileSync(path, bytes);
    return {
      audioRef: `${resolveAudioUrlPrefix()}/${fileName}`,
      characters: [...text].length,
      latencyMs: Date.now() - started,
      providerAlias: this.alias,
      modelAlias: this.config.modelAlias ?? 'tencent-tts',
      cached: false,
    };
  }
}

export class TencentCloudAsrAdapter implements AsrAdapter {
  readonly alias: string;
  readonly serviceKind = 'asr' as const;
  readonly capabilities = capabilities;
  readonly pricing: ProviderPricing;

  constructor(private readonly config: TencentCloudSpeechOptions) {
    this.alias = config.alias;
    this.pricing = config.pricing ?? { checkedAt: new Date().toISOString().slice(0, 10) };
  }

  async invoke(request: AsrRequest): Promise<AsrResponse> {
    const started = Date.now();
    const audio = await loadAudio(request.audioRef);
    const result = await callTencent(this.config, 'SentenceRecognition', '2019-06-14', {
      ProjectId: Number(this.config.options?.projectId ?? 0),
      SubServiceType: Number(this.config.options?.subServiceType ?? 2),
      EngSerViceType: String(this.config.options?.engineType ?? '16k_en'),
      SourceType: 1,
      VoiceFormat: audio.fileName.toLowerCase().endsWith('.mp3') ? 8 : 1,
      UsrAudioKey: `alg-${Date.now()}`,
      Data: Buffer.from(audio.bytes).toString('base64'),
      DataLen: audio.bytes.length,
    }, request.timeoutMs ?? 15000);
    const transcript = String(result.Result ?? result.Text ?? '').trim();
    return {
      transcript,
      confidence: transcript ? 0.75 : 0,
      seconds: Number(result.AudioDuration ?? 0) / 1000,
      latencyMs: Date.now() - started,
      providerAlias: this.alias,
      modelAlias: this.config.modelAlias ?? 'tencent-asr',
      suspect: !transcript || /^[\W_]+$/u.test(transcript),
    };
  }
}
