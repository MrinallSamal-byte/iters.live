(function() {
    'use strict';

    // Deterministic, offline flashcard/practice generator for plain notes.
    // Inputs are treated as plain text only: markup in the notes is stripped,
    // and every produced string is plain text for the caller to render with
    // textContent/innerText (never innerHTML). No network, no AI key, and no
    // unseeded randomness: default ordering is score-descending with the
    // original text order as the tie-breaker.

    const DEFAULT_MAX_CARDS = 20;
    const DEFAULT_PRACTICE_COUNT = 10;
    const HARD_LIMIT = 500;
    const MIN_SENTENCE_WORDS = 4;
    const MAX_SENTENCE_WORDS = 60;
    const BLANK = '_____';

    const STOPWORDS = new Set([
        'a', 'about', 'above', 'after', 'again', 'all', 'also', 'an', 'and', 'any',
        'are', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'between',
        'but', 'by', 'can', 'could', 'did', 'do', 'does', 'during', 'each', 'for',
        'from', 'has', 'have', 'he', 'her', 'here', 'his', 'how', 'if', 'in',
        'into', 'is', 'it', 'its', 'just', 'like', 'more', 'most', 'of', 'on',
        'or', 'other', 'our', 'over', 'she', 'should', 'so', 'some', 'such',
        'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they',
        'this', 'those', 'through', 'to', 'under', 'using', 'very', 'was', 'we',
        'were', 'what', 'when', 'where', 'which', 'while', 'who', 'will', 'with',
        'would', 'you', 'your'
    ]);

    const PRONOUN_SUBJECTS = new Set([
        'it', 'this', 'that', 'these', 'those', 'they', 'he', 'she', 'we', 'there',
        'however', 'therefore', 'thus', 'hence', 'moreover', 'furthermore'
    ]);

    const DEFAULT_TYPES = ['define', 'explain', 'cloze'];
    const TYPE_ALIASES = {
        define: 'define',
        definition: 'define',
        definitions: 'define',
        explain: 'explain',
        explanation: 'explain',
        describe: 'explain',
        description: 'explain',
        recall: 'define',
        cloze: 'cloze',
        'fill-blank': 'cloze',
        'fill-in-the-blank': 'cloze',
        fillintheblank: 'cloze',
        blank: 'cloze'
    };

    function cleanPlainText(text) {
        if (typeof text !== 'string') return '';
        let cleaned = text.split(String.fromCharCode(160)).join(' ');
        cleaned = cleaned
            .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
            .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
            .replace(/<[^>]*>/g, ' ');
        let result = '';
        for (let i = 0; i < cleaned.length; i += 1) {
            const code = cleaned.charCodeAt(i);
            const isAllowedControl = code === 9 || code === 10 || code === 13;
            result += (code < 32 && !isAllowedControl) || code === 127 ? ' ' : cleaned.charAt(i);
        }
        return result;
    }

    function normalizeSpace(text) {
        return text.replace(/\s+/g, ' ').trim();
    }

    function escapeRegExp(text) {
        return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function normalizeKey(text) {
        return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    }

    function tokenizeWords(sentence) {
        return sentence.match(/[A-Za-z0-9][A-Za-z0-9'-]*/g) || [];
    }

    function stripTerminalPunctuation(text) {
        return text.replace(/[.!?]+["')\]]*\s*$/, '').trim();
    }

    // --- Sentence extraction -------------------------------------------------

    function extractSegments(cleaned) {
        const lines = cleaned.split(/\r\n|\r|\n/);
        const segments = [];
        let buffer = '';

        function flush() {
            if (buffer.trim()) segments.push(buffer.trim());
            buffer = '';
        }

        lines.forEach((rawLine) => {
            let line = rawLine.trim().replace(/^#{1,6}\s+/, '');
            let isListItem = false;
            const listMatch = line.match(/^(?:[-*•]\s+|\d+[.)]\s+)(.*)$/);
            if (listMatch) {
                isListItem = true;
                line = listMatch[1].trim();
            }
            if (!line) {
                flush();
                return;
            }
            if (isListItem) {
                flush();
                segments.push(line);
                return;
            }
            buffer = buffer ? `${buffer} ${line}` : line;
            if (/[.!?;]$/.test(line)) flush();
        });
        flush();
        return segments;
    }

    function splitSegment(segment) {
        const DOT = String.fromCharCode(0xe000);
        const protectedText = segment
            .replace(/(\d)\.(\d)/g, `$1${DOT}$2`)
            .replace(/\be\.g\./gi, `e${DOT}g${DOT}`)
            .replace(/\bi\.e\./gi, `i${DOT}e${DOT}`)
            .replace(/\betc\./gi, `etc${DOT}`)
            .replace(/\bvs\./gi, `vs${DOT}`)
            .replace(/\b(Dr|Mr|Mrs|Ms|Prof)\./g, `$1${DOT}`);
        const parts = protectedText.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [];
        return parts
            .map((part) => normalizeSpace(part.split(DOT).join('.')))
            .filter(Boolean);
    }

    function extractSentences(text) {
        const cleaned = cleanPlainText(text);
        if (!cleaned.trim()) return [];
        const sentences = [];
        const seen = new Set();
        extractSegments(cleaned).forEach((segment) => {
            splitSegment(segment).forEach((sentence) => {
                const key = normalizeKey(sentence);
                if (!key || seen.has(key)) return;
                seen.add(key);
                sentences.push({ text: sentence, index: sentences.length });
            });
        });
        return sentences;
    }

    function splitSentences(text) {
        return extractSentences(text).map((sentence) => sentence.text);
    }

    // --- Terms and scoring ---------------------------------------------------

    function keyTermOf(token) {
        const core = token.toLowerCase().replace(/^'+|'+$/g, '').replace(/'$/, '');
        if (!/^[a-z][a-z'-]*$/.test(core)) return null;
        if (core.length < 3 || STOPWORDS.has(core)) return null;
        return core;
    }

    function buildTermFrequency(sentences) {
        const frequencies = new Map();
        sentences.forEach(({ text }) => {
            tokenizeWords(text).forEach((token) => {
                const term = keyTermOf(token);
                if (term) frequencies.set(term, (frequencies.get(term) || 0) + 1);
            });
        });
        return frequencies;
    }

    function distinctKeyTerms(sentence) {
        const seen = new Map();
        tokenizeWords(sentence).forEach((token, position) => {
            const term = keyTermOf(token);
            if (term && !seen.has(term)) seen.set(term, { term, display: token, position });
        });
        return Array.from(seen.values());
    }

    function chooseKeyTerm(sentence, frequencies) {
        const candidates = distinctKeyTerms(sentence);
        if (!candidates.length) return null;
        candidates.sort((a, b) => {
            const byFrequency = (frequencies.get(b.term) || 0) - (frequencies.get(a.term) || 0);
            if (byFrequency !== 0) return byFrequency;
            if (b.term.length !== a.term.length) return b.term.length - a.term.length;
            if (a.position !== b.position) return a.position - b.position;
            return a.term < b.term ? -1 : 1;
        });
        return candidates[0];
    }

    function formatTerm(term) {
        const trimmed = term.trim();
        if (/^(the|a|an)\b/i.test(trimmed)) {
            return trimmed.charAt(0).toLowerCase() + trimmed.slice(1);
        }
        return trimmed;
    }

    function parseDefinition(sentence) {
        const core = stripTerminalPunctuation(sentence);

        const colonMatch = core.match(/^([^:]{2,80}):\s+(.+)$/);
        if (colonMatch) {
            const term = colonMatch[1].trim();
            const answer = colonMatch[2].trim();
            const termWords = tokenizeWords(term);
            if (termWords.length >= 1 && termWords.length <= 7
                && tokenizeWords(answer).length >= 2
                && !PRONOUN_SUBJECTS.has(termWords[0].toLowerCase())) {
                return { term, answer, verb: 'is', bonus: 12 };
            }
        }

        const dashMatch = core.match(/^([A-Za-z][^-]{1,60}?)\s+-\s+(.+)$/);
        if (dashMatch) {
            const term = dashMatch[1].trim();
            const answer = dashMatch[2].trim();
            const termWords = tokenizeWords(term);
            if (termWords.length >= 1 && termWords.length <= 6
                && tokenizeWords(answer).length >= 3
                && !PRONOUN_SUBJECTS.has(termWords[0].toLowerCase())) {
                return { term, answer, verb: 'is', bonus: 11 };
            }
        }

        const copulaMatch = core.match(/^(.+?)\s+(refers\s+to|defined\s+as|known\s+as|means|is|are|was|were)\s+(.+)$/i);
        if (!copulaMatch) return null;

        let subject = copulaMatch[1].trim();
        if (/[,;]/.test(subject)) subject = subject.split(/[,;]/).pop().trim();
        subject = subject.replace(/^(and|but|so)\s+/i, '').trim();
        const verb = copulaMatch[2].replace(/\s+/g, ' ').toLowerCase();
        let answer = copulaMatch[3].trim();
        const subjectWords = tokenizeWords(subject);

        // Reversed form: "The long process ... is known as photosynthesis."
        const knownAsAnswer = answer.match(/^known\s+as\s+(.+)$/i);
        if ((verb === 'is' || verb === 'are') && knownAsAnswer && subjectWords.length > 7) {
            const term = knownAsAnswer[1].trim();
            if (tokenizeWords(term).length >= 1 && tokenizeWords(term).length <= 7) {
                return { term, answer: subject, verb: 'known as', bonus: 10 };
            }
        }

        if (subjectWords.length < 1 || subjectWords.length > 7) return null;
        if (PRONOUN_SUBJECTS.has(subjectWords[0].toLowerCase())) return null;
        if (/^\d+$/.test(subjectWords[0])) return null;
        if (tokenizeWords(answer).length < 2) return null;

        return { term: subject, answer, verb, bonus: 10 };
    }

    function scoreSentence(sentence, definition, frequencies) {
        let score = 0;
        if (definition) score += definition.bonus;

        let keywordScore = 0;
        distinctKeyTerms(sentence).forEach(({ term }) => {
            keywordScore += Math.min(frequencies.get(term) || 0, 3);
        });
        score += Math.min(keywordScore, 8);

        const wordCount = tokenizeWords(sentence).length;
        if (wordCount >= 8 && wordCount <= 35) score += 2;
        else if (wordCount > 45) score -= 2;

        const capitalizedBonus = Math.min(
            tokenizeWords(sentence).slice(1).filter((token) => /^[A-Z]/.test(token)).length,
            2
        );
        score += capitalizedBonus;

        if (/\b(because|therefore|causes|leads to|results in)\b/i.test(sentence)) score += 1;
        if (/\b(includes|consists of|composed of)\b/i.test(sentence)) score += 2;
        return score;
    }

    function analyzeSentences(text) {
        const sentences = extractSentences(text);
        if (!sentences.length) return [];
        const frequencies = buildTermFrequency(sentences);
        const candidates = [];

        sentences.forEach(({ text: sentence, index }) => {
            const words = tokenizeWords(sentence);
            if (words.length < MIN_SENTENCE_WORDS || words.length > MAX_SENTENCE_WORDS) return;
            let definition = parseDefinition(sentence);
            const keyTerms = distinctKeyTerms(sentence);
            if (!definition && keyTerms.length < 2) return;
            if (!definition && !chooseKeyTerm(sentence, frequencies)) return;
            candidates.push({
                source: sentence,
                index,
                definition,
                keyTerm: chooseKeyTerm(sentence, frequencies),
                score: scoreSentence(sentence, definition, frequencies)
            });
        });

        candidates.sort((a, b) => (b.score - a.score) || (a.index - b.index));
        return candidates;
    }

    // --- Deterministic randomness (only when caller asks for it) -------------

    function hashSeed(seed) {
        if (typeof seed === 'number' && Number.isFinite(seed)) {
            const value = Math.floor(Math.abs(seed)) >>> 0;
            return value || 0x9e3779b9;
        }
        const str = seed === null || seed === undefined ? 'flashcard-generator' : String(seed);
        let hash = 0x811c9dc5;
        for (let i = 0; i < str.length; i += 1) {
            hash ^= str.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193) >>> 0;
        }
        return hash || 0x9e3779b9;
    }

    function createSeededRng(seed) {
        let state = hashSeed(seed) >>> 0;
        return function seededRng() {
            state = (state + 0x6d2b79f5) >>> 0;
            let t = state;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function resolveRng(options) {
        if (options && typeof options.rng === 'function') return options.rng;
        if (options && Object.prototype.hasOwnProperty.call(options, 'seed') && options.seed !== undefined) {
            return createSeededRng(options.seed);
        }
        return null;
    }

    function shuffleWithRng(items, rng) {
        const shuffled = items.slice();
        for (let i = shuffled.length - 1; i > 0; i -= 1) {
            let value = 0;
            try {
                value = Number(rng());
            } catch (error) {
                value = 0;
            }
            if (!Number.isFinite(value)) value = 0;
            value = Math.min(Math.max(value, 0), 0.999999);
            const j = Math.floor(value * (i + 1));
            const tmp = shuffled[i];
            shuffled[i] = shuffled[j];
            shuffled[j] = tmp;
        }
        return shuffled;
    }

    function prepareCandidates(text, options) {
        const candidates = analyzeSentences(text);
        const rng = resolveRng(options);
        return rng ? shuffleWithRng(candidates, rng) : candidates;
    }

    // --- Formatting ----------------------------------------------------------

    function normalizeLimit(value, fallback) {
        if (value === undefined || value === null) return fallback;
        const numeric = Number(value);
        if (Number.isNaN(numeric)) return fallback;
        if (!Number.isFinite(numeric)) return HARD_LIMIT;
        if (numeric <= 0) return 0;
        return Math.min(Math.floor(numeric), HARD_LIMIT);
    }

    function normalizeOptions(options) {
        return options && typeof options === 'object' ? options : {};
    }

    function blankPhrase(sentence, phrase) {
        if (!phrase) return sentence;
        const pattern = new RegExp(`\\b${escapeRegExp(phrase)}\\b`, 'i');
        return sentence.replace(pattern, BLANK);
    }

    function makeFlashcard(candidate) {
        if (candidate.definition) {
            const { term, answer, verb } = candidate.definition;
            const formatted = formatTerm(term);
            let question;
            if (verb === 'are') question = `What are ${formatted}?`;
            else if (verb === 'known as') question = `${formatted} is also known as what?`;
            else question = `What is ${formatted}?`;
            return {
                question,
                answer: stripTerminalPunctuation(answer),
                source: candidate.source
            };
        }
        if (candidate.keyTerm) {
            const blanked = blankPhrase(candidate.source, candidate.keyTerm.display);
            if (blanked === candidate.source) return null;
            return {
                question: `Fill in the blank: ${stripTerminalPunctuation(blanked)}?`,
                answer: candidate.keyTerm.display,
                source: candidate.source
            };
        }
        return null;
    }

    function generateFlashcards(text, options) {
        const opts = normalizeOptions(options);
        const rawLimit = opts.maxCards !== undefined ? opts.maxCards
            : (opts.count !== undefined ? opts.count : opts.limit);
        const maxCards = normalizeLimit(rawLimit, DEFAULT_MAX_CARDS);
        if (maxCards === 0) return [];

        const cards = [];
        const seenQuestions = new Set();
        const candidates = prepareCandidates(text, opts);
        for (const candidate of candidates) {
            const card = makeFlashcard(candidate);
            if (!card) continue;
            const key = normalizeKey(card.question);
            if (seenQuestions.has(key)) continue;
            seenQuestions.add(key);
            cards.push(card);
            if (cards.length >= maxCards) break;
        }
        return cards;
    }

    function normalizeTypes(types) {
        if (types === undefined || types === null) return DEFAULT_TYPES.slice();
        let list;
        if (typeof types === 'string') list = [types];
        else if (Array.isArray(types)) list = types;
        else return DEFAULT_TYPES.slice();
        if (!list.length) return DEFAULT_TYPES.slice();

        const normalized = [];
        list.forEach((entry) => {
            if (typeof entry !== 'string') return;
            const canonical = TYPE_ALIASES[entry.trim().toLowerCase()];
            if (canonical && !normalized.includes(canonical)) normalized.push(canonical);
        });
        return normalized;
    }

    function makePracticeQuestion(candidate, type) {
        if (type === 'define') {
            const term = candidate.definition ? candidate.definition.term
                : (candidate.keyTerm ? candidate.keyTerm.display : '');
            if (!term) return null;
            return {
                question: `Define ${formatTerm(term)}.`,
                type,
                answer: candidate.definition ? stripTerminalPunctuation(candidate.definition.answer) : candidate.source,
                source: candidate.source
            };
        }
        if (type === 'explain') {
            if (candidate.definition) {
                return {
                    question: `Explain what ${formatTerm(candidate.definition.term)} means in your own words.`,
                    type,
                    answer: candidate.source,
                    source: candidate.source
                };
            }
            if (candidate.keyTerm) {
                return {
                    question: `Explain the role of ${candidate.keyTerm.display} in your own words.`,
                    type,
                    answer: candidate.source,
                    source: candidate.source
                };
            }
            return null;
        }
        if (type === 'cloze') {
            const phrase = candidate.definition ? candidate.definition.term
                : (candidate.keyTerm ? candidate.keyTerm.display : '');
            if (!phrase) return null;
            const blanked = blankPhrase(candidate.source, phrase);
            if (blanked === candidate.source) return null;
            return {
                question: `Fill in the blank: ${stripTerminalPunctuation(blanked)}?`,
                type,
                answer: candidate.definition ? phrase : candidate.keyTerm.display,
                source: candidate.source
            };
        }
        return null;
    }

    function generatePracticeQuestions(text, options) {
        const opts = normalizeOptions(options);
        const rawCount = opts.count !== undefined ? opts.count
            : (opts.maxQuestions !== undefined ? opts.maxQuestions : opts.limit);
        const count = normalizeLimit(rawCount, DEFAULT_PRACTICE_COUNT);
        const types = normalizeTypes(opts.types);
        if (count === 0 || !types.length) return [];

        const candidates = prepareCandidates(text, opts);
        const results = [];
        const usedCandidates = new Set();
        const failedByCandidate = new Map();
        const seenQuestions = new Set();

        function hasFailed(candidate, type) {
            const failed = failedByCandidate.get(candidate);
            return Boolean(failed && failed.has(type));
        }

        function markFailed(candidate, type) {
            if (!failedByCandidate.has(candidate)) failedByCandidate.set(candidate, new Set());
            failedByCandidate.get(candidate).add(type);
        }

        while (results.length < count) {
            let progress = false;
            for (const type of types) {
                if (results.length >= count) break;
                for (const candidate of candidates) {
                    if (usedCandidates.has(candidate) || hasFailed(candidate, type)) continue;
                    const item = makePracticeQuestion(candidate, type);
                    if (!item) {
                        markFailed(candidate, type);
                        continue;
                    }
                    const key = normalizeKey(item.question);
                    if (seenQuestions.has(key)) {
                        // Another candidate may still serve a different type.
                        markFailed(candidate, type);
                        continue;
                    }
                    usedCandidates.add(candidate);
                    seenQuestions.add(key);
                    results.push(item);
                    progress = true;
                    break;
                }
            }
            if (!progress) break;
        }
        return results;
    }

    const api = {
        generateFlashcards,
        generatePracticeQuestions,
        splitSentences,
        createSeededRng
    };

    const root = typeof window !== 'undefined' ? window : globalThis;
    root.FlashcardGenerator = api;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})();
