'use strict';

// Validation / normalisation of quiz JSON. Lenient on input, strict on output,
// so imported files in a few reasonable shapes all end up the same.

const LIMITS = {
  title: 120,
  description: 500,
  question: 300,
  answer: 120,
  url: 2000,
  questions: 200,
  answersMin: 2,
  answersMax: 6,
};

const { acronymLetters } = require('./creative');

// Question types without a right answer, where players vote for their favourite.
const CREATIVE_ALIASES = {
  freetext: 'freetext', free_text: 'freetext', text: 'freetext', quiplash: 'freetext',
  drawing: 'drawing', draw: 'drawing',
  fillblank: 'fillblank', fill_blank: 'fillblank', blank: 'fillblank',
  acronym: 'acronym',
  triple: 'triple', threethings: 'triple',
  emoji: 'emoji',
};
const CREATIVE_TIME = { freetext: 60, drawing: 90, fillblank: 60, acronym: 60, triple: 90, emoji: 45 };

// Party games. Duels take any creative type; the others have their own.
const PARTY_GAMES = {
  duel: { rounds: 2 },
  bluff: { time: 45 },
  sketch: { rounds: 1, time: 90 },
  likely: { time: 20 },
};
const MAX_ROUNDS = 5;

const ALLOWED_TIMES = [5, 10, 15, 20, 30, 45, 60, 90, 120, 240];

class QuizError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

function str(v, max) {
  if (v === undefined || v === null) return '';
  return String(v).trim().slice(0, max);
}

function cleanUrl(v) {
  const s = str(v, LIMITS.url);
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
  } catch (_) { /* fallthrough */ }
  // Allow inline images (data:image/...) too, in case someone pastes one.
  if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,/i.test(s)) return s;
  throw new QuizError(`Invalid image URL: ${s.slice(0, 80)}`);
}

function clampTime(v, fallback = 20) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(5, Math.min(240, Math.round(n)));
}

function normalizePoints(v) {
  if (v === undefined || v === null || v === '') return 1;
  if (typeof v === 'string') {
    const s = v.toLowerCase();
    if (s === 'none' || s === 'no' || s === '0') return 0;
    if (s === 'double' || s === '2') return 2;
    return 1;
  }
  const n = Number(v);
  if (n === 0) return 0;
  if (n >= 2) return 2;
  return 1;
}

function creativeQuestion(label, type, text) {
  if (type === 'fillblank' && !/_{2,}/.test(text)) throw new QuizError(`${label}: mark the blank with ___`);
  if (type === 'acronym') {
    const letters = acronymLetters(text);
    if (letters.length < 2 || letters.length > 6) throw new QuizError(`${label}: an acronym needs 2 to 6 letters`);
    return letters.map((l) => `${l}.`).join('');
  }
  return text;
}

