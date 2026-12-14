/**
 * Offline-first study helpers — no AI key, no network.
 *
 * Pure functions that return plain text only (never HTML), so callers can
 * safely assign results with textContent. Following the repo's existing
 * client-util pattern (client/js/linkEncoding.js attaches `window.X`;
 * client/js/chatbot.js / toast.js add a guarded `module.exports`), this
 * exposes `window.StudyTools` in the browser and the same object via
 * `module.exports` under Node/Jest (jsdom).
 */
(function () {
    'use strict';

    const MAX_NOTE_LENGTH = 20000;
    const DEFAULT_SUMMARY_SENTENCES = 3;
    const MAX_SUMMARY_SENTENCES = 20;
    const DEFAULT_ATTENDANCE_TARGET = 75;
    // Same epsilon as server/routes/attendance.routes.js (bunk-plan) and
    // client/js/pages/student-attendance.js (computeBunkRowsFromSummary):
    // at 80%/85% targets float error alone would otherwise inflate the
    // recovery count by one (e.g. 0/1 at 80% needs 4 more, not 5).
    const ATTENDANCE_EPSILON = 1e-9;

    const STOPWORDS = new Set([
        'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'when',
        'while', 'at', 'by', 'for', 'with', 'about', 'against', 'between',
        'into', 'through', 'during', 'before', 'after', 'above', 'below',
        'to', 'from', 'up', 'down', 'in', 'out', 'on', 'off', 'over', 'under',
        'again', 'further', 'once', 'here', 'there', 'all', 'any', 'both',
        'each', 'few', 'more', 'most', 'other', 'some', 'such', 'no', 'nor',
        'not', 'only', 'own', 'same', 'so', 'than', 'too', 'very', 'can',
        'will', 'just', 'should', 'now', 'is', 'are', 'was', 'were', 'be',
        'been', 'being', 'have', 'has', 'had', 'having', 'do', 'does', 'did',
        'doing', 'would', 'shall', 'could', 'may', 'might', 'must', 'i', 'you',
        'he', 'she', 'it', 'we', 'they', 'them', 'his', 'her', 'its', 'our',
        'their', 'this', 'that', 'these', 'those', 'am', 'as', 'of', 'also',
        'one', 'two', 'per', 'via', 'e', 'g', 'etc', 'vs', "don't", "can't",
        "won't", "isn't", "aren't", "doesn't", "didn't", 'let', 'get', 'gets'
    ]);

    function resolvePositiveCap(options, fallback) {
        let raw;
        if (typeof options === 'number') {
            raw = options;
        } else if (options && typeof options === 'object') {
            raw = options.maxLength;
        }
        const value = Number(raw);
        if (raw === undefined || raw === null || raw === '' || !Number.isFinite(value) || value <= 0) {
            return fallback;
        }
        return Math.floor(value);
    }

    /**
     * Normalize pasted note text: strip markdown/HTML noise, collapse
     * whitespace, and cap the result at maxLength characters
     * (default MAX_NOTE_LENGTH). Non-string input returns ''.
     * Plain text only — tags are removed, never emitted.
     */
    function cleanNoteText(text, options) {
        if (typeof text !== 'string') return '';

        const maxLength = resolvePositiveCap(options, MAX_NOTE_LENGTH);
        // Bound work on huge pastes before running the regex passes; the
        // final cap below still applies to whatever survives cleaning.
        let value = text.length > maxLength * 5 ? text.slice(0, maxLength * 5) : text;

        value = value.replace(/[\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000\ufeff]/g, ' ');
        value = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
        value = value.replace(/\r\n?/g, '\n');

        value = value.replace(/<!--[\s\S]*?-->/g, ' ');
        value = value.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
        value = value.replace(/\\([\\`*_{}\[\]()#+\-.!|>])/g, '$1');
        value = value.replace(/<((?:https?|ftp):\/\/[^>\s]+)>/gi, '$1');
        value = value.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
        value = value.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
        value = value.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
        value = value.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');

        value = value.replace(/^[ \t]*```[^\n]*$/gm, '');
        value = value.replace(/```/g, ' ');

        value = value.split('\n').map((rawLine) => {
            let line = rawLine.replace(/[ \t]+/g, ' ').trim();
            if (/^[-=*_]+$/.test(line.replace(/\s/g, '')) && line.replace(/\s/g, '').length >= 3) {
                return ''; // horizontal rule
            }
            if (/^-+$/.test(line.replace(/[\s|]/g, '')) && line.indexOf('|') !== -1) {
                return ''; // markdown table separator
            }
            line = line.replace(/^#{1,6}\s+/, '');
            line = line.replace(/^(?:>\s?)+/, '');
            line = line.replace(/^(?:[-*+\u2022]\s+|\d+[.)]\s+)/, '');
            return line.replace(/\|/g, ' ').trim();
        }).join('\n');

        value = value.replace(/~~([^~]+)~~/g, '$1');
        value = value.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
        value = value.replace(/___([^_]+)___/g, '$1');
        value = value.replace(/\*\*([^*]+)\*\*/g, '$1');
        value = value.replace(/__([^_]+)__/g, '$1');
        value = value.replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=$|[\s).,;:!?])/g, '$1$2');
        value = value.replace(/(^|[\s(])_([^_\s][^_]*?)_(?=$|[\s).,;:!?])/g, '$1$2');
        value = value.replace(/``([^`]+)``/g, '$1');
        value = value.replace(/`([^`]+)`/g, '$1');

        value = value.replace(/[ \t]+/g, ' ');
        value = value.split('\n').map((line) => line.trim()).join('\n');
        value = value.replace(/\n{3,}/g, '\n\n');
        value = value.replace(/ ([.!?,;:%])/g, '$1');
        value = value.trim();

        if (value.length > maxLength) {
            value = value.slice(0, maxLength).replace(/\s+$/, '');
        }
        return value;
    }

    function tokenize(text) {
        return text.toLowerCase().match(/[\p{L}\p{N}]+(?:['\u2019][\p{L}]+)?/gu) || [];
    }

    function keywordTokens(tokens) {
        return tokens.filter((token) => token.length >= 2 && !STOPWORDS.has(token));
    }

    function splitSentences(cleaned) {
        const placeholder = '\u0001';
        let protectedText = cleaned.replace(/\s+/g, ' ').trim();
        // Keep decimals and common abbreviations from looking like ends.
        protectedText = protectedText.replace(/(\d)\.(\d)/g, '$1' + placeholder + '$2');
        protectedText = protectedText.replace(/(\d)\.(\d)/g, '$1' + placeholder + '$2');
        protectedText = protectedText.replace(
            /\b(?:e\.g|i\.e|etc|vs|dr|mr|mrs|ms|prof|sr|jr|st|fig)\./gi,
            (match) => match.replace(/\./g, placeholder)
        );

        const sentences = [];
        let buffer = '';
        for (let i = 0; i < protectedText.length; i++) {
            const ch = protectedText[i];
            buffer += ch;
            if (ch === '.' || ch === '!' || ch === '?') {
                while (i + 1 < protectedText.length && '.!?'.indexOf(protectedText[i + 1]) !== -1) {
                    buffer += protectedText[++i];
                }
                while (i + 1 < protectedText.length && '"\'\u201d\u2019)]}'.indexOf(protectedText[i + 1]) !== -1) {
                    buffer += protectedText[++i];
                }
                const done = buffer.trim();
                if (done) sentences.push(done);
                buffer = '';
            }
        }
        const tail = buffer.trim();
        if (tail) sentences.push(tail);

        return sentences.map((sentence) => sentence.split(placeholder).join('.'));
    }

    function resolveSentenceCount(options, available) {
        let raw;
        if (typeof options === 'number') {
            raw = options;
        } else if (options && typeof options === 'object') {
            if (options.sentences !== undefined) raw = options.sentences;
            else if (options.count !== undefined) raw = options.count;
            else if (options.maxSentences !== undefined) raw = options.maxSentences;
            else if (options.sentenceCount !== undefined) raw = options.sentenceCount;
        }
        if (raw === undefined || raw === null || raw === '') {
            return Math.min(DEFAULT_SUMMARY_SENTENCES, available);
        }
        const value = Number(raw);
        if (!Number.isFinite(value)) {
            return Math.min(DEFAULT_SUMMARY_SENTENCES, available);
        }
        const count = Math.floor(value);
        if (count <= 0) return 0;
        return Math.min(count, MAX_SUMMARY_SENTENCES, available);
    }

    /**
     * Extractive summary: score sentences by keyword frequency (length-
     * normalized, small first/last position bonus), then greedily pick
     * top-N with a redundancy penalty so near-duplicates lose to a
     * different key sentence. Returned in original order, plain text.
     * Empty/short/garbage input returns '' or the single fragment.
     */
    function summarizeNotes(text, options) {
        const cleaned = cleanNoteText(text);
        if (!cleaned) return '';

        const seen = new Set();
        const candidates = [];
        splitSentences(cleaned).forEach((sentence, index) => {
            const tokens = tokenize(sentence);
            if (tokens.length === 0) return;
            const dedupeKey = sentence.toLowerCase().replace(/\s+/g, ' ').trim();
            if (seen.has(dedupeKey)) return;
            seen.add(dedupeKey);
            candidates.push({
                text: sentence,
                index,
                tokens,
                keywords: keywordTokens(tokens)
            });
        });
        if (candidates.length === 0) return '';

        // Prefer real sentences; fall back to fragments for very short input.
        const meaningful = candidates.filter((candidate) => candidate.tokens.length >= 2);
        const pool = meaningful.length > 0 ? meaningful : candidates;

        const wanted = resolveSentenceCount(options, pool.length);
        if (wanted <= 0) return '';
        if (pool.length <= wanted) {
            return pool.map((candidate) => candidate.text).join(' ');
        }

        const frequencies = new Map();
        pool.forEach((candidate) => {
            candidate.keywords.forEach((word) => {
                frequencies.set(word, (frequencies.get(word) || 0) + 1);
            });
            candidate.keywordSet = new Set(candidate.keywords);
        });

        pool.forEach((candidate) => {
            const total = candidate.keywords.reduce((sum, word) => sum + (frequencies.get(word) || 0), 0);
            let score = total / Math.sqrt(candidate.keywords.length || 1);
            if (candidate.index === 0) score *= 1.15;
            else if (candidate.index === pool[pool.length - 1].index && pool.length > 2) score *= 1.05;
            candidate.score = score;
        });

        function overlapWith(candidate, others) {
            let worst = 0;
            others.forEach((other) => {
                let shared = 0;
                candidate.keywordSet.forEach((word) => {
                    if (other.keywordSet.has(word)) shared++;
                });
                const denominator = Math.min(candidate.keywordSet.size, other.keywordSet.size);
                const overlap = denominator > 0 ? shared / denominator : 0;
                if (overlap > worst) worst = overlap;
            });
            return worst;
        }

        const remaining = pool.slice();
        const selected = [];
        while (selected.length < wanted && remaining.length > 0) {
            let bestPos = 0;
            let bestAdjusted = -Infinity;
            remaining.forEach((candidate, pos) => {
                const penalty = selected.length > 0 ? overlapWith(candidate, selected) : 0;
                const adjusted = candidate.score * (1 - 0.7 * penalty);
                if (adjusted > bestAdjusted) {
                    bestAdjusted = adjusted;
                    bestPos = pos;
                }
            });
            selected.push(remaining.splice(bestPos, 1)[0]);
        }

        return selected
            .sort((a, b) => a.index - b.index)
            .map((candidate) => candidate.text)
            .join(' ');
    }

    function firstDefined(source, keys) {
        for (let i = 0; i < keys.length; i++) {
            const value = source[keys[i]];
            if (value !== undefined && value !== null && value !== '') return value;
        }
        return undefined;
    }

    function formatNumber(value) {
        return String(Number(value.toFixed(2)));
    }

    const INVALID_ATTENDANCE_MESSAGE = "I couldn't work that out from those numbers. "
        + 'Please share the classes attended, the classes held, and your target '
        + 'percentage, then try again.';

    /**
     * Plain-English attendance answer. Accepts
     * `{ attended, held, target }` (target is a percentage such as 75;
     * a fraction such as 0.75 is also understood) or positional
     * `(attended, held, target)`. Uses the server bunk-plan math,
     * epsilon included (attendance.routes.js / student-attendance.js).
     */
    function answerAttendanceQuestion(input, maybeHeld, maybeTarget) {
        let source;
        if (typeof input === 'number' || (typeof input === 'string' && input.trim() !== '' && Number.isFinite(Number(input)))) {
            source = { attended: input, held: maybeHeld, target: maybeTarget };
        } else if (input && typeof input === 'object' && !Array.isArray(input)) {
            source = input;
        } else {
            return INVALID_ATTENDANCE_MESSAGE;
        }

        const attendedRaw = firstDefined(source, ['attended', 'present', 'present_count', 'attendedCount']);
        const heldRaw = firstDefined(source, ['held', 'total', 'totalClasses', 'heldClasses', 'total_classes']);
        const targetRaw = firstDefined(source, ['target', 'threshold', 'targetPercent', 'target_percentage']);

        if (attendedRaw === undefined || heldRaw === undefined) return INVALID_ATTENDANCE_MESSAGE;

        let attended = Number(attendedRaw);
        let held = Number(heldRaw);
        let target = targetRaw === undefined ? DEFAULT_ATTENDANCE_TARGET : Number(targetRaw);

        if (!Number.isFinite(attended) || !Number.isFinite(held) || !Number.isFinite(target) || target <= 0) {
            return INVALID_ATTENDANCE_MESSAGE;
        }
        // Accept a fraction (0.75) as well as a percentage (75).
        if (target <= 1) target *= 100;
        target = Math.min(100, Math.max(1, target));

        attended = Math.floor(attended);
        held = Math.floor(held);
        if (attended < 0 || held < 0) return INVALID_ATTENDANCE_MESSAGE;
        if (attended > held) {
            return "That doesn't look right: you can't have attended " + attended
                + ' classes if only ' + held + ' have been held. '
                + 'Please check the numbers and try again.';
        }
        if (held === 0) {
            return 'No classes have been held yet, so there is no attendance '
                + 'percentage yet. Attend your first class and check again '
                + 'once classes have been held.';
        }

        const ratio = target / 100;
        const percentage = (attended / held) * 100;
        const deficit = ratio * held - attended;
        const pctText = formatNumber(percentage);
        const targetText = formatNumber(target);

        if (deficit <= ATTENDANCE_EPSILON) {
            const canMiss = Math.max(0, Math.floor(attended / ratio - held + ATTENDANCE_EPSILON));
            return 'You are at ' + pctText + '% (' + attended + ' of ' + held + ' classes). '
                + 'You can miss ' + canMiss + ' more ' + (canMiss === 1 ? 'class' : 'classes')
                + ' and stay at or above ' + targetText + '%'
                + (canMiss === 0 ? ' — attend every upcoming class to stay on target' : '') + '.';
        }

        if (ratio >= 1) {
            return 'You are at ' + pctText + '% (' + attended + ' of ' + held + ' classes), '
                + 'below the ' + targetText + '% target. A 100% target cannot be '
                + 'recovered once a class is missed, so attend every future class '
                + "and check your college's rules for any exception.";
        }

        const recoverNeeded = Math.max(1, Math.ceil(deficit / (1 - ratio) - ATTENDANCE_EPSILON));
        return 'You are at ' + pctText + '% (' + attended + ' of ' + held + ' classes), '
            + 'below the ' + targetText + '% target. Attend the next ' + recoverNeeded
            + ' more ' + (recoverNeeded === 1 ? 'class' : 'classes') + ' in a row to reach '
            + targetText + '%, assuming you attend every class from now on.';
    }

    const StudyTools = {
        summarizeNotes,
        cleanNoteText,
        answerAttendanceQuestion,
        MAX_NOTE_LENGTH,
        DEFAULT_SUMMARY_SENTENCES,
        MAX_SUMMARY_SENTENCES,
        DEFAULT_ATTENDANCE_TARGET,
        ATTENDANCE_EPSILON
    };

    if (typeof window !== 'undefined') {
        window.StudyTools = StudyTools;
        window.studyTools = StudyTools;
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = StudyTools;
    }
})();
