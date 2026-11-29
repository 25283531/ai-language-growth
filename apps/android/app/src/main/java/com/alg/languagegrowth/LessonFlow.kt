package com.alg.languagegrowth

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import kotlin.math.floor
import kotlin.math.roundToInt

/**
 * 课堂主流程。教材单元按服务端下发的 dayPlan 只走当天阶段；
 * 旧服务端没有 dayPlan 时回退到完整流程：重点词 → 整篇 → 分句 → 语法 → 完形 → 表达 → 完成。
 *
 * 门禁规则（纯函数，便于单测）：
 *  - 重点词：同一个词累计 3 次 > 50 才换下一个词，最后一个词结束进入整篇；
 *  - 分句：单句评测 > 50 才进入下一句，最后一句读完进入语法；
 *  - 语法：可重复收听，听完进入完形；完形退出后出现「完成这堂课」。
 */
internal const val LESSON_PASS_SCORE = 50.0
internal const val WORD_PASS_REQUIRED = 3
/** 每节课最多跳过的分句比例；向下取整，绝不突破 30%。 */
internal const val LESSON_SKIP_RATIO = 0.30

/** 本课最多可跳过几句；不足 4 句时返回 0，必须全部跟读。 */
internal fun maxSkippableSentences(sentenceCount: Int): Int =
    if (sentenceCount <= 0) 0 else floor(sentenceCount * LESSON_SKIP_RATIO).toInt()

internal enum class LessonStage { WORDS, PASSAGE, SENTENCE, GRAMMAR, COMPREHENSION, CLOZE, EXPRESSION, FINISH }

/** 旧服务端没有 dayPlan 时的完整课堂顺序；新服务端按天裁剪。 */
internal val DEFAULT_LESSON_STAGE_SEQUENCE = listOf(
    LessonStage.WORDS,
    LessonStage.PASSAGE,
    LessonStage.SENTENCE,
    LessonStage.GRAMMAR,
    LessonStage.COMPREHENSION,
    LessonStage.CLOZE,
    LessonStage.EXPRESSION,
    LessonStage.FINISH,
)

/** 把服务端阶段串成一条可执行顺序，并保证 FINISH 永远在最后。 */
internal fun lessonStageSequence(dayPlan: LessonDayPlan?): List<LessonStage> {
    val stages = dayPlan?.stages
        ?.filter { it != LessonStage.FINISH }
        ?.distinct()
        .orEmpty()
    val base = if (stages.isEmpty()) DEFAULT_LESSON_STAGE_SEQUENCE else stages + LessonStage.FINISH
    return if (base.lastOrNull() == LessonStage.FINISH) base else base + LessonStage.FINISH
}

internal fun nextLessonStage(
    sequence: List<LessonStage>,
    current: LessonStage,
): LessonStage {
    val index = sequence.indexOf(current)
    return if (index >= 0 && index + 1 < sequence.size) sequence[index + 1] else LessonStage.FINISH
}

internal fun lessonStageTitle(stage: LessonStage): String = when (stage) {
    LessonStage.WORDS -> "重点词汇"
    LessonStage.PASSAGE -> "读课文"
    LessonStage.SENTENCE -> "分句跟读"
    LessonStage.GRAMMAR -> "语法讲解"
    LessonStage.COMPREHENSION -> "理解题"
    LessonStage.CLOZE -> "完形练习"
    LessonStage.EXPRESSION -> "说一说"
    LessonStage.FINISH -> "完成"
}

internal data class LessonFlowState(
    val stage: LessonStage = LessonStage.WORDS,
    val sentenceIndex: Int = 0,
    val wordIndex: Int = 0,
    val wordPasses: Int = 0,
    /** 本课已暂时跳过的分句 id；用于计数和 30% 上限。 */
    val skippedSentenceIds: List<String> = emptyList(),
    /** 被跳过句子对应的教材 learning_items 主键；结课时交给服务端排复习。 */
    val skippedLearningItemIds: List<String> = emptyList(),
)

/** 完形练习的界面状态与回调；由课堂宿主（MainActivity）持有，流里只负责展示。 */
internal data class LessonClozeBinding(
    val loading: Boolean,
    val grammar: List<ClozeGrammarPoint>,
    val items: List<ClozeItem>,
    val batchIndex: Int,
    val selections: Map<String, String>,
    val grade: ClozeGrade?,
    val error: String,
    val onSelect: (String, String) -> Unit,
    val onSubmit: () -> Unit,
    val onNext: (Int) -> Unit,
    val onExit: () -> Unit,
)

/** 理解题的页面状态；题目、选项与判分都由服务端下发。 */
internal data class LessonComprehensionBinding(
    val loading: Boolean,
    val items: List<ComprehensionItem>,
    val selections: Map<String, String>,
    val grade: ComprehensionGrade?,
    val error: String,
    val onSelect: (String, String) -> Unit,
    val onSubmit: () -> Unit,
)

/** 表达任务只做文本作答；编辑文本时清空上次判分，允许重新提交。 */
internal data class LessonExpressionBinding(
    val loading: Boolean,
    val task: ExpressionTask?,
    val answer: String,
    val grade: ExpressionGrade?,
    val error: String,
    val onAnswerChange: (String) -> Unit,
    val onSubmit: () -> Unit,
)

internal fun LessonFlowState.afterSentenceScore(
    score: Double,
    sentenceCount: Int,
    nextStage: LessonStage = LessonStage.GRAMMAR,
): LessonFlowState {
    if (score <= LESSON_PASS_SCORE) return this
    val next = sentenceIndex + 1
    if (next < sentenceCount) return copy(sentenceIndex = next)
    return copy(stage = nextStage, wordPasses = 0)
}

