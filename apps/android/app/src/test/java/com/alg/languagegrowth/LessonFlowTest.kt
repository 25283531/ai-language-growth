package com.alg.languagegrowth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 新课堂流程：重点词 → 整篇 → 分句 → 语法 → 完形；>50 才能前进，词汇要累计 3 次。 */
class LessonFlowTest {

    @Test
    fun `课堂从重点词开始`() {
        assertEquals(LessonStage.WORDS, LessonFlowState().stage)
    }

    @Test
    fun `分句低于等于50分停在原句`() {
        val state = LessonFlowState(stage = LessonStage.SENTENCE, sentenceIndex = 1)
        assertEquals(state, state.afterSentenceScore(50.0, sentenceCount = 5))
        assertEquals(state, state.afterSentenceScore(12.0, sentenceCount = 5))
    }

    @Test
    fun `分句超过50分进入下一句`() {
        val state = LessonFlowState(stage = LessonStage.SENTENCE, sentenceIndex = 1)
        val next = state.afterSentenceScore(51.0, sentenceCount = 5)
        assertEquals(2, next.sentenceIndex)
        assertEquals(LessonStage.SENTENCE, next.stage)
    }

    @Test
    fun `跳过上限严格为三成且短课不能跳过`() {
        assertEquals(0, maxSkippableSentences(0))
        assertEquals(0, maxSkippableSentences(3))
        assertEquals(1, maxSkippableSentences(4))
        assertEquals(3, maxSkippableSentences(10))
        assertEquals(6, maxSkippableSentences(20))
    }

    @Test
    fun `跳过当前句会记录并前进`() {
        val state = LessonFlowState(stage = LessonStage.SENTENCE, sentenceIndex = 1)
        val next = state.skipCurrentSentence("s2", "item-2", sentenceCount = 5)
        assertEquals(2, next.sentenceIndex)
        assertEquals(listOf("s2"), next.skippedSentenceIds)
        assertEquals(listOf("item-2"), next.skippedLearningItemIds)
        assertEquals(LessonStage.SENTENCE, next.stage)
    }

    @Test
    fun `最后一句跳过后进入语法且不重复记录`() {
        val state = LessonFlowState(
            stage = LessonStage.SENTENCE,
            sentenceIndex = 9,
            skippedSentenceIds = listOf("s1"),
            skippedLearningItemIds = listOf("item-1"),
        )
        val next = state.skipCurrentSentence("s10", "item-10", sentenceCount = 10)
        assertEquals(LessonStage.GRAMMAR, next.stage)
        assertEquals(listOf("s1", "s10"), next.skippedSentenceIds)
        assertEquals(listOf("item-1", "item-10"), next.skippedLearningItemIds)
        assertEquals(
            next,
            next.skipCurrentSentence("s10", "item-10", sentenceCount = 10),
        )
    }

    @Test
    fun `超过三成上限后跳过不再生效`() {
        val state = LessonFlowState(
            stage = LessonStage.SENTENCE,
            sentenceIndex = 1,
            skippedSentenceIds = listOf("s1"),
        )
        // 4 句最多跳 1 句，第二次跳过必须被拒绝。
        assertEquals(state, state.skipCurrentSentence("s2", "item-2", sentenceCount = 4))
    }

    @Test
    fun `最后一句读完进入语法`() {
        val state = LessonFlowState(stage = LessonStage.SENTENCE, sentenceIndex = 4)
        val next = state.afterSentenceScore(90.0, sentenceCount = 5)
        assertEquals(LessonStage.GRAMMAR, next.stage)
        assertEquals(0, next.wordPasses)
    }

    @Test
    fun `词汇同一词要累计三次才换词`() {
        var state = LessonFlowState(stage = LessonStage.WORDS, wordIndex = 0)
        state = state.withWordPass(80.0)
        assertEquals(1, state.wordPasses)
        state = state.withWordPass(80.0)
        assertEquals(2, state.wordPasses)
        assertEquals(0, state.wordIndex)
        state = state.withWordPass(80.0)
        assertEquals(3, state.wordPasses)
        // 不自动换词：孩子确认后再点「下一个词」。
        assertEquals(0, state.wordIndex)
        state = state.advanceWord(wordCount = 2)
        assertEquals(1, state.wordIndex)
        assertEquals(0, state.wordPasses)
        assertEquals(LessonStage.WORDS, state.stage)
    }

    @Test
    fun `词汇未过50分不计数`() {
        val state = LessonFlowState(stage = LessonStage.WORDS, wordIndex = 0, wordPasses = 2)
        val next = state.withWordPass(49.0)
        assertEquals(2, next.wordPasses)
        assertEquals(0, next.wordIndex)
    }

    @Test
    fun `没满三次不能换词`() {
        val state = LessonFlowState(stage = LessonStage.WORDS, wordIndex = 0, wordPasses = 2)
        assertEquals(state, state.advanceWord(wordCount = 3))
    }

    @Test
    fun `最后一个词通过三次后进入整篇课文`() {
        val state = LessonFlowState(stage = LessonStage.WORDS, wordIndex = 1, wordPasses = 3)
        val next = state.advanceWord(wordCount = 2)
        assertEquals(LessonStage.PASSAGE, next.stage)
        assertEquals(0, next.wordIndex)
        assertEquals(0, next.wordPasses)
    }

    @Test
    fun `周计划按服务端阶段顺序执行并自动补完成页`() {
        val day1 = LessonDayPlan(
            dayIndex = 1,
            dayCount = 5,
            title = "重点词 + 整篇听读",
            focusZh = "先学重点词",
            stages = listOf(LessonStage.WORDS, LessonStage.PASSAGE),
        )
        assertEquals(
            listOf(LessonStage.WORDS, LessonStage.PASSAGE, LessonStage.FINISH),
            lessonStageSequence(day1),
        )
        assertEquals(LessonStage.FINISH, nextLessonStage(lessonStageSequence(day1), LessonStage.PASSAGE))
    }

    @Test
    fun `周计划最后一句读完直接完成而不是进语法`() {
        val state = LessonFlowState(stage = LessonStage.SENTENCE, sentenceIndex = 1)
        val next = state.afterSentenceScore(
            score = 90.0,
            sentenceCount = 2,
            nextStage = LessonStage.FINISH,
        )
        assertEquals(LessonStage.FINISH, next.stage)
    }

    @Test
    fun `旧服务端没有日计划时保留完整课堂顺序`() {
        assertEquals(DEFAULT_LESSON_STAGE_SEQUENCE, lessonStageSequence(null))
    }

    @Test
    fun `跟读提示显示第几次和上次分数`() {
        assertEquals("第 1 次读 · 还没有上次分数", attemptLine(0, null))
        assertEquals("第 2 次读 · 上次 80 分", attemptLine(1, 80.4))
        assertEquals("第 4 次读 · 上次 62 分", attemptLine(3, 62.0))
    }

    @Test
    fun `旧服务端没有讲解稿时用本地模板`() {
        val word = FocusWord(
            word = "mother",
            phonetic = "/ˈmʌðə/",
            pos = "n.",
            meaningZh = "母亲",
            examples = listOf(FocusWordExample("I helped my mother.", "我帮了妈妈。")),
            forms = listOf("mothers"),
            syllables = emptyList(),
            difficultPhonemes = emptyList(),
            reason = "",
            clips = emptyList(),
        )
        val text = word.lessonExplanation()
        assertTrue(text.contains("名词"))
        assertTrue(text.contains("mothers"))
        assertTrue(text.contains("I helped my mother."))
    }
}
