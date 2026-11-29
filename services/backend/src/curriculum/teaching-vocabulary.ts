/**
 * 自动词表的儿童教学过滤。
 *
 * 课文里天然会出现两类“不是英语学习词”的东西：
 *  1. 中文借词/音译词：yuan、toufu、kungfu 等。它们在英文句子里是专名或文化词，
 *     对 6–9 岁零基础孩子没有拼读和词义教学价值，而且往往没有可用的儿童词库音标。
 *  2. 人名：Sam、Amy、Tom 等。人名不是可迁移的词汇，孩子记住的是角色而不是词。
 *
 * 教师明确录入的教材词不受这里影响；这里只约束“从课文自动抽取”的词。
 * 生成期还会用词库做第二道过滤：自动词必须能在儿童词库命中，避免漏网的名字。
 */

/** 中文借词、音译词和常见教材人名；只收明确不该进词卡的词。 */
const NON_TEACHING_WORDS = new Set([
  // 中文借词 / 音译
  'yuan', 'toufu', 'tofu', 'kungfu', 'kung', 'fu', 'fengshui', 'shui',
  'dimsum', 'wonton', 'jiaozi', 'baozi', 'mantou', 'chowmein',
  'chopsuey', 'bokchoy', 'oolong', 'lychee', 'litchi', 'taichi', 'qigong',
  'yinyang', 'sampan', 'pipa', 'erhu', 'guqin', 'hanfu', 'qipao', 'cheongsam',
  'mahjong', 'pinyin', 'putonghua', 'mandarin', 'cantonese',
  // 常见教材人名（含中英文教材里高频出现的名字）
  'sam', 'amy', 'tom', 'tim', 'lily', 'lucy', 'mike', 'john', 'mary', 'ben',
  'ann', 'anna', 'bob', 'jack', 'kate', 'lisa', 'peter', 'sarah', 'sue',
  'tony', 'david', 'jane', 'jim', 'kim', 'leo', 'mia', 'paul',
  'sally', 'simon', 'tina', 'alice', 'emma', 'helen', 'henry', 'julia',
  'kelly', 'linda', 'nancy', 'susan', 'ted', 'victor', 'wendy', 'william', 'zoe',
  // 中文姓氏/名字的拼音（教材对话里常直接出现）
  'wang', 'li', 'zhang', 'liu', 'chen', 'yang', 'zhao', 'huang', 'zhou',
  'wu', 'xu', 'zhu', 'hu', 'guo', 'gao', 'lin', 'luo',
  'zheng', 'liang', 'xie', 'han', 'deng', 'cao',
  'peng', 'zeng', 'xiao', 'tian', 'dong', 'ming', 'ling', 'wei',
  'fang', 'hong', 'yan', 'jun', 'qiang', 'lei', 'na', 'jing', 'hui', 'min',
  'gang', 'shan', 'ying', 'mei', 'lan', 'yun', 'xia', 'qing',
  'hua', 'xiu', 'gui', 'rong', 'chun', 'qiu', 'hai',
]);

/** 这个词是否明确不属于儿童英语词表。 */
export function isNonTeachingVocabularyWord(word: string): boolean {
  const key = word.trim().toLowerCase().replace(/^['-]+|['-]+$/g, '');
  if (!key || key.length < 2) return true;
  if (!/^[a-z][a-z'-]*$/.test(key)) return true;
  return NON_TEACHING_WORDS.has(key);
}

/**
 * 过滤自动抽取的词。
 *
 * `lexiconAvailable` 为 true 时，自动词必须命中儿童词库；词库不可用或查询失败时
 * 只按显式黑名单过滤，避免因为一次词库故障把整单元词表清空。
 */
export function filterAutoVocabularyWords(
  words: readonly string[],
  options: { lexiconAvailable: boolean; hasEntry: (word: string) => boolean },
): string[] {
  const output: string[] = [];
  const seen = new Set<string>();
  for (const raw of words) {
    const word = raw.trim().toLowerCase();
    if (!word || seen.has(word)) continue;
    if (isNonTeachingVocabularyWord(word)) continue;
    if (options.lexiconAvailable && !options.hasEntry(word)) continue;
    seen.add(word);
    output.push(word);
  }
  return output;
}