/** 跳过当前句：记录分句与教材条目 id 后前进；最后一句跳过后进入语法讲解。 */
internal fun LessonFlowState.skipCurrentSentence(
    sentenceId: String,
    learningItemId: String,
    sentenceCount: Int,
    nextStage: LessonStage = LessonStage.GRAMMAR,
): LessonFlowState {
    if (sentenceId.isBlank() || skippedSentenceIds.contains(sentenceId)) return this
    // 纯状态层也守住 30% 上限，避免只靠按钮禁用而被其他入口绕过。
    if (skippedSentenceIds.size >= maxSkippableSentences(sentenceCount)) return this
    val recorded = copy(
        skippedSentenceIds = skippedSentenceIds + sentenceId,
        skippedLearningItemIds = if (
            learningItemId.isBlank() || skippedLearningItemIds.contains(learningItemId)
        ) {
            skippedLearningItemIds
        } else {
            skippedLearningItemIds + learningItemId
        },
    )
    val next = sentenceIndex + 1
    return if (next < sentenceCount) {
        recorded.copy(sentenceIndex = next)
    } else {
        recorded.copy(stage = nextStage, wordPasses = 0)
    }
}

/** 单词过关一次；同一个词累计到 3 次后由 [advanceWord] 翻到下ー个词，最后一个词学完进课文。 */
internal fun LessonFlowState.withWordPass(score: Double): LessonFlowState {
    if (score <= LESSON_PASS_SCORE) return this
    return copy(wordPasses = minOf(wordPasses + 1, WORD_PASS_REQUIRED))
}

internal fun LessonFlowState.advanceWord(
    wordCount: Int,
    nextStage: LessonStage = LessonStage.PASSAGE,
): LessonFlowState {
    if (wordPasses < WORD_PASS_REQUIRED) return this
    val next = wordIndex + 1
    return if (next < wordCount) {
        copy(wordIndex = next, wordPasses = 0)
    } else {
        copy(stage = nextStage, wordIndex = 0, wordPasses = 0)
    }
}

/** 跟读页的尝试提示：屏幕和 TTS 都按同一个次数/上次分数说话。 */
internal fun attemptLine(attempt: Int, lastScore: Double?): String =
    if (attempt <= 0 || lastScore == null) {
        "第 1 次读 · 还没有上次分数"
    } else {
        "第 ${attempt + 1} 次读 · 上次 ${lastScore.roundToInt()} 分"
    }

/** 重点词讲解稿：服务端已下发就用服务端的，旧数据用本地模板兜底。 */
internal fun FocusWord.lessonExplanation(): String {
    if (explanation.isNotBlank()) return explanation
    val posZh = when (pos.lowercase().trim().trimEnd('.')) {
        "n" -> "名词"
        "v", "vt", "vi" -> "动词"
        "adj" -> "形容词"
        "adv" -> "副词"
        "prep" -> "介词"
        "pron" -> "代词"
        "conj" -> "连词"
        "det" -> "限定词"
        else -> ""
    }
    val parts = mutableListOf<String>()
    parts += "${word}${if (posZh.isNotEmpty()) " 是$posZh" else ""}${if (meaningZh.isNotBlank()) "，意思是$meaningZh" else ""}。"
    parts += if (forms.isEmpty()) "这个词没有需要特别记的变形。" else "变形有 ${forms.joinToString("、")}。"
    examples.firstOrNull()?.let { example ->
        parts += "例句：${example.en}${if (example.zh.isNotBlank()) "。意思是：${example.zh}" else ""}。"
    }
    return parts.joinToString("")
}

/** 语法讲解稿：标题 + 形式 + 讲解 + 例句，重复收听时读同一段。 */private fun grammarSpeech(point: GrammarPoint): String {
    val parts = mutableListOf<String>()
    if (point.title.isNotBlank()) parts += "${point.title}。"
    if (point.pattern.isNotBlank()) parts += "它的形式是：${point.pattern}。"
    if (point.explanation.isNotBlank()) parts += point.explanation
    point.examples.forEach { example ->
        parts += "例句：${example.en}${if (example.zh.isNotBlank()) "。意思是：${example.zh}" else ""}。"
    }
    return parts.joinToString("")
}

/**
 * TTS 点评稿：分数由客户端自己报（保证和屏幕一致），只拼接服务端的动作建议。
 * 服务端模型有时会自己编一个分数或说“第一次读”，所以不直接读 displayText。
 */
private fun speechForResult(score: Double, result: JSONObject): String {
    val coaching = result.optJSONObject("coaching")
    val advice = stripScoreNumbers(coaching?.optString("advice", "").orEmpty())
    val encourage = stripScoreNumbers(coaching?.optString("encouragement", "").orEmpty())
    val units = result.optJSONArray("units")
    val wrong = buildList {
        for (index in 0 until (units?.length() ?: 0)) {
            val unit = units?.optJSONObject(index) ?: continue
            if (unit.optBoolean("correct", true)) continue
            val text = unit.optString("text", "").trim()
            if (text.isNotEmpty() && !contains(text)) add(text)
        }
    }.take(4)
    val head = "这次 ${score.roundToInt()} 分。"
    val body = if (wrong.isEmpty()) {
        "每个词都读清楚了。"
    } else {
        "这几个词还要再练：${wrong.joinToString("、")}。"
    }
    return head + body + advice + encourage
}

/** 去掉点评里的数字分数，避免模型编造和屏幕不一致的分数。 */
private fun stripScoreNumbers(text: String): String =
    text.replace(Regex("[0-9]+(\\.[0-9]+)?\\s*分"), "").trim()