// party: which party game the question is for, or null for a quiz
function normalizeQuestion(q, idx, party) {
  const label = `Question ${idx + 1}`;
  if (!q || typeof q !== 'object') throw new QuizError(`${label}: must be an object`);

  const text = str(q.question ?? q.text ?? q.title, LIMITS.question);
  if (!text) throw new QuizError(`${label}: missing "question" text`);

  const type = str(q.type, 20).toLowerCase();
  const image = cleanUrl(q.image ?? q.imageUrl ?? q.img);
  const time = q.timeLimit ?? q.time ?? q.seconds;
  const points = normalizePoints(q.points);

  if (party && party !== 'duel') {
    if (type && type !== party) throw new QuizError(`${label}: this party game only has "${party}" questions`);
    const out = { type: party, question: text, image, timeLimit: clampTime(time, PARTY_GAMES[party].time), points };
    if (party === 'bluff') {
      out.answer = str(q.answer ?? q.truth, LIMITS.answer);
      if (!out.answer) throw new QuizError(`${label}: missing "answer" (the true answer)`);
      out.decoys = (Array.isArray(q.decoys) ? q.decoys : []).map((d) => str(d, LIMITS.answer)).filter(Boolean).slice(0, 5);
    }
    return out;
  }
  const creative = Object.hasOwn(CREATIVE_ALIASES, type) ? CREATIVE_ALIASES[type] : party && !type ? 'freetext' : null;
  if (creative) {
    return { type: creative, question: creativeQuestion(label, creative, text), image, timeLimit: clampTime(time, CREATIVE_TIME[creative]), points };
  }
  if (party) throw new QuizError(`${label}: duels only have questions that players write or draw an answer to`);

  let rawAnswers = q.answers ?? q.options ?? q.choices;
  if ((!rawAnswers || !rawAnswers.length) && (type === 'truefalse' || type === 'true_false' || type === 'boolean')) {
    rawAnswers = ['True', 'False'];
  }
  if (!Array.isArray(rawAnswers)) throw new QuizError(`${label}: "answers" must be an array`);

  const answers = [];
  const correctFromObjects = [];
  rawAnswers.forEach((a, i) => {
    if (a && typeof a === 'object') {
      answers.push(str(a.text ?? a.answer ?? a.label, LIMITS.answer));
      if (a.correct === true || a.isCorrect === true) correctFromObjects.push(i);
    } else {
      answers.push(str(a, LIMITS.answer));
    }
  });

  if (answers.length < LIMITS.answersMin) throw new QuizError(`${label}: needs at least ${LIMITS.answersMin} answers`);
  if (answers.length > LIMITS.answersMax) throw new QuizError(`${label}: at most ${LIMITS.answersMax} answers`);
  answers.forEach((a, i) => {
    if (!a) throw new QuizError(`${label}: answer ${i + 1} is empty`);
  });

  // "correct" may be an index, an array of indexes, the answer text, or a boolean
  // for true/false questions. Answer objects with correct:true also work.
  let correct = [];
  const c = q.correct ?? q.correctAnswer ?? q.correctAnswers ?? q.answer;
  const resolve = (val) => {
    if (typeof val === 'number' && Number.isInteger(val)) return val;
    if (typeof val === 'boolean') {
      const t = answers.findIndex((a) => a.toLowerCase() === String(val));
      return t;
    }
    if (typeof val === 'string') {
      if (/^\d+$/.test(val.trim())) return Number(val.trim());
      const t = answers.findIndex((a) => a.toLowerCase() === val.trim().toLowerCase());
      return t;
    }
    return -1;
  };
  if (c !== undefined && c !== null) {
    correct = (Array.isArray(c) ? c : [c]).map(resolve);
  }
  correct = correct.concat(correctFromObjects);
  correct = [...new Set(correct)].filter((i) => i >= 0 && i < answers.length).sort((a, b) => a - b);
  if (!correct.length) {
    throw new QuizError(`${label}: no valid correct answer (use "correct": <index starting at 0>)`);
  }

  return {
    type: 'choice',
    question: text,
    image,
    timeLimit: clampTime(time),
    points,
    answers,
    correct,
  };
}

function normalizeQuiz(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new QuizError('Quiz must be a JSON object');
  }
  const title = str(input.title ?? input.name, LIMITS.title);
  if (!title) throw new QuizError('Quiz is missing a "title"');
  const qs = input.questions;
  if (!Array.isArray(qs) || !qs.length) throw new QuizError('Quiz needs a non-empty "questions" array');
  if (qs.length > LIMITS.questions) throw new QuizError(`Quiz can have at most ${LIMITS.questions} questions`);

  let party = null;
  if (str(input.mode, 20).toLowerCase() === 'party') {
    party = str(input.game, 20).toLowerCase() || 'duel';
    if (!Object.hasOwn(PARTY_GAMES, party)) throw new QuizError(`Unknown party game "${party}" (use ${Object.keys(PARTY_GAMES).join(', ')})`);
  }
  const rounds = party && PARTY_GAMES[party].rounds;
  return {
    title,
    mode: party ? 'party' : 'quiz',
    ...(party && { game: party }),
    ...(rounds && { rounds: Math.max(1, Math.min(MAX_ROUNDS, Math.round(Number(input.rounds)) || rounds)) }),
    description: str(input.description, LIMITS.description),
    coverImage: cleanUrl(input.coverImage ?? input.cover ?? input.image),
    questions: qs.map((q, i) => normalizeQuestion(q, i, party)),
  };
}

module.exports = { normalizeQuiz, QuizError, ALLOWED_TIMES };
