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
        'would', 'you', 'your',
        // Common function words in French/German/Spanish notes, so cloze
        // does not blank glue words ("les", "die") as if they were terms.
        'les', 'des', 'aux', 'est', 'une', 'sont', 'par', 'pour', 'avec',
        'dans', 'sur', 'qui', 'que', 'der', 'die', 'das', 'und', 'ist',
        'ein', 'eine', 'mit', 'von', 'den', 'dem', 'sind', 'durch', 'für',
        'vers', 'unes', 'chez', 'grâce', 'los', 'las',
        'una', 'unos', 'unas', 'del', 'por', 'para', 'con', 'son'
    ]);

    const PRONOUN_SUBJECTS = new Set([
        'it', 'this', 'that', 'these', 'those', 'they', 'he', 'she', 'we', 'there',
        'however', 'therefore', 'thus', 'hence', 'moreover', 'furthermore'
    ]);

    // Quantifier-led subjects ("One of these processes is...", "Many plants
    // are...") do not name a specific term, so "What is One...?" cards are
    // nonsense; treat them like pronoun subjects for definition purposes.
    const QUANTIFIER_SUBJECTS = new Set([
        'one', 'some', 'any', 'each', 'every', 'all', 'many', 'most', 'few',
        'several', 'both', 'none', 'no'
    ]);

    const NEGATED_ANSWER_STARTERS = new Set(['not', 'never', 'no', 'none']);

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

    // Linear-time tag scan replacing the script/style and generic-tag
    // regexes (both quadratic on unclosed "<script " runs with no ">").
    // A script/style opening tag consumes through its matching close tag
    // (positions precomputed, monotonic pointer); every other "<...>"
    // span is dropped, matching the previous /<[^>]*>/ pass. An
    // unterminated "<x" with no ">" is kept as text, as before.
    function stripTagSpans(value) {
        const lower = value.toLowerCase();
        const closings = { script: [], style: [] };
        ['script', 'style'].forEach((tag) => {
            const needle = '</' + tag;
            let from = 0;
            for (;;) {
                const at = lower.indexOf(needle, from);
                if (at === -1) break;
                closings[tag].push(at);
                from = at + needle.length;
            }
        });
        const pointers = { script: 0, style: 0 };
        let result = '';
        let cursor = 0;
        while (cursor < value.length) {
            const lt = value.indexOf('<', cursor);
            if (lt === -1) {
                result += value.slice(cursor);
                break;
            }
            const gt = value.indexOf('>', lt + 1);
            if (gt === -1) {
                result += value.slice(cursor);
                break;
            }
            const tagMatch = value.slice(lt, gt + 1).match(/^<\s*(\/?)\s*(script|style)(?![\w-])/i);
            result += value.slice(cursor, lt) + ' ';
            if (tagMatch && !tagMatch[1]) {
                const name = tagMatch[2].toLowerCase();
                while (pointers[name] < closings[name].length && closings[name][pointers[name]] < lt) {
                    pointers[name] += 1;
                }
                if (pointers[name] < closings[name].length) {
                    const closeGt = value.indexOf('>', closings[name][pointers[name]]);
                    pointers[name] += 1;
                    cursor = closeGt === -1 ? value.length : closeGt + 1;
                    continue;
                }
            } else if (tagMatch && tagMatch[1]) {
                const name = tagMatch[2].toLowerCase();
                while (pointers[name] < closings[name].length && closings[name][pointers[name]] <= lt) {
                    pointers[name] += 1;
                }
            }
            cursor = gt + 1;
        }
        return result;
    }

    function cleanPlainText(text) {
        if (typeof text !== 'string') return '';
        let cleaned = text.split(String.fromCharCode(160)).join(' ');
        // Fenced code blocks are not prose: drop them (and any unclosed
        // fence running to end of input) instead of mining code lines for
        // cloze blanks. Inline code spans still pass through as text.
        cleaned = cleaned
            .replace(/```[\s\S]*?```/g, ' ')
            .replace(/~~~[\s\S]*?~~~/g, ' ')
            .replace(/```[\s\S]*$/, ' ')
            .replace(/~~~[\s\S]*$/, ' ');
        cleaned = stripTagSpans(cleaned);
        let result = '';
        for (let i = 0; i < cleaned.length; i += 1) {
            const code = cleaned.charCodeAt(i);
            const isAllowedControl = code === 9 || code === 10 || code === 13;
            // U+E000 is the sentence-splitter placeholder below; a literal
            // one in the notes must not survive to be rewritten as ".".
            result += (code < 32 && !isAllowedControl) || code === 127 || code === 0xe000 ? ' ' : cleaned.charAt(i);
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
        // Unicode-aware: an ASCII-only key collapsed every non-Latin
        // sentence ("光合作用は…", "photosynthèse…") to empty/garbled keys,
        // silently dropping those sentences from extraction altogether.
        return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    }

    function tokenizeWords(sentence) {
        return sentence.match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu) || [];
    }

    function stripTerminalPunctuation(text) {
        return text.replace(/[.!?\u3002\uff01\uff1f]+["')\]]*\s*$/, '').trim();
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
            const headingMatch = rawLine.trim().match(/^#{1,6}\s+(.*)$/);
            if (headingMatch) {
                // A heading is its own segment: gluing it onto the next
                // line produced sentences like "Photosynthesis
                // Photosynthesis is the process..." with a doubled subject.
                flush();
                if (headingMatch[1].trim()) segments.push(headingMatch[1].trim());
                return;
            }
            let line = rawLine.trim();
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
            if (/[.!?;\u3002\uff01\uff1f]$/.test(line)) flush();
        });
        flush();
        return segments;
    }

    function splitSegment(segment) {
        const DOT = String.fromCharCode(0xe000);
        const protectedText = segment
            // Whole digit/dot sequences ("3.14", "1.2.3", "192.168.0.1"):
            // a single (\d)\.(\d) pass leaves every second dot exposed.
            .replace(/(\d+(?:\.\d+)+)/g, (match) => match.replace(/\./g, DOT))
            // Ellipsis continuing into a lowercase word is not a boundary.
            .replace(/(\.\.\.)(?=\s*\p{Ll})/gu, (match) => match.replace(/\./g, DOT))
            // Dotted acronyms (U.S.A.) and spaced initials (J. R. R. Tolkien).
            .replace(/\b(?:[A-Za-z]\.){2,}/g, (match) => match.replace(/\./g, DOT))
            .replace(/(\b[A-Z])\.(?=\s+(?!The\b|A\b|An\b|It\b|He\b|She\b|They\b|We\b|This\b|That\b|These\b|Those\b|In\b|On\b|At\b|As\b|But\b|And\b|Or\b|When\b)[A-Z])/g, `$1${DOT}`)
            .replace(/\be\.g\./gi, `e${DOT}g${DOT}`)
            .replace(/\bi\.e\./gi, `i${DOT}e${DOT}`)
            // "etc." only mid-sentence; sentence-final "etc. Then..." must
            // close. No /i flag (it would fold \p{Ll} onto uppercase).
            .replace(/\b(?:etc|Etc|ETC)\.(?=\s*[,;:)\]]|\s+\p{Ll})/gu, (match) => match.replace(/\./g, DOT))
            .replace(/\bet al\./gi, `et al${DOT}`)
            .replace(/\bvs\./gi, `vs${DOT}`)
            .replace(/\b(Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St|Fig)\./gi, `$1${DOT}`);
        const parts = protectedText.match(/[^.!?\u3002\uff01\uff1f]+[.!?\u3002\uff01\uff1f]+["')\]]*|[^.!?\u3002\uff01\uff1f]+$/g) || [];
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
        if (!/^[\p{L}][\p{L}'-]*$/u.test(core)) return null;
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

    function isWeakSubject(words) {
        if (!words.length) return true;
        const first = words[0].toLowerCase();
        return PRONOUN_SUBJECTS.has(first) || QUANTIFIER_SUBJECTS.has(first);
    }

    // "X is not Y" / "X is never Y" is a denial, not a definition: turning
    // it into "What is X?" -> "not Y" teaches the opposite of the note.
    function startsWithNegation(answer) {
        const words = tokenizeWords(answer);
        if (!words.length) return false;
        const first = words[0].toLowerCase();
        return NEGATED_ANSWER_STARTERS.has(first) || /n't$/i.test(words[0]);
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
                && !isWeakSubject(termWords)
                && !startsWithNegation(answer)) {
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
                && !isWeakSubject(termWords)
                && !startsWithNegation(answer)) {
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
        if (startsWithNegation(answer)) return null;

        // Reversed form: "The long process ... is known as photosynthesis."
        const knownAsAnswer = answer.match(/^known\s+as\s+(.+)$/i);
        if ((verb === 'is' || verb === 'are') && knownAsAnswer && subjectWords.length > 7
            && !isWeakSubject(subjectWords)) {
            const term = knownAsAnswer[1].trim();
            if (tokenizeWords(term).length >= 1 && tokenizeWords(term).length <= 7) {
                return { term, answer: subject, verb: 'known as', bonus: 10 };
            }
        }

        if (subjectWords.length < 1 || subjectWords.length > 7) return null;
        if (isWeakSubject(subjectWords)) return null;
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
            tokenizeWords(sentence).slice(1).filter((token) => /^\p{Lu}/u.test(token)).length,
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
        if (typeof value === 'boolean' || value === undefined || value === null) return fallback;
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
        // Blank every occurrence: replacing only the first left later
        // occurrences of the answer sitting visibly in the question
        // ("Leaves for _____ absorb ... during photosynthesis?"). Done
        // with a manual scan rather than \b...\b: JS word boundaries are
        // ASCII-only, so a term ending in "é" (gravité) never matched and
        // the cloze card silently vanished.
        const needle = phrase.toLowerCase();
        const haystack = sentence.toLowerCase();
        if (haystack.length !== sentence.length || needle.length !== phrase.length) {
            // Case folding changed lengths (e.g. İ): indexes would drift,
            // so fall back to the ASCII-boundary regex for this phrase.
            const pattern = new RegExp(`\\b${escapeRegExp(phrase)}\\b`, 'gi');
            return sentence.replace(pattern, BLANK);
        }
        let result = '';
        let cursor = 0;
        let blanked = false;
        for (;;) {
            const at = haystack.indexOf(needle, cursor);
            if (at === -1) break;
            const before = at > 0 ? sentence.charAt(at - 1) : '';
            const after = sentence.charAt(at + needle.length);
            const beforeIsWord = before !== '' && /[\p{L}\p{N}]/u.test(before);
            const afterIsWord = after !== '' && /[\p{L}\p{N}]/u.test(after);
            if (!beforeIsWord && !afterIsWord) {
                result += sentence.slice(cursor, at) + BLANK;
                blanked = true;
                cursor = at + needle.length;
            } else {
                result += sentence.slice(cursor, at + needle.length);
                cursor = at + needle.length;
            }
        }
        if (!blanked) return sentence;
        return result + sentence.slice(cursor);
    }

    // "The water cycle" and "Water cycle" are the same defined term;
    // canonicalize the leading article away for duplicate detection.
    function canonicalTermKey(term) {
        return normalizeKey(term).replace(/^(?:the|a|an)\s+/, '');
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
        // Separate namespaces on purpose: a definition card for a term and
        // a cloze card blanking the same word in another sentence are
        // different teaching prompts, but two definition cards (or two
        // cloze cards with the same blanked answer) are duplicates.
        const seenDefinitionTerms = new Set();
        const seenClozeAnswers = new Set();
        const candidates = prepareCandidates(text, opts);
        for (const candidate of candidates) {
            let definitionKey = null;
            let clozeAnswerKey = null;
            if (candidate.definition) {
                definitionKey = canonicalTermKey(candidate.definition.term);
                if (!definitionKey || seenDefinitionTerms.has(definitionKey)) continue;
            } else if (candidate.keyTerm) {
                clozeAnswerKey = normalizeKey(candidate.keyTerm.term);
                if (seenClozeAnswers.has(clozeAnswerKey)) continue;
            }
            const card = makeFlashcard(candidate);
            if (!card) continue;
            const key = normalizeKey(card.question);
            if (seenQuestions.has(key)) continue;
            seenQuestions.add(key);
            if (definitionKey) seenDefinitionTerms.add(definitionKey);
            if (clozeAnswerKey) seenClozeAnswers.add(clozeAnswerKey);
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
        // Two different sentences defining the same term (modulo a leading
        // article) must not produce two prompts about one concept, and two
        // cloze prompts blanking the same answer are likewise duplicates.
        const seenDefinitionTerms = new Set();
        const seenClozeAnswers = new Set();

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
                    let definitionKey = null;
                    if (candidate.definition) {
                        definitionKey = canonicalTermKey(candidate.definition.term);
                        if (definitionKey && seenDefinitionTerms.has(definitionKey)) {
                            markFailed(candidate, type);
                            continue;
                        }
                    }
                    const item = makePracticeQuestion(candidate, type);
                    if (!item) {
                        markFailed(candidate, type);
                        continue;
                    }
                    let clozeAnswerKey = null;
                    if (item.type === 'cloze') {
                        clozeAnswerKey = normalizeKey(item.answer);
                        if (seenClozeAnswers.has(clozeAnswerKey)) {
                            markFailed(candidate, type);
                            continue;
                        }
                    }
                    const key = normalizeKey(item.question);
                    if (seenQuestions.has(key)) {
                        // Another candidate may still serve a different type.
                        markFailed(candidate, type);
                        continue;
                    }
                    usedCandidates.add(candidate);
                    seenQuestions.add(key);
                    if (definitionKey) seenDefinitionTerms.add(definitionKey);
                    if (clozeAnswerKey) seenClozeAnswers.add(clozeAnswerKey);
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