@Composable
internal fun LessonFlowHost(
    passage: LessonPassage,
    playingKey: String,
    busy: Boolean,
    playSentence: (PassageSentence, Boolean) -> Unit,
    playAll: (Boolean) -> Unit,
    playRef: (String) -> Unit,
    stopAudio: () -> Unit,
    speakText: (String) -> Unit,
    startRecording: () -> Boolean,
    stopRecording: () -> String?,
    evaluate: suspend (String, String, Long, Double?, Int, String) -> JSONObject,
    comprehension: LessonComprehensionBinding,
    cloze: LessonClozeBinding,
    expression: LessonExpressionBinding,
    onEnterComprehension: () -> Unit,
    onEnterCloze: () -> Unit,
    onEnterExpression: () -> Unit,
    onComplete: (List<String>) -> Unit,
    onExit: () -> Unit,
) {
    val sentences = passage.sentences
    val words = passage.focusWords
    val stageSequence = remember(passage.unitId, passage.contentVersion, passage.dayPlan) {
        lessonStageSequence(passage.dayPlan)
    }
    fun nextStage(current: LessonStage): LessonStage = nextLessonStage(stageSequence, current)
    val firstStage = stageSequence.firstOrNull() ?: LessonStage.PASSAGE
    val initialStage = if (firstStage == LessonStage.WORDS && words.isEmpty()) {
        nextLessonStage(stageSequence, LessonStage.WORDS)
    } else {
        firstStage
    }
    var state by remember(passage.unitId, passage.contentVersion, passage.dayPlan) {
        // 新服务端按当天下发阶段；旧服务端没有 dayPlan 时仍从重点词开始。
        mutableStateOf(LessonFlowState(stage = initialStage))
    }
    val scope = rememberCoroutineScope()

    // 第 4 天直接从理解题开始，第 5 天可能直接从表达开始：进入课堂就要拉取当天数据。
    LaunchedEffect(passage.unitId, passage.contentVersion, passage.dayPlan?.dayIndex) {
        when (state.stage) {
            LessonStage.COMPREHENSION -> onEnterComprehension()
            LessonStage.CLOZE -> onEnterCloze()
            LessonStage.EXPRESSION -> onEnterExpression()
            else -> Unit
        }
    }

    fun goToStage(next: LessonStage) {
        state = state.copy(stage = next)
        when (next) {
            LessonStage.COMPREHENSION -> onEnterComprehension()
            LessonStage.CLOZE -> onEnterCloze()
            LessonStage.EXPRESSION -> onEnterExpression()
            else -> Unit
        }
    }
    val maxSkips = maxSkippableSentences(sentences.size)
    val skippedCount = state.skippedSentenceIds.size

    var recording by remember { mutableStateOf(false) }
    var scoring by remember { mutableStateOf(false) }
    var score by remember { mutableStateOf<Double?>(null) }
    var feedback by remember { mutableStateOf("") }
    var attempt by remember { mutableStateOf(0) }
    var passed by remember { mutableStateOf(false) }
    var cleared by remember { mutableStateOf(false) }
    var clearedScore by remember { mutableStateOf(0.0) }
    var startedAt by remember { mutableStateOf(0L) }

    fun resetAttempts() {
        score = null
        feedback = ""
        attempt = 0
        passed = false
    }

    val currentTarget: String = when (state.stage) {
        LessonStage.SENTENCE -> sentences.getOrNull(state.sentenceIndex)?.english.orEmpty()
        LessonStage.WORDS -> words.getOrNull(state.wordIndex)?.word.orEmpty()
        else -> ""
    }
    val currentLearningItemId: String = when (state.stage) {
        LessonStage.SENTENCE -> sentences.getOrNull(state.sentenceIndex)?.learningItemId.orEmpty()
        LessonStage.WORDS -> words.getOrNull(state.wordIndex)?.learningItemId.orEmpty()
        else -> ""
    }

    val beginHold: () -> Unit = {
        stopAudio()
        scope.launch {
            if (recording || scoring) return@launch
            // 只清本次提示：次数和上一次分数要留着，否则服务端每次都以为是“第一次读”。
            feedback = ""
            if (!startRecording()) {
                feedback = "请允许麦克风权限后再跟读。"
                return@launch
            }
            startedAt = System.currentTimeMillis()
            recording = true
        }
    }

    val endHold: () -> Unit = {
        if (recording) {
            recording = false
            val path = stopRecording()
            if (path.isNullOrBlank()) {
                feedback = "这次录音没有保存好，再按住试一次。"
            } else {
                scope.launch {
                    scoring = true
                    try {
                        val encoded = withContext(Dispatchers.IO) {
                            android.util.Base64.encodeToString(File(path).readBytes(), android.util.Base64.NO_WRAP)
                        }
                        val duration = (System.currentTimeMillis() - startedAt).coerceAtLeast(300L)
                        val result = evaluate(encoded, currentTarget, duration, score, attempt + 1, currentLearningItemId)
                        attempt += 1
                        val value = result.optDouble("score", Double.NaN)
                        if (value.isFinite()) {
                            score = value
                            passed = value > LESSON_PASS_SCORE
                            if (passed) {
                                cleared = true
                                clearedScore = value
                                if (state.stage == LessonStage.WORDS) {
                                    state = state.withWordPass(value)
                                }
                            }
                            feedback = if (passed) {
                                "很好，${value.roundToInt()} 分，可以继续了。"
                            } else {
                                "${value.roundToInt()} 分，再清楚一点，超过 50 分就能继续。"
                            }
                            // 分数出来后用中文语音点评得分点与失分点，孩子不用盯着小字。
                            speakText(speechForResult(value, result))
                        } else {
                            feedback = "老师没听清，再按住试一次。"
                        }
                    } catch (e: Exception) {
                        feedback = "评测没有成功，再按住试一次。"
                    } finally {
                        scoring = false
                    }
                }
            }
        }
    }

    // 不自动翻页：孩子要能盯着屏幕看分数，听完点评后自己点按钮继续。
    // 进入下一个单词时顺带把「要跟读哪个词」说出来。
    LaunchedEffect(state.stage, state.sentenceIndex, state.wordIndex) {
        cleared = false
        clearedScore = 0.0
        score = null
        feedback = ""
        attempt = 0
        passed = false
        if (state.stage == LessonStage.WORDS) {
            words.getOrNull(state.wordIndex)?.let { word ->
                speakText("请跟读单词 ${word.word}。按住按钮，读出这个词。")
            }
        }
    }

    val stepIndex = stageSequence.indexOf(state.stage).takeIf { it >= 0 } ?: stageSequence.lastIndex
    val dayPlan = passage.dayPlan
    val stageLabel = if (dayPlan != null) {
        "本周第 ${dayPlan.dayIndex} 天 · ${lessonStageTitle(state.stage)}"
    } else {
        "第 ${stepIndex + 1} 步 · ${lessonStageTitle(state.stage)}"
    }
    val stepHint = if (dayPlan != null) "第 ${stepIndex + 1}/${stageSequence.size} 步" else ""
    val progressHint = when (state.stage) {
        LessonStage.SENTENCE -> "${state.sentenceIndex + 1}/${sentences.size.coerceAtLeast(1)} 句"
        LessonStage.WORDS -> "${state.wordIndex + 1}/${words.size.coerceAtLeast(1)} 词"
        else -> ""
    }
    LessonHeader(
        stage = stageLabel,
        hint = listOf(stepHint, progressHint).filter { it.isNotBlank() }.joinToString(" · "),
        onExit = {
            stopAudio()
            onExit()
        },
    )

    when (state.stage) {
        LessonStage.PASSAGE -> PassagePage(
            passage = passage,
            busy = busy,
            playingKey = playingKey,
            onPlayAll = playAll,
            onPlaySentence = playSentence,
            nextLabel = when (nextStage(LessonStage.PASSAGE)) {
                LessonStage.SENTENCE -> "开始逐句跟读"
                LessonStage.EXPRESSION -> "进入说一说"
                LessonStage.FINISH -> "完成今天的学习"
                else -> "继续"
            },
            onNext = {
                goToStage(nextStage(LessonStage.PASSAGE))
                resetAttempts()
            },
        )

        LessonStage.SENTENCE -> {
            val sentence = sentences.getOrNull(state.sentenceIndex)
            if (sentence == null) {
                goToStage(nextStage(LessonStage.SENTENCE))
            } else {
                SentencePage(
                    sentence = sentence,
                    index = state.sentenceIndex,
                    total = sentences.size,
                    playingKey = playingKey,
                    busy = busy,
                    recording = recording,
                    scoring = scoring,
                    score = score,
                    attemptHint = attemptLine(attempt, score),
                    feedback = feedback,
                    passed = passed,
                    onPlay = { slow -> playSentence(sentence, slow) },
                    canAdvance = cleared,
                    advanceLabel = if (state.sentenceIndex == sentences.lastIndex) {
                        when (nextStage(LessonStage.SENTENCE)) {
                            LessonStage.GRAMMAR -> "进入语法讲解 →"
                            LessonStage.FINISH -> "完成今天的跟读 →"
                            else -> "继续 →"
                        }
                    } else {
                        "下一句 →"
                    },
                    onAdvance = {
                        state = state.afterSentenceScore(
                            clearedScore,
                            sentences.size,
                            nextStage(LessonStage.SENTENCE),
                        )
                    },
                    canSkip = skippedCount < maxSkips && !scoring && !recording,
                    skipHint = if (maxSkips == 0) {
                        "本课句子少于 4 句，需要全部跟读。"
                    } else {
                        "本课最多可跳过 $maxSkips 句，已跳过 $skippedCount 句。"
                    },
                    onSkip = {
                        stopAudio()
                        state = state.skipCurrentSentence(
                            sentence.id,
                            sentence.learningItemId,
                            sentences.size,
                            nextStage(LessonStage.SENTENCE),
                        )
                        resetAttempts()
                    },
                    onBegin = beginHold,
                    onEnd = endHold,
                )
            }
        }

        LessonStage.WORDS -> {
            val word = words.getOrNull(state.wordIndex)
            if (word == null) {
                goToStage(nextStage(LessonStage.WORDS))
            } else {
                WordPage(
                    word = word,
                    index = state.wordIndex,
                    total = words.size,
                    passes = state.wordPasses,
                    busy = busy,
                    recording = recording,
                    scoring = scoring,
                    score = score,
                    attemptHint = attemptLine(attempt, score),
                    feedback = feedback,
                    passed = passed,
                    onSpeak = { speakText(word.lessonExplanation()) },
                    onPlayWord = {
                        val ref = word.playableClips.firstOrNull { it.kind == "word" }?.audioRef
                            ?: word.playableClips.firstOrNull()?.audioRef
                        if (ref != null) playRef(ref)
                    },
                    canAdvance = state.wordPasses >= WORD_PASS_REQUIRED,
                    advanceLabel = if (state.wordIndex == words.lastIndex) {
                        if (nextStage(LessonStage.WORDS) == LessonStage.PASSAGE) "进入课文 →" else "继续 →"
                    } else {
                        "下一个词 →"
                    },
                    onAdvance = {
                        state = state.advanceWord(words.size, nextStage(LessonStage.WORDS))
                    },
                    onBegin = beginHold,
                    onEnd = endHold,
                )
            }
        }

        LessonStage.GRAMMAR -> GrammarPage(
            points = passage.grammar,
            sentences = sentences,
            busy = busy,
            onSpeak = speakText,
            onPlaySentence = playSentence,
            continueLabel = when (nextStage(LessonStage.GRAMMAR)) {
                LessonStage.COMPREHENSION -> "进入理解题"
                LessonStage.CLOZE -> "进入完形练习"
                LessonStage.FINISH -> "完成今天的学习"
                else -> "继续"
            },
            onContinue = { goToStage(nextStage(LessonStage.GRAMMAR)) },
        )

        LessonStage.COMPREHENSION -> ComprehensionScreen(
            items = comprehension.items,
            loading = comprehension.loading,
            selections = comprehension.selections,
            grade = comprehension.grade,
            error = comprehension.error,
            onSelect = comprehension.onSelect,
            onSubmit = comprehension.onSubmit,
            onContinue = { goToStage(nextStage(LessonStage.COMPREHENSION)) },
            onSkip = { goToStage(nextStage(LessonStage.COMPREHENSION)) },
        )

        LessonStage.CLOZE -> ClozeScreen(
            grammar = cloze.grammar,
            items = cloze.items,
            loading = cloze.loading,
            batchIndex = cloze.batchIndex,
            selections = cloze.selections,
            grade = cloze.grade,
            error = cloze.error,
            onSelect = cloze.onSelect,
            onSubmit = cloze.onSubmit,
            onNext = cloze.onNext,
            onContinue = { goToStage(nextStage(LessonStage.CLOZE)) },
            continueLabel = when (nextStage(LessonStage.CLOZE)) {
                LessonStage.EXPRESSION -> "进入表达任务"
                LessonStage.FINISH -> "完成今天的学习"
                else -> "继续"
            },
            onExit = {
                cloze.onExit()
                goToStage(LessonStage.FINISH)
            },
        )

        LessonStage.EXPRESSION -> ExpressionScreen(
            task = expression.task,
            loading = expression.loading,
            answer = expression.answer,
            grade = expression.grade,
            error = expression.error,
            onAnswerChange = expression.onAnswerChange,
            onSubmit = expression.onSubmit,
            onDone = { goToStage(nextStage(LessonStage.EXPRESSION)) },
            onSkip = { goToStage(nextStage(LessonStage.EXPRESSION)) },
        )

        LessonStage.FINISH -> FinishPage(
            dayPlan = dayPlan,
            skippedCount = skippedCount,
            reviewCount = state.skippedLearningItemIds.size,
            onFinish = {
                stopAudio()
                onComplete(state.skippedLearningItemIds)
            },
        )
    }
}

