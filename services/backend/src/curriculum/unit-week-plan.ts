import type { CurriculumPassage } from '@alg/shared-contracts';

/**
 * 学校教材单元的一周节奏。
 *
 * 一个单元固定拆成 5 个上学日：每天只做一小块，避免把学校一周的内容
 * 压进一次课堂。计划行持久化在 curriculum_unit_day_plans，服务端按完成
 * 情况和自然日自动推进；家长/老师没有手动切天入口。
 */
export const CURRICULUM_WEEK_DAY_COUNT = 5;

export const CURRICULUM_DAY_STAGES = [
  'WORDS',
  'PASSAGE',
  'SENTENCE',
  'GRAMMAR',
  'COMPREHENSION',
  'CLOZE',
  'EXPRESSION',
] as const;

export type CurriculumDayStage = (typeof CURRICULUM_DAY_STAGES)[number];

export interface UnitWeekPlanSource {
  sentenceIds: string[];
  /** 已装配课文的重点词（最多 4 个），保证与实际下发的词卡一致。 */
  wordKeys: string[];
  grammarIds: string[];
}

export interface UnitWeekPlanDay {
  dayIndex: number;
  title: string;
  focusZh: string;
  stages: CurriculumDayStage[];
  wordKeys: string[];
  sentenceIds: string[];
  grammarIds: string[];
}

export interface UnitDayPlanMeta {
  dayIndex: number;
  dayCount: number;
  title: string;
  focusZh: string;
  stages: CurriculumDayStage[];
  lockedUntilTomorrow: boolean;
  nextUnlockAt: string | null;
  weekCompleted: boolean;
  lastCompletedDay: number;
}

/**
 * 生成 5 天计划。纯函数：输入是已经装配好的课文 id，输出可直接落库。
 *
 * 句子拆分用 ceil(n/2)，所以：
 *  - 2 句：第 2 天 1 句、第 3 天 1 句；
 *  - 1 句：第 2 天读完，第 3 天只讲语法，不会出现空课文页；
 *  - 0 句：只会出现在结构异常的单元，仍保证阶段可结束。
 */
export function buildUnitWeekPlan(source: UnitWeekPlanSource): UnitWeekPlanDay[] {
  const sentences = uniqueNonEmpty(source.sentenceIds);
  const words = uniqueNonEmpty(source.wordKeys);
  const grammar = uniqueNonEmpty(source.grammarIds);
  const splitAt = Math.ceil(sentences.length / 2);
  const front = sentences.slice(0, splitAt);
  const back = sentences.slice(splitAt);
  const backIsEmpty = back.length === 0;

  return [
    {
      dayIndex: 1,
      title: '重点词 + 整篇听读',
      focusZh: '先学重点词，再把整篇听两遍，不急着跟读。',
      stages: ['WORDS', 'PASSAGE'],
      wordKeys: words,
      sentenceIds: sentences,
      grammarIds: [],
    },
    {
      dayIndex: 2,
      title: '前半篇跟读',
      focusZh: '把前半篇一句一句读顺，读清楚比读快更重要。',
      stages: front.length > 0 ? ['PASSAGE', 'SENTENCE'] : ['PASSAGE'],
      wordKeys: [],
      sentenceIds: front.length > 0 ? front : sentences,
      grammarIds: [],
    },
    {
      dayIndex: 3,
      title: backIsEmpty ? '语法讲解' : '后半篇 + 语法',
      focusZh: backIsEmpty
        ? '用课文例句把本单元的语法点讲清楚。'
        : '读完后半篇，再用课文例句学语法。',
      stages: backIsEmpty ? ['GRAMMAR'] : ['SENTENCE', 'GRAMMAR'],
      wordKeys: [],
      sentenceIds: backIsEmpty ? sentences : back,
      grammarIds: grammar,
    },
    {
      dayIndex: 4,
      title: '理解题 + 完形',
      focusZh: '先读懂课文，再完成理解题和完形填空。',
      stages: ['COMPREHENSION', 'CLOZE'],
      wordKeys: [],
      sentenceIds: sentences,
      grammarIds: [],
    },
    {
      dayIndex: 5,
      title: '说一说',
      focusZh: '用本单元的词和句型，说一说自己的句子。',
      stages: ['PASSAGE', 'EXPRESSION'],
      wordKeys: [],
      sentenceIds: sentences,
      grammarIds: [],
    },
  ];
}

/** 课堂只看到当天课文；重点词只有第 1 天出现，语法只有第 3 天出现。 */
export function applyUnitDayPlan(
  passage: CurriculumPassage,
  plan: UnitWeekPlanDay,
  meta: UnitDayPlanMeta,
): CurriculumPassage {
  const sentenceIds = new Set(plan.sentenceIds);
  const wordKeys = new Set(plan.wordKeys.map(normalizeKey));
  const grammarIds = new Set(plan.grammarIds);
  const paragraphs = passage.paragraphs
    .map((paragraph) => ({
      ...paragraph,
      sentences: paragraph.sentences.filter((sentence) => sentenceIds.has(sentence.id)),
    }))
    .filter((paragraph) => paragraph.sentences.length > 0);
  const visibleSentences = paragraphs.flatMap((paragraph) => paragraph.sentences);
  const focusWords = plan.wordKeys.length > 0
    ? passage.focusWords.filter((word) => wordKeys.has(normalizeKey(word.word)))
    : [];
  const grammar = plan.grammarIds.length > 0
    ? passage.grammar.filter((point) => grammarIds.has(point.id))
    : [];

  return {
    ...passage,
    audioReady: visibleSentences.some(
      (sentence) => Boolean(sentence.audio?.normalRef || sentence.audio?.slowRef),
    ),
    paragraphs,
    focusWords,
    grammar,
    dayPlan: meta,
  };
}

function normalizeKey(text: string): string {
  return text.trim().toLowerCase();
}

function uniqueNonEmpty(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}