import { createHmac, randomUUID } from 'node:crypto';
import type { PronunciationRequest, PronunciationResponse } from '@alg/shared-contracts';
import type { PronunciationAdapter, ProviderCapabilities, ProviderPricing } from './protocol';
import { loadAudio } from './http';
import { evaluateWithIflytekIse } from './iflytek-ise';

export interface PronunciationProviderOptions {
  alias: string;
  providerPresetId: string;
  baseUrl: string;
  modelAlias?: string;
  credentials: Record<string, string>;
  options?: Record<string, unknown>;
  pricing?: ProviderPricing;
}

const capabilities: ProviderCapabilities = {
  supportsStructuredOutput: true,
  supportsStreaming: false,
  supportsPhonemeAssessment: true,
  supportsSyllableAssessment: true,
};

function score(value: unknown): number {
  const number = Number(value ?? 0);
  return Math.max(0, Math.min(100, Number.isFinite(number) ? number : 0));
}

export class AzurePronunciationAdapter implements PronunciationAdapter {
  readonly alias: string;
  readonly serviceKind = 'pronunciation' as const;
  readonly capabilities = capabilities;
  readonly pricing: ProviderPricing;

  constructor(private readonly config: PronunciationProviderOptions) {
    this.alias = config.alias;
    this.pricing = config.pricing ?? { checkedAt: new Date().toISOString().slice(0, 10) };
  }