@Composable
private fun LessonHeader(stage: String, hint: String, onExit: () -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        GrowthTextButton("退出本节课程", onExit, emoji = "←")
        Spacer(Modifier.weight(1f))
        if (hint.isNotBlank()) {
            GrowthPill(hint, GrowthColors.PrimaryDeep, GrowthColors.PrimaryWash)
        }
    }
    Text(stage, style = MaterialTheme.typography.labelLarge, color = GrowthColors.InkSoft)
}

@Composable
private fun PassagePage(
    passage: LessonPassage,
    busy: Boolean,
    playingKey: String,
    onPlayAll: (Boolean) -> Unit,
    onPlaySentence: (PassageSentence, Boolean) -> Unit,
    nextLabel: String,
    onNext: () -> Unit,
) {
    var slow by remember { mutableStateOf(false) }
    val playing = playingKey.isNotBlank()

    GrowthCard(
        modifier = Modifier.fillMaxWidth(),
        fill = GrowthColors.BlueWash,
        outline = GrowthColors.Blue.copy(alpha = 0.22f),
    ) {
        GrowthSectionTitle("今日课文", "📖")
        Text(passage.title, style = MaterialTheme.typography.titleLarge, color = GrowthColors.Ink)
        passage.dayPlan?.let { day ->
            Text(
                "第 ${day.dayIndex} 天 · ${day.title}",
                style = MaterialTheme.typography.labelLarge,
                color = GrowthColors.PrimaryDeep,
            )
        }
        Text(
            passage.dayPlan?.focusZh?.takeIf { it.isNotBlank() }
                ?: "重点词学完了，先听两遍整篇，再一句一句跟读。",
            style = MaterialTheme.typography.bodySmall,
            color = GrowthColors.InkSoft,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            GrowthSecondaryButton(
                if (!slow) "✓ 正常语速" else "正常语速",
                { slow = false },
                modifier = Modifier.weight(1f),
            )
            GrowthSecondaryButton(
                if (slow) "✓ 慢速" else "慢速",
                { slow = true },
                modifier = Modifier.weight(1f),
            )
        }
        GrowthPrimaryButton(
            if (playing) "播放中…" else "播放整篇",
            { onPlayAll(slow) },
            emoji = "▶",
            enabled = !busy,
        )
    }

    passage.paragraphs.forEach { paragraph ->
        GrowthCard(modifier = Modifier.fillMaxWidth()) {
            paragraph.sentences.forEach { sentence ->
                Text(
                    sentence.english,
                    style = MaterialTheme.typography.titleMedium,
                    color = GrowthColors.Ink,
                )
                if (sentence.chinese.isNotBlank()) {
                    Text(
                        sentence.chinese,
                        style = MaterialTheme.typography.bodyMedium,
                        color = GrowthColors.InkSoft,
                    )
                }
                GrowthTextButton("听这句", { onPlaySentence(sentence, slow) }, emoji = "🔊")
            }
        }
    }

    GrowthPrimaryButton(nextLabel, onNext, emoji = "🎤")
}

