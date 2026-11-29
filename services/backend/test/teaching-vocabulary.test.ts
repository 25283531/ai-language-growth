import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  filterAutoVocabularyWords,
  isNonTeachingVocabularyWord,
} from '../src/curriculum/teaching-vocabulary';

describe('自动词表过滤', () => {
  it('中文借词和教材人名不进入词表', () => {
    for (const word of ['yuan', 'toufu', 'tofu', 'kungfu', 'Sam', 'Amy', 'Tom']) {
      assert.equal(isNonTeachingVocabularyWord(word), true, word);
    }
  });

  it('普通儿童词汇不受影响', () => {
    // 人名拼音同时也是常用英语词时，不能误杀。
    for (const word of [
      'apple', 'mother', 'today', 'Monday', 'school',
      'he', 'sun', 'long', 'pan', 'song', 'mark', 'rose', 'dim', 'sum',
    ]) {
      assert.equal(isNonTeachingVocabularyWord(word), false, word);
    }
  });

  it('词库可用时，自动词必须能在词库命中', () => {
    const result = filterAutoVocabularyWords(
      ['apple', 'Sam', 'yuan', 'banana', 'zorblat'],
      {
        lexiconAvailable: true,
        hasEntry: (word) => word === 'apple' || word === 'banana',
      },
    );
    assert.deepEqual(result, ['apple', 'banana']);
  });

  it('词库不可用时只按黑名单过滤，不整表清空', () => {
    const result = filterAutoVocabularyWords(
      ['apple', 'Sam', 'yuan', 'banana'],
      { lexiconAvailable: false, hasEntry: () => false },
    );
    assert.deepEqual(result, ['apple', 'banana']);
  });
});