  async invoke(request: PronunciationRequest): Promise<PronunciationResponse> {
    const started = Date.now();
    const audio = await loadAudio(request.audioRef);
    if (!['audio/wav', 'audio/ogg'].includes(audio.mime)) {
      throw new Error('Azure 发音评估支持 WAV PCM 或 OGG Opus 音频，请先转换格式');
    }
    const region = String(this.config.options?.region ?? '');
    const endpoint = this.config.baseUrl || (region ? `https://${region}.stt.speech.microsoft.com` : '');
    if (!endpoint) throw new Error('Azure 发音评估需要配置区域或自定义接入地址');
    const params = new URLSearchParams({ language: request.language || 'en-US', format: 'detailed' });
    const assessment = Buffer.from(JSON.stringify({
      ReferenceText: request.targetText,
      GradingSystem: 'HundredMark',
      Granularity: request.granularity === 'word' ? 'Word' : request.granularity === 'syllable' ? 'Syllable' : 'Phoneme',
      EnableMiscue: true,
      Dimension: 'Comprehensive',
    })).toString('base64');
    const endpointUrl = new URL(endpoint);
    if (!endpointUrl.pathname.replace(/\/$/, '').endsWith('/speech/recognition/conversation/cognitiveservices/v1')) {
      endpointUrl.pathname = `${endpointUrl.pathname.replace(/\/$/, '')}/speech/recognition/conversation/cognitiveservices/v1`;
    }
    params.forEach((value, key) => endpointUrl.searchParams.set(key, value));
    const response = await fetch(endpointUrl.toString(), {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': this.config.credentials.subscriptionKey ?? this.config.credentials.apiKey ?? '',
        'Pronunciation-Assessment': assessment,
        'Content-Type': audio.mime === 'audio/wav' ? 'audio/wav; codecs=audio/pcm; samplerate=16000' : 'audio/ogg; codecs=opus',
        Accept: 'application/json;text/xml',
      },
      body: audio.bytes,
      signal: AbortSignal.timeout(request.timeoutMs ?? 20000),
    });
    if (!response.ok) throw new Error(`Azure pronunciation assessment failed: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
    const body = await response.json() as {
      NBest?: Array<{ PronunciationAssessment?: { PronScore?: number; AccuracyScore?: number }; Words?: Array<{ Word?: string; PronunciationAssessment?: { AccuracyScore?: number; ErrorType?: string }; Phonemes?: Array<{ Phoneme?: string; PronunciationAssessment?: { AccuracyScore?: number } }>; Syllables?: Array<{ Syllable?: string; PronunciationAssessment?: { AccuracyScore?: number }; Phonemes?: Array<{ Phoneme?: string; PronunciationAssessment?: { AccuracyScore?: number } }> }> }> }>;
      DisplayText?: string;
    };
    const result = body.NBest?.[0];
    if (!result) throw new Error('Azure pronunciation assessment returned no scored hypothesis');
    const units: PronunciationResponse['units'] = [];
    for (const word of result.Words ?? []) {
      if (request.granularity === 'word') {
        const value = score(word.PronunciationAssessment?.AccuracyScore);
        units.push({ text: word.Word ?? '', kind: 'word', score: value, correct: value >= 60, detail: word.PronunciationAssessment?.ErrorType ?? null });
        continue;
      }
      if (request.granularity === 'phoneme' && word.Phonemes?.length) {
        for (const phoneme of word.Phonemes) {
          const value = score(phoneme.PronunciationAssessment?.AccuracyScore);
          units.push({ text: phoneme.Phoneme ?? '', kind: 'phoneme', score: value, correct: value >= 60, detail: null });
        }
        continue;
      }
      for (const syllable of word.Syllables ?? []) {
        if (request.granularity === 'syllable') {
          const value = score(syllable.PronunciationAssessment?.AccuracyScore);
          units.push({ text: syllable.Syllable ?? '', kind: 'syllable', score: value, correct: value >= 60, detail: null });
        } else {
          for (const phoneme of syllable.Phonemes ?? []) {
            const value = score(phoneme.PronunciationAssessment?.AccuracyScore);
            units.push({ text: phoneme.Phoneme ?? '', kind: 'phoneme', score: value, correct: value >= 60, detail: null });
          }
        }
      }
    }
    const total = score(result.PronunciationAssessment?.PronScore ?? result.PronunciationAssessment?.AccuracyScore);
    return { score: total, passed: total >= 60, units, latencyMs: Date.now() - started, providerAlias: this.alias, modelAlias: this.config.modelAlias ?? 'azure-speech' };
  }
}

export class SpeechacePronunciationAdapter implements PronunciationAdapter {
  readonly alias: string;
  readonly serviceKind = 'pronunciation' as const;
  readonly capabilities = capabilities;
  readonly pricing: ProviderPricing;

  constructor(private readonly config: PronunciationProviderOptions) {
    this.alias = config.alias;
    this.pricing = config.pricing ?? { checkedAt: new Date().toISOString().slice(0, 10) };
  }

  async invoke(request: PronunciationRequest): Promise<PronunciationResponse> {
    const started = Date.now();
    const apiKey = this.config.credentials.apiKey ?? '';
    if (!apiKey) throw new Error('Speechace 需要 API Key');
    const audio = await loadAudio(request.audioRef);
    const endpoint = new URL(this.config.baseUrl);
    if (!endpoint.pathname.replace(/\/$/, '').endsWith('/api/scoring/text/v9/json')) {
      endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/api/scoring/text/v9/json`;
    }
    endpoint.searchParams.set('key', apiKey);
    const dialect = String(this.config.options?.dialect ?? (request.language?.toLowerCase().includes('gb') ? 'en-gb' : 'en-us'));
    endpoint.searchParams.set('dialect', dialect);
    const form = new FormData();
    form.set('text', request.targetText);
    form.set('user_audio_file', new Blob([audio.bytes], { type: audio.mime }), audio.fileName);
    const response = await fetch(endpoint, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(request.timeoutMs ?? 20000),
    });
    if (!response.ok) throw new Error(`Speechace 发音评测失败: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
    const body = await response.json() as {
      status?: string;
      message?: string;
      text_score?: {
        speechace_score?: { pronunciation?: number };
        word_score_list?: Array<{
          word?: string;
          quality_score?: number;
          phone_score_list?: Array<{ phone?: string; quality_score?: number; stress_score?: number; sound_most_like?: string }>;
          syllable_score_list?: Array<{ letters?: string; quality_score?: number; stress_score?: number }>;
        }>;
      };
    };
    if (body.status !== 'success' || !body.text_score) throw new Error(`Speechace 返回评测错误: ${body.message ?? body.status ?? 'empty result'}`);
    const words = body.text_score.word_score_list ?? [];
    const values = words.map((word) => Number(word.quality_score)).filter(Number.isFinite);
    const total = score(body.text_score.speechace_score?.pronunciation ?? (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0));
    const units: PronunciationResponse['units'] = [];
    for (const word of words) {
      if (request.granularity === 'word') {
        const value = score(word.quality_score);
        units.push({ text: word.word ?? '', kind: 'word', score: value, correct: value >= 60, detail: null });
      } else if (request.granularity === 'syllable') {
        for (const syllable of word.syllable_score_list ?? []) {
          const value = score(syllable.quality_score);
          units.push({ text: syllable.letters ?? '', kind: 'syllable', score: value, correct: value >= 60, detail: syllable.stress_score === undefined ? null : `stress=${syllable.stress_score}` });
        }
      } else {
        for (const phone of word.phone_score_list ?? []) {
          const value = score(phone.quality_score);
          const detail = [phone.sound_most_like ? `heard=${phone.sound_most_like}` : '', phone.stress_score === undefined ? '' : `stress=${phone.stress_score}`].filter(Boolean).join('; ') || null;
          units.push({ text: phone.phone ?? '', kind: 'phoneme', score: value, correct: value >= 60, detail });
        }
      }
    }
    return { score: total, passed: total >= 60, units, latencyMs: Date.now() - started, providerAlias: this.alias, modelAlias: this.config.modelAlias ?? 'speechace-v9' };
  }
}

export class ChivoxPronunciationAdapter implements PronunciationAdapter {
  readonly alias: string;
  readonly serviceKind = 'pronunciation' as const;
  readonly capabilities = capabilities;
  readonly pricing: ProviderPricing;

  constructor(private readonly config: PronunciationProviderOptions) {
    this.alias = config.alias;
    this.pricing = config.pricing ?? { checkedAt: new Date().toISOString().slice(0, 10) };
  }

  async invoke(request: PronunciationRequest): Promise<PronunciationResponse> {
    const started = Date.now();
    const apiKey = this.config.credentials.apiKey ?? '';
    if (!apiKey) throw new Error('驰声评测需要 API Key');
    const audio = await loadAudio(request.audioRef);
    const endpoint = new URL(this.config.baseUrl);
    if (!endpoint.pathname.replace(/\/$/, '').endsWith('/v1/call')) {
      endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/v1/call`;
    }
    const functionName = request.targetText.trim().split(/\s+/).length === 1 ? 'en_word_eval' : 'en_sentence_eval';
    const accentValue = String(this.config.options?.accent ?? '3');
    const accent = accentValue === 'british' ? 1 : accentValue === 'american' ? 2 : Number(accentValue || 3);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: functionName,
        arguments: { ref_text: request.targetText, audio_base64: Buffer.from(audio.bytes).toString('base64'), accent, rank: 100 },
      }),
      signal: AbortSignal.timeout(request.timeoutMs ?? 20000),
    });
    if (!response.ok) throw new Error(`驰声发音评测失败: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
    const body = await response.json() as {
      error?: { message?: string };
      result?: {
        overall?: number;
        accuracy?: number;
        pron?: number;
        details?: Array<{
          char?: string;
          score?: number;
          phone?: Array<{ phoneme?: string; phone?: string; score?: number }>;
          stress?: Array<{ char?: string; score?: number }>;
        }>;
      };
    };
    if (body.error || !body.result) throw new Error(`驰声评测返回错误: ${body.error?.message ?? 'empty result'}`);
    const result = body.result;
    const units: PronunciationResponse['units'] = [];
    for (const detail of result.details ?? []) {
      if (request.granularity === 'word') {
        const value = score(detail.score);
        units.push({ text: detail.char ?? '', kind: 'word', score: value, correct: value >= 60, detail: null });
      } else if (request.granularity === 'phoneme') {
        for (const phone of detail.phone ?? []) {
          const value = score(phone.score);
          units.push({ text: phone.phoneme ?? phone.phone ?? '', kind: 'phoneme', score: value, correct: value >= 60, detail: null });
        }
      } else {
        const value = score(detail.score);
        units.push({ text: detail.char ?? '', kind: 'syllable', score: value, correct: value >= 60, detail: null });
      }
    }
    const total = score(result.pron ?? result.accuracy ?? result.overall ?? 0);
    return { score: total, passed: total >= 60, units, latencyMs: Date.now() - started, providerAlias: this.alias, modelAlias: this.config.modelAlias ?? 'chivox-english-eval' };
  }
}

/**
 * 腾讯 SOE 的 result 是「非严格 JSON」字符串（键没有引号），而且
 * SuggestedScore 可能是负数、句级 PronAccuracy 可能为 -1。
 * 直接把第一个 SuggestedScore 当成总分，会把读得标准的孩子判成 0 分。
 *
 * 这里按 Words 逐个取词级 PronAccuracy：单词模式取该词，句子模式取有效词均值；
 * 只有完全没有词级结果时才退回句级 PronAccuracy。
 */
export interface SoeWordScore {
  text: string;
  score: number;
  detail: string | null;
  phonemes: Array<{ text: string; score: number; detail: string | null }>;
}

export interface SoeParsedScore {
  total: number;
  words: SoeWordScore[];
}

export function parseTencentSoeResult(result: unknown): SoeParsedScore {
  const text = typeof result === 'string' ? result : JSON.stringify(result ?? {});
  const wordsBlock = sliceArrayValue(text, 'Words');
  const wordBlocks = wordsBlock ? splitTopLevelObjects(wordsBlock) : [];
  const words: SoeWordScore[] = [];
  for (const block of wordBlocks) {
    const word = firstMatch(block, /(?:^|[,{\s])Word:([^,}\]]*)/);
    const scoreText = firstMatch(block, /PronAccuracy:(-?\d+(?:\.\d+)?)/, 1);
    const score = normalizeScore(scoreText);
    const tag = firstMatch(block, /(?:^|[,{\s])Tag:(-?\d+)/, 1);
    const phonesBlock = sliceArrayValue(block, 'PhoneInfo');
    const phonemes = (phonesBlock ? splitTopLevelObjects(phonesBlock) : []).map((phone) => {
      const phoneText = firstMatch(phone, /(?:^|[,{\s])Phone:([^,}\]]*)/) || '';
      const phoneScore = normalizeScore(firstMatch(phone, /PronAccuracy:(-?\d+(?:\.\d+)?)/, 1));
      const phoneTag = firstMatch(phone, /(?:^|[,{\s])Tag:(-?\d+)/, 1);
      return {
        text: phoneText.replace(/^["']|["']$/g, ''),
        score: phoneScore ?? 0,
        detail: phoneTag && phoneTag !== '0' ? `tag=${phoneTag}` : null,
      };
    }).filter((phone) => phone.text.length > 0);
    words.push({
      text: (word ?? '').replace(/^["']|["']$/g, ''),
      score: score ?? 0,
      detail: tag && tag !== '0' ? `tag=${tag}` : null,
      phonemes,
    });
  }

  const wordScores = words.map((word) => word.score).filter((value) => value > 0);
  const beforeWords = wordsBlock ? text.slice(0, text.indexOf('Words:')) : text;
  const sentenceAccuracy = normalizeScore(firstMatch(beforeWords, /PronAccuracy:(-?\d+(?:\.\d+)?)/, 1));
  const completion = normalizeScore(firstMatch(text, /PronCompletion:(-?\d+(?:\.\d+)?)/, 1));
  const suggested = normalizeScore(firstMatch(text, /SuggestedScore:(-?\d+(?:\.\d+)?)/, 1));

  let total: number;
  if (wordScores.length) {
    total = wordScores.reduce((sum, value) => sum + value, 0) / wordScores.length;
  } else if (sentenceAccuracy !== null) {
    total = sentenceAccuracy;
  } else if (suggested !== null && suggested >= 0) {
    total = suggested;
  } else if ((completion ?? 0) <= 0.001) {
    // 没有有效词级结果、完成度也为 0：孩子没有开口，0 分是真实结果。
    total = 0;
  } else {
    throw new Error('腾讯 SOE 未返回有效评分');
  }
  return { total: Math.max(0, Math.min(100, Math.round(total * 10) / 10)), words };
}

function firstMatch(text: string, pattern: RegExp, group = 1): string | null {
  const match = pattern.exec(text);
  return match?.[group] ?? null;
}

function normalizeScore(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 100) return null;
  return number;
}

/** 取 `Key:[...]` 的数组内容，正确处理嵌套数组与对象。 */
function sliceArrayValue(text: string, key: string): string | null {
  const keyAt = text.indexOf(`${key}:[`);
  if (keyAt < 0) return null;
  const start = text.indexOf('[', keyAt);
  if (start < 0) return null;
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === '[') depth += 1;
    else if (char === ']') {
      depth -= 1;
      if (depth === 0) return text.slice(start + 1, index);
    }
  }
  return null;
}

/** 把一个数组内容按顶层 `{...}` 切开，保留嵌套对象。 */
function splitTopLevelObjects(text: string): string[] {
  const blocks: string[] = [];
  let depth = 0;
  let start = -1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '{') {
      if (depth === 0) start = index + 1;
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        blocks.push(text.slice(start, index));
        start = -1;
      }
    }
  }
  return blocks;
}

/**
 * SOE 只接受 PCM(0) / WAV(1) / MP3(2) / Speex(4)。
 * m4a/aac 不在支持列表里，必须明确报错，不能伪装成 PCM 上传。
 */
function soeVoiceFormat(audio: { fileName: string; mime: string }): string {
  const fileName = audio.fileName.toLowerCase();
  const mime = audio.mime.toLowerCase();
  if (fileName.endsWith('.wav') || mime.includes('wav')) return '1';
  if (fileName.endsWith('.mp3') || mime.includes('mpeg') || mime.includes('mp3')) return '2';
  if (fileName.endsWith('.pcm') || mime.includes('pcm')) return '0';
  if (fileName.endsWith('.spx') || mime.includes('speex')) return '4';
  throw new Error('腾讯 SOE 不支持 m4a/aac 录音，请上传 16k 单声道 WAV 或 PCM 音频');
}

export class TencentSoeAdapter implements PronunciationAdapter {
  readonly alias: string;
  readonly serviceKind = 'pronunciation' as const;
  readonly capabilities = capabilities;
  readonly pricing: ProviderPricing;

  constructor(private readonly config: PronunciationProviderOptions) {
    this.alias = config.alias;
    this.pricing = config.pricing ?? { checkedAt: new Date().toISOString().slice(0, 10) };
  }

  async invoke(request: PronunciationRequest): Promise<PronunciationResponse> {
    const started = Date.now();
    const audio = await loadAudio(request.audioRef);
    const appId = this.config.credentials.appId ?? '';
    const secretId = this.config.credentials.secretId ?? '';
    const secretKey = this.config.credentials.secretKey ?? '';
    if (!appId || !secretId || !secretKey) throw new Error('腾讯 SOE 需要 AppID、SecretID 和 SecretKey');
    const now = Math.floor(Date.now() / 1000);
    // eval_mode 由「目标文本是不是一个词」决定，而不是由返回粒度决定。
    // 客户端统一用 granularity=word 请求时，句子也会被错当成词模式，
    // 供应商只评第一个词，后面的词全部漏评。
    const targetWords = request.targetText.trim().split(/\s+/).filter(Boolean);
    const evalMode = targetWords.length <= 1 ? '0' : '1';
    const voiceFormat = soeVoiceFormat(audio);
    const params: Record<string, string> = {
      eval_mode: evalMode,
      expired: String(now + 3600),
      nonce: String(Math.floor(Math.random() * 1_000_000_000)),
      ref_text: request.targetText,
      rec_mode: '1',
      score_coeff: '1.0',
      secretid: secretId,
      sentence_info_enabled: '1',
      server_engine_type: (request.language ?? 'en-US').toLowerCase().startsWith('zh') ? '16k_zh' : '16k_en',
      timestamp: String(now),
      voice_format: voiceFormat,
      voice_id: randomUUID(),
      text_mode: '0',
    };
    const endpoint = new URL(this.config.baseUrl || 'wss://soe.cloud.tencent.com/soe/api/');
    const path = `${endpoint.host}${endpoint.pathname.replace(/\/$/, '')}/${appId}`;
    const canonical = Object.keys(params).sort().map((key) => `${key}=${params[key]}`).join('&');
    const signature = createHmac('sha1', secretKey).update(`${path}?${canonical}`).digest('base64');
    const query = new URLSearchParams();
    for (const key of Object.keys(params).sort()) query.set(key, params[key]!);
    query.set('signature', signature);
    const url = `${endpoint.protocol}//${path}?${query.toString()}`;
    const result = await tencentSocketCall(url, audio.bytes, request.timeoutMs ?? 20000);
    const parsed = parseTencentSoeResult(result.result);
    const total = parsed.total;
    const units: PronunciationResponse['units'] = [];
    for (const word of parsed.words) {
      if (!word.text) continue;
      // 目标文本只有一个词时，词级结果就是最细粒度；句子模式优先给音素。
      if (request.granularity === 'phoneme' && word.phonemes.length) {
        for (const phone of word.phonemes) {
          units.push({
            text: phone.text,
            kind: 'phoneme',
            score: phone.score,
            correct: phone.score >= 60,
            detail: phone.detail,
          });
        }
      } else {
        units.push({
          text: word.text,
          kind: 'word',
          score: word.score,
          correct: word.score >= 60,
          detail: word.detail,
        });
      }
    }
    return { score: total, passed: total >= 60, units, latencyMs: Date.now() - started, providerAlias: this.alias, modelAlias: this.config.modelAlias ?? 'soe' };
  }
}