@Composable
private fun SentencePage(
    sentence: PassageSentence,
    index: Int,
    total: Int,
    playingKey: String,
    busy: Boolean,
    recording: Boolean,
    scoring: Boolean,
    score: Double?,
    attemptHint: String,
    feedback: String,
    passed: Boolean,
    canAdvance: Boolean,
    advanceLabel: String,
    canSkip: Boolean,
    skipHint: String,
    onAdvance: () -> Unit,
    onSkip: () -> Unit,
    onPlay: (Boolean) -> Unit,
    onBegin: () -> Unit,
    onEnd: () -> Unit,
) {
    val normalPlaying = playingKey == "${sentence.id}:normal"
    val slowPlaying = playingKey == "${sentence.id}:slow"
    GrowthCard(
        modifier = Modifier.fillMaxWidth(),
        fill = GrowthColors.BlueWash,
        outline = GrowthColors.Blue.copy(alpha = 0.22f),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            GrowthSectionTitle("分句跟读", "🎤")
            Spacer(Modifier.weight(1f))
            GrowthPill("${index + 1}/$total", GrowthColors.PrimaryDeep, GrowthColors.PrimaryWash)
        }
        Text(
            sentence.english,
            style = MaterialTheme.typography.titleLarge,
            lineHeight = 34.sp,
            color = GrowthColors.Ink,
        )
        if (sentence.chinese.isNotBlank()) {
            Text(sentence.chinese, style = MaterialTheme.typography.bodyMedium, color = GrowthColors.InkSoft)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            GrowthSecondaryButton(
                if (normalPlaying) "▶ 正常" else "正常语速",
                { onPlay(false) },
                modifier = Modifier.weight(1f),
                enabled = !busy && sentence.audio.normalRef != null,
            )
            GrowthSecondaryButton(
                if (slowPlaying) "▶ 慢速" else "慢速",
                { onPlay(true) },
                modifier = Modifier.weight(1f),
                enabled = !busy && sentence.audio.slowRef != null,
            )
        }
        Text(attemptHint, style = MaterialTheme.typography.labelLarge, color = GrowthColors.PrimaryDeep)
        LessonHoldButton(recording = recording, enabled = !scoring, onPress = onBegin, onRelease = onEnd)
        if (scoring) {
            Text("老师正在听…", style = MaterialTheme.typography.bodySmall, color = GrowthColors.InkSoft)
        }
        if (feedback.isNotBlank()) {
            Text(feedback, style = MaterialTheme.typography.bodyMedium, color = GrowthColors.Ink)
        }
        if (passed) {
            Text(
                "打分完成，看完分数再点下面的按钮继续。",
                style = MaterialTheme.typography.bodySmall,
                color = GrowthColors.PrimaryDeep,
            )
        }
        if (canAdvance) {
            GrowthPrimaryButton(advanceLabel, onAdvance, emoji = "→")
        } else {
            Text(
                "这句超过 50 分才能继续。",
                style = MaterialTheme.typography.bodySmall,
                color = GrowthColors.InkSoft,
            )
            GrowthSecondaryButton(
                "暂时跳过该句",
                onSkip,
                enabled = canSkip,
            )
            Text(
                skipHint,
                style = MaterialTheme.typography.bodySmall,
                color = GrowthColors.InkSoft,
            )
        }
    }
}

@Composable
private fun WordPage(
    word: FocusWord,
    index: Int,
    total: Int,
    passes: Int,
    busy: Boolean,
    recording: Boolean,
    scoring: Boolean,
    score: Double?,
    attemptHint: String,
    feedback: String,
    passed: Boolean,
    canAdvance: Boolean,
    advanceLabel: String,
    onAdvance: () -> Unit,
    onSpeak: () -> Unit,
    onPlayWord: () -> Unit,
    onBegin: () -> Unit,
    onEnd: () -> Unit,
) {
    GrowthCard(
        modifier = Modifier.fillMaxWidth(),
        fill = GrowthColors.SunWash,
        outline = GrowthColors.Sun.copy(alpha = 0.28f),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            GrowthSectionTitle("重点词汇", "⭐")
            Spacer(Modifier.weight(1f))
            GrowthPill("${index + 1}/$total", GrowthColors.SunDeep, GrowthColors.Surface)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(word.word, style = MaterialTheme.typography.headlineMedium, color = GrowthColors.Ink)
            Spacer(Modifier.width(10.dp))
            if (word.pos.isNotBlank()) {
                GrowthPill(word.pos, GrowthColors.PrimaryDeep, GrowthColors.PrimaryWash)
            }
        }
        if (word.phonetic.isNotBlank()) {
            Text(word.phonetic, style = MaterialTheme.typography.titleMedium, color = GrowthColors.InkSoft)
        }
        Text(
            "请跟读这个单词：${word.word}",
            style = MaterialTheme.typography.titleMedium,
            color = GrowthColors.PrimaryDeep,
        )
        if (word.meaningZh.isNotBlank()) {
            Text(word.meaningZh, style = MaterialTheme.typography.titleMedium, color = GrowthColors.Ink)
        }

        Text("变形", style = MaterialTheme.typography.labelLarge, color = GrowthColors.InkSoft)
        if (word.forms.isEmpty()) {
            Text("这个词没有需要特别记的变形。", style = MaterialTheme.typography.bodyMedium, color = GrowthColors.InkSoft)
        } else {
            Text(word.forms.joinToString(" · "), style = MaterialTheme.typography.bodyLarge, color = GrowthColors.Ink)
        }

        if (word.examples.isNotEmpty()) {
            Text("例句", style = MaterialTheme.typography.labelLarge, color = GrowthColors.InkSoft)
            word.examples.forEach { example ->
                Text(example.en, style = MaterialTheme.typography.bodyLarge, color = GrowthColors.Ink)
                if (example.zh.isNotBlank()) {
                    Text(example.zh, style = MaterialTheme.typography.bodySmall, color = GrowthColors.InkSoft)
                }
            }
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            GrowthSecondaryButton(
                "🔊 听讲解",
                onSpeak,
                modifier = Modifier.weight(1f),
                enabled = !busy,
            )
            GrowthSecondaryButton(
                "播放单词",
                onPlayWord,
                modifier = Modifier.weight(1f),
                enabled = !busy && word.playableClips.isNotEmpty(),
            )
        }

        Text(
            "跟读通过 $passes/$WORD_PASS_REQUIRED 次",
            style = MaterialTheme.typography.labelLarge,
            color = GrowthColors.SunDeep,
        )
        Text(attemptHint, style = MaterialTheme.typography.labelLarge, color = GrowthColors.SunDeep)
        LessonHoldButton(recording = recording, enabled = !scoring, onPress = onBegin, onRelease = onEnd)
        if (scoring) {
            Text("老师正在听…", style = MaterialTheme.typography.bodySmall, color = GrowthColors.InkSoft)
        }
        if (feedback.isNotBlank()) {
            Text(feedback, style = MaterialTheme.typography.bodyMedium, color = GrowthColors.Ink)
        }
        Text(
            "同一个词要跟读超过 50 分 $WORD_PASS_REQUIRED 次，才能进入下一个词。",
            style = MaterialTheme.typography.bodySmall,
            color = GrowthColors.InkSoft,
        )
        if (canAdvance) {
            GrowthPrimaryButton(advanceLabel, onAdvance, emoji = "→")
        }
    }
}

@Composable
private fun GrammarPage(
    points: List<GrammarPoint>,
    sentences: List<PassageSentence>,
    busy: Boolean,
    onSpeak: (String) -> Unit,
    onPlaySentence: (PassageSentence, Boolean) -> Unit,
    continueLabel: String,
    onContinue: () -> Unit,
) {
    if (points.isEmpty()) {
        GrowthCard(modifier = Modifier.fillMaxWidth()) {
            GrowthSectionTitle("语法讲解", "🧩")
            Text(
                "本节课没有额外的语法点，把课文读熟就是最好的语法练习。",
                style = MaterialTheme.typography.bodyMedium,
                color = GrowthColors.InkSoft,
            )
        }
    }
    points.forEach { point ->
        GrowthCard(
            modifier = Modifier.fillMaxWidth(),
            fill = GrowthColors.SunWash,
            outline = GrowthColors.Sun.copy(alpha = 0.28f),
        ) {
            GrowthSectionTitle(point.title.ifBlank { "语法" }, "🧩")
            if (point.pattern.isNotBlank()) {
                Text(point.pattern, style = MaterialTheme.typography.titleMedium, color = GrowthColors.Ink)
            }
            if (point.explanation.isNotBlank()) {
                Text(point.explanation, style = MaterialTheme.typography.bodyMedium, color = GrowthColors.InkSoft)
            }
            if (point.commonError.isNotBlank()) {
                Text(
                    "容易错：${point.commonError}",
                    style = MaterialTheme.typography.bodySmall,
                    color = GrowthColors.SunDeep,
                )
            }
            point.examples.forEach { example ->
                Text(example.en, style = MaterialTheme.typography.bodyLarge, color = GrowthColors.Ink)
                if (example.zh.isNotBlank()) {
                    Text(example.zh, style = MaterialTheme.typography.bodySmall, color = GrowthColors.InkSoft)
                }
                val matched = sentences.firstOrNull { it.english.trim().equals(example.en.trim(), ignoreCase = true) }
                if (matched != null) {
                    GrowthTextButton("听例句", { onPlaySentence(matched, false) }, emoji = "🔊")
                }
            }
            GrowthSecondaryButton(
                "重复收听讲解",
                { onSpeak(grammarSpeech(point)) },
                emoji = "🎧",
                enabled = !busy,
            )
        }
    }
    GrowthPrimaryButton(continueLabel, onContinue, emoji = "📖")
}