export class IflytekIseAdapter implements PronunciationAdapter {
  readonly alias: string;
  readonly serviceKind = 'pronunciation' as const;
  readonly capabilities = capabilities;
  readonly pricing: ProviderPricing;

  constructor(private readonly config: PronunciationProviderOptions) {
    this.alias = config.alias;
    this.pricing = config.pricing ?? { checkedAt: new Date().toISOString().slice(0, 10) };
  }

  async invoke(request: PronunciationRequest): Promise<PronunciationResponse> {
    const apiKey = this.config.credentials.apiKey ?? '';
    const apiSecret = this.config.credentials.apiSecret ?? '';
    const appId = this.config.credentials.appId ?? '';
    if (!apiKey || !apiSecret || !appId) throw new Error('讯飞 ISE 需要 AppID、APIKey 和 APISecret');

    const audio = await loadAudio(request.audioRef);
    const result = await evaluateWithIflytekIse({
      appId,
      apiKey,
      apiSecret,
      baseUrl: this.config.baseUrl,
      targetText: request.targetText,
      language: request.language,
      granularity: request.granularity ?? 'phoneme',
      timeoutMs: request.timeoutMs ?? 20000,
      audio,
    });

    return {
      score: result.score,
      passed: !result.rejected && result.score >= 60,
      units: result.units,
      latencyMs: result.latencyMs,
      providerAlias: this.alias,
      modelAlias: this.config.modelAlias ?? 'ise',
    };
  }
}

async function tencentSocketCall(url: string, audio: Uint8Array, timeoutMs: number): Promise<{ result?: unknown }> {
  if (typeof WebSocket === 'undefined') throw new Error('当前 Node.js 运行时未提供全局 WebSocket；请使用 Node 22+ 或为 Node 20 启用 --experimental-websocket');
  return await new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => { socket.close(); reject(new Error('腾讯 SOE 评测超时')); }, timeoutMs);
    let handshake = false;
    let last: { result?: unknown } = {};
    socket.addEventListener('open', () => undefined);
    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      let message: { code?: number; message?: string; result?: unknown; final?: number };
      try { message = JSON.parse(event.data) as typeof message; } catch { return; }
      if (message.code && message.code !== 0) { clearTimeout(timer); socket.close(); reject(new Error(`腾讯 SOE 错误 ${message.code}: ${message.message ?? ''}`)); return; }
      if (!handshake) { handshake = true; socket.send(audio); socket.send(JSON.stringify({ type: 'end' })); }
      if (message.result !== undefined) last = { result: message.result };
      if (message.final === 1) { clearTimeout(timer); socket.close(); resolve(last); }
    });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('腾讯 SOE WebSocket 连接失败')); });
  });
}