/**
 * P4-02：理解题页。
 *
 * 题目一次判分，不要求达到固定正确率；没准备好或接口失败时可以跳过，避免阻断
 * 后续的完形与表达练习。
 */
@Composable
internal fun ComprehensionScreen(
    items: List<ComprehensionItem>,
    loading: Boolean,
    selections: Map<String, String>,
    grade: ComprehensionGrade?,
    error: String,
    onSelect: (String, String) -> Unit,
    onSubmit: () -> Unit,
    onContinue: () -> Unit,
    onSkip: () -> Unit,
) {
    GrowthCard(
        modifier = Modifier.fillMaxWidth(),
        fill = GrowthColors.BlueWash,
        outline = GrowthColors.Blue.copy(alpha = 0.22f),
    ) {
        GrowthSectionTitle("读懂课文了吗？", "📖")
        Text(
            "根据课文回答下面的题。提交后可以看到答案和解析。",
            style = MaterialTheme.typography.bodySmall,
            color = GrowthColors.InkSoft,
        )

        items.forEachIndexed { index, item ->
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    "${index + 1}. ${item.prompt}",
                    style = MaterialTheme.typography.bodyLarge,
                    color = GrowthColors.Ink,
                )
                item.options.forEach { option ->
                    val selected = selections[item.id] == option
                    GrowthSecondaryButton(
                        if (selected) "✓ ${item.optionLabel(option)}" else item.optionLabel(option),
                        { onSelect(item.id, option) },
                        enabled = !loading && grade == null,
                    )
                }
            }
        }

        if (loading) {
            Text("正在准备理解题…", style = MaterialTheme.typography.bodySmall, color = GrowthColors.InkSoft)
        }
        if (error.isNotBlank()) {
            Text(error, style = MaterialTheme.typography.bodySmall, color = GrowthColors.PrimaryDeep)
        }
        if (!loading && items.isEmpty() && error.isBlank()) {
            Text(
                "这一课暂时没有理解题，可以先进入完形练习。",
                style = MaterialTheme.typography.bodySmall,
                color = GrowthColors.InkSoft,
            )
        }

        val result = grade
        if (result == null) {
            GrowthPrimaryButton(
                "提交理解题",
                onSubmit,
                emoji = "✅",
                enabled = !loading && items.isNotEmpty() && selections.size == items.size,
                busy = loading,
            )
        } else {
            Text(
                "答对 ${result.correct}/${result.total}，正确率 ${(result.accuracy * 100).roundToInt()}%",
                style = MaterialTheme.typography.titleMedium,
                color = if (result.correct == result.total) GrowthColors.MintDeep else GrowthColors.PrimaryDeep,
            )
            result.details.forEach { detail ->
                val item = items.firstOrNull { it.id == detail.itemId }
                val correctAnswer = item?.optionLabel(detail.correctAnswer) ?: detail.correctAnswer
                Text(
                    "${if (detail.correct) "✅" else "❌"} 正确答案：$correctAnswer",
                    style = MaterialTheme.typography.bodyMedium,
                    color = GrowthColors.Ink,
                )
                if (detail.explanationZh.isNotBlank()) {
                    Text(
                        "   ${detail.explanationZh}",
                        style = MaterialTheme.typography.bodySmall,
                        color = GrowthColors.InkSoft,
                    )
                }
            }
            GrowthPrimaryButton("进入完形练习", onContinue, emoji = "✏️")
        }
        GrowthSecondaryButton("跳过理解题", onSkip, enabled = !loading)
    }
}

/**
 * P4-03：角色扮演/复述页。
 *
 * 首版只收英文长文本，不接录音/ASR；判分后展示必用短语覆盖率和参考答案。
 */
@Composable
internal fun ExpressionScreen(
    task: ExpressionTask?,
    loading: Boolean,
    answer: String,
    grade: ExpressionGrade?,
    error: String,
    onAnswerChange: (String) -> Unit,
    onSubmit: () -> Unit,
    onDone: () -> Unit,
    onSkip: () -> Unit,
) {
    GrowthCard(
        modifier = Modifier.fillMaxWidth(),
        fill = GrowthColors.SunWash,
        outline = GrowthColors.Sun.copy(alpha = 0.30f),
    ) {
        GrowthSectionTitle("说一说", "🎭")
        if (task == null) {
            Text(
                if (loading) "正在准备表达任务…" else "这一课暂时没有表达任务，可以跳过。",
                style = MaterialTheme.typography.bodyMedium,
                color = GrowthColors.InkSoft,
            )
        } else {
            GrowthPill(task.kindLabel(), GrowthColors.SunDeep, GrowthColors.CreamDeep)
            Text(task.title, style = MaterialTheme.typography.titleMedium, color = GrowthColors.Ink)
            if (task.scenarioZh.isNotBlank()) {
                Text(task.scenarioZh, style = MaterialTheme.typography.bodyMedium, color = GrowthColors.InkSoft)
            }
            if (task.promptZh.isNotBlank()) {
                Text(task.promptZh, style = MaterialTheme.typography.bodyMedium, color = GrowthColors.InkSoft)
            }
            if (task.promptEn.isNotBlank()) {
                Text(task.promptEn, style = MaterialTheme.typography.bodyLarge, color = GrowthColors.Ink)
            }
            if (task.requiredPhrases.isNotEmpty()) {
                Text(
                    "必用短语：${task.requiredPhrases.joinToString(" · ")}",
                    style = MaterialTheme.typography.bodySmall,
                    color = GrowthColors.PrimaryDeep,
                )
            }
            GrowthTextField(
                value = answer,
                onValue = onAnswerChange,
                label = "写下你的表达（英文）",
                placeholder = "用上上面的必用短语，写 1–3 句。",
                leadingEmoji = "✍️",
                singleLine = false,
                minLines = 4,
            )
        }

        if (loading) {
            Text("正在提交表达…", style = MaterialTheme.typography.bodySmall, color = GrowthColors.InkSoft)
        }
        if (error.isNotBlank()) {
            Text(error, style = MaterialTheme.typography.bodySmall, color = GrowthColors.PrimaryDeep)
        }

        val result = grade
        if (result != null) {
            val phraseTotal = task?.requiredPhrases?.size
                ?: (result.matchedPhrases.size + result.missingPhrases.size)
            Text(
                "用上 ${result.matchedPhrases.size}/$phraseTotal 个必用短语，覆盖率 ${(result.coverage * 100).roundToInt()}%",
                style = MaterialTheme.typography.titleMedium,
                color = if (result.passed) GrowthColors.MintDeep else GrowthColors.PrimaryDeep,
            )
            if (result.missingPhrases.isNotEmpty()) {
                Text(
                    "还差：${result.missingPhrases.joinToString("、")}",
                    style = MaterialTheme.typography.bodySmall,
                    color = GrowthColors.PrimaryDeep,
                )
            }
            if (result.feedbackZh.isNotBlank()) {
                Text(result.feedbackZh, style = MaterialTheme.typography.bodyMedium, color = GrowthColors.InkSoft)
            }
            if (result.referenceAnswer.isNotBlank()) {
                Text("参考答案：${result.referenceAnswer}", style = MaterialTheme.typography.bodyMedium, color = GrowthColors.Ink)
            }
        }

        when {
            loading -> Unit
            result == null -> GrowthPrimaryButton(
                "提交表达",
                onSubmit,
                emoji = "✅",
                enabled = task != null && answer.isNotBlank(),
            )
            result.passed -> GrowthPrimaryButton("完成这堂课", onDone, emoji = "🎉")
            else -> GrowthPrimaryButton(
                "再提交一次",
                onSubmit,
                emoji = "🔁",
                enabled = task != null && answer.isNotBlank(),
            )
        }
        GrowthSecondaryButton("跳过表达，直接完成", onSkip, enabled = !loading)
    }
}

@Composable
private fun FinishPage(
    dayPlan: LessonDayPlan?,
    skippedCount: Int,
    reviewCount: Int,
    onFinish: () -> Unit,
) {
    val weekCompleted = dayPlan?.weekCompleted == true ||
        (dayPlan != null && dayPlan.dayIndex >= dayPlan.dayCount)
    GrowthCard(
        modifier = Modifier.fillMaxWidth(),
        fill = GrowthColors.SunWash,
        outline = GrowthColors.Sun.copy(alpha = 0.28f),
    ) {
        GrowthSectionTitle(if (weekCompleted) "本周学完啦" else "今天的学习完成", "🎉")
        if (dayPlan != null) {
            Text(
                "本周第 ${dayPlan.dayIndex} 天 / 共 ${dayPlan.dayCount} 天 · ${dayPlan.title}",
                style = MaterialTheme.typography.titleMedium,
                color = GrowthColors.PrimaryDeep,
            )
            Text(
                if (weekCompleted) {
                    "这一周的 5 天内容都走完了。下次开课会自动进入复习，不用手动切天。"
                } else {
                    "明天再打开课堂，会自动进入第 ${dayPlan.dayIndex + 1} 天，不用家长或老师切换。"
                },
                style = MaterialTheme.typography.bodyMedium,
                color = GrowthColors.InkSoft,
            )
        } else {
            Text(
                "重点词汇、读课文、分句跟读、语法讲解和完形练习都走完了。",
                style = MaterialTheme.typography.bodyMedium,
                color = GrowthColors.InkSoft,
            )
        }
        if (skippedCount > 0) {
            Text(
                if (reviewCount >= skippedCount) {
                    "有 $skippedCount 句暂时跳过，已加入下一次复习，不会丢。"
                } else {
                    "有 $skippedCount 句暂时跳过，其中 $reviewCount 句已加入复习。"
                },
                style = MaterialTheme.typography.bodyMedium,
                color = GrowthColors.PrimaryDeep,
            )
        }
        Text(
            "点下面的按钮结束本节课。",
            style = MaterialTheme.typography.bodySmall,
            color = GrowthColors.InkSoft,
        )
    }
    GrowthPrimaryButton("完成今天的课堂", onFinish, emoji = "🎉")
}

/** 与现有课堂一致的按住说话按钮；文本单独一份，避免影响老页面。 */
@Composable
private fun LessonHoldButton(
    recording: Boolean,
    enabled: Boolean,
    onPress: () -> Unit,
    onRelease: () -> Unit,
) {
    var pressed by remember { mutableStateOf(false) }
    val active = pressed || recording
    // 与主课堂一致：手势只安装一次，enabled 通过最新值读取，
    // 避免录音开始后的重组取消正在按住的手势。
    val enabledState = rememberUpdatedState(enabled)
    val onPressState = rememberUpdatedState(onPress)
    val onReleaseState = rememberUpdatedState(onRelease)
    Box(
        Modifier
            .fillMaxWidth()
            .height(64.dp)
            .clip(GrowthShapes.Button)
            .background(if (active) GrowthColors.Primary.copy(alpha = 0.78f) else GrowthColors.Primary)
            .pointerInput(Unit) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    if (!enabledState.value) return@awaitEachGesture
                    down.consume()
                    pressed = true
                    onPressState.value()
                    waitForUpOrCancellation()
                    pressed = false
                    onReleaseState.value()
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Text(
            if (active) "松开，老师听听" else "按住跟读",
            style = MaterialTheme.typography.labelLarge,
            color = Color.White,
        )
    }
}
